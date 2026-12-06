// End-to-end tests: the real API + relayer against a local blockchain running the
// real VotingV2 and Semaphore contracts. The database is the in-memory repository
// (repository.test.js checks it behaves like SQL Server).
const { expect } = require("chai");
const request = require("supertest");
const bcrypt = require("../../voting-backend/node_modules/bcryptjs");
const { ethers, artifacts } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { Identity, Group } = require("@semaphore-protocol/core");
const { deploySemaphore, proveVote } = require("../helpers/semaphore");

const { createApp } = require("../../voting-backend/src/app");
const { createMemoryRepository } = require("../../voting-backend/src/db/memoryRepository");
const { createVotingClient } = require("../../voting-backend/src/chain/votingClient");
const { createProvider } = require("../../voting-backend/src/chain/provider");
const { Wallet } = require("../../voting-backend/node_modules/ethers");
const { JsonRpcServer } = require("hardhat/internal/hardhat-network/jsonrpc/server");
const hre = require("hardhat");

// Hardhat's default account #0, which deploys the contracts in these tests.
const HARDHAT_KEY_0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const HOUR = 3600;
const CONFIG = {
  jwtSecret: "test-secret",
  jwtExpiresIn: "1h",
  corsOrigin: "*",
  minPublishLeadSeconds: 120,
  voterBatchSize: 2, // small, so the tests exercise batching
  relayRateLimitPerMinute: 1000,
  minVoters: 0, // most tests publish small elections; one test checks the minimum
  allowedEmailDomains: ["st.knust.edu.gh"],
  organisationName: "KNUST SRC",
  memberIdLabel: "Student ID",
};

/**
 * Fresh contracts, database and app.
 * With { rpcUrl }, the backend reaches the chain over HTTP JSON-RPC exactly like in
 * production, using ONE key for both admin and relayer (the hardest case for nonces).
 */
async function setup({ rpcUrl, config = {} } = {}) {
  let [adminSigner, relayerSigner] = await ethers.getSigners();
  const semaphore = await deploySemaphore();
  const voting = await ethers.deployContract("VotingV2", [adminSigner.address, await semaphore.getAddress()]);
  const { abi } = await artifacts.readArtifact("VotingV2");
  if (rpcUrl) {
    const provider = createProvider(rpcUrl);
    adminSigner = relayerSigner = new Wallet(HARDHAT_KEY_0, provider);
  }

  const chain = createVotingClient({ address: await voting.getAddress(), abi, adminSigner, relayerSigner, voterBatchSize: CONFIG.voterBatchSize });
  const repo = createMemoryRepository();
  // Use blockchain time as "now", so moving the chain clock in tests moves the API's clock too.
  const clock = async () => new Date((await ethers.provider.getBlock("latest")).timestamp * 1000);
  // Emails are kept here instead of being sent, so tests can read the codes.
  const mailbox = [];
  const mailer = { kind: "test", send: async (m) => mailbox.push(m) };
  // Shared CONFIG unless a test asks for different settings (some tests change CONFIG while running).
  const settings = Object.keys(config).length > 0 ? { ...CONFIG, ...config } : CONFIG;
  const app = createApp({ repo, chain, config: settings, clock, mailer });

  await repo.createUser({ fullName: "Election Officer", email: "admin@knust.edu.gh", passwordHash: await bcrypt.hash("admin-password", 4), role: "admin" });
  const adminToken = (await request(app).post("/api/auth/login").send({ email: "admin@knust.edu.gh", password: "admin-password" })).body.token;

  return { app, repo, chain, voting, semaphore, relayerSigner, adminToken, clock, mailbox };
}

async function registerVoter(app, n) {
  const res = await request(app).post("/api/auth/register").send({
    fullName: `Student ${n}`, email: `student${n}@st.knust.edu.gh`, memberId: `2026${n}`, password: "password123",
  });
  expect(res.status).to.equal(201);
  return res.body.token;
}

const as = (token) => ({ Authorization: `Bearer ${token}` });

async function createElection(ctx, { startIn = HOUR, length = 2 * HOUR, candidates = ["Isaac", "Gloria", "Rachael"] } = {}) {
  const now = (await ctx.clock()).getTime();
  const res = await request(ctx.app).post("/api/elections").set(as(ctx.adminToken)).send({
    title: "SRC Elections 2026", description: "Student Representative Council",
    startTime: new Date(now + startIn * 1000).toISOString(), endTime: new Date(now + (startIn + length) * 1000).toISOString(),
  });
  expect(res.status).to.equal(201);
  const id = res.body.election.id;
  const ids = [];
  for (const name of candidates) {
    ids.push((await request(ctx.app).post(`/api/elections/${id}/candidates`).set(as(ctx.adminToken)).send({ name, party: `${name} Party` })).body.candidate.id);
  }
  return { id, candidateIds: ids, start: Math.floor(now / 1000) + startIn, end: Math.floor(now / 1000) + startIn + length };
}

/** What a voter's browser does: fetch the group, check it against the chain root, and build a proof. */
async function buildBallot(app, electionId, identity, candidateIndex) {
  const { body } = await request(app).get(`/api/elections/${electionId}/group`);
  const group = new Group(body.members.map(BigInt));
  expect(group.root.toString()).to.equal(body.root); // the member list matches what's on-chain
  return proveVote(identity, group, candidateIndex, body.scope);
}

describe("Backend API", function () {
  this.timeout(300_000);

  describe("Accounts", function () {
    let ctx;
    before(async () => (ctx = await setup()));

    it("public sign-up always creates a voter, and /me returns the account", async () => {
      const res = await request(ctx.app).post("/api/auth/register").send({
        fullName: "Ama Mensah", email: "AMA@st.knust.edu.gh", memberId: "20260001", password: "password123", role: "admin",
      });
      expect(res.status).to.equal(201);
      expect(res.body.user).to.include({ email: "ama@st.knust.edu.gh", role: "voter" });
      expect(res.body.user).to.not.have.property("passwordHash");

      const me = await request(ctx.app).get("/api/auth/me").set(as(res.body.token));
      expect(me.body.user.fullName).to.equal("Ama Mensah");
    });

    it("rejects duplicate emails, short passwords and bad emails", async () => {
      const base = { fullName: "Kofi", email: "kofi@st.knust.edu.gh", memberId: "20260002", password: "password123" };
      expect((await request(ctx.app).post("/api/auth/register").send(base)).status).to.equal(201);
      const dup = await request(ctx.app).post("/api/auth/register").send(base);
      expect(dup.status).to.equal(409);
      expect((await request(ctx.app).post("/api/auth/register").send({ ...base, email: "x@st.knust.edu.gh", password: "short" })).status).to.equal(400);
      expect((await request(ctx.app).post("/api/auth/register").send({ ...base, email: "not-an-email" })).status).to.equal(400);
    });

    it("one person, one account: member ID required and unique, organisation email only", async () => {
      const base = { fullName: "Yaw", email: "yaw@st.knust.edu.gh", password: "password123" };
      const noId = await request(ctx.app).post("/api/auth/register").send(base);
      expect(noId.status).to.equal(400);

      const sameId = await request(ctx.app).post("/api/auth/register").send({ ...base, email: "yaw2@st.knust.edu.gh", memberId: "20260002" });
      expect(sameId.status).to.equal(409); // Kofi's ID, from the test above
      expect(sameId.body.error).to.match(/^That Student ID is already registered/); // uses the configured label

      const gmail = await request(ctx.app).post("/api/auth/register").send({ ...base, email: "yaw@gmail.com", memberId: "20260003" });
      expect(gmail.body.code).to.equal("EMAIL_DOMAIN");

      const settings = await request(ctx.app).get("/api/settings");
      expect(settings.body).to.deep.equal({
        organisationName: "KNUST SRC", memberIdLabel: "Student ID", allowedEmailDomains: ["st.knust.edu.gh"], emailVerification: false,
      });
    });

    it("login checks the password and doesn't reveal whether an email exists", async () => {
      await registerVoter(ctx.app, 1);
      const ok = await request(ctx.app).post("/api/auth/login").send({ email: "student1@st.knust.edu.gh", password: "password123" });
      expect(ok.status).to.equal(200);
      expect(ok.body.token).to.be.a("string");

      const wrong = await request(ctx.app).post("/api/auth/login").send({ email: "student1@st.knust.edu.gh", password: "nope-nope" });
      const missing = await request(ctx.app).post("/api/auth/login").send({ email: "ghost@st.knust.edu.gh", password: "nope-nope" });
      expect(wrong.status).to.equal(401);
      expect(missing.body.error).to.equal(wrong.body.error);
    });

    it("protects admin routes", async () => {
      const voter = await registerVoter(ctx.app, 2);
      const body = { title: "X", startTime: "2030-01-01T00:00:00Z", endTime: "2030-01-02T00:00:00Z" };
      expect((await request(ctx.app).post("/api/elections").send(body)).status).to.equal(401);
      expect((await request(ctx.app).post("/api/elections").set(as(voter)).send(body)).status).to.equal(403);
      expect((await request(ctx.app).post("/api/elections").set(as("garbage")).send(body)).status).to.equal(401);
      expect((await request(ctx.app).get("/api/admin/relay-stats").set(as(voter))).status).to.equal(403);
    });
  });

  describe("Security", function () {
    let ctx;
    before(async () => (ctx = await setup()));

    it("signing up with role: admin still makes a voter", async () => {
      const res = await request(ctx.app).post("/api/auth/register").send({
        fullName: "Sneaky", email: "sneaky@st.knust.edu.gh", memberId: "20269999", password: "password123", role: "admin",
      });
      expect(res.status).to.equal(201);
      expect(res.body.user.role).to.equal("voter");
    });

    it("refuses forged login tokens (unsigned, or signed with the wrong secret)", async () => {
      const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const unsigned = `${part({ alg: "none", typ: "JWT" })}.${part({ sub: "1", role: "admin" })}.`;
      const jwt = require("../../voting-backend/node_modules/jsonwebtoken");
      const wrongSecret = jwt.sign({ sub: "1", role: "admin" }, "guessed-secret");
      for (const token of [unsigned, wrongSecret]) {
        expect((await request(ctx.app).get("/api/auth/me").set(as(token))).status).to.equal(401);
      }
    });

    it("sends browser safety headers", async () => {
      const res = await request(ctx.app).get("/api/health");
      expect(res.headers["content-security-policy"]).to.include("default-src 'none'");
      expect(res.headers["content-security-policy"]).to.include("frame-ancestors 'none'");
      expect(res.headers["x-content-type-options"]).to.equal("nosniff");
      expect(res.headers["x-frame-options"]).to.equal("SAMEORIGIN");
      expect(res.headers["x-powered-by"]).to.equal(undefined);
    });

    it("stops password guessing after 5 wrong passwords, even with the right one", async () => {
      const login = (password) => request(ctx.app).post("/api/auth/login").send({ email: "admin@knust.edu.gh", password });
      for (let i = 0; i < 5; i++) expect((await login("wrong-guess")).status).to.equal(401);
      const blocked = await login("admin-password");
      expect(blocked.status).to.equal(429);
      expect(blocked.body.code).to.equal("RATE_LIMITED");
      // Other accounts on the same network can still log in.
      await registerVoter(ctx.app, 7);
      expect((await request(ctx.app).post("/api/auth/login").send({ email: "student7@st.knust.edu.gh", password: "password123" })).status).to.equal(200);
    });

    it("refuses to start with a short login-token secret", () => {
      const { loadConfig } = require("../../voting-backend/src/config");
      const saved = { ...process.env };
      Object.assign(process.env, {
        JWT_SECRET: "secret", DB_SERVER: "x", DB_NAME: "x", DB_USER: "x", DB_PASSWORD: "x", RPC_URL: "x", ADMIN_PRIVATE_KEY: "0x1",
      });
      try {
        expect(() => loadConfig()).to.throw(/JWT_SECRET is too short/);
        process.env.JWT_SECRET = "a".repeat(64);
        expect(loadConfig().jwtSecret).to.have.length(64);
      } finally {
        process.env = saved;
      }
    });
  });

  describe("Election drafts", function () {
    let ctx;
    before(async () => (ctx = await setup()));

    it("admin creates, edits and lists a draft with candidates", async () => {
      const { id, candidateIds } = await createElection(ctx);
      const edit = await request(ctx.app).put(`/api/elections/${id}`).set(as(ctx.adminToken)).send({ title: "SRC Elections 2026/27" });
      expect(edit.body.election).to.include({ title: "SRC Elections 2026/27", status: "draft" });

      await request(ctx.app).delete(`/api/elections/${id}/candidates/${candidateIds[2]}`).set(as(ctx.adminToken)).expect(204);
      const detail = await request(ctx.app).get(`/api/elections/${id}`);
      expect(detail.body.candidates.map((c) => c.name)).to.deep.equal(["Isaac", "Gloria"]);

      const list = await request(ctx.app).get("/api/elections");
      expect(list.body.elections[0]).to.include({ id, status: "draft", chainElectionId: null });
    });

    it("validates election times", async () => {
      const res = await request(ctx.app).post("/api/elections").set(as(ctx.adminToken))
        .send({ title: "Bad", startTime: "2030-01-02T00:00:00Z", endTime: "2030-01-01T00:00:00Z" });
      expect(res.status).to.equal(400);
      expect((await request(ctx.app).post("/api/elections").set(as(ctx.adminToken)).send({ title: "Bad", startTime: "soon", endTime: "later" })).status).to.equal(400);
    });

    it("won't publish without candidates or with a start time too close", async () => {
      const empty = await createElection(ctx, { candidates: [] });
      const r1 = await request(ctx.app).post(`/api/elections/${empty.id}/publish`).set(as(ctx.adminToken));
      expect(r1.status).to.equal(400);
      expect(r1.body.code).to.equal("NO_CANDIDATES");

      const soon = await createElection(ctx, { startIn: 30 });
      const r2 = await request(ctx.app).post(`/api/elections/${soon.id}/publish`).set(as(ctx.adminToken));
      expect(r2.body.code).to.equal("START_TOO_SOON");
    });

    it("won't publish with too few voters to keep ballots secret", async () => {
      const e = await createElection(ctx);
      CONFIG.minVoters = 3;
      try {
        const res = await request(ctx.app).post(`/api/elections/${e.id}/publish`).set(as(ctx.adminToken));
        expect(res.status).to.equal(400);
        expect(res.body.code).to.equal("TOO_FEW_VOTERS");
      } finally {
        CONFIG.minVoters = 0;
      }
    });

    it("deletes a draft", async () => {
      const { id } = await createElection(ctx);
      await request(ctx.app).delete(`/api/elections/${id}`).set(as(ctx.adminToken)).expect(204);
      expect((await request(ctx.app).get(`/api/elections/${id}`)).status).to.equal(404);
    });
  });

  describe("A complete anonymous election", function () {
    let ctx, election;
    const voters = []; // { token, identity }
    let regIds;

    before(async () => {
      ctx = await setup();
      election = await createElection(ctx);
      for (let n = 1; n <= 5; n++) voters.push({ token: await registerVoter(ctx.app, n), identity: new Identity() });
    });

    it("voters register for the election with commitments generated in their browsers", async () => {
      for (const v of voters.slice(0, 4)) {
        const res = await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(v.token))
          .send({ commitment: v.identity.commitment.toString() });
        expect(res.status).to.equal(201);
        expect(res.body.registration).to.include({ status: "pending", onChain: false });
      }
      // Someone else's commitment can't be reused
      const dup = await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(voters[4].token))
        .send({ commitment: voters[0].identity.commitment.toString() });
      expect(dup.status).to.equal(409);
      // Must be logged in, and the commitment must be a valid number
      expect((await request(ctx.app).post(`/api/elections/${election.id}/registration`).send({ commitment: "1" })).status).to.equal(401);
      expect((await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(voters[4].token)).send({ commitment: "0x12" })).status).to.equal(400);
    });

    it("admin reviews registrations: approves three, rejects one", async () => {
      const list = await request(ctx.app).get(`/api/elections/${election.id}/registrations?status=pending`).set(as(ctx.adminToken));
      expect(list.body.registrations).to.have.length(4);
      expect(list.body.registrations[0].user).to.include({ fullName: "Student 1" });
      regIds = list.body.registrations.map((r) => r.id);

      const ok = await request(ctx.app).post(`/api/elections/${election.id}/registrations/review`).set(as(ctx.adminToken))
        .send({ ids: regIds.slice(0, 3), status: "approved" });
      expect(ok.body.updated).to.equal(3);
      await request(ctx.app).post(`/api/elections/${election.id}/registrations/review`).set(as(ctx.adminToken))
        .send({ ids: [regIds[3]], status: "rejected" }).expect(200);

      const mine = await request(ctx.app).get(`/api/elections/${election.id}/registration`).set(as(voters[3].token));
      expect(mine.body.registration.status).to.equal("rejected");
    });

    it("publishing creates the election on-chain with its candidates and approved voters", async () => {
      const res = await request(ctx.app).post(`/api/elections/${election.id}/publish`).set(as(ctx.adminToken));
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ candidates: 3, votersAdded: 3 });

      const onChain = await ctx.voting.getElection(res.body.chainElectionId);
      expect(onChain.voterCount).to.equal(3);
      expect(onChain.candidateCount).to.equal(3);
      expect(onChain.offchainId).to.equal(election.id);

      const detail = await request(ctx.app).get(`/api/elections/${election.id}`);
      expect(detail.body.election.status).to.equal("upcoming");
      expect(detail.body.candidates.map((c) => c.chainIndex)).to.deep.equal([0, 1, 2]);

      const reg = await request(ctx.app).get(`/api/elections/${election.id}/registration`).set(as(voters[0].token));
      expect(reg.body.registration.onChain).to.equal(true);
    });

    it("a published election can't be edited, and publishing twice is refused", async () => {
      const edit = await request(ctx.app).put(`/api/elections/${election.id}`).set(as(ctx.adminToken)).send({ title: "Changed" });
      expect(edit.status).to.equal(409);
      expect((await request(ctx.app).post(`/api/elections/${election.id}/candidates`).set(as(ctx.adminToken)).send({ name: "Late" })).status).to.equal(409);
      expect((await request(ctx.app).post(`/api/elections/${election.id}/publish`).set(as(ctx.adminToken))).body.code).to.equal("ALREADY_PUBLISHED");
    });

    it("late registrations can still be added before voting opens", async () => {
      const v = voters[4];
      await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(v.token)).send({ commitment: v.identity.commitment.toString() }).expect(201);
      const { body } = await request(ctx.app).get(`/api/elections/${election.id}/registrations?status=pending`).set(as(ctx.adminToken));
      await request(ctx.app).post(`/api/elections/${election.id}/registrations/review`).set(as(ctx.adminToken)).send({ ids: [body.registrations[0].id], status: "approved" });

      const sync = await request(ctx.app).post(`/api/elections/${election.id}/sync-voters`).set(as(ctx.adminToken));
      expect(sync.body).to.deep.equal({ added: 1, voterCount: 4 });
      const again = await request(ctx.app).post(`/api/elections/${election.id}/sync-voters`).set(as(ctx.adminToken));
      expect(again.body).to.deep.equal({ added: 0, voterCount: 4 });
    });

    it("an on-chain registration can't be swapped for another identity", async () => {
      const res = await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(voters[0].token))
        .send({ commitment: new Identity().commitment.toString() });
      expect(res.body.code).to.equal("ALREADY_ON_CHAIN");
    });

    it("the group endpoint lists members in on-chain order, matching the on-chain root", async () => {
      const { body } = await request(ctx.app).get(`/api/elections/${election.id}/group`);
      const expected = [0, 1, 2, 4].map((i) => voters[i].identity.commitment.toString());
      expect(body.members).to.deep.equal(expected);
      expect(new Group(body.members.map(BigInt)).root.toString()).to.equal(body.root);
      expect(body.phase).to.equal("setup");
    });

    it("votes are refused before voting opens", async () => {
      const proof = await buildBallot(ctx.app, election.id, voters[0].identity, 0);
      const res = await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("VOTING_NOT_OPEN");
    });

    it("once voting opens, registration and voter changes are closed", async () => {
      await time.increaseTo(election.start);
      const reg = await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(voters[3].token))
        .send({ commitment: voters[3].identity.commitment.toString() });
      expect(reg.body.code).to.equal("REGISTRATION_CLOSED");
      expect((await request(ctx.app).post(`/api/elections/${election.id}/sync-voters`).set(as(ctx.adminToken))).body.code).to.equal("VOTING_STARTED");
      expect((await request(ctx.app).post(`/api/elections/${election.id}/cancel`).set(as(ctx.adminToken))).body.code).to.equal("VOTING_STARTED");
    });

    it("registered voters vote anonymously through the relayer, with no login", async () => {
      const choices = [1, 1, 0, 2]; // voters 0, 1, 2, 4
      for (const [k, i] of [0, 1, 2, 4].entries()) {
        const proof = await buildBallot(ctx.app, election.id, voters[i].identity, choices[k]);
        const res = await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof }); // no Authorization header
        expect(res.status).to.equal(201);
        expect(res.body.txHash).to.match(/^0x[0-9a-f]{64}$/);

        const tx = await ethers.provider.getTransaction(res.body.txHash);
        expect(tx.from).to.equal(ctx.relayerSigner.address); // the relayer paid, not the voter
      }

      const results = await request(ctx.app).get(`/api/elections/${election.id}/results`);
      expect(results.body).to.include({ phase: "voting", totalVotes: 4, voterCount: 4, turnout: 100 });
      expect(results.body.candidates.map((c) => [c.name, c.party, c.votes])).to.deep.equal([
        ["Isaac", "Isaac Party", 1], ["Gloria", "Gloria Party", 2], ["Rachael", "Rachael Party", 1],
      ]);
    });

    it("rejects a second vote from the same voter", async () => {
      const proof = await buildBallot(ctx.app, election.id, voters[0].identity, 2);
      const res = await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("ALREADY_VOTED");
    });

    it("rejects the voter whose registration was rejected", async () => {
      const { body } = await request(ctx.app).get(`/api/elections/${election.id}/group`);
      const fakeGroup = new Group([...body.members.map(BigInt), voters[3].identity.commitment]);
      const proof = await proveVote(voters[3].identity, fakeGroup, 0, body.scope);
      const res = await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof });
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("NOT_REGISTERED");
    });

    it("rejects tampered and malformed proofs", async () => {
      // Voter 1 already voted, but tampering is caught before that's even checked.
      const proof = await buildBallot(ctx.app, election.id, voters[1].identity, 0);
      const tampered = await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof: { ...proof, message: "2", nullifier: "12345" } });
      expect(tampered.body.code).to.equal("INVALID_PROOF");

      expect((await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({})).body.code).to.equal("BAD_PROOF");
      expect((await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof: { ...proof, points: [1, 2] } })).body.code).to.equal("BAD_PROOF");
      expect((await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof: { ...proof, scope: "-1" } })).body.code).to.equal("BAD_PROOF");
    });

    it("rejected votes cost the relayer no gas", async () => {
      const before = await ethers.provider.getBalance(ctx.relayerSigner.address);
      const proof = await buildBallot(ctx.app, election.id, voters[0].identity, 1);
      await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof }).expect(409);
      await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof: { ...proof, message: "0", nullifier: "777" } }).expect(400);
      expect(await ethers.provider.getBalance(ctx.relayerSigner.address)).to.equal(before);
    });

    it("finalizing is refused until voting closes, then any logged-in user can record the winner", async () => {
      const early = await request(ctx.app).post(`/api/elections/${election.id}/finalize`).set(as(ctx.adminToken));
      expect(early.body.code).to.equal("CANNOT_FINALIZE");

      await time.increaseTo(election.end);
      const late = await request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof: await buildBallot(ctx.app, election.id, voters[2].identity, 0) });
      expect(late.body.code).to.equal("VOTING_NOT_OPEN");

      expect((await request(ctx.app).post(`/api/elections/${election.id}/finalize`)).status).to.equal(401);
      const res = await request(ctx.app).post(`/api/elections/${election.id}/finalize`).set(as(voters[0].token));
      expect(res.status).to.equal(200);
      expect(res.body.results).to.include({ phase: "finalized", tie: false });
      expect(res.body.results.winners).to.deep.equal([election.candidateIds[1]]); // Gloria, by database id

      const again = await request(ctx.app).post(`/api/elections/${election.id}/finalize`).set(as(ctx.adminToken));
      expect(again.body.code).to.equal("CANNOT_FINALIZE");
      expect((await request(ctx.app).get("/api/elections")).body.elections[0].status).to.equal("closed");
    });

    it("relay statistics are recorded for evaluation, with nothing about voters", async () => {
      const { body } = await request(ctx.app).get("/api/admin/relay-stats").set(as(ctx.adminToken));
      expect(body.stats.vote.success).to.equal(4);
      expect(body.stats.vote.rejected).to.be.greaterThan(0);
      expect(body.stats.vote.avgGasUsed).to.be.within(300_000, 450_000);
      expect(body.stats.finalize.success).to.equal(1);
    });
  });

  describe("Candidate photos", function () {
    let ctx, election;
    // Smallest valid PNG (1×1 pixel)
    const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
    const dataUrl = (type, buf) => `data:${type};base64,${buf.toString("base64")}`;
    before(async () => {
      ctx = await setup();
      election = await createElection(ctx);
    });

    it("the admin uploads a photo; anyone can see it", async () => {
      const [cid] = election.candidateIds;
      const up = await request(ctx.app).put(`/api/elections/${election.id}/candidates/${cid}/photo`).set(as(ctx.adminToken))
        .send({ image: dataUrl("image/png", PNG) });
      expect(up.status).to.equal(200);
      expect(up.body.photoUrl).to.match(new RegExp(`^/api/candidates/${cid}/photo\\?v=\\d+$`));

      const { body } = await request(ctx.app).get(`/api/elections/${election.id}`);
      expect(body.candidates[0].photoUrl).to.equal(up.body.photoUrl);
      expect(body.candidates[1].photoUrl).to.equal(null);

      const img = await request(ctx.app).get(up.body.photoUrl);
      expect(img.status).to.equal(200);
      expect(img.headers["content-type"]).to.equal("image/png");
      expect(Buffer.compare(img.body, PNG)).to.equal(0);

      const results = await request(ctx.app).get(`/api/elections/${election.id}/results`);
      expect(results.body.candidates[0].photoUrl).to.equal(up.body.photoUrl);
    });

    it("refuses files that aren't images, oversized photos and non-admins", async () => {
      const [, cid] = election.candidateIds;
      const url = `/api/elections/${election.id}/candidates/${cid}/photo`;
      const fake = await request(ctx.app).put(url).set(as(ctx.adminToken)).send({ image: dataUrl("image/png", Buffer.from("<script>alert(1)</script>")) });
      expect(fake.body.code).to.equal("BAD_PHOTO");
      const big = Buffer.concat([PNG, Buffer.alloc(600 * 1024)]);
      expect((await request(ctx.app).put(url).set(as(ctx.adminToken)).send({ image: dataUrl("image/png", big) })).status).to.be.oneOf([400, 413]);
      const voter = await registerVoter(ctx.app, 1);
      expect((await request(ctx.app).put(url).set(as(voter)).send({ image: dataUrl("image/png", PNG) })).status).to.equal(403);
    });

    it("photos can be removed, and are locked once voting opens", async () => {
      const [cid, cid2] = election.candidateIds;
      await request(ctx.app).delete(`/api/elections/${election.id}/candidates/${cid}/photo`).set(as(ctx.adminToken)).expect(204);
      expect((await request(ctx.app).get(`/api/elections/${election.id}`)).body.candidates[0].photoUrl).to.equal(null);

      await request(ctx.app).post(`/api/elections/${election.id}/publish`).set(as(ctx.adminToken)).expect(200);
      // Still allowed after publishing, before voting opens
      await request(ctx.app).put(`/api/elections/${election.id}/candidates/${cid2}/photo`).set(as(ctx.adminToken))
        .send({ image: dataUrl("image/png", PNG) }).expect(200);

      await time.increaseTo(election.start);
      const locked = await request(ctx.app).put(`/api/elections/${election.id}/candidates/${cid}/photo`).set(as(ctx.adminToken))
        .send({ image: dataUrl("image/png", PNG) });
      expect(locked.body.code).to.equal("PHOTO_LOCKED");
    });
  });

  describe("Email verification", function () {
    let ctx, election;
    const signUp = (n, extra = {}) =>
      request(ctx.app).post("/api/auth/register").send({
        fullName: `Voter ${n}`, email: `voter${n}@st.knust.edu.gh`, memberId: `3000${n}`, password: "password123", ...extra,
      });
    const codeIn = (mail) => mail.text.match(/\b(\d{6})\b/)[1];
    const register = (token) =>
      request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(token)).send({ commitment: new Identity().commitment.toString() });

    before(async () => {
      ctx = await setup({ config: { requireEmailVerification: true } });
      election = await createElection(ctx);
    });

    it("sign-up emails a 6-digit code, and the website is told verification is on", async () => {
      const res = await signUp(1);
      expect(res.status).to.equal(201);
      expect(res.body.user.emailVerified).to.equal(false);
      expect(res.body.emailSent).to.equal(true);
      const mail = ctx.mailbox.at(-1);
      expect(mail.to).to.equal("voter1@st.knust.edu.gh");
      expect(codeIn(mail)).to.match(/^\d{6}$/);
      expect((await request(ctx.app).get("/api/settings")).body.emailVerification).to.equal(true);
    });

    it("an unverified voter can't register for an election", async () => {
      const { body } = await signUp(2);
      const res = await register(body.token);
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("EMAIL_NOT_VERIFIED");
    });

    it("the right code verifies the email; then registration works", async () => {
      const { body } = await signUp(3);
      const code = codeIn(ctx.mailbox.at(-1));
      const ok = await request(ctx.app).post("/api/auth/verify-email").set(as(body.token)).send({ code: ` ${code.slice(0, 3)} ${code.slice(3)} ` });
      expect(ok.status).to.equal(200);
      expect(ok.body.user.emailVerified).to.equal(true);
      expect((await request(ctx.app).get("/api/auth/me").set(as(body.token))).body.user.emailVerified).to.equal(true);
      expect((await register(body.token)).status).to.equal(201);
    });

    it("wrong codes count down, then a new code is needed", async () => {
      const { body } = await signUp(4);
      const right = codeIn(ctx.mailbox.at(-1));
      const wrong = right === "000000" ? "111111" : "000000";
      const tries = [];
      for (let i = 0; i < 5; i++) tries.push(await request(ctx.app).post("/api/auth/verify-email").set(as(body.token)).send({ code: wrong }));
      expect(tries[0].body.code).to.equal("WRONG_CODE");
      expect(tries[0].body.error).to.include("4 tries left");
      // After 5 wrong guesses even the right code is refused
      const locked = await request(ctx.app).post("/api/auth/verify-email").set(as(body.token)).send({ code: right });
      expect(locked.status).to.equal(429);
      expect(locked.body.code).to.equal("TOO_MANY_ATTEMPTS");
      expect((await request(ctx.app).post("/api/auth/verify-email").set(as(body.token)).send({ code: "12ab" })).status).to.equal(400);
    });

    it("expired codes are refused, and new codes can't be requested more than once a minute", async () => {
      const { body } = await signUp(5);
      const again = await request(ctx.app).post("/api/auth/email-code").set(as(body.token));
      expect(again.status).to.equal(429);
      expect(again.body.code).to.equal("CODE_RECENTLY_SENT");

      const user = await ctx.repo.findUserByEmail("voter5@st.knust.edu.gh");
      await ctx.repo.saveEmailCode(user.id, { codeHash: "0".repeat(64), expiresAt: new Date(Date.now() - 1000) });
      const res = await request(ctx.app).post("/api/auth/verify-email").set(as(body.token)).send({ code: "123456" });
      expect(res.body.code).to.equal("CODE_EXPIRED");
    });

    it("a new code replaces the old one after a minute", async () => {
      const { createEmailVerification } = require("../../voting-backend/src/services/emailVerification");
      const user = await ctx.repo.findUserByEmail("voter2@st.knust.edu.gh");
      let now = new Date(Date.now() + 61_000); // a minute after sign-up
      const sent = [];
      const verification = createEmailVerification({ repo: ctx.repo, mailer: { send: async (m) => sent.push(m) }, config: CONFIG, now: () => now });
      await verification.sendCode(user);
      const code = codeIn(sent[0]);
      now = new Date(now.getTime() + 14 * 60_000); // still within 15 minutes
      await verification.verify(user, code);
      expect((await ctx.repo.findUserById(user.id)).emailVerified).to.equal(true);
    });

    it("an account that never verified gives up its student ID after a day; a verified one never does", async () => {
      // Someone signs up with voter 6's ID and an address they can't confirm.
      await signUp(60, { memberId: "30006" });
      expect((await signUp(6)).status).to.equal(409); // the real voter 6 is blocked at first

      const realNow = Date.now;
      Date.now = () => realNow() + 25 * 3600_000; // a day later
      try {
        expect((await signUp(6)).status).to.equal(201); // the stale account was removed
        expect((await signUp(61, { memberId: "30003" })).status).to.equal(409); // voter 3 verified: their ID stays theirs
      } finally {
        Date.now = realNow;
      }
    });
  });

  describe("Eligible voter list", function () {
    let ctx, election;
    const list = [
      { memberId: "20261", email: "student1@st.knust.edu.gh", fullName: "Student 1" },
      { memberId: "2026 2" }, // spaces are ignored
      { memberId: "20263", email: "someone.else@st.knust.edu.gh" }, // student 3 must use this email
    ];
    const tokens = {};
    const register = (n) =>
      request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(tokens[n])).send({ commitment: new Identity().commitment.toString() });
    const upload = (voters, token = ctx.adminToken) =>
      request(ctx.app).put(`/api/elections/${election.id}/eligible-voters`).set(as(token)).send({ voters });

    before(async () => {
      ctx = await setup();
      election = await createElection(ctx);
      for (const n of [1, 2, 3, 4]) tokens[n] = await registerVoter(ctx.app, n);
      // Student 4 registers before the officer uploads the list
      expect((await register(4)).status).to.equal(201);
    });

    it("the officer uploads a list; bad lists are refused", async () => {
      expect((await upload([{ memberId: "1" }, { memberId: " 1 " }])).body.code).to.equal("DUPLICATE_ID");
      expect((await upload([{ memberId: "1", email: "nope" }])).status).to.equal(400);
      expect((await upload([])).status).to.equal(400);
      expect((await upload([{ email: "x@st.knust.edu.gh" }])).status).to.equal(400);
      expect((await upload(list, tokens[1])).status).to.equal(403); // voters can't

      const res = await upload(list);
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ count: 3, withEmail: 2 });
      const summary = await request(ctx.app).get(`/api/elections/${election.id}/eligible-voters`).set(as(ctx.adminToken));
      expect(summary.body.sample.map((e) => e.memberId)).to.deep.equal(["20261", "20262", "20263"]);
    });

    it("only voters on the list can register, with the email on the list", async () => {
      expect((await register(1)).status).to.equal(201);
      expect((await register(2)).status).to.equal(201); // listed as "2026 2"

      const wrongEmail = await register(3);
      expect(wrongEmail.status).to.equal(403);
      expect(wrongEmail.body.code).to.equal("NOT_ELIGIBLE");
      expect(wrongEmail.body.error).to.include("different email");
      const mine = await request(ctx.app).get(`/api/elections/${election.id}/registration`).set(as(tokens[3]));
      expect(mine.body).to.include({ registration: null, eligible: "email_mismatch" });
      expect(mine.body.eligibleReason).to.include("different email");

      const notListed = await request(ctx.app).post("/api/auth/register").send({
        fullName: "Past Student", email: "old@st.knust.edu.gh", memberId: "20190001", password: "password123",
      });
      const res = await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(notListed.body.token))
        .send({ commitment: new Identity().commitment.toString() });
      expect(res.status).to.equal(403);
      expect(res.body.error).to.include("isn't on the list of eligible voters");
    });

    it("the officer sees who is on the list, and can't approve anyone who isn't", async () => {
      const { body } = await request(ctx.app).get(`/api/elections/${election.id}/registrations`).set(as(ctx.adminToken));
      const byName = Object.fromEntries(body.registrations.map((r) => [r.user.fullName, r]));
      expect(byName["Student 1"].eligible).to.equal("eligible");
      expect(byName["Student 4"].eligible).to.equal("not_listed"); // registered before the list existed

      const review = (ids, status) =>
        request(ctx.app).post(`/api/elections/${election.id}/registrations/review`).set(as(ctx.adminToken)).send({ ids, status });
      const refused = await review([byName["Student 1"].id, byName["Student 4"].id], "approved");
      expect(refused.status).to.equal(409);
      expect(refused.body.error).to.include("Student 4");
      expect((await review([byName["Student 1"].id, byName["Student 2"].id], "approved")).body.updated).to.equal(2);
      expect((await review([byName["Student 4"].id], "rejected")).body.updated).to.equal(1);
    });

    it("publishing is refused if an approved voter was taken off the list", async () => {
      await upload([list[0], list[2]]); // student 2 removed after being approved
      const res = await request(ctx.app).post(`/api/elections/${election.id}/publish`).set(as(ctx.adminToken));
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("NOT_ELIGIBLE");

      await upload(list);
      expect((await request(ctx.app).post(`/api/elections/${election.id}/publish`).set(as(ctx.adminToken))).status).to.equal(200);
    });

    it("removing the list goes back to checking by hand; the list is locked once voting opens", async () => {
      const del = await request(ctx.app).delete(`/api/elections/${election.id}/eligible-voters`).set(as(ctx.adminToken));
      expect(del.body.count).to.equal(0);
      const { body } = await request(ctx.app).get(`/api/elections/${election.id}/registrations`).set(as(ctx.adminToken));
      expect(body.registrations.every((r) => r.eligible === null)).to.equal(true);

      await time.increaseTo(election.start);
      expect((await upload(list)).body.code).to.equal("REGISTRATION_CLOSED");
    });
  });

  describe("Cancelling and recovery", function () {
    let ctx;
    before(async () => (ctx = await setup()));

    it("cancels a draft and a published election before voting opens", async () => {
      const draft = await createElection(ctx);
      await request(ctx.app).post(`/api/elections/${draft.id}/cancel`).set(as(ctx.adminToken)).expect(200);
      expect((await request(ctx.app).get(`/api/elections/${draft.id}`)).body.election.status).to.equal("cancelled");

      const pub = await createElection(ctx);
      const { body } = await request(ctx.app).post(`/api/elections/${pub.id}/publish`).set(as(ctx.adminToken));
      await request(ctx.app).post(`/api/elections/${pub.id}/cancel`).set(as(ctx.adminToken)).expect(200);
      expect(await ctx.voting.phase(body.chainElectionId)).to.equal(4); // Cancelled on-chain

      await time.increaseTo(pub.start);
      const vote = await request(ctx.app).post(`/api/elections/${pub.id}/votes`).send({ proof: { merkleTreeDepth: 1, merkleTreeRoot: 1, nullifier: 1, message: 0, scope: 1, points: Array(8).fill(1) } });
      expect(vote.status).to.equal(404);
    });

    it("publishing resumes cleanly if a previous attempt stopped halfway", async () => {
      const e = await createElection(ctx);
      // Simulate a crash right after the on-chain election was created
      const db = await ctx.repo.getElection(e.id);
      const chainId = await ctx.chain.createElection({ title: db.title, offchainId: db.id, startTime: db.startTime, endTime: db.endTime });
      await ctx.repo.setElectionChainId(e.id, chainId);
      expect((await request(ctx.app).get(`/api/elections/${e.id}`)).body.election.status).to.equal("publishing");

      const res = await request(ctx.app).post(`/api/elections/${e.id}/publish`).set(as(ctx.adminToken));
      expect(res.status).to.equal(200);
      expect(res.body.chainElectionId).to.equal(chainId); // same election, not a duplicate
      expect(await ctx.voting.electionCount()).to.equal(chainId);
      expect((await ctx.voting.getElection(chainId)).candidateCount).to.equal(3);
    });
  });

  describe("Over a real JSON-RPC connection, admin and relayer sharing one key", function () {
    let server, ctx;
    before(async () => {
      server = new JsonRpcServer({ hostname: "127.0.0.1", port: 0, provider: hre.network.provider });
      const { port } = await server.listen();
      ctx = await setup({ rpcUrl: `http://127.0.0.1:${port}` });
    });
    after(async () => server && server.close());

    it("publishes with many back-to-back transactions and relays simultaneous ballots", async () => {
      const election = await createElection(ctx);
      const voters = [];
      for (let n = 1; n <= 5; n++) {
        const token = await registerVoter(ctx.app, n);
        const identity = new Identity();
        await request(ctx.app).post(`/api/elections/${election.id}/registration`).set(as(token)).send({ commitment: identity.commitment.toString() }).expect(201);
        voters.push(identity);
      }
      const { body } = await request(ctx.app).get(`/api/elections/${election.id}/registrations`).set(as(ctx.adminToken));
      await request(ctx.app).post(`/api/elections/${election.id}/registrations/review`).set(as(ctx.adminToken))
        .send({ ids: body.registrations.map((r) => r.id), status: "approved" }).expect(200);

      // createElection + addCandidates + 3 voter batches, sent one after another
      const pub = await request(ctx.app).post(`/api/elections/${election.id}/publish`).set(as(ctx.adminToken));
      expect(pub.status, JSON.stringify(pub.body)).to.equal(200);
      expect(pub.body.votersAdded).to.equal(5);

      await time.increaseTo(election.start);
      const ballots = await Promise.all(voters.map((v, i) => buildBallot(ctx.app, election.id, v, i % 3)));
      const responses = await Promise.all(ballots.map((proof) => request(ctx.app).post(`/api/elections/${election.id}/votes`).send({ proof })));
      expect(responses.map((r) => r.status)).to.deep.equal([201, 201, 201, 201, 201]);

      const results = await request(ctx.app).get(`/api/elections/${election.id}/results`);
      expect(results.body.candidates.map((c) => c.votes)).to.deep.equal([2, 2, 1]);
      expect(results.body.phase).to.equal("voting");
    });
  });

  describe("Database and blockchain out of step", function () {
    it("explains clearly when an election isn't on the blockchain (e.g. local chain restarted)", async () => {
      const ctx = await setup();
      const { id } = await createElection(ctx);
      // The database thinks election 7 is on-chain, but this fresh chain has no election 7.
      await ctx.repo.setElectionChainId(id, 7);
      await ctx.repo.markElectionPublished(id);

      for (const res of [
        await request(ctx.app).get(`/api/elections/${id}/results`),
        await request(ctx.app).get(`/api/elections/${id}/group`),
        await request(ctx.app).post(`/api/elections/${id}/finalize`).set(as(ctx.adminToken)),
      ]) {
        expect(res.status).to.equal(409);
        expect(res.body.code).to.equal("CHAIN_MISMATCH");
        expect(res.body.error).to.include("npm run db:reset");
      }
      expect(await ctx.chain.electionCount()).to.equal(0);
    });
  });

  describe("Phase when the blockchain clock lags", function () {
    const { effectivePhase } = require("../../voting-backend/src/services/electionService");
    const state = (phase) => ({ phase, startTime: new Date("2030-01-01T08:00:00Z"), endTime: new Date("2030-01-01T17:00:00Z") });
    const at = (t) => new Date(`2030-01-01T${t}:00Z`);

    it("uses real time when the chain hasn't caught up yet", () => {
      expect(effectivePhase(state("setup"), at("07:59"))).to.equal("setup");
      expect(effectivePhase(state("setup"), at("08:00"))).to.equal("voting");
      expect(effectivePhase(state("setup"), at("17:30"))).to.equal("ended");
      expect(effectivePhase(state("voting"), at("12:00"))).to.equal("voting");
      expect(effectivePhase(state("voting"), at("17:00"))).to.equal("ended");
    });

    it("never overrides a finished or cancelled election", () => {
      expect(effectivePhase(state("finalized"), at("12:00"))).to.equal("finalized");
      expect(effectivePhase(state("cancelled"), at("12:00"))).to.equal("cancelled");
    });
  });
});
