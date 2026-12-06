// Proves a voter owns the email address on their account: we email a 6-digit code and
// they type it back in. Combined with the institution's email domain and the eligible
// voter list, this stops people signing up with someone else's address or student ID.
const crypto = require("crypto");
const { HttpError, badRequest } = require("../errors");

const CODE_LIFETIME_MS = 15 * 60_000; // a code works for 15 minutes
const RESEND_AFTER_MS = 60_000; // at most one new code a minute
const MAX_WRONG_GUESSES = 5; // then a new code is needed (1 in 200,000 chance of guessing)

const tooMany = (message, code) => new HttpError(429, message, code);

function createEmailVerification({ repo, mailer, config, now = () => new Date() }) {
  // Only a keyed hash of the code is stored. The key is the server's login secret, so a
  // copy of the database alone isn't enough to work codes out.
  const hash = (userId, code) => crypto.createHmac("sha256", config.jwtSecret).update(`${userId}:${code}`).digest("hex");

  /** Emails the user a new code. Throws a 429 if they asked for one less than a minute ago. */
  async function sendCode(user) {
    const existing = await repo.getEmailCode(user.id);
    if (existing && now() - new Date(existing.sentAt) < RESEND_AFTER_MS) {
      throw tooMany("A code was sent less than a minute ago. Check your inbox (and spam folder), or wait a minute and ask again.", "CODE_RECENTLY_SENT");
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    await repo.saveEmailCode(user.id, { codeHash: hash(user.id, code), expiresAt: new Date(now().getTime() + CODE_LIFETIME_MS) });

    const org = config.organisationName ? ` for ${config.organisationName}` : "";
    await mailer.send({
      to: user.email,
      subject: `Your Secret Ballot code: ${code}`,
      text:
        `Hello ${user.fullName},\n\n` +
        `Your code to confirm your email address on Secret Ballot${org} is:\n\n    ${code}\n\n` +
        `It works for 15 minutes. If you didn't create an account, you can ignore this email.\n`,
    });
  }

  /** Checks a code the user typed. Marks their email verified when it's right. */
  async function verify(user, typed) {
    if (user.emailVerified) return;
    const code = String(typed ?? "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) throw badRequest("Enter the 6-digit code from the email", "VALIDATION");

    const saved = await repo.getEmailCode(user.id);
    if (!saved || now() > new Date(saved.expiresAt)) {
      throw badRequest("That code has expired. Ask for a new one.", "CODE_EXPIRED");
    }
    if (saved.attempts >= MAX_WRONG_GUESSES) {
      throw tooMany("Too many wrong codes. Ask for a new one.", "TOO_MANY_ATTEMPTS");
    }
    const expected = Buffer.from(saved.codeHash, "hex");
    const given = Buffer.from(hash(user.id, code), "hex");
    // timingSafeEqual takes the same time whether the first or last character differs,
    // so response times give nothing away about the code.
    if (!crypto.timingSafeEqual(expected, given)) {
      await repo.countEmailCodeAttempt(user.id);
      const left = MAX_WRONG_GUESSES - saved.attempts - 1;
      throw badRequest(
        left > 0 ? `That code isn't right. Check the email and try again (${left} ${left === 1 ? "try" : "tries"} left).` : "That code isn't right. Ask for a new one.",
        "WRONG_CODE"
      );
    }
    await repo.markEmailVerified(user.id);
  }

  return { sendCode, verify };
}

module.exports = { createEmailVerification, CODE_LIFETIME_MS, RESEND_AFTER_MS, MAX_WRONG_GUESSES };
