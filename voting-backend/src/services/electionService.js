// Election logic that spans the database and the blockchain.
const { badRequest, conflict } = require("../errors");
const { photoUrl } = require("./photos");

/** Status shown in lists, from the database and the clock (no chain call). */
function electionStatus(election, now) {
  if (election.cancelledAt) return "cancelled";
  if (!election.publishedAt) return election.chainElectionId ? "publishing" : "draft";
  if (now < election.startTime) return "upcoming";
  if (now < election.endTime) return "open";
  return "closed";
}

/**
 * The phase the election is really in. A blockchain's clock only moves when a block is
 * mined, so it can lag real time by a few seconds (or much longer on an idle local chain).
 * Transactions are mined in a new block, so they see the true time; this makes reads agree.
 */
function effectivePhase(state, now) {
  if (state.phase === "setup" && now >= state.startTime) return now >= state.endTime ? "ended" : "voting";
  if (state.phase === "voting" && now >= state.endTime) return "ended";
  return state.phase;
}

/** An election can only be edited (details, candidates) before it goes on-chain. */
function assertEditable(election) {
  if (election.cancelledAt) throw conflict("This election was cancelled", "ELECTION_CANCELLED");
  if (election.chainElectionId) throw conflict("This election is already published and can't be changed", "ALREADY_PUBLISHED");
}

function createElectionService({ repo, chain, clock, config, eligibility }) {
  /** Election state from the chain, with the phase corrected for clock lag. */
  async function chainState(chainElectionId) {
    const state = await chain.getElection(chainElectionId);
    return { ...state, phase: effectivePhase(state, await clock()) };
  }

  async function ensureSetupPhase(election) {
    const state = await chainState(election.chainElectionId);
    if (state.phase !== "setup") {
      throw conflict("Voting has already opened on-chain; the election can no longer be changed", "VOTING_STARTED");
    }
    return state;
  }

  /**
   * Nobody goes on the blockchain unless they're on the election's eligible voter list (if it
   * has one). Approval already checks this, but the officer may have changed the list since.
   */
  async function assertApprovedAreEligible(election) {
    if (!eligibility) return;
    const check = await eligibility.checker(election.id);
    const approved = await repo.listRegistrations(election.id, { status: "approved" });
    const blocked = approved.filter((r) => !r.onChain && ["not_listed", "email_mismatch"].includes(check(r.user)));
    if (blocked.length > 0) {
      throw conflict(
        `${blocked.length} approved voter${blocked.length === 1 ? " isn't" : "s aren't"} on the eligible voter list any more. Reject ${blocked.length === 1 ? "that registration" : "those registrations"} before publishing.`,
        "NOT_ELIGIBLE"
      );
    }
  }

  /**
   * Push approved, not-yet-added voters into the election's Semaphore group.
   * Safe to repeat: commitments already in the group are just marked as added.
   */
  async function syncVoters(election) {
    if (!election.chainElectionId) throw conflict("Publish the election first", "NOT_PUBLISHED");
    const state = await ensureSetupPhase(election);
    await assertApprovedAreEligible(election);
    const pending = await repo.listApprovedOffChain(election.id);

    const toAdd = [];
    for (const reg of pending) {
      const index = await chain.memberIndex(state.groupId, reg.commitment);
      if (index === null) toAdd.push(reg);
      else await repo.markRegistrationsOnChain([{ id: reg.id, groupIndex: index }]);
    }

    const base = state.voterCount;
    await chain.addVoters(
      election.chainElectionId,
      toAdd.map((r) => r.commitment),
      async (offset, batch) => {
        await repo.markRegistrationsOnChain(batch.map((_, i) => ({ id: toAdd[offset + i].id, groupIndex: base + offset + i })));
      }
    );
    return { added: toAdd.length, voterCount: base + toAdd.length };
  }

  /**
   * Create the election on-chain with its candidates and approved voters.
   * If a previous attempt stopped halfway, this resumes it.
   */
  async function publish(election) {
    if (election.cancelledAt) throw conflict("This election was cancelled", "ELECTION_CANCELLED");
    if (election.publishedAt) throw conflict("This election is already published", "ALREADY_PUBLISHED");

    const candidates = await repo.listCandidates(election.id);
    if (candidates.length === 0) throw badRequest("Add at least one candidate before publishing", "NO_CANDIDATES");

    let chainElectionId = election.chainElectionId;
    if (!chainElectionId) {
      await assertApprovedAreEligible(election);
      // With very few voters, the result itself gives away how people voted
      // (with one voter, the count IS their vote). The proof can't hide that.
      const voters = (await repo.listApprovedOffChain(election.id)).length;
      if (voters < config.minVoters) {
        throw badRequest(
          `At least ${config.minVoters} registered voters are needed before publishing, so no one's vote can be worked out from the result. This election has ${voters}.`,
          "TOO_FEW_VOTERS"
        );
      }
      const now = await clock();
      const earliest = new Date(now.getTime() + config.minPublishLeadSeconds * 1000);
      if (election.startTime < earliest) {
        throw badRequest(
          `Voting must start at least ${Math.ceil(config.minPublishLeadSeconds / 60)} minute(s) after publishing. Move the start time later.`,
          "START_TOO_SOON"
        );
      }
      chainElectionId = await chain.createElection({
        title: election.title,
        offchainId: election.id,
        startTime: election.startTime,
        endTime: election.endTime,
      });
      await repo.setElectionChainId(election.id, chainElectionId);
      election = { ...election, chainElectionId };
    }

    const state = await ensureSetupPhase(election);
    const missing = candidates.slice(state.candidateCount);
    await chain.addCandidates(chainElectionId, missing.map((c) => c.name));
    for (let i = 0; i < candidates.length; i++) {
      if (candidates[i].chainIndex !== i) await repo.setCandidateChainIndex(candidates[i].id, i);
    }

    const { added } = await syncVoters(election);
    await repo.markElectionPublished(election.id);
    return { chainElectionId, candidates: candidates.length, votersAdded: added };
  }

  async function cancel(election) {
    if (election.cancelledAt) throw conflict("This election is already cancelled", "ELECTION_CANCELLED");
    if (election.chainElectionId) {
      await ensureSetupPhase(election);
      await chain.cancelElection(election.chainElectionId);
    }
    await repo.markElectionCancelled(election.id);
  }

  /** Results straight from the blockchain, with candidate details from the database. */
  async function results(election) {
    const candidates = await repo.listCandidates(election.id);
    if (!election.chainElectionId) {
      return {
        electionId: election.id, phase: election.cancelledAt ? "cancelled" : "draft", totalVotes: 0, voterCount: 0,
        turnout: null, winners: null, tie: false,
        candidates: candidates.map((c) => ({ id: c.id, name: c.name, party: c.party, photoUrl: photoUrl(c), votes: 0 })),
      };
    }

    const [state, onChain] = await Promise.all([chainState(election.chainElectionId), chain.getCandidates(election.chainElectionId)]);
    const byIndex = new Map(candidates.map((c) => [c.chainIndex, c]));
    const rows = onChain.map((c, i) => {
      const local = byIndex.get(i);
      return { id: local?.id ?? null, name: c.name, party: local?.party ?? null, photoUrl: local ? photoUrl(local) : null, votes: c.voteCount };
    });

    let winners = null;
    if (state.phase === "finalized") {
      winners = (await chain.getWinners(election.chainElectionId)).map((i) => rows[i].id);
    }

    return {
      electionId: election.id,
      chainElectionId: election.chainElectionId,
      phase: state.phase,
      startTime: state.startTime,
      endTime: state.endTime,
      totalVotes: state.totalVotes,
      voterCount: state.voterCount,
      turnout: state.voterCount ? Math.round((state.totalVotes / state.voterCount) * 1000) / 10 : null,
      candidates: rows,
      winners,
      tie: Array.isArray(winners) && winners.length > 1,
    };
  }

  return { electionStatus, assertEditable, publish, syncVoters, cancel, results, chainState };
}

module.exports = { createElectionService, electionStatus, assertEditable, effectivePhase };
