// /api/elections/:id/registration(s) — voters sign up for an election, admins review them.
// /api/elections/:id/eligible-voters  — the officer's list of who may register.
const express = require("express");
const { asyncHandler, badRequest, conflict, forbidden, notFound, DuplicateError } = require("../errors");
const { parseEligibleList } = require("../services/eligibility");
const v = require("./validate");

function registrationRoutes({ repo, auth, clock, config, eligibility }) {
  const router = express.Router();
  const idLabel = config.memberIdLabel || "Member ID";

  /** Why a voter may not register, in words they can act on; null when they may. */
  function refusal(result) {
    if (result === "not_listed") {
      return `Your ${idLabel} isn't on the list of eligible voters for this election. If you think that's a mistake, contact the election officer.`;
    }
    if (result === "email_mismatch") {
      return `Your ${idLabel} is on the voter list with a different email address. Sign up with that email instead, or contact the election officer.`;
    }
    return null;
  }

  async function load(req) {
    const election = await repo.getElection(v.id(req.params.id, "election id"));
    if (!election) throw notFound("Election not found");
    return election;
  }

  const view = (r) => ({
    id: r.id, status: r.status, onChain: r.onChain, commitment: r.commitment, createdAt: r.createdAt, reviewedAt: r.reviewedAt,
  });

  /**
   * A voter submits the identity commitment their browser generated.
   * They can replace it (e.g. after losing the device) until it has been added on-chain.
   */
  router.post("/:id/registration", auth.requireAuth, asyncHandler(async (req, res) => {
    const election = await load(req);
    const commitment = v.commitment(req.body);
    if (election.cancelledAt) throw conflict("This election was cancelled", "ELECTION_CANCELLED");
    if ((await clock()) >= election.startTime) throw conflict("Registration has closed for this election", "REGISTRATION_CLOSED");
    if (config.requireEmailVerification && !req.user.emailVerified) {
      throw forbidden("Confirm your email address first. We sent a 6-digit code to your inbox.", "EMAIL_NOT_VERIFIED");
    }
    const problem = refusal(await eligibility.check(election.id, req.user));
    if (problem) throw forbidden(problem, "NOT_ELIGIBLE");

    const existing = await repo.getRegistration(election.id, req.user.id);
    if (existing?.onChain) {
      throw conflict("Your registration is already on the blockchain and can't be changed", "ALREADY_ON_CHAIN");
    }
    try {
      const reg = await repo.saveRegistration(election.id, req.user.id, commitment);
      res.status(existing ? 200 : 201).json({ registration: view(reg) });
    } catch (err) {
      if (err instanceof DuplicateError) throw conflict("That identity is already registered for this election", "DUPLICATE_COMMITMENT");
      throw err;
    }
  }));

  router.get("/:id/registration", auth.requireAuth, asyncHandler(async (req, res) => {
    const election = await load(req);
    const reg = await repo.getRegistration(election.id, req.user.id);
    // So the page can say "you're not on the voter list" before the voter tries to register.
    const eligible = await eligibility.check(election.id, req.user);
    res.json({ registration: reg ? view(reg) : null, eligible, eligibleReason: refusal(eligible) });
  }));

  // ── Admin ──

  router.get("/:id/registrations", auth.requireAdmin, asyncHandler(async (req, res) => {
    const election = await load(req);
    const status = req.query.status;
    if (status && !["pending", "approved", "rejected"].includes(status)) throw badRequest("Unknown status filter", "VALIDATION");
    const regs = await repo.listRegistrations(election.id, { status });
    // eligible: null when the election has no list, otherwise "eligible", "not_listed" or "email_mismatch"
    const check = await eligibility.checker(election.id);
    res.json({ registrations: regs.map((r) => ({ ...view(r), user: r.user, eligible: check(r.user) })) });
  }));

  /** Body: { ids: [1, 2, 3], status: "approved" | "rejected" } */
  router.post("/:id/registrations/review", auth.requireAdmin, asyncHandler(async (req, res) => {
    const election = await load(req);
    if (election.cancelledAt) throw conflict("This election was cancelled", "ELECTION_CANCELLED");
    const { ids, status } = req.body || {};
    if (!["approved", "rejected"].includes(status)) throw badRequest('"status" must be "approved" or "rejected"', "VALIDATION");
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000) throw badRequest('"ids" must be a list of 1 to 1000 registration ids', "VALIDATION");
    const regIds = ids.map((x) => v.id(x, "registration id"));
    if (status === "approved") {
      // People who aren't on the eligible list can be rejected, but never approved.
      const check = await eligibility.checker(election.id);
      const chosen = (await repo.listRegistrations(election.id)).filter((r) => regIds.includes(r.id));
      const blocked = chosen.filter((r) => refusal(check(r.user)));
      if (blocked.length > 0) {
        throw conflict(
          blocked.length === 1
            ? `${blocked[0].user.fullName} isn't on the eligible voter list, so they can't be approved.`
            : `${blocked.length} of the selected voters aren't on the eligible voter list, so they can't be approved.`,
          "NOT_ELIGIBLE"
        );
      }
    }
    const updated = await repo.setRegistrationStatus(election.id, regIds, status, req.user.id);
    res.json({ updated });
  }));

  // ── Eligible voter list (admin) ──

  async function summary(electionId, { sample = 5 } = {}) {
    const list = await repo.listEligibleVoters(electionId);
    return { count: list.length, withEmail: list.filter((e) => e.email).length, sample: list.slice(0, sample) };
  }

  /** The list can only change while registration is open. */
  async function loadEditable(req) {
    const election = await load(req);
    if (election.cancelledAt) throw conflict("This election was cancelled", "ELECTION_CANCELLED");
    if ((await clock()) >= election.startTime) throw conflict("Voting has started, so the voter list can't change any more", "REGISTRATION_CLOSED");
    return election;
  }

  router.get("/:id/eligible-voters", auth.requireAdmin, asyncHandler(async (req, res) => {
    const election = await load(req);
    res.json(await summary(election.id));
  }));

  /** Body: { voters: [{ memberId, email?, fullName? }, ...] }. Replaces the whole list. */
  router.put("/:id/eligible-voters", auth.requireAdmin, asyncHandler(async (req, res) => {
    const election = await loadEditable(req);
    const voters = parseEligibleList(req.body?.voters);
    await repo.replaceEligibleVoters(election.id, voters);
    res.json(await summary(election.id));
  }));

  /** Stop using a list: the officer checks each registration by hand again. */
  router.delete("/:id/eligible-voters", auth.requireAdmin, asyncHandler(async (req, res) => {
    const election = await loadEditable(req);
    await repo.replaceEligibleVoters(election.id, []);
    res.json(await summary(election.id));
  }));

  return router;
}

module.exports = { registrationRoutes };
