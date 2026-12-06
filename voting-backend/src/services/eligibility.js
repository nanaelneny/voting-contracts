// Who may vote in an election.
//
// The election officer can upload a list of eligible voters (for example the registry's
// list of current students). When an election has a list, only people on it can register,
// and only they can be approved and put on the blockchain. Each entry has a member ID
// and, optionally, an email: when the email is there, the voter's account must use it,
// so nobody can register with another person's ID.
//
// When an election has no list, the officer checks each registration by hand, as before.
const { badRequest } = require("../errors");

const MAX_LIST_SIZE = 100_000;

/** "  2084 1234 " and "20841234" are the same ID; "ab123" and "AB123" too. */
const normaliseMemberId = (s) => String(s ?? "").replace(/\s+/g, "").toUpperCase();

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Checks an uploaded list and returns it cleaned up.
 * @param voters [{ memberId, email?, fullName? }]
 */
function parseEligibleList(voters) {
  if (!Array.isArray(voters)) throw badRequest('"voters" must be a list', "VALIDATION");
  if (voters.length === 0) throw badRequest("The list is empty. To stop using a list, remove it instead.", "VALIDATION");
  if (voters.length > MAX_LIST_SIZE) throw badRequest(`A list can have at most ${MAX_LIST_SIZE.toLocaleString("en")} voters`, "VALIDATION");

  const seen = new Map();
  return voters.map((v, i) => {
    const row = i + 1;
    const memberId = normaliseMemberId(v?.memberId);
    if (!memberId) throw badRequest(`Voter ${row} has no ID`, "VALIDATION");
    if (memberId.length > 50) throw badRequest(`Voter ${row}: the ID is longer than 50 characters`, "VALIDATION");
    if (seen.has(memberId)) throw badRequest(`The ID ${memberId} appears twice (voters ${seen.get(memberId)} and ${row})`, "DUPLICATE_ID");
    seen.set(memberId, row);

    const email = v?.email ? String(v.email).trim().toLowerCase() : null;
    if (email && (email.length > 255 || !EMAIL.test(email))) throw badRequest(`Voter ${row}: "${email}" isn't a valid email address`, "VALIDATION");
    const fullName = v?.fullName ? String(v.fullName).trim().slice(0, 150) || null : null;
    return { memberId, email, fullName };
  });
}

/**
 * Whether a user is on an election's list:
 *   null              the election has no list (the officer checks by hand)
 *   "eligible"        on the list (and the email matches, if the list has one)
 *   "not_listed"      their ID isn't on the list
 *   "email_mismatch"  their ID is on the list, but with a different email address
 */
function checkAgainst(entry, user) {
  if (!entry) return "not_listed";
  if (entry.email && entry.email !== String(user.email).toLowerCase()) return "email_mismatch";
  return "eligible";
}

function createEligibility({ repo }) {
  /** One user, one election. */
  async function check(electionId, user) {
    if ((await repo.countEligibleVoters(electionId)) === 0) return null;
    return checkAgainst(await repo.findEligibleVoter(electionId, normaliseMemberId(user.memberId)), user);
  }

  /** Loads the list once, for checking many users (e.g. every registration). */
  async function checker(electionId) {
    const list = await repo.listEligibleVoters(electionId);
    if (list.length === 0) return () => null;
    const byId = new Map(list.map((e) => [e.memberId, e]));
    return (user) => checkAgainst(byId.get(normaliseMemberId(user.memberId)), user);
  }

  return { check, checker };
}

module.exports = { createEligibility, parseEligibleList, normaliseMemberId, MAX_LIST_SIZE };
