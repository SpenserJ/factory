/// <reference types="vite/client" />
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { handoffSummary, needs, pendingGate, type RequestRecord, type Run } from "@factory/shared";
import { client, queryKey, refresh, request } from "./client.ts";
import { Alerts } from "./alerts.tsx";
import { FindingsGate, Gate } from "./gate.tsx";
import { QuestionCard } from "./questions.tsx";
import { Flowchart, StepProgress } from "./pipeline.tsx";
import { identity, Sources } from "./sources.tsx";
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
  return (requests.length ? requests : [undefined]).map((need) => {
    const kind = need?.kind;
    const merge =
      kind === "Gate" &&
      run?.status === "gate" &&
      !!run.hold?.mergeGate &&
      !!run.hold.pr &&
      !!run.poll?.readiness &&
      !pendingGate(run.batch);
    const group =
      kind === "Failure" || merge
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
    const since = need ? (run?.waitingSince?.[need.id] ?? Infinity) : Infinity;
    const key = JSON.stringify([task.id, run?.runId, task.number, need?.id]);
    const question = need?.kind === "Question" ? run?.questions?.find((q) => q.id === need.id) : undefined;
    return { task, run, kind, group, since, key, question, merge };
  });
}

type Row = ReturnType<typeof classify>[number];

function age(now: number, since: number) {
  if (!Number.isFinite(since)) return "unknown";
  const minutes = Math.max(0, Math.floor((now - since) / 60000));
  return minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function MergeGate({ run, onError }: { run: Run; onError: (error: Error) => void }) {
  const action = useMutation({
    mutationFn: () => request(`/merge/${run.id}/${run.runId}/${run.generation}`, "POST"),
    onError,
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

function WaitDetails({ run: { hold, poll } }: { run: Run }) {
  return (
    <div>
      {hold?.issue && `${hold.issue}: `}
      {hold?.label === "map-clear" && "Waiting for open planning tickets to close."}
      {hold?.label === "issue-unblocked" && "Waiting for issue blockers to clear."}
      {hold?.label === "ci-passing" && `Waiting for CI to pass${hold.pr ? ` on ${hold.pr}` : ""}.`}
      {!hold?.label && "Wait condition unavailable."}
      {poll?.error || poll?.result === "error" ? (
        <p>Check failed: {poll.error || "Details unavailable"}</p>
      ) : !poll?.result || poll.result === "unknown" ? (
        <p>
          Readiness unknown.{" "}
          {poll?.result === "unknown" &&
            (hold?.label === "merged" || hold?.mergeGate ? "Could not verify PR." : "Could not verify all blockers.")}
        </p>
      ) : (
        <p>{poll.result === "open" ? "PR is still open." : "Still blocked."}</p>
      )}
      {!!poll?.blockers?.length && <p>Waiting on {poll.blockers.join(", ")}.</p>}
      {poll && Number.isFinite(poll.nextCheck) && <p>Next check: {new Date(poll.nextCheck).toLocaleString()}</p>}
    </div>
  );
}

function Card({
  item,
  single,
  now,
  visible,
  open,
  report,
}: {
  item: Row;
  single: boolean;
  now: number;
  visible: boolean;
  open?: () => void;
  report: (message: string) => void;
}) {
  const { task, run, kind, since } = item;
  const reportGateError = (error: Error) => report(`${identity(task)}: ${error.message}`);
  const [context, setContext] = useState(false);
  const [opened, setOpened] = useState(single);
  const pipeline = useRef<HTMLDetailsElement>(null);
  const shared = (run?.questions?.length ?? 0) > 1;
  const anchor = shared && item.question && run ? `${run.id}-${item.question.id}` : run?.id;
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
    // biome-ignore lint/a11y/useKeyWithClickEvents: Open Task provides the same action for keyboard users.
    <article
      aria-label={item.question?.message}
      className={compact ? "compact" : ""}
      onClick={
        open &&
        ((event) => {
          if (
            !(event.target instanceof Element) ||
            event.target.closest("a, button, input, textarea, select, label, fieldset, details, pre")
          )
            return;
          if (!window.getSelection()?.toString()) open();
        })
      }
    >
      <div className="decision">
        <section>
          <div className="identity">
            <strong>{identity(task)}</strong>
            <span>
              Run {task.number}: {run?.status ?? "paused"}
            </span>
            {kind && (
              <b>
                {kind} · {age(now, since)}
              </b>
            )}
            {run && <span>{run.status === run.hold?.kind ? run.hold.label : run.step}</span>}
            {open && (
              <button type="button" onClick={open}>
                Open Task
              </button>
            )}
            {quick && (
              <button type="button" aria-expanded={context} onClick={() => setContext(!context)}>
                Context
              </button>
            )}
          </div>
          <Sources task={task} visible={visible} />
          {run?.stalled && <p role="alert">No Session activity for 15 minutes. The Step is still running.</p>}
          {run && <StepProgress run={run} />}
          {(run?.hold?.label === "merged" || run?.hold?.mergeGate) &&
            (run.status === "wait" || readiness || run.hold.active || run.hold.intervention) && (
              <div>
                {task.key.issue && <p>Implementation issue: {task.key.issue}</p>}
                {run.prUrl && (
                  <p>
                    Produced PR: <a href={run.prUrl}>{run.prUrl}</a>
                  </p>
                )}
                {run.hold.mergeGate ? "Merge readiness" : "Wait for merge"}: {run.hold.pr ?? "No recorded merge target"}
                .{" "}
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
              </div>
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
          {(run?.status === "wait" || (run?.hold?.active && gate)) && <WaitDetails run={run} />}
          {kind && !compact && run && (
            <>
              <h2>Context</h2>
              {Object.entries(task.params)
                .filter(([name]) => !(name in task.key))
                .map(([name, value]) => (
                  <div key={name}>
                    {name}: <code>{value}</code>
                  </div>
                ))}
              {kind === "Question" && <p>The Session needs your answer to continue.</p>}
              {kind === "Gate" && (
                <p>{gate ? "Review the proposed posts before continuing." : "The Pipeline is at a Gate."}</p>
              )}
              {kind !== "Blocked" && current?.status !== "failed" && current?.handoff && (
                <p>{handoffSummary(current.handoff)}</p>
              )}
              {!!earlier.length && <h3>How it got here</h3>}
              {earlier.map((step) => (
                <p key={step.name}>
                  <a
                    href={`#${anchor}-${step.name}`}
                    onClick={(event) => {
                      setOpened(true);
                      if (pipeline.current) pipeline.current.open = true;
                      if (!open && kind) {
                        // Keep Step jumps within the current Task history entry.
                        event.preventDefault();
                        document.getElementById(`${anchor}-${step.name}`)?.scrollIntoView();
                      }
                    }}
                  >
                    {step.name}
                  </a>
                  : {handoffSummary(step.handoff) ?? step.status}
                </p>
              ))}
            </>
          )}
        </section>
        <section>
          {!run ? (
            <Controls task={task} />
          ) : run.status === "done" ? (
            <ArchiveControls run={run} />
          ) : shared && open ? null : (
            <>
              {shared && <p>These controls affect all reviewers in this Run.</p>}
              <RecoveryControls run={run} generation={generation} />
            </>
          )}
          {run && item.question && <QuestionCard run={run} question={item.question} />}
          {run && item.merge && <MergeGate key={generation} run={run} onError={reportGateError} />}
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
            <Gate
              key={generation}
              id={run.id}
              generation={generation}
              batch={gate}
              name={current?.gate}
              onError={reportGateError}
            />
          )}
        </section>
      </div>
      <div hidden={compact && !single} className="details">
        {run && (
          <details ref={pipeline} open={single} onToggle={(event) => setOpened(event.currentTarget.open)}>
            <summary>Pipeline · {run.steps?.map((s) => `${s.name} (${s.status})`).join(" / ") ?? run.step}</summary>
            {(opened || single) && <Flowchart run={run} expanded={single} anchor={anchor} />}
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

// Moving an existing DOM node clears native text selections. Keep surviving
// cards mounted in place and let layout order them by current priority.
function Rows({
  rows,
  inTask,
  children,
}: {
  rows: Row[];
  inTask: boolean;
  children: (row: Row, index: number) => ReactNode;
}) {
  const [keys, setKeys] = useState(() => rows.map((row) => row.key));
  const [wasInTask, setWasInTask] = useState(inTask);
  if (wasInTask !== inTask) setWasInTask(inTask);
  const positions = new Map(rows.map((row, index) => [row.key, { row, index }]));
  // On return, refresh DOM order for browsers without reading-flow.
  const mounted = wasInTask && !inTask ? [...positions.keys()] : keys.filter((key) => positions.has(key));
  const existing = new Set(mounted);
  for (const [key, { index }] of positions) {
    if (!existing.has(key)) mounted.splice(index, 0, key);
  }
  if (mounted.length !== keys.length || mounted.some((key, i) => keys[i] !== key)) setKeys(mounted);
  return (
    <div className="rows">
      {mounted.map((key) => {
        const item = positions.get(key);
        return item && children(item.row, item.index);
      })}
    </div>
  );
}

export function Tasks() {
  const queue = useQuery<Task[]>({ queryKey, queryFn: () => request("/tasks"), retry: false });
  const [tab, setTab] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [target, setTarget] = useState<{ key: string; questionRunId?: string }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedTab = useRef<HTMLButtonElement>(null);
  const previous = useRef<string | undefined>(undefined);
  const place = useRef<{ key: string; top: number; scroll: number }>(undefined);
  const [allDone, setAllDone] = useState(false);
  const [now, setNow] = useState(Date.now);
  const openAll = useCallback(() => {
    place.current = undefined;
    if (previous.current) history.back();
    setTab("");
    window.scrollTo(0, 0);
  }, []);
  const items = (queue.data ?? []).flatMap(classify);
  const tabs = ["", ...new Set(items.map((i) => i.task.pipeline))];
  const selected = tabs.includes(tab) ? tab : "";
  const pending = items.filter((i) => i.kind).sort((a, b) => a.since - b.since);
  const count = pending.length;
  const active = pending.find((item) => item.key === target?.key);
  if (target && !active) {
    const next =
      target.questionRunId && pending.find((item) => item.question && item.run?.runId === target.questionRunId);
    setTarget(next ? { ...target, key: next.key } : undefined);
  }
  const siblings = active ? pending.filter((item) => item.task === active.task) : [];
  function openTask(item: Row) {
    const task = { key: item.key, questionRunId: item.question ? item.run?.runId : undefined };
    if (active) history.replaceState({ task }, "");
    else {
      const article = document.getElementById(item.key);
      if (article) place.current = { key: item.key, top: article.getBoundingClientRect().top, scroll: window.scrollY };
      history.pushState({ task }, "");
    }
    setTarget(task);
  }
  useEffect(() => {
    if (history.state?.task) history.replaceState(null, "");
    const restoration = history.scrollRestoration;
    history.scrollRestoration = "manual";
    const navigate = (event: PopStateEvent) => setTarget(event.state?.task);
    window.addEventListener("popstate", navigate);
    return () => {
      window.removeEventListener("popstate", navigate);
      history.scrollRestoration = restoration;
    };
  }, []);
  useLayoutEffect(() => {
    if (previous.current === active?.key) return;
    previous.current = active?.key;
    void client.invalidateQueries({ queryKey: ["source"] });
    if (active) {
      if (history.state?.task?.key !== active.key) history.replaceState({ task: target }, "");
      else window.scrollTo(0, 0);
    } else {
      if (place.current) {
        const { key, top, scroll } = place.current;
        const article = document.getElementById(key);
        window.scrollTo(
          0,
          article?.getClientRects().length ? window.scrollY + article.getBoundingClientRect().top - top : scroll,
        );
      }
      if (history.state?.task) history.back();
    }
    if (active || document.activeElement === document.body || document.activeElement === heading.current) {
      (active ? heading.current : selectedTab.current)?.focus({ preventScroll: true });
    }
  }, [active?.key, target]);
  useEffect(() => {
    document.title = `(${count}) Needs you | Software Factory`;
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, [count]);
  const single = !!active || items.length === 1;
  function group(name: string) {
    const main = effort.includes(name);
    const rows = (main ? pending : items).filter((i) => i.group === name);
    const visible = rows.filter((i) => (active ? i === active : !main || !selected || i.task.pipeline === selected));
    if (name === "Done") rows.sort((a, b) => (b.run?.updatedAt ?? 0) - (a.run?.updatedAt ?? 0));
    return (
      <section key={name} hidden={(main || !!active) && !visible.length}>
        <h2 hidden={!!active}>
          {name} · {visible.length}
        </h2>
        <Rows rows={rows} inTask={!!active}>
          {(item, index) => {
            const shown = visible.includes(item) && (name !== "Done" || allDone || index < 3);
            return (
              <div key={item.key} id={item.key} style={{ order: index }} hidden={!shown}>
                <Card
                  item={item}
                  visible={shown}
                  report={(message) => setErrors((old) => [...new Set([...old, message])])}
                  single={active ? active === item : single}
                  now={now}
                  open={main && !active ? () => openTask(item) : undefined}
                />
              </div>
            );
          }}
        </Rows>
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
      <h1 ref={heading} tabIndex={-1}>
        {active ? `Task: ${identity(active.task)}` : "Needs you"}
      </h1>
      {queue.error && <p role="alert">{queue.error.message}</p>}
      {errors.map((message) => (
        <p role="alert" key={message}>
          {message}{" "}
          <button type="button" onClick={() => setErrors((old) => old.filter((error) => error !== message))}>
            Dismiss
          </button>
        </p>
      ))}
      {queue.isPending && <p>Loading...</p>}
      {active ? (
        <nav aria-label="Task requests">
          <button type="button" onClick={() => history.back()}>
            Back to queue
          </button>
          {siblings.length > 1 &&
            siblings.map((item, index) => (
              <button type="button" key={item.key} aria-pressed={active === item} onClick={() => openTask(item)}>
                Question {index + 1}: {item.question?.message}
              </button>
            ))}
        </nav>
      ) : (
        <nav aria-label="Pipelines">
          {tabs.map((key) => {
            const rows = pending.filter((i) => !key || i.task.pipeline === key);
            return (
              <button
                type="button"
                key={key}
                ref={selected === key ? selectedTab : undefined}
                aria-pressed={selected === key}
                onClick={() => setTab(key)}
              >
                {key ? key.charAt(0).toUpperCase() + key.slice(1) : "All"} · {rows.length}
                {rows[0] && <small>oldest {age(now, rows[0].since)}</small>}
              </button>
            );
          })}
        </nav>
      )}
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
