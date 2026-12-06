// /api/auth — account registration, email verification and login.
const express = require("express");
const bcrypt = require("bcryptjs");
const { asyncHandler, conflict, unauthorized, badRequest, HttpError, DuplicateError } = require("../errors");
const { publicUser } = require("../auth/auth");
const { normaliseMemberId } = require("../services/eligibility");
const v = require("./validate");
const { authLimiters, emailCodeLimiters } = require("../security");

// An account whose email was never confirmed for this long no longer holds on to its
// email address or member ID, so someone who typed another student's ID can't block them.
const STALE_UNVERIFIED_MS = 24 * 3600_000;

function authRoutes({ repo, auth, config, verification }) {
  const router = express.Router();
  // e.g. ["st.knust.edu.gh"]. Empty means any email address is accepted.
  const domains = config.allowedEmailDomains || [];
  const idLabel = config.memberIdLabel || "Member ID";
  const verifyEmails = Boolean(config.requireEmailVerification);
  // Stops password guessing and mass sign-ups (see security.js).
  const limits = authLimiters(config);
  const codeLimits = emailCodeLimiters();

  /** Frees an email or member ID held by an old account that never confirmed its email. */
  async function releaseIfStale(user) {
    if (user && !user.emailVerified && Date.now() - new Date(user.createdAt).getTime() > STALE_UNVERIFIED_MS) {
      await repo.removeUnverifiedUser(user.id);
    }
  }

  /** Emails a code; if sending fails, says so instead of failing the whole request. */
  async function trySendCode(user) {
    try {
      await verification.sendCode(user);
      return true;
    } catch (err) {
      console.error("Could not send the verification email:", err.message);
      return false;
    }
  }

  // Public sign-up always creates a voter. Admins are created with `npm run create-admin`.
  // One person, one account: the member ID (student ID, staff number...) is required and
  // must be unique, and the email can be limited to the institution's domain. When email
  // verification is on, the voter must also prove they own the email before registering
  // for an election, and the election's eligible voter list (if any) is checked then too.
  router.post("/register", limits.signup, asyncHandler(async (req, res) => {
    const fullName = v.text(req.body, "fullName", { max: 150 });
    const email = v.email(req.body);
    if (domains.length > 0 && !domains.some((d) => email.endsWith(`@${d}`))) {
      throw badRequest(`Use your organisation's email address (ending in @${domains.join(" or @")})`, "EMAIL_DOMAIN");
    }
    const memberId = normaliseMemberId(v.text(req.body, "memberId", { max: 50 }));
    const password = req.body?.password;
    if (typeof password !== "string" || password.length < 8) {
      throw badRequest("Password must be at least 8 characters", "VALIDATION");
    }

    if (verifyEmails) {
      await releaseIfStale(await repo.findUserByEmail(email));
      await releaseIfStale(await repo.findUserByMemberId(memberId));
    }

    let user;
    try {
      user = await repo.createUser({ fullName, email, memberId, passwordHash: await bcrypt.hash(password, 10), role: "voter" });
    } catch (err) {
      if (err instanceof DuplicateError) {
        throw conflict(
          err.field === "memberId"
            ? `That ${idLabel} is already registered. If it's yours and you didn't sign up, contact the election officer.`
            : "That email is already registered. Log in instead.",
          "DUPLICATE"
        );
      }
      throw err;
    }

    const emailSent = verifyEmails ? await trySendCode(user) : false;
    res.status(201).json({ token: auth.issueToken(user), user: publicUser(user), emailSent });
  }));

  router.post("/login", limits.login, asyncHandler(async (req, res) => {
    const email = v.email(req.body);
    const password = String(req.body?.password ?? "");
    const user = await repo.findUserByEmail(email);
    // Same message either way, so the login form doesn't reveal which emails exist.
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw unauthorized("Incorrect email or password", "BAD_CREDENTIALS");
    }
    res.json({ token: auth.issueToken(user), user: publicUser(user) });
  }));

  router.get("/me", auth.requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

  // ── Email verification ──

  /** Sends a new code to the logged-in user's email. */
  router.post("/email-code", auth.requireAuth, codeLimits.send, asyncHandler(async (req, res) => {
    if (req.user.emailVerified) return res.json({ sent: false, alreadyVerified: true });
    try {
      await verification.sendCode(req.user);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      console.error("Could not send the verification email:", err.message);
      throw new HttpError(502, "The email couldn't be sent. Try again in a few minutes.", "EMAIL_FAILED");
    }
    res.json({ sent: true, email: req.user.email });
  }));

  /** Body: { code: "123456" }. */
  router.post("/verify-email", auth.requireAuth, codeLimits.verify, asyncHandler(async (req, res) => {
    await verification.verify(req.user, req.body?.code);
    res.json({ user: publicUser({ ...req.user, emailVerified: true }) });
  }));

  return router;
}

module.exports = { authRoutes, STALE_UNVERIFIED_MS };
