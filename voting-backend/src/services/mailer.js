// Sends emails (only verification codes, for now).
//
// With SMTP settings in .env (SMTP_HOST etc.) emails really go out. Without them, the email
// is printed in this terminal instead, which is handy for local testing and the demo, but
// no use for a real election, so the server warns about it when it starts.
const nodemailer = require("nodemailer");

function createMailer(config) {
  const smtp = config.smtp || {};
  if (!smtp.host) {
    return {
      kind: "console",
      async send({ to, subject, text }) {
        console.log(`\n── Email (not sent: no SMTP settings) ──\nTo: ${to}\nSubject: ${subject}\n\n${text}\n──\n`);
      },
    };
  }

  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465, // 465 uses TLS from the start; 587 upgrades with STARTTLS
    auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
  });
  return {
    kind: "smtp",
    async send({ to, subject, text }) {
      await transport.sendMail({ from: config.mailFrom || smtp.user, to, subject, text });
    },
  };
}

module.exports = { createMailer };
