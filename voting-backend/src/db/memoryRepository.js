// In-memory implementation of the repository, used by the automated tests.
// It behaves like mssqlRepository.js (same methods, same return shapes, same
// duplicate errors) so the API code can't tell them apart.
const { DuplicateError } = require("../errors");

function createMemoryRepository() {
  const tables = { users: [], elections: [], candidates: [], registrations: [], relayLog: [], emailCodes: [], eligible: [] };
  const nextId = { users: 1, elections: 1, candidates: 1, registrations: 1, relayLog: 1 };
  const insert = (table, row) => {
    const full = { id: nextId[table]++, createdAt: new Date(), ...row };
    tables[table].push(full);
    return { ...full };
  };
  const copy = (row) => (row ? { ...row } : null);
  const photos = new Map(); // candidateId -> { contentType, data, updatedAt }
  const withPhoto = (c) => (c ? { ...c, photoUpdatedAt: photos.get(c.id)?.updatedAt || null } : null);

  return {
    // ── Users ──
    async createUser({ fullName, email, memberId = null, passwordHash, role, emailVerified = false }) {
      if (tables.users.some((u) => u.email === email)) throw new DuplicateError("email");
      if (memberId && tables.users.some((u) => u.memberId === memberId)) throw new DuplicateError("memberId");
      return insert("users", { fullName, email, memberId, passwordHash, role, emailVerified: Boolean(emailVerified) });
    },
    async findUserByMemberId(memberId) {
      return copy(tables.users.find((u) => u.memberId === memberId));
    },
    async markEmailVerified(id) {
      tables.users.find((u) => u.id === id).emailVerified = true;
      tables.emailCodes = tables.emailCodes.filter((c) => c.userId !== id);
    },
    /** Deletes an account only if its email was never verified and it has no registrations. */
    async removeUnverifiedUser(id) {
      const u = tables.users.find((x) => x.id === id);
      if (!u || u.emailVerified || tables.registrations.some((r) => r.userId === id)) return false;
      tables.users = tables.users.filter((x) => x.id !== id);
      tables.emailCodes = tables.emailCodes.filter((c) => c.userId !== id);
      return true;
    },

    // ── Email codes ──
    /** Stores a new code for the user, replacing any earlier one (attempts start again at 0). */
    async saveEmailCode(userId, { codeHash, expiresAt }) {
      tables.emailCodes = tables.emailCodes.filter((c) => c.userId !== userId);
      tables.emailCodes.push({ userId, codeHash, expiresAt, attempts: 0, sentAt: new Date() });
    },
    async getEmailCode(userId) {
      return copy(tables.emailCodes.find((c) => c.userId === userId));
    },
    async countEmailCodeAttempt(userId) {
      const c = tables.emailCodes.find((x) => x.userId === userId);
      if (c) c.attempts++;
    },
    async findUserByEmail(email) {
      return copy(tables.users.find((u) => u.email === email));
    },
    async findUserById(id) {
      return copy(tables.users.find((u) => u.id === id));
    },

    // ── Elections ──
    async createElection({ title, description = null, startTime, endTime, createdBy }) {
      return insert("elections", {
        title, description, startTime, endTime, createdBy,
        chainElectionId: null, publishedAt: null, cancelledAt: null,
      });
    },
    async getElection(id) {
      return copy(tables.elections.find((e) => e.id === id));
    },
    async listElections() {
      return [...tables.elections].sort((a, b) => b.startTime - a.startTime || b.id - a.id).map(copy);
    },
    async updateElection(id, fields) {
      const e = tables.elections.find((x) => x.id === id);
      for (const k of ["title", "description", "startTime", "endTime"]) if (fields[k] !== undefined) e[k] = fields[k];
      return copy(e);
    },
    async deleteElection(id) {
      tables.elections = tables.elections.filter((e) => e.id !== id);
      for (const c of tables.candidates) if (c.electionId === id) photos.delete(c.id);
      tables.candidates = tables.candidates.filter((c) => c.electionId !== id);
      tables.registrations = tables.registrations.filter((r) => r.electionId !== id);
      tables.eligible = tables.eligible.filter((e) => e.electionId !== id);
    },
    async setElectionChainId(id, chainElectionId) {
      tables.elections.find((e) => e.id === id).chainElectionId = chainElectionId;
    },
    async markElectionPublished(id) {
      tables.elections.find((e) => e.id === id).publishedAt = new Date();
    },
    async markElectionCancelled(id) {
      tables.elections.find((e) => e.id === id).cancelledAt = new Date();
    },

    // ── Candidates ──
    async addCandidate(electionId, { name, party = null }) {
      return insert("candidates", { electionId, name, party, chainIndex: null });
    },
    async listCandidates(electionId) {
      return tables.candidates.filter((c) => c.electionId === electionId).sort((a, b) => a.id - b.id).map(withPhoto);
    },
    async getCandidate(id) {
      return withPhoto(tables.candidates.find((c) => c.id === id));
    },
    async deleteCandidate(id) {
      tables.candidates = tables.candidates.filter((c) => c.id !== id);
      photos.delete(id);
    },
    async setCandidatePhoto(id, { contentType, data }) {
      photos.set(id, { contentType, data: Buffer.from(data), updatedAt: new Date() });
    },
    async getCandidatePhoto(id) {
      const p = photos.get(id);
      return p ? { ...p } : null;
    },
    async deleteCandidatePhoto(id) {
      photos.delete(id);
    },
    async setCandidateChainIndex(id, chainIndex) {
      tables.candidates.find((c) => c.id === id).chainIndex = chainIndex;
    },

    // ── Registrations ──
    /** Create the user's registration, or replace its commitment (back to pending) if not yet on-chain. */
    async saveRegistration(electionId, userId, commitment) {
      const clash = tables.registrations.find(
        (r) => r.electionId === electionId && r.commitment === commitment && r.userId !== userId
      );
      if (clash) throw new DuplicateError("commitment");
      const existing = tables.registrations.find((r) => r.electionId === electionId && r.userId === userId);
      if (existing) {
        Object.assign(existing, { commitment, status: "pending", reviewedBy: null, reviewedAt: null });
        return copy(existing);
      }
      return insert("registrations", {
        electionId, userId, commitment, status: "pending", onChain: false, groupIndex: null, reviewedBy: null, reviewedAt: null,
      });
    },
    async getRegistration(electionId, userId) {
      return copy(tables.registrations.find((r) => r.electionId === electionId && r.userId === userId));
    },
    async getRegistrationById(id) {
      return copy(tables.registrations.find((r) => r.id === id));
    },
    async listRegistrations(electionId, { status } = {}) {
      return tables.registrations
        .filter((r) => r.electionId === electionId && (!status || r.status === status))
        .sort((a, b) => a.id - b.id)
        .map((r) => {
          const u = tables.users.find((x) => x.id === r.userId);
          return { ...r, user: { fullName: u.fullName, email: u.email, memberId: u.memberId } };
        });
    },
    /** Approve/reject registrations that are not on-chain yet. Returns how many changed. */
    async setRegistrationStatus(electionId, ids, status, reviewerId) {
      let n = 0;
      for (const r of tables.registrations) {
        if (r.electionId === electionId && ids.includes(r.id) && !r.onChain) {
          Object.assign(r, { status, reviewedBy: reviewerId, reviewedAt: new Date() });
          n++;
        }
      }
      return n;
    },
    async listApprovedOffChain(electionId) {
      return tables.registrations
        .filter((r) => r.electionId === electionId && r.status === "approved" && !r.onChain)
        .sort((a, b) => a.id - b.id)
        .map(copy);
    },
    async markRegistrationsOnChain(entries) {
      for (const { id, groupIndex } of entries) {
        Object.assign(tables.registrations.find((r) => r.id === id), { onChain: true, groupIndex });
      }
    },
    /** Commitments in the exact order they were added to the Semaphore group. */
    async listGroupMembers(electionId) {
      return tables.registrations
        .filter((r) => r.electionId === electionId && r.onChain)
        .sort((a, b) => a.groupIndex - b.groupIndex)
        .map((r) => r.commitment);
    },

    // ── Eligible voters ──
    /** Replaces the election's whole list. Entries are already normalised and unique. */
    async replaceEligibleVoters(electionId, entries) {
      tables.eligible = tables.eligible.filter((e) => e.electionId !== electionId);
      for (const { memberId, email = null, fullName = null } of entries) tables.eligible.push({ electionId, memberId, email, fullName });
      return entries.length;
    },
    async listEligibleVoters(electionId) {
      return tables.eligible
        .filter((e) => e.electionId === electionId)
        .sort((a, b) => (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0))
        .map(({ memberId, email, fullName }) => ({ memberId, email, fullName }));
    },
    async countEligibleVoters(electionId) {
      return tables.eligible.filter((e) => e.electionId === electionId).length;
    },
    async findEligibleVoter(electionId, memberId) {
      const e = tables.eligible.find((x) => x.electionId === electionId && x.memberId === memberId);
      return e ? { memberId: e.memberId, email: e.email, fullName: e.fullName } : null;
    },

    // ── Relay log ──
    async logRelay(entry) {
      insert("relayLog", {
        kind: entry.kind, chainElectionId: entry.chainElectionId ?? null, txHash: entry.txHash ?? null,
        status: entry.status, errorCode: entry.errorCode ?? null, gasUsed: entry.gasUsed ?? null, latencyMs: entry.latencyMs ?? null,
      });
    },
    async relayStats() {
      const byKind = {};
      for (const r of tables.relayLog) {
        const s = (byKind[r.kind] ||= { count: 0, success: 0, rejected: 0, failed: 0, gas: [], latency: [] });
        s.count++;
        s[r.status]++;
        if (r.status === "success") {
          s.gas.push(Number(r.gasUsed));
          s.latency.push(r.latencyMs);
        }
      }
      const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
      return Object.fromEntries(
        Object.entries(byKind).map(([kind, s]) => [
          kind,
          { count: s.count, success: s.success, rejected: s.rejected, failed: s.failed, avgGasUsed: avg(s.gas), avgLatencyMs: avg(s.latency) },
        ])
      );
    },

    async close() {},
  };
}

module.exports = { createMemoryRepository };
