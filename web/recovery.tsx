import { useState } from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import {
  defined,
  checkable,
  destinations,
  parseHandoff,
  pendingGate,
  preview,
  recoverable,
  recoveryPath,
  type RecoveryCommand,
  retryScope,
  reviewPair,
  type RecoveryAction,
  type Run,
} from "@factory/shared";
import { refresh, request } from "./client.ts";

export function ArchiveControls({ run }: { run: Run }) {
  const [confirming, setConfirming] = useState(false);
  const refusal = run.archiveRefusal;
  const action = useMutation({
    mutationFn: (choice: string) =>
      request(`/archive/${run.id}/${run.runId ?? run.id}/${choice}${refusal ? `/${refusal.id}` : ""}`, "POST"),
    onSuccess: () => setConfirming(false),
    onSettled: refresh,
  });
  return (
    <>
      {refusal ? (
        <>
          <p role="alert">Workspace removal refused: {refusal.message}</p>
          {refusal.reason?.endsWith("-content") && (
            <p>
              The Suite checks content before Git, so uncommitted changes and unpushed commits have not been checked.
              Delete anyway skips those checks too.
            </p>
          )}
          {refusal.canForce && (
            <button type="button" disabled={action.isPending} onClick={() => action.mutate("delete")}>
              Delete anyway
            </button>
          )}
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("keep")}>
            Keep Workspace
          </button>
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("cancel")}>
            Cancel
          </button>
        </>
      ) : confirming ? (
        <>
          <p>
            Archive this Task?{" "}
            {run.workspaceOwnership === "factory"
              ? "The factory will try to delete this Workspace after checking for local work."
              : "The Workspace will be kept."}
          </p>
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("confirm")}>
            Confirm archive
          </button>
          <button type="button" disabled={action.isPending} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" onClick={() => setConfirming(true)}>
          Archive
        </button>
      )}
      {action.error && <p role="alert">{action.error.message}</p>}
    </>
  );
}

function MoveControls({ run }: { run: Run }) {
  const choices = destinations(run);
  const restart = choices.find((s) => preview(run, s.name).restart);
  const others = choices.filter((s) => s !== restart);
  const [selection, setSelection] = useState<{ destination: string; updatedAt: number }>();
  const [resume, setResume] = useState(false);
  const [note, setNote] = useState("");
  const [bypass, setBypass] = useState(false);
  const action = useMutation({
    mutationFn: (body: RecoveryAction) => request(`/recover/${run.id}`, "POST", body),
    onSuccess: () => setSelection(undefined),
    onSettled: refresh,
  });
  function choose(destination: string) {
    const plan = preview(run, destination);
    setSelection({ destination, updatedAt: defined(run.updatedAt) });
    setResume(plan.resume);
    if (selection?.destination !== destination) setNote(plan.group[0]?.recovery?.note ?? "");
    setBypass(false);
    action.reset();
  }
  const stale = selection && selection.updatedAt !== run.updatedAt;
  const plan = selection && !stale ? preview(run, selection.destination) : undefined;
  const version = { runId: run.runId, updatedAt: defined(run.updatedAt) };
  return (
    <>
      {checkable(run) && (
        <button
          type="button"
          disabled={action.isPending}
          onClick={() => action.mutate({ ...version, action: "check" })}
        >
          Check now
        </button>
      )}
      {restart && (
        <button type="button" disabled={action.isPending} onClick={() => choose(restart.name)}>
          Restart Step
        </button>
      )}
      {others[0] && (
        <button type="button" disabled={action.isPending} onClick={() => choose(defined(others[0]).name)}>
          Move to Step
        </button>
      )}
      {selection && (
        <fieldset disabled={action.isPending}>
          <legend>{plan?.restart ? "Restart Step" : "Move to Step"}</legend>
          {stale && (
            <p role="alert">
              Run changed.{" "}
              {choices.some((s) => s.name === selection.destination) && (
                <button type="button" onClick={() => choose(selection.destination)}>
                  Refresh preview
                </button>
              )}
            </p>
          )}
          {plan && (
            <>
              {plan.restart ? (
                <strong>{plan.group.map((s) => s.name).join(" + ")}</strong>
              ) : (
                <label>
                  Destination{" "}
                  <select value={selection.destination} onChange={(event) => choose(event.target.value)}>
                    {others.map((s) => (
                      <option key={s.name} value={s.name}>
                        {s.reviewRole === "review" ? "Independent review pair" : s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p>
                Stop Sessions: {plan.interrupted.map((s) => `${s.name} (${s.sessionId})`).join(", ") || "none"}.<br />
                Skip: {plan.skipped.join(", ") || "none"}.<br />
                Historical Handoffs: {plan.affected.join(", ") || "none"}.
              </p>
              {!!plan.revisit.length && (
                <p>Revisit Gates and Waits: {plan.revisit.join(", ")}. Earlier decisions do not carry over.</p>
              )}
              {plan.error ? (
                <p role="alert">{plan.error}</p>
              ) : (
                <>
                  {plan.sessions.some(Boolean) && <p>Previous Sessions: {plan.sessions.join(", ")}</p>}
                  <label>
                    Session{" "}
                    <select
                      value={resume ? "resume" : "fresh"}
                      onChange={(event) => setResume(event.target.value === "resume")}
                    >
                      <option value="fresh">Start fresh</option>
                      <option value="resume" disabled={!plan.sessions.every(Boolean)}>
                        Resume Session
                      </option>
                    </select>
                  </label>
                  {resume && (
                    <p>Earlier Session context may be outdated. Resume will not fall back to a fresh Session.</p>
                  )}
                  {!!plan.bypassed.length && (
                    <p>
                      <label>
                        <input type="checkbox" checked={bypass} onChange={(event) => setBypass(event.target.checked)} />
                        Bypass {plan.bypassed.join(", ")} once, without verifying the condition
                      </label>
                    </p>
                  )}
                  <p>
                    <label>
                      {plan.bypassed.length ? "Required bypass reason" : "Optional instructions"}
                      <br />
                      <textarea value={note} onChange={(event) => setNote(event.target.value)} />
                    </label>
                  </p>
                  <button
                    type="button"
                    disabled={!!plan.bypassed.length && (!bypass || !note.trim())}
                    onClick={() =>
                      action.mutate({
                        ...version,
                        action: "move",
                        destination: selection.destination,
                        mode: resume ? "resume" : "fresh",
                        note,
                        bypass,
                      })
                    }
                  >
                    {plan.restart ? "Confirm restart" : "Confirm move"}
                  </button>
                </>
              )}
            </>
          )}
          <button type="button" onClick={() => setSelection(undefined)}>
            Cancel
          </button>
        </fieldset>
      )}
      {action.error && <p role="alert">{action.error.message}</p>}
    </>
  );
}

function blockerDetails(text = "") {
  const { openItems, body } = parseHandoff(text.trim());
  return openItems || body.trim() || "Blocker details unavailable.";
}

export function RecoveryDetails({ run }: { run: Run }) {
  const batch = run.batch;
  if (batch?.phase === "unpublished" || (batch?.phase === "retry" && batch.publication))
    return (
      <section aria-label="Unconfirmed PR publication">
        <strong>PR publication not confirmed</strong>
        {batch.publication && (
          <p>
            {batch.publication.pushed ? "Push confirmed" : "Reviewed revision"}:{" "}
            <code>{batch.publication.revision}</code>
          </p>
        )}
        <details>
          <summary>Proposed PR</summary>
          <pre>{batch.items[0]?.content}</pre>
        </details>
        <p>
          {batch.phase === "unpublished"
            ? "Retry drafts again. Revisit both reviews if the commit changed."
            : "Retry checks the reviewed commit, remote head and PR before completing any missing approved writes."}
        </p>
      </section>
    );
  const pending = run.routing?.pending;
  if (pending)
    return (
      <section aria-label="Return limit reached">
        <strong>Return limit reached for {pending.source}: 0 automatic returns left.</strong>
        <p>
          {pending.source} requests {pending.destination} at {pending.revision}: {pending.reason}
        </p>
        <pre>{pending.evidence}</pre>
      </section>
    );
  if (run.visit?.continuity === "resume" && run.status === "failed")
    return <p>Retry resumes Session {run.visit.resumeId}. Start fresh uses permitted history instead.</p>;
  const clear = run.status === "blocked";
  const scope = retryScope(run);
  const current = run.steps?.find((step) => step.name === run.step && step.status === "blocked");
  const pair = reviewPair(run);
  const affectsPair = clear ? current && pair?.includes(current) : scope === "both-reviews";
  const reviews = affectsPair ? pair?.filter((step) => step.status === "blocked") : undefined;
  const retry = {
    recheck: "Retry checks the PR again.",
    verify: "Retry verifies the recorded posts without a new Session.",
    "failed-review": `Retry starts a fresh Session for ${run.step} only.`,
    "both-reviews": reviews?.length
      ? "Retry clears the blocker and starts fresh Sessions for both reviewers. Resolve the blocker first."
      : "Retry starts fresh Sessions for both reviewers.",
    fresh: "Retry starts a fresh Session.",
  }[scope];
  const clearDescription =
    reviews?.length === 2
      ? "Clear starts fresh Sessions for both reviewers with their blocked Handoffs. Resolve both blockers first."
      : "Clear starts a fresh Session with the blocked Handoff. Resolve the blocker first.";
  return (
    <>
      {(clear || !!reviews?.length) && (
        <section aria-label="Blocker">
          {reviews?.length ? (
            reviews.map((step) => (
              <div key={step.name}>
                <strong>{step.name}</strong>
                <pre>{blockerDetails(step.handoff)}</pre>
              </div>
            ))
          ) : (
            <pre>{current?.error ?? blockerDetails(current?.handoff)}</pre>
          )}
        </section>
      )}
      <p>{clear ? clearDescription : retry}</p>
    </>
  );
}

export function VisitHistory({ run }: { run: Run }) {
  const routing = run.routing;
  if (!routing) return null;
  return (
    <section aria-label="Visit history">
      <h3>Visits by Step</h3>
      {routing.feedback?.map(({ source, pr, reason, items }) => (
        <details key={`${source}:${pr}:${items[0]?.id}`}>
          <summary>
            {pr}: {reason}
          </summary>
          {items.map(({ id, state, decision, responsePlan, requests }) => (
            <p key={id}>
              <strong>{id}</strong> ({state.replaceAll("-", " ")}): {decision} Response plan: {responsePlan}
              {requests.map(({ outcome, destination, delivered, instructions }) => (
                <span key={outcome}>
                  <br />
                  {destination} ({delivered ? "delivered" : "pending"}): {instructions}
                </span>
              ))}
            </p>
          ))}
        </details>
      ))}
      {routing.events?.map(({ pr, event, ids, disposition, reason }, index) => (
        <p key={`${pr}:${ids.join(",")}:${disposition}:${index}`}>
          {pr} {event} ({ids.join(", ")}): {disposition}. {reason}
        </p>
      ))}
      {Object.entries(routing.bySource).map(([source, allowance]) => (
        <p key={source}>
          {source}: {allowance.remaining} of {allowance.limit} automatic returns left
        </p>
      ))}
      {run.steps.map((step) => {
        const visits =
          step.status === "pending" || step.status === "skipped" ? step.attempts : [...step.attempts, step];
        if (!visits.length) return null;
        return (
          <details key={step.name}>
            <summary>{step.name}</summary>
            {visits.map((attempt) => {
              const visit = attempt.visit;
              const feedback = visit && routing.returns[visit.returnNumber - 1];
              return (
                <p key={attempt.log}>
                  {attempt.status} · {visit?.continuity ?? attempt.recovery?.mode ?? "initial"} Session{" "}
                  {attempt.sessionId || visit?.resumeId}
                  {attempt.reviewSha && (
                    <>
                      {" "}
                      · {visit?.continuity === "reused" ? "Reused clearance" : "Review"} at{" "}
                      <code>{attempt.reviewSha.slice(0, 12)}</code>
                    </>
                  )}
                  {feedback && (
                    <>
                      {" "}
                      · Return {visit.returnNumber} from {feedback.source} at {feedback.revision}: {feedback.reason}
                      {step.name === feedback.destination && (
                        <>
                          {" "}
                          · {feedback.evidence} {feedback.guidance}
                        </>
                      )}
                    </>
                  )}
                </p>
              );
            })}
          </details>
        );
      })}
    </section>
  );
}

function ReturnControls({ run }: { run: Run }) {
  const [note, setNote] = useState("");
  const action = useMutation({
    mutationFn: (body: RecoveryAction) => request(`/recover/${run.id}`, "POST", body),
    onSettled: refresh,
  });
  const version = { runId: run.runId, updatedAt: defined(run.updatedAt) };
  return (
    <>
      {run.routing?.pending ? (
        <>
          <RecoveryDetails run={run} />
          <label>
            Optional guidance
            <textarea value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
          <button
            type="button"
            disabled={action.isPending}
            onClick={() => action.mutate({ ...version, action: "extra", note })}
          >
            Allow one extra visit
          </button>
        </>
      ) : (
        <button
          type="button"
          disabled={action.isPending}
          onClick={() => action.mutate({ ...version, action: "fresh-after-failed-resume" })}
        >
          Start fresh
        </button>
      )}
      {action.error && <p role="alert">{action.error.message}</p>}
    </>
  );
}

export function RecoveryControls({ run, quick = false }: { run: Run; quick?: boolean }) {
  // A pending request can outlive the card when a Task changes groups.
  const mutationKey = ["recovery", run.runId ?? run.id];
  const error = useMutationState({ filters: { mutationKey }, select: (m) => m.state.error }).at(-1);
  const action = useMutation({
    mutationKey,
    mutationFn: (path: string) => request(path, "POST"),
    onSettled: refresh,
  });
  const submit = (command: RecoveryCommand) => action.mutate(recoveryPath(command, run.id, run));
  const command = run.status === "blocked" ? "clear" : run.status === "failed" ? "retry" : "stop-step";
  return (
    <>
      {!quick &&
        recoverable(run) &&
        (run.routing?.pending || (run.status === "failed" && run.visit?.continuity === "resume")) && (
          <ReturnControls key={run.generation} run={run} />
        )}
      {!run.routing?.pending &&
        !pendingGate(run.batch) &&
        ["running", "waiting", "blocked", "failed"].includes(run.status) && (
          <>
            {!quick && command !== "stop-step" && <RecoveryDetails run={run} />}
            <button
              className={quick ? "primary" : undefined}
              type="button"
              disabled={action.isPending}
              onClick={() => submit(command)}
            >
              {command === "clear" ? "Clear" : command === "retry" ? "Retry" : "Stop Step"}
              {quick && retryScope(run) === "both-reviews" && " both reviews"}
            </button>
          </>
        )}
      {!quick && (pendingGate(run.batch) || !["done", "failed", "cancelled"].includes(run.status)) && (
        <button type="button" disabled={action.isPending} onClick={() => submit("cancel")}>
          Cancel Run
        </button>
      )}
      {!quick && !run.routing?.pending && recoverable(run) && <MoveControls key={run.runId} run={run} />}
      {error && <p role="alert">{error.message}</p>}
    </>
  );
}

export function AttemptHistory({ attempts }: { attempts: Run["attempts"] }) {
  return attempts?.map((attempt, index) => (
    <details key={attempt.log}>
      <summary>
        Attempt {index + 1}: {attempt.status}
      </summary>
      <div>
        Session {attempt.sessionId}, log: <code>{attempt.log}</code>
      </div>
      <pre>{attempt.handoff ?? attempt.error}</pre>
      {attempt.recovery && (
        <p>
          {attempt.recovery.mode}: {attempt.recovery.note}
        </p>
      )}
      {attempt.batch?.posted.map((receipt) => (
        <p key={receipt.id}>{receipt.url}</p>
      ))}
    </details>
  ));
}
