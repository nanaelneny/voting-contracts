import { useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../../lib/api";
import { formatDateTime, formatWindow } from "../../lib/format";
import Results from "../../components/Results";
import Avatar from "../../components/Avatar";
import { prepareCandidatePhoto } from "../../lib/photo";
import { useSettings } from "../../lib/settings";
import { readVoterList, SAMPLE_CSV } from "../../lib/voterList";
import { Check, EmptyState, ErrorNotice, Notice, PageLoading, StatusTag, useAction, useLoad } from "../../components/ui";
import { ElectionForm } from "./AdminPages";

const EDITABLE = ["draft"];
const BEFORE_VOTING = ["draft", "publishing", "upcoming"];

export default function ManageElection() {
  const { id } = useParams();
  const electionId = Number(id);
  const detail = useLoad(() => api.getElection(electionId), [electionId]);
  const regs = useLoad(() => api.listRegistrations(electionId), [electionId]);
  const eligible = useLoad(() => api.getEligible(electionId), [electionId]);
  const [resultsKey, setResultsKey] = useState(0);
  // The blockchain is the authority on whether the result has been recorded (anyone can record it).
  const chainResult = useLoad(() => api.getResults(electionId), [electionId, resultsKey]);

  if (detail.loading) return <PageLoading />;
  if (detail.error) return <ErrorNotice error={detail.error} />;

  const { election, candidates } = detail.data;
  const registrations = regs.data?.registrations ?? [];
  const reloadAll = async () => {
    await Promise.all([detail.reload(), regs.reload()]);
    setResultsKey((k) => k + 1);
  };

  return (
    <div>
      <Link to="/admin" className="back-link">All elections</Link>
      <header className="mt-4">
        <StatusTag status={election.status} admin />
        <h1 className="mt-3 max-w-2xl">{election.title}</h1>
        <p className="mt-3 text-[0.9375rem]"><span className="text-muted">Voting</span> {formatWindow(election.startTime, election.endTime)}</p>
        <Link to={`/elections/${election.id}`} className="btn-link mt-2 inline-block text-[0.9375rem]">See the voters' page</Link>
      </header>

      <div className="mt-12 grid gap-10 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-14">
        <div className="space-y-12">
          {EDITABLE.includes(election.status) && (
            <SetupChecklist candidates={candidates} registrations={registrations} listCount={eligible.data?.count ?? 0} />
          )}
          <Details election={election} onSaved={detail.reload} />
          <Candidates election={election} candidates={candidates} onChange={detail.reload} />
          <EligibleList
            election={election}
            state={eligible}
            onChange={async () => {
              await Promise.all([eligible.reload(), regs.reload()]);
            }}
          />
          <Registrations election={election} state={regs} />
        </div>
        <aside className="space-y-8">
          <ChainActions
            election={election}
            candidates={candidates}
            registrations={registrations}
            finalized={chainResult.data?.phase === "finalized"}
            onDone={reloadAll}
          />
          {["upcoming", "open", "closed"].includes(election.status) && (
            <div className="panel p-6">
              <Results key={resultsKey} electionId={electionId} refreshMs={election.status === "open" ? 10_000 : 0} />
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function SetupChecklist({ candidates, registrations, listCount }) {
  const approved = registrations.filter((r) => r.status === "approved").length;
  const steps = [
    { done: candidates.length > 0, text: "Add the candidates" },
    { done: listCount > 0, text: "Upload the list of eligible voters, so only they can register" },
    { done: approved > 0, text: "Approve voters' registrations" },
    { done: false, text: "Publish the election to the blockchain, at least a few minutes before voting opens" },
  ];
  return (
    <section aria-labelledby="setup" className="rounded-2xl bg-accent-wash/70 p-6">
      <h2 id="setup" className="text-lg">Before voting opens</h2>
      <ol className="mt-4 space-y-3 text-[0.9375rem]">
        {steps.map((s, i) => (
          <li key={i} className="flex gap-3">
            <span className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums ${s.done ? "bg-good text-white" : "bg-sheet text-accent shadow-soft"}`}>
              {s.done ? <Check className="size-3.5" /> : i + 1}
            </span>
            <span className={s.done ? "text-muted line-through decoration-muted/50" : ""}>
              {s.text}
              {s.done && <span className="sr-only"> (done)</span>}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Details({ election, onSaved }) {
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const editable = EDITABLE.includes(election.status);

  return (
    <section aria-labelledby="details">
      <h2 id="details">Details</h2>
      {editable ? (
        <div className="panel mt-4 p-6">
          <ElectionForm
            key={`${election.title}|${election.startTime}|${election.endTime}`}
            initial={election}
            submitLabel="Save changes"
            busy={busy}
            error={error}
            onSubmit={(body) =>
              run(async () => {
                await api.updateElection(election.id, body);
                await onSaved();
                setSaved(true);
                setTimeout(() => setSaved(false), 2500);
              })
            }
          />
          {saved && <p className="mt-3 text-sm text-good" role="status">Changes saved.</p>}
        </div>
      ) : (
        <div className="mt-3 text-sm">
          {election.description ? <p className="max-w-prose">{election.description}</p> : <p className="text-muted">No description.</p>}
        </div>
      )}
    </section>
  );
}

function Candidates({ election, candidates, onChange }) {
  const editable = EDITABLE.includes(election.status);
  const [form, setForm] = useState({ name: "", party: "" });
  const { busy, error, run } = useAction();

  return (
    <section aria-labelledby="candidates">
      <h2 id="candidates">Candidates</h2>
      {candidates.length === 0 ? (
        <EmptyState icon="person" title="No candidates yet" className="mt-4">
          {editable ? "Add each candidate's name below. You can add photos afterwards." : "This election has no candidates."}
        </EmptyState>
      ) : (
        <ul className="group-list mt-4">
          {candidates.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-3.5 gap-y-2 px-4 py-3">
              <Avatar name={c.name} photoUrl={c.photoUrl} size="md" />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold tracking-tight">{c.name}</span>
                {c.party && <span className="block text-sm text-muted">{c.party}</span>}
              </span>
              {BEFORE_VOTING.includes(election.status) && (
                <PhotoControls election={election} candidate={c} onChange={onChange} />
              )}
              {editable && (
                <button
                  type="button"
                  className="text-sm font-medium text-bad hover:underline disabled:opacity-50"
                  disabled={busy}
                  onClick={() => run(async () => { await api.removeCandidate(election.id, c.id); await onChange(); })}
                >
                  Remove<span className="sr-only"> {c.name}</span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {editable && (
        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await api.addCandidate(election.id, { name: form.name, party: form.party || undefined });
              setForm({ name: "", party: "" });
              await onChange();
            });
          }}
        >
          <div className="min-w-48 flex-1">
            <label htmlFor="cand-name" className="label">Name</label>
            <input id="cand-name" required maxLength={150} className="field" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </div>
          <div className="min-w-40 flex-1">
            <label htmlFor="cand-party" className="label">Party or slogan <span className="font-normal text-muted">(optional)</span></label>
            <input id="cand-party" maxLength={100} className="field" value={form.party} onChange={(e) => setForm({ ...form, party: e.target.value })} />
          </div>
          <button type="submit" className="btn-secondary" disabled={busy}>Add candidate</button>
        </form>
      )}
      <ErrorNotice error={error} className="mt-3" />
    </section>
  );
}

/** Add, change or remove a candidate's photo. Allowed until voting opens. */
function PhotoControls({ election, candidate, onChange }) {
  const input = useRef(null);
  const { busy, error, run } = useAction();
  return (
    <span className="flex flex-col items-end gap-1">
      <span className="flex gap-3 text-sm">
        <button type="button" className="font-medium text-accent hover:underline disabled:opacity-50" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? "Uploading…" : candidate.photoUrl ? "Change photo" : "Add photo"}
          <span className="sr-only"> for {candidate.name}</span>
        </button>
        {candidate.photoUrl && (
          <button
            type="button"
            className="font-medium text-muted hover:text-bad hover:underline disabled:opacity-50"
            disabled={busy}
            onClick={() => run(async () => { await api.removeCandidatePhoto(election.id, candidate.id); await onChange(); })}
          >
            Remove photo<span className="sr-only"> for {candidate.name}</span>
          </button>
        )}
      </span>
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          run(async () => {
            await api.setCandidatePhoto(election.id, candidate.id, await prepareCandidatePhoto(file));
            await onChange();
          });
        }}
      />
      <ErrorNotice error={error} className="max-w-xs" />
    </span>
  );
}

/** Downloads text as a file (the sample voter list). */
function downloadText(text, filename) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Who may vote: the officer uploads a CSV of eligible voters (e.g. from the registry).
 * Without one, every registration has to be checked by hand.
 */
function EligibleList({ election, state, onChange }) {
  const { memberIdLabel } = useSettings();
  const [file, setFile] = useState(null); // { name, voters, errors, skipped }
  const [replacing, setReplacing] = useState(false);
  const input = useRef(null);
  const saving = useAction();
  const removing = useAction();
  const editable = BEFORE_VOTING.includes(election.status);
  const count = state.data?.count ?? 0;

  const choose = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) {
      setFile({ name: f.name, voters: [], errors: ["That file is too big (8 MB at most)."], skipped: [] });
      return;
    }
    if (/\.xlsx?$/i.test(f.name)) {
      setFile({ name: f.name, voters: [], errors: ["That's an Excel workbook. In Excel, choose File → Save As → CSV, then upload the .csv file."], skipped: [] });
      return;
    }
    setFile({ name: f.name, ...readVoterList(await f.text()) });
  };
  const save = () =>
    saving.run(async () => {
      await api.setEligible(election.id, file.voters);
      setFile(null);
      setReplacing(false);
      await onChange();
    });
  const remove = () =>
    removing.run(async () => {
      await api.removeEligible(election.id);
      await onChange();
    });

  const picker = (
    <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
      <input ref={input} type="file" accept=".csv,text/csv" className="sr-only" id="voter-list" onChange={choose} />
      <label htmlFor="voter-list" className="btn-primary cursor-pointer">Choose a CSV file</label>
      <button type="button" className="btn-link text-sm" onClick={() => downloadText(SAMPLE_CSV, "eligible-voters-sample.csv")}>
        Download a sample file
      </button>
      {replacing && <button type="button" className="btn-link text-sm text-muted" onClick={() => setReplacing(false)}>Cancel</button>}
    </div>
  );

  return (
    <section aria-labelledby="eligible">
      <h2 id="eligible">Who can vote</h2>
      {state.error && <ErrorNotice error={state.error} className="mt-3" />}

      {file ? (
        <div className="panel mt-4 p-6">
          <p className="text-sm text-muted">{file.name}</p>
          {file.errors.length > 0 ? (
            <>
              <p className="mt-1 font-semibold text-bad">This file needs fixing before it can be used</p>
              <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
                {file.errors.slice(0, 8).map((e) => <li key={e}>{e}</li>)}
                {file.errors.length > 8 && <li>…and {file.errors.length - 8} more</li>}
              </ul>
              <button type="button" className="btn-secondary mt-5" onClick={() => setFile(null)}>Choose another file</button>
            </>
          ) : (
            <>
              <p className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">
                {file.voters.length.toLocaleString()} eligible voter{file.voters.length === 1 ? "" : "s"}
              </p>
              <p className="text-sm text-muted">
                {file.voters.filter((v) => v.email).length.toLocaleString()} with an email address
                {file.skipped.length > 0 && `, ${file.skipped.length} empty row${file.skipped.length === 1 ? "" : "s"} skipped`}
              </p>
              <div className="mt-4 overflow-x-auto rounded-xl bg-paper px-4 py-1">
                <table className="w-full text-left text-sm">
                  <thead className="text-muted">
                    <tr className="border-b border-rule">
                      <th className="py-2 pr-3 font-medium">{memberIdLabel}</th>
                      <th className="py-2 pr-3 font-medium">Email</th>
                      <th className="py-2 font-medium">Name</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rule">
                    {file.voters.slice(0, 4).map((v) => (
                      <tr key={v.memberId}>
                        <td className="py-2 pr-3 font-medium tabular-nums">{v.memberId}</td>
                        <td className="py-2 pr-3">{v.email || <span className="text-muted">–</span>}</td>
                        <td className="py-2">{v.fullName || <span className="text-muted">–</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {file.voters.length > 4 && <p className="py-2 text-xs text-muted">…and {(file.voters.length - 4).toLocaleString()} more</p>}
              </div>
              {count > 0 && <p className="mt-4 text-sm text-warn">This replaces the current list of {count.toLocaleString()}.</p>}
              <div className="mt-5 flex flex-wrap gap-2">
                <button type="button" className="btn-primary" disabled={saving.busy} onClick={save}>
                  {saving.busy ? "Saving…" : "Use this list"}
                </button>
                <button type="button" className="btn-secondary" disabled={saving.busy} onClick={() => setFile(null)}>Cancel</button>
              </div>
              <ErrorNotice error={saving.error} className="mt-4" />
            </>
          )}
        </div>
      ) : count > 0 ? (
        <div className="panel mt-4 p-6">
          <div className="flex flex-wrap items-center gap-4">
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-good-wash text-good" aria-hidden="true">
              <Check className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-lg font-semibold tracking-tight tabular-nums">{count.toLocaleString()} eligible voter{count === 1 ? "" : "s"}</p>
              <p className="text-sm text-muted">
                Only people on this list can register.
                {state.data.withEmail > 0 && ` ${state.data.withEmail.toLocaleString()} must use the email address on the list.`}
              </p>
            </div>
          </div>
          {editable && !replacing && (
            <div className="mt-5 flex flex-wrap gap-2 border-t border-rule pt-5">
              <button type="button" className="btn-secondary" onClick={() => setReplacing(true)}>Replace the list</button>
              <ConfirmButton
                className="btn-danger"
                label="Stop using a list"
                confirmText="Anyone with an account will be able to register, and you'll check each one by hand. Continue?"
                busyLabel="Removing…"
                busy={removing.busy}
                onConfirm={remove}
              />
            </div>
          )}
          {replacing && picker}
          <ErrorNotice error={removing.error} className="mt-4" />
        </div>
      ) : (
        <div className="mt-4 rounded-2xl bg-warn-wash p-6">
          <p className="font-semibold text-warn">No voter list yet</p>
          <p className="mt-1 text-[0.9375rem] text-ink/80">
            {editable
              ? `Anyone with an account can register, so you'd have to check every registration yourself. Upload the list of eligible voters (for example, current students from the registry) and the app checks everyone automatically: past students and made-up ${memberIdLabel}s are turned away.`
              : "This election didn't use a voter list. Registrations were checked by hand."}
          </p>
          {editable && (
            <>
              <p className="mt-3 text-sm text-muted">
                A CSV file with a “{memberIdLabel}” column, and optionally “Email” and “Name”. In Excel: File → Save As → CSV.
              </p>
              {picker}
            </>
          )}
        </div>
      )}
    </section>
  );
}

const ELIGIBILITY = {
  eligible: { label: "On the list", className: "text-good bg-good-wash" },
  not_listed: { label: "Not on the list", className: "text-bad bg-bad-wash" },
  email_mismatch: { label: "Different email", className: "text-warn bg-warn-wash" },
};

/** The review endpoint takes up to 1,000 registrations at a time. */
async function reviewInBatches(electionId, ids, status) {
  for (let i = 0; i < ids.length; i += 1000) await api.reviewRegistrations(electionId, ids.slice(i, i + 1000), status);
}

const TABS = [
  { key: "pending", label: "Waiting", empty: "No one is waiting for approval" },
  { key: "approved", label: "Approved", empty: "No one has been approved yet" },
  { key: "rejected", label: "Rejected", empty: "No one has been rejected" },
];

function Registrations({ election, state }) {
  const { memberIdLabel } = useSettings();
  const [tab, setTab] = useState("pending");
  const [selected, setSelected] = useState(new Set());
  const { busy, error, run } = useAction();
  const all = state.data?.registrations ?? [];
  const rows = all.filter((r) => r.status === tab);
  const canReview = BEFORE_VOTING.includes(election.status);
  const selectable = rows.filter((r) => !r.onChain);

  const toggle = (id) => {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  };
  const review = (status, ids = [...selected]) =>
    run(async () => {
      await reviewInBatches(election.id, ids, status);
      setSelected(new Set());
      await state.reload();
    });
  // With a voter list, the officer can approve or turn away everyone in one go.
  const hasList = all.some((r) => r.eligible !== null);
  const waiting = all.filter((r) => r.status === "pending" && !r.onChain);
  const listed = waiting.filter((r) => r.eligible === "eligible");
  const unlisted = waiting.filter((r) => r.eligible && r.eligible !== "eligible");

  return (
    <section aria-labelledby="registrations">
      <h2 id="registrations">Voter registrations</h2>

      <div className="mt-4 inline-flex gap-0.5 rounded-full bg-fill p-1" role="tablist">
        {TABS.map((t) => {
          const count = all.filter((r) => r.status === t.key).length;
          return (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              type="button"
              className={`rounded-full px-3.5 py-1.5 text-sm font-medium transition-[background-color,color,box-shadow] duration-200 motion-reduce:transition-none ${tab === t.key ? "bg-sheet text-ink shadow-soft" : "text-muted hover:text-ink"}`}
              onClick={() => { setTab(t.key); setSelected(new Set()); }}
            >
              {t.label} <span className="font-normal text-muted tabular-nums">{count}</span>
            </button>
          );
        })}
      </div>

      {state.error && <ErrorNotice error={state.error} className="mt-3" />}
      {canReview && hasList && tab === "pending" && (listed.length > 0 || unlisted.length > 0) && (
        <div className="mt-4 flex flex-wrap gap-2">
          {listed.length > 0 && (
            <button type="button" className="btn-primary" disabled={busy} onClick={() => review("approved", listed.map((r) => r.id))}>
              Approve everyone on the list ({listed.length.toLocaleString()})
            </button>
          )}
          {unlisted.length > 0 && (
            <button type="button" className="btn-danger" disabled={busy} onClick={() => review("rejected", unlisted.map((r) => r.id))}>
              Reject everyone not on it ({unlisted.length.toLocaleString()})
            </button>
          )}
        </div>
      )}
      {rows.length === 0 ? (
        <EmptyState icon="person" title={TABS.find((t) => t.key === tab).empty} className="mt-4">
          {tab === "pending" && "Voters appear here when they register for this election."}
        </EmptyState>
      ) : (
        <div className="panel mt-4 overflow-x-auto px-5 py-1">
          <table className="w-full min-w-[34rem] text-left text-sm [&_th]:whitespace-nowrap">
            <thead className="text-muted">
              <tr className="border-b border-rule">
                <th className="w-10 py-3">
                  {canReview && selectable.length > 0 && (
                    <input
                      type="checkbox"
                      aria-label="Select all"
                      checked={selectable.every((r) => selected.has(r.id))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(selectable.map((r) => r.id)) : new Set())}
                      className="size-4 accent-accent"
                    />
                  )}
                </th>
                <th className="py-3 pr-3 font-medium">Name</th>
                <th className="py-3 pr-3 font-medium">{memberIdLabel}</th>
                <th className="py-3 pr-3 font-medium">Registered</th>
                <th className="py-3 font-medium">Voter list</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="py-2.5">
                    {canReview && !r.onChain && (
                      <input
                        type="checkbox"
                        aria-label={`Select ${r.user.fullName}`}
                        checked={selected.has(r.id)}
                        onChange={() => toggle(r.id)}
                        className="size-4 accent-accent"
                      />
                    )}
                  </td>
                  <td className="py-2.5 pr-3">
                    <span className="block font-semibold">{r.user.fullName}</span>
                    <span className="block text-xs text-muted">{r.user.email}</span>
                    {r.eligible && (
                      <span className={`mt-1.5 inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${ELIGIBILITY[r.eligible].className}`}>
                        {ELIGIBILITY[r.eligible].label}
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 pr-3">{r.user.memberId || <span className="text-muted">–</span>}</td>
                  <td className="whitespace-nowrap py-2.5 pr-3 text-muted">{formatDateTime(r.createdAt)}</td>
                  <td className="py-2.5">{r.onChain ? <span className="font-medium text-good">On blockchain</span> : <span className="text-muted">Not yet</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canReview && selected.size > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted">{selected.size} selected</span>
          {tab !== "approved" && <button type="button" className="btn-primary" disabled={busy} onClick={() => review("approved")}>Approve</button>}
          {tab !== "rejected" && <button type="button" className="btn-danger" disabled={busy} onClick={() => review("rejected")}>Reject</button>}
        </div>
      )}
      <ErrorNotice error={error} className="mt-3" />
    </section>
  );
}

/** A button that asks for confirmation before running. */
function ConfirmButton({ className, label, confirmText, busyLabel, busy, onConfirm, disabled }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return <button type="button" className={className} disabled={disabled || busy} onClick={() => setAsking(true)}>{label}</button>;
  }
  return (
    <div className="rounded-xl bg-paper p-4">
      <p className="text-sm">{confirmText}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={className} disabled={busy} onClick={async () => { await onConfirm(); setAsking(false); }}>
          {busy ? busyLabel : `Yes, ${label.toLowerCase()}`}
        </button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => setAsking(false)}>Not now</button>
      </div>
    </div>
  );
}

function ChainActions({ election, candidates, registrations, finalized, onDone }) {
  const navigate = useNavigate();
  const { busy, error, run } = useAction();
  const [message, setMessage] = useState(null);
  const approvedWaiting = registrations.filter((r) => r.status === "approved" && !r.onChain).length;
  const s = election.status;
  const act = (fn, done) => run(async () => { setMessage(null); const r = await fn(); setMessage(done(r)); await onDone(); });

  return (
    <section aria-labelledby="chain" className="panel space-y-6 p-6">
      <h2 id="chain">Blockchain</h2>

      {(s === "draft" || s === "publishing") && (
        <div>
          <h3>Publish</h3>
          <p className="mt-1 text-sm text-muted">
            {candidates.length} candidate{candidates.length === 1 ? "" : "s"}, {approvedWaiting} approved voter{approvedWaiting === 1 ? "" : "s"}.
          </p>
          {s === "publishing" && <Notice tone="warn" className="mt-2">The last publish didn't finish. Publish again to complete it.</Notice>}
          <div className="mt-3">
            <ConfirmButton
              className="btn-primary"
              label="Publish"
              busyLabel="Publishing…"
              confirmText="Publish this election to the blockchain? This can't be undone."
              busy={busy}
              disabled={candidates.length === 0}
              onConfirm={() => act(() => api.publish(election.id), (r) => `Published with ${r.candidates} candidates and ${r.votersAdded} voters.`)}
            />
          </div>
        </div>
      )}

      {s === "upcoming" && (
        <div>
          <h3>Add approved voters</h3>
          <p className="mt-1 text-sm text-muted">
            {approvedWaiting
              ? `${approvedWaiting} approved voter${approvedWaiting === 1 ? " isn't" : "s aren't"} on the voter list yet.`
              : "Everyone approved is on the voter list."}
          </p>
          <button
            type="button"
            className="btn-primary mt-3"
            disabled={busy || approvedWaiting === 0}
            onClick={() => act(() => api.syncVoters(election.id), (r) => `Added ${r.added} voter${r.added === 1 ? "" : "s"}. ${r.voterCount} on the list.`)}
          >
            {busy ? "Adding…" : "Add to voter list"}
          </button>
        </div>
      )}

      {s === "open" && <p className="text-sm text-muted">Voting is open until {formatDateTime(election.endTime)}.</p>}

      {s === "closed" && finalized && (
        <p className="text-sm text-muted">Final result recorded.</p>
      )}

      {s === "closed" && !finalized && (
        <div>
          <h3>Record the final result</h3>
          <button
            type="button"
            className="btn-primary mt-3"
            disabled={busy}
            onClick={() => act(() => api.finalize(election.id), () => "Final result recorded.")}
          >
            {busy ? "Recording…" : "Record final result"}
          </button>
        </div>
      )}

      {BEFORE_VOTING.includes(s) && (
        <div className="border-t border-rule pt-6">
          <h3>Cancel election</h3>
          <div className="mt-3">
            <ConfirmButton
              className="btn-danger"
              label="Cancel election"
              busyLabel="Cancelling…"
              confirmText="Cancel this election? This can't be undone."
              busy={busy}
              onConfirm={() => act(() => api.cancel(election.id), () => "Election cancelled.")}
            />
          </div>
        </div>
      )}

      {s === "draft" && (
        <div className="border-t border-rule pt-6">
          <h3>Delete draft</h3>
          <div className="mt-3">
            <ConfirmButton
              className="btn-danger"
              label="Delete draft"
              busyLabel="Deleting…"
              confirmText="Delete this draft and all its registrations?"
              busy={busy}
              onConfirm={() => run(async () => { await api.deleteElection(election.id); navigate("/admin"); })}
            />
          </div>
        </div>
      )}

      {message && <Notice tone="good">{message}</Notice>}
      <ErrorNotice error={error} />
    </section>
  );
}
