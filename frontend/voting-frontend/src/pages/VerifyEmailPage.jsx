import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Check, ErrorNotice, Notice, useAction } from "../components/ui";

const RESEND_SECONDS = 60; // the server allows one new code a minute

function MailIcon({ className }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="m4 7 8 6 8-6" />
    </svg>
  );
}

/** Counts down to zero, one second at a time. */
function useCountdown(start) {
  const [left, setLeft] = useState(start);
  useEffect(() => {
    if (left <= 0) return undefined;
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  return [left, setLeft];
}

export default function VerifyEmailPage() {
  const { user, updateUser } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const next = location.state?.from || "/";
  // Straight after sign-up a code is already on its way, so "Send a new code" waits a minute.
  const [wait, setWait] = useCountdown(location.state?.justSent ? RESEND_SECONDS : 0);
  const [code, setCode] = useState("");
  const [sentNote, setSentNote] = useState(null);
  const verifying = useAction();
  const resending = useAction();
  const input = useRef(null);

  if (!user) return <Navigate to="/login" state={{ from: "/verify-email" }} replace />;

  if (user.emailVerified) {
    return (
      <div className="mx-auto max-w-sm pt-2 text-center sm:pt-8">
        <span className="mx-auto grid size-16 place-items-center rounded-full bg-good-wash text-good">
          <Check className="size-8" />
        </span>
        <h1 className="mt-6 text-[2rem]">Email confirmed</h1>
        <p className="mt-2 text-muted">You can now register for elections.</p>
        <Link to={next} className="btn-primary mt-8">Continue</Link>
      </div>
    );
  }

  const digits = code.replace(/\D/g, "");
  const submit = (e) => {
    e.preventDefault();
    verifying.run(async () => {
      const { user: updated } = await api.verifyEmail(digits);
      updateUser(updated);
      navigate(next, { replace: true });
    });
  };
  const resend = () =>
    resending.run(async () => {
      const res = await api.sendEmailCode();
      setSentNote(`A new code is on its way to ${res.email || user.email}.`);
      setWait(RESEND_SECONDS);
      setCode("");
      input.current?.focus();
    });

  return (
    <div className="mx-auto max-w-sm pt-2 sm:pt-8">
      <span className="mx-auto grid size-16 place-items-center rounded-full bg-accent-wash text-accent">
        <MailIcon className="size-8" />
      </span>
      <h1 className="mt-6 text-center text-[2rem]">Check your email</h1>
      <p className="mt-2 text-center text-muted">
        We sent a 6-digit code to <span className="font-medium text-ink">{user.email}</span>. Enter it below to confirm the address is yours.
      </p>

      {location.state?.justSent === false && (
        <Notice tone="warn" className="mt-6">The email couldn't be sent just now. Press “Send a new code” to try again.</Notice>
      )}

      <form onSubmit={submit} className="panel mt-8 p-6 sm:p-7">
        <label htmlFor="code" className="label">Code</label>
        <input
          ref={input}
          id="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          className="field py-3 text-center text-2xl font-semibold tracking-[0.4em] tabular-nums"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ""))}
          aria-describedby="code-help"
        />
        <p id="code-help" className="mt-2 text-xs text-muted">The code works for 15 minutes.</p>
        <ErrorNotice error={verifying.error} className="mt-4" />
        <button type="submit" className="btn-primary mt-5 w-full" disabled={verifying.busy || digits.length !== 6}>
          {verifying.busy ? "Checking…" : "Confirm email"}
        </button>
      </form>

      <div className="mt-6 text-center text-sm text-muted" aria-live="polite">
        {sentNote && <p className="mb-2 text-good">{sentNote}</p>}
        <p>
          Didn't get it? Check your spam folder, or{" "}
          {wait > 0 ? (
            <span>ask for a new code in {wait}s.</span>
          ) : (
            <button type="button" className="btn-link" disabled={resending.busy} onClick={resend}>
              {resending.busy ? "sending…" : "send a new code"}
            </button>
          )}
        </p>
        <ErrorNotice error={resending.error} className="mt-3 text-left" />
      </div>
    </div>
  );
}
