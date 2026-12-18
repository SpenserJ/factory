/// <reference types="vite/client" />
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { needs, pendingGate, type RequestRecord, type Run } from "@factory/shared";
import { queryKey, refresh, request } from "./client.ts";
import { Alerts } from "./alerts.tsx";
import { FindingsGate, Gate } from "./gate.tsx";
import { QuestionCard } from "./questions.tsx";
import { Flowchart } from "./pipeline.tsx";
import { ArchiveControls, AttemptHistory, RecoveryControls } from "./recovery.tsx";

function Controls({ task }: { task: RequestRecord }) {
  const action = useMutation({
    mutationFn: (workspace?: string) =>
      workspace === undefined
        ? request(`/paused/${task.id}`, "DELETE")
        : request(`/start/${task.id}`, "POST", { workspace: workspace.trim() || null }),
    onSettled: refresh,
  });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        action.mutate(String(new FormData(event.currentTarget).get("workspace")));
      }}
    >
      <label>
        Workspace path{" "}
        <input
          name="workspace"
          readOnly={task.number > 1}
          defaultValue={task.workspace}
          placeholder="Leave blank to create"
        />
      </label>
      <button type="submit" disabled={action.isPending}>
        Start
      </button>
      <button type="button" disabled={action.isPending} onClick={() => action.mutate(undefined)}>
        Remove
      </button>
      {(action.error || task.error) && <p role="alert">{action.error?.message ?? task.error}</p>}
    </form>
  );
}

type Task = (RequestRecord | Run) & { history?: Run[] };
const effort = ["Quick", "Read, then decide", "Needs thought"];
const sidebar = ["Running", "Waiting", "Done"];

function classify(task: Task) {
  const run = "status" in task ? task : undefined;
  const requests = run ? needs(run) : [];
  const kind = requests[0]?.kind;
  const group =
    kind === "Failure"
      ? "Quick"
      : kind === "Question"
        ? "Needs thought"
        : kind
          ? "Read, then decide"
          : run?.status === "running"
            ? "Running"
            : run?.status === "done" || run?.status === "cancelled"
              ? "Done"
              : "Waiting";
  const since = Math.min(...requests.map((r) => run?.waitingSince?.[r.id] ?? Infinity));
  return { task, run, kind, group, since, count: requests.length };
}

function age(now: number, since: number) {
  const minutes = Math.max(0, Math.floor((now - since) / 60000));
  return minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function gist(text?: string) {
  return text
    ?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .split(/\r?\n/)
    .find((line) => line.trim() && !line.startsWith("#") && !/^(none|nothing)$/i.test(line.trim()))
    ?.slice(0, 140);
}

function MergeGate({ run }: { run: Run }) {
  const action = useMutation({
    mutationFn: () => request(`/merge/${run.id}/${run.runId}/${run.generation}`, "POST"),
    onSettled: refresh,
  });
  return (
    <div className="question">
      <h3>
        {run.hold?.mergeGate}: squash {run.hold?.pr}
      </h3>
      <p>Review any open threads before merging. They do not independently block Merge.</p>
      <button type="button" disabled={action.isPending} onClick={() => action.mutate()}>
        Merge
      </button>
      {action.error && <p role="alert">{action.error.message}</p>}
    </div>
  );
}

function Card({ item, single, now }: { item: ReturnType<typeof classify>; single: boolean; now: number }) {
  const { task, run, kind, since } = item;
  const [context, setContext] = useState(false);
  const [opened, setOpened] = useState(single);
  const pipeline = useRef<HTMLDetailsElement>(null);
  const gate = pendingGate(run?.batch);
  const readiness = run?.poll?.readiness;
  const generation = run?.generation ?? run?.attempts?.length ?? 0;
  const steps = run?.steps ?? [];
  const index = steps.findIndex((step) => step.name === run?.step);
  const current = steps[index];
  const earlier = steps.slice(0, Math.max(0, index));
  const quick = kind === "Failure";
  const compact = quick && !context;
  return (
    <article className={compact ? "compact" : ""}>
      <div className="identity">
        <strong>
          {task.pipeline} · {Object.values(task.key).join(" / ")}
        </strong>
        <span>
          Run {task.number}: {run?.status ?? "paused"}
        </span>
        {kind && (
          <b>
            {kind} · {age(now, since)}
          </b>
        )}
        {run && <span>{run.status === run.hold?.kind ? run.hold.label : run.step}</span>}
        {quick && (
          <button type="button" aria-expanded={context} onClick={() => setContext(!context)}>
            Context
          </button>
        )}
      </div>
      {run?.stalled && <p role="alert">No Session activity for 15 minutes. The Step is still running.</p>}
      {run?.error && <span role="alert">{run.error}</span>}
      {(run?.hold?.label === "merged" || run?.hold?.mergeGate) &&
        (run.status === "wait" || readiness || run.hold.active || run.hold.intervention) && (
          <p>
            {run.hold.mergeGate ? "Merge readiness" : "Wait for merge"}: {run.hold.pr ?? "No recorded PR"}.{" "}
            {run.hold.active && (
              <>
                Active: {run.hold.active.name} ({run.hold.active.event}).{" "}
              </>
            )}
            {run.hold.pending?.map((p) => (
              <span key={p.event}>
                Pending: {p.event} ({p.ids.length}), due {new Date(p.due).toLocaleString()}.{" "}
              </span>
            ))}
          </p>
        )}
      {readiness && (
        <div>
          <p>
            Head <code>{readiness.sha.slice(0, 12)}</code>. Merge status: {readiness.mergeStatus}. Approvals:{" "}
            {readiness.review}.
          </p>
          <p>Open threads: {readiness.threads.length}</p>
          {readiness.threads.map((thread) => (
            <p key={thread.url}>
              <a href={thread.url}>{thread.path}</a>
            </p>
          ))}
        </div>
      )}
      {run?.status === "wait" && run.poll && (
        <p>
          {run.hold?.issue && `${run.hold.issue}: `}
          {run.hold?.label === "map-clear" && run.poll.result === "blocked"
            ? "waiting for open planning tickets to close"
            : (run.poll.error ?? run.poll.result)}
          . {!!run.poll.blockers?.length && <>Waiting on {run.poll.blockers.join(", ")}. </>}
          {run.poll.result === "unknown" && (
            <>
              {run.hold?.label === "merged" || run.hold?.mergeGate
                ? "Could not verify PR."
                : "Could not verify all blockers."}{" "}
            </>
          )}
          Next check: {new Date(run.poll.nextCheck).toLocaleString()}
        </p>
      )}
      <div className={kind && !compact ? "decision" : "actions"}>
        {kind && !compact && run && (
          <section>
            <h2>Context</h2>
            <p>{run.inputs?.brief}</p>
            {Object.entries(task.params).map(([name, value]) => (
              <div key={name}>
                {name}: <code>{value}</code>
              </div>
            ))}
            <p>
              {kind === "Question"
                ? "The Session needs your answer to continue."
                : kind === "Blocked"
                  ? "Clear the blocker before continuing."
                  : quick
                    ? run.hold?.intervention
                      ? "Retry checks the PR again."
                      : "Retry starts a fresh Session."
                    : gate
                      ? "Review the proposed posts before continuing."
                      : "The Pipeline is at a Gate."}
            </p>
            {kind === "Blocked" ? (
              <pre>{current?.handoff ?? run.handoff}</pre>
            ) : (
              current?.handoff && <p>{gist(current.handoff)}</p>
            )}
            {!!earlier.length && <h3>How it got here</h3>}
            {earlier.map((step) => (
              <p key={step.name}>
                <a
                  href={`#${run.id}-${step.name}`}
                  onClick={() => {
                    setOpened(true);
                    if (pipeline.current) pipeline.current.open = true;
                  }}
                >
                  {step.name}
                </a>
                : {gist(step.handoff) ?? step.status}
              </p>
            ))}
          </section>
        )}
        <section>
          {!run ? (
            <Controls task={task} />
          ) : run.status === "done" ? (
            <ArchiveControls run={run} />
          ) : (
            <RecoveryControls run={run} generation={generation} />
          )}
          {run?.questions?.map((question) => (
            <QuestionCard key={question.id} run={run.id} question={question} />
          ))}
          {run?.status === "gate" && readiness && <MergeGate key={generation} run={run} />}
          {run?.status === "gate" && !!run.findings?.length && (
            <>
              {run.selections && <pre>{run.handoff}</pre>}
              <FindingsGate
                key={generation}
                id={run.id}
                generation={generation}
                findings={run.findings}
                draftReview={steps[index + 1]?.draftReview}
                selections={run.selections}
              />
            </>
          )}
          {run?.wayfinder && gate && (
            <p>
              {run.wayfinder === "chart"
                ? "Include the map with its tickets."
                : "Approve the resolution, decision and close together."}{" "}
              New tickets will be queued paused after publication.
            </p>
          )}
          {run && gate && (
            <Gate key={generation} id={run.id} generation={generation} batch={gate} name={current?.gate} />
          )}
        </section>
      </div>
      <div hidden={compact && !single} className="details">
        {run && (
          <details ref={pipeline} open={single} onToggle={(event) => setOpened(event.currentTarget.open)}>
            <summary>Pipeline · {run.steps?.map((s) => `${s.name} (${s.status})`).join(" / ") ?? run.step}</summary>
            {opened && <Flowchart run={run} expanded={single} />}
          </details>
        )}
        {task.history?.map((run) => (
          <details key={run.number}>
            <summary>
              Run {run.number}: {run.status}
            </summary>
            <code>{run.startingSha}</code>
            {(run.steps ?? [{ ...run, name: run.step }]).map((step) => (
              <section key={step.name}>
                <h3>
                  {step.name}: {step.status}
                </h3>
                <AttemptHistory attempts={step.attempts} />
                <code>
                  {step.folder}/{step.name}
                </code>
                <pre>{step.handoff ?? step.error}</pre>
              </section>
            ))}
          </details>
        ))}
      </div>
    </article>
  );
}

export function Tasks() {
  const queue = useQuery<Task[]>({ queryKey, queryFn: () => request("/tasks"), retry: false });
  const [tab, setTab] = useState("");
  const [allDone, setAllDone] = useState(false);
  const [now, setNow] = useState(Date.now);
  const openAll = useCallback(() => {
    setTab("");
    window.scrollTo(0, 0);
  }, []);
  const items = (queue.data ?? []).map(classify);
  const tabs = ["", ...new Set(items.map((i) => i.task.pipeline))];
  const selected = tabs.includes(tab) ? tab : "";
  const pending = items.filter((i) => i.count).sort((a, b) => a.since - b.since);
  const count = pending.reduce((n, i) => n + i.count, 0);
  useEffect(() => {
    document.title = `(${count}) Needs you | Software Factory`;
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, [count]);
  const single = items.length === 1;
  function group(name: string) {
    const main = effort.includes(name);
    const rows = (main ? pending : items).filter((i) => i.group === name);
    const visible = rows.filter((i) => !main || !selected || i.task.pipeline === selected);
    if (name === "Done") rows.sort((a, b) => (b.run?.updatedAt ?? 0) - (a.run?.updatedAt ?? 0));
    return (
      <section key={name} hidden={main && !visible.length}>
        <h2>
          {name} · {main ? visible.reduce((n, i) => n + i.count, 0) : visible.length}
        </h2>
        {rows.map((item, index) => (
          <div
            key={`${item.task.id}:${item.task.number}`}
            hidden={!visible.includes(item) || (name === "Done" && !allDone && index >= 3)}
          >
            <Card item={item} single={single} now={now} />
          </div>
        ))}
        {name === "Done" && rows.length > 3 && (
          <button type="button" onClick={() => setAllDone(!allDone)}>
            {allDone ? "Show fewer" : "Show all"}
          </button>
        )}
      </section>
    );
  }
  return (
    <>
      <header>
        <strong>Software Factory{import.meta.env.MODE === "production" ? "" : ` / ${import.meta.env.MODE}`}</strong>
        <Alerts openAll={openAll} />
      </header>
      <h1>Needs you</h1>
      {queue.error && <p role="alert">{queue.error.message}</p>}
      {queue.isPending && <p>Loading...</p>}
      <nav aria-label="Pipelines">
        {tabs.map((key) => {
          const rows = pending.filter((i) => !key || i.task.pipeline === key);
          return (
            <button type="button" key={key} aria-pressed={selected === key} onClick={() => setTab(key)}>
              {key ? key[0]!.toUpperCase() + key.slice(1) : "All"} · {rows.reduce((n, i) => n + i.count, 0)}
              {rows[0] && <small>oldest {age(now, rows[0].since)}</small>}
            </button>
          );
        })}
      </nav>
      <div className={single ? "single" : "board"}>
        <div>
          {queue.data && !pending.some((i) => !selected || i.task.pipeline === selected) && (
            <p>Nothing needs you here.</p>
          )}
          {effort.map(group)}
        </div>
        <aside>{sidebar.map(group)}</aside>
      </div>
      {queue.data?.length === 0 && <p>No paused Tasks</p>}
    </>
  );
}
