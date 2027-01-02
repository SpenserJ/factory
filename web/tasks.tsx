/// <reference types="vite/client" />
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { handoffSummary, needs, pendingGate, type RequestRecord, type Run } from "@factory/shared";
import { client, queryKey, refresh, request } from "./client.ts";
import { Alerts } from "./alerts.tsx";
import { FindingsGate, Gate } from "./gate.tsx";
import { QuestionCard, QuestionDrafts } from "./questions.tsx";
import { Flowchart, InlinePath, StepProgress, useExpansion } from "./pipeline.tsx";
import { Triggers } from "./triggers.tsx";
import { identity, Sources } from "./sources.tsx";
import { currentOutput, outputQuery } from "./output.ts";
import { Markdown } from "./markdown.tsx";
import { ArchiveControls, AttemptHistory, RecoveryControls, RecoveryDetails, VisitHistory } from "./recovery.tsx";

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
  return (requests.length ? requests : [undefined]).map((need, index) => {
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
    return { task, run, kind, group, since, key, question, merge, first: index === 0 };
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
    <div>
      <button className="primary" type="button" disabled={action.isPending} onClick={() => action.mutate()}>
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

function Conversation({ run, generation }: { run: Run; generation: number }) {
  const [open, setOpen] = useState(false);
  const result = useQuery({ ...outputQuery(run.id, generation, run.runId), enabled: open });
  const step = run.steps ? run.steps.find((s) => s.name === run.step) : run;
  const output = step && currentOutput(result.data?.[run.step], run, step.sessionId);
  const text = output?.sessionOutput ?? output?.output;
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Conversation</summary>
      {open &&
        (result.error ? (
          <p role="alert">{result.error.message}</p>
        ) : result.isPending ? (
          <p>Loading...</p>
        ) : text ? (
          <Markdown>{text}</Markdown>
        ) : (
          <p>Session output unavailable</p>
        ))}
    </details>
  );
}

function Workspace({ path }: { path: string }) {
  const [result, setResult] = useState("");
  return (
    <div className="path">
      <code title={path}>{path}</code>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(path);
            setResult("Copied");
          } catch {
            setResult("Copy failed");
          }
        }}
      >
        {result || "Copy path"}
      </button>
    </div>
  );
}

type Slot = React.RefObject<HTMLDivElement | null>;

function usePanel(pane: Slot | undefined, content: ReactNode) {
  const inline = useRef<HTMLDivElement>(null);
  const [host] = useState(() => document.createElement("div"));
  useLayoutEffect(() => () => host.remove(), [host]);
  // Move the existing form or source passage without remounting its state.
  useLayoutEffect(() => {
    const slot = inline.current;
    if (slot) slot.style.minHeight = pane ? `${slot.offsetHeight}px` : "";
    const target = (pane ?? inline).current;
    if (target && host.parentNode !== target) target.append(host);
  });
  return { inline: <div ref={inline} />, content: createPortal(content, host) };
}

function keepFocus(this: HTMLDialogElement, event: KeyboardEvent) {
  if (event.key !== "Tab") return;
  const stops = Array.from(
    this.querySelectorAll<HTMLElement>(
      'button:enabled,input:enabled,textarea:enabled,select:enabled,a[href],summary,[tabindex="0"]',
    ),
  ).filter((el) => el.getClientRects().length);
  const active = document.activeElement;
  const index = active instanceof HTMLElement ? stops.indexOf(active) : -1;
  if (index < 0 || (event.shiftKey ? index === 0 : index === stops.length - 1)) {
    event.preventDefault();
    stops.at(event.shiftKey ? -1 : 0)?.focus();
  }
}

function requestStep({ question, run }: Row) {
  const context = question?.context;
  return context &&
    context.runId === run?.runId &&
    context.generation === run.generation &&
    run.steps?.some((s) => s.name === context.step && s.sessionId === context.sessionId)
    ? context.step
    : run?.step;
}

function Card({
  item,
  expansion,
  slots,
  now,
  visible,
  open,
  report,
}: {
  item: Row;
  expansion: ReturnType<typeof useExpansion>;
  slots?: { form: Slot; info: Slot };
  now: number;
  visible: boolean;
  open: (row: Row) => void;
  report: (message: string) => void;
}) {
  const { task, run, kind, since } = item;
  const reportGateError = (error: Error) => report(`${identity(task)}: ${error.message}`);
  const contextToggle = expansion(JSON.stringify([task.id, run?.runId, task.number, "context"]));
  const context = contextToggle["aria-expanded"];
  const active = !!slots;
  const shared = (run?.questions?.length ?? 0) > 1;
  const gate = pendingGate(run?.batch);
  const readiness = run?.poll?.readiness;
  const generation = run?.generation ?? 0;
  const steps = run?.steps ?? [];
  const index = steps.findIndex((step) => step.name === run?.step);
  const current = steps[index];
  const quick = item.group === "Quick";
  const step = requestStep(item);
  const cause = current?.error || run?.error || handoffSummary(current?.handoff, "openItems");
  const offered = gate?.replies && gate.phase === "preview" ? new Set(gate.items.map(({ id }) => id)) : undefined;
  const haltedReplies = run?.routing?.feedback?.flatMap(({ pr, items }) =>
    items
      .filter((item) => item.replyHalt && !(pr === run.hold?.pr && offered?.has(item.id)))
      .map(({ id, replyHalt }) => (
        <p role="alert" key={`${pr}:${id}`}>
          Reply not sent for {id} on {pr}: {replyHalt}
        </p>
      )),
  );
  const overview = (
    <>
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
        <span>{step}</span>
      </div>
      <Sources task={task} visible={visible} />
      {task.workspace && <Workspace path={task.workspace} />}
      {active && haltedReplies}
      {run?.stalled && <p role="alert">No Session activity for 15 minutes. The Step is still running.</p>}
      {run && (quick || active || shared) && <StepProgress run={run} />}
      {quick && !active && current?.handoff && <pre>{current.handoff}</pre>}
      {!quick && kind !== "Blocked" && current?.handoff && <p>{handoffSummary(current.handoff)}</p>}
      {Object.entries(task.params)
        .filter(([name]) => !(name in task.key))
        .map(([name, value]) => (
          <div key={name}>
            {name}: <code>{value}</code>
          </div>
        ))}
      {item.merge && (
        <p>Squash {run?.hold?.pr}. Review any open threads before merging. They do not independently block Merge.</p>
      )}
    </>
  );
  const status = (
    <>
      {(run?.hold?.label === "merged" || run?.hold?.mergeGate) &&
        (run.status === "wait" || readiness || run.hold.active || run.hold.intervention) && (
          <div>
            {task.key.issue && <p>Implementation issue: {task.key.issue}</p>}
            {run.prUrl && (
              <p>
                Produced PR: <a href={run.prUrl}>{run.prUrl}</a>
              </p>
            )}
            {run.hold.mergeGate ? "Merge readiness" : "Wait for merge"}: {run.hold.pr ?? "No recorded merge target"}.{" "}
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
    </>
  );
  const requestForm = (
    <>
      {run && item.question && <QuestionCard run={run} question={item.question} />}
      {run && item.merge && <MergeGate key={generation} run={run} onError={reportGateError} />}
      {run?.status === "gate" && !!run.findings?.length && (
        <>
          {run.selections && run.handoff && (
            <details>
              <summary>Revision Handoff</summary>
              <pre>{run.handoff}</pre>
            </details>
          )}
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
          runId={run.runId}
          generation={generation}
          batch={gate}
          name={current?.gate}
          onError={reportGateError}
        />
      )}
      {run && kind === "Gate" && !item.merge && <Conversation run={run} generation={generation} />}
    </>
  );
  const originButton = useRef<HTMLButtonElement>(null);
  const openButton = (
    <button ref={originButton} type="button" onClick={() => open(item)}>
      Open Task
    </button>
  );
  const completed = steps.filter((s) => s.status === "done").length;
  const form = usePanel(slots?.form, requestForm);
  function openRow(event: React.MouseEvent) {
    if (
      active ||
      !(event.target instanceof Element) ||
      event.target.closest("a,button,input,textarea,select,label,fieldset,details,pre,dialog,.inline-path") ||
      window.getSelection()?.toString()
    )
      return;
    originButton.current?.focus({ preventScroll: true });
    open(item);
  }
  const info = usePanel(
    slots?.info,
    (active || (kind && (!quick || context))) && (
      <>
        {overview}
        {status}
      </>
    ),
  );
  return (
    <article id={item.key} aria-hidden={active} aria-label={item.question?.message} onClick={openRow}>
      {!active && haltedReplies}
      {!kind ? (
        <button className="background" type="button" onClick={() => open(item)}>
          <Sources task={task} visible={visible} compact />
          <strong>{identity(task)}</strong>
          <span>
            Run {task.number}: {run?.status ?? "paused"}
          </span>
          <span>
            {run?.status === "wait" ? run.hold?.label : step} {run?.updatedAt && age(now, run.updatedAt)}
          </span>
          {run?.poll?.error && <span role="alert">{run.poll.error}</span>}
          {run?.poll?.blockers?.length ? <span>Waiting on {run.poll.blockers.join(", ")}</span> : null}
          {run?.stalled && <span role="alert">No Session activity for 15 minutes</span>}
          {steps.length > 0 && <progress aria-label="Completed Steps" value={completed} max={steps.length} />}
        </button>
      ) : quick && run ? (
        <>
          <div className="quick">
            <div>
              <strong title={item.merge ? undefined : cause}>
                {item.merge ? (
                  `Merge ${run.hold?.pr}`
                ) : (
                  <>
                    Retry {step}: <span data-status="failed">{cause || "Failure details unavailable"}</span>
                  </>
                )}
              </strong>
              <div>
                <span>{identity(task)}</span> · {age(now, since)}{" "}
                {item.merge && `· Squash · ${readiness?.threads.length} open threads`}
              </div>
            </div>
            {item.merge ? form.inline : !active && <RecoveryControls run={run} quick />}
            <button type="button" {...contextToggle}>
              Context
            </button>
          </div>
          {context && (
            <section className="context">
              {info.inline}
              {!item.merge && !active && <RecoveryDetails run={run} />}
              {openButton}
            </section>
          )}
        </>
      ) : (
        <div className="decision">
          <section className="context">
            {info.inline}
            {openButton}
          </section>
          <section>
            {kind === "Blocked" && run && !active && (
              <>
                <h3>{step} is blocked</h3>
                <RecoveryDetails run={run} />
                <p>Resolve the blocker before continuing this Run.</p>
              </>
            )}
            {form.inline}
          </section>
        </div>
      )}
      {run && (!quick || context) && (
        <InlinePath run={run} expansion={expansion} anchor={item.question ? `${run.id}-${item.question.id}` : run.id} />
      )}
      {form.content}
      {info.content}
    </article>
  );
}

function TaskDialog({
  item,
  expansion,
  slots,
  close,
  siblings,
  open,
}: {
  item: Row;
  expansion: ReturnType<typeof useExpansion>;
  slots: { form: Slot; info: Slot };
  close: () => void;
  siblings: Row[];
  open: (row: Row) => void;
}) {
  const { task, run, kind } = item;
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    modal.addEventListener("keydown", keepFocus);
    modal.querySelector("h1")?.focus();
    return () => {
      modal.removeEventListener("keydown", keepFocus);
      modal.close();
    };
  }, []);
  useLayoutEffect(() => {
    // A new Question can change the row key while the inspector still has focus.
    const modal = dialog.current;
    if (modal && !modal.contains(document.activeElement)) modal.querySelector("h1")?.focus();
  }, [item.key]);
  const history = task.history?.map((run) => (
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
  ));
  return (
    <dialog
      aria-label={`Task: ${identity(task)}`}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <h1 tabIndex={-1}>Task: {identity(task)}</h1>
        <button type="button" onClick={close}>
          Back to queue
        </button>
      </header>
      {run ? (
        <Flowchart
          run={run}
          expansion={expansion}
          stepName={requestStep(item) ?? run.step}
          kind={kind}
          merge={item.merge}
          overview={
            <>
              <div ref={slots.info} />
              <VisitHistory run={run} />
              {history}
            </>
          }
          controls={
            run.status === "done" ? (
              <ArchiveControls run={run} />
            ) : (
              <>
                {siblings.length > 1 && <p>These controls affect all reviewers in this Run.</p>}
                <RecoveryControls run={run} />
              </>
            )
          }
        >
          {siblings.length > 1 && (
            <nav aria-label="Task requests">
              {siblings.map((row, i) => (
                <button type="button" key={row.key} aria-pressed={row.key === item.key} onClick={() => open(row)}>
                  Question {i + 1}: {row.question?.message}
                </button>
              ))}
            </nav>
          )}
          <div ref={slots.form} />
        </Flowchart>
      ) : (
        <section className="context">
          <div ref={slots.info} />
          <Controls task={task} />
          {history}
        </section>
      )}
    </dialog>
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
  const expansion = useExpansion();
  const queue = useQuery<Task[]>({ queryKey, queryFn: () => request("/tasks"), retry: false });
  const [tab, setTab] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [target, setTarget] = useState<{
    key: string;
    taskId: string;
    runId?: string;
    kind: Row["kind"];
  }>();
  const slots = { form: useRef<HTMLDivElement>(null), info: useRef<HTMLDivElement>(null) };
  const origin = useRef<HTMLElement | null>(null);
  const positions = useRef(new Map<string, number>());
  const selectedTab = useRef<HTMLButtonElement>(null);
  const previous = useRef<string | undefined>(undefined);
  const place = useRef<{ row: HTMLElement; top: number; scroll: number }>(undefined);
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
  const active = items.find((item) => item.key === target?.key);
  if (target && !active) {
    const next =
      target.runId &&
      pending.find(
        (item) =>
          item.task.id === target.taskId &&
          item.run?.runId === target.runId &&
          (!target.kind || (target.kind === "Question" && item.question)),
      );
    setTarget(next ? { ...target, key: next.key, kind: next.kind } : undefined);
  }
  const siblings = active ? pending.filter((item) => item.task === active.task) : [];
  function openTask(item: Row) {
    const task = {
      key: item.key,
      taskId: item.task.id,
      runId: item.run?.runId,
      kind: item.kind,
    };
    if (active) history.replaceState({ task }, "");
    else {
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const row = document.getElementById(item.key);
      if (row) place.current = { row, top: row.getBoundingClientRect().top, scroll: window.scrollY };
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
    } else {
      if (place.current) {
        const { row, top, scroll } = place.current;
        window.scrollTo(
          0,
          row.getClientRects().length ? window.scrollY + row.getBoundingClientRect().top - top : scroll,
        );
      }
      if (history.state?.task) history.back();
      (origin.current?.isConnected && origin.current !== document.body ? origin.current : selectedTab.current)?.focus({
        preventScroll: true,
      });
    }
  }, [active?.key, target]);
  useEffect(() => {
    document.title = `(${count}) Needs you | Software Factory`;
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, [count]);
  useLayoutEffect(() => {
    window.scrollTo(0, positions.current.get(selected) ?? 0);
  }, [selected]);
  function group(name: string) {
    const main = effort.includes(name);
    const rows = (main ? pending : items).filter((i) => i.group === name);
    if (name === "Done") rows.sort((a, b) => (b.run?.updatedAt ?? 0) - (a.run?.updatedAt ?? 0));
    const visible = rows.filter((i) => !selected || i.task.pipeline === selected);
    return (
      <section key={name} hidden={!visible.length}>
        <h2>
          {name} · {visible.length}
        </h2>
        <Rows rows={rows} inTask={!!active}>
          {(item, index) => {
            const shown =
              visible.includes(item) && (name !== "Done" || allDone || visible.indexOf(item) < 3 || active === item);
            return (
              <div
                key={item.key}
                style={{ order: index }}
                hidden={!shown}
                aria-hidden={!!active && active !== item}
                id={item.first ? `task-${item.task.id}` : undefined}
                tabIndex={-1}
              >
                <Card
                  item={item}
                  expansion={expansion}
                  visible={shown}
                  report={(message) => setErrors((old) => [...new Set([...old, message])])}
                  slots={active === item ? slots : undefined}
                  now={now}
                  open={openTask}
                />
              </div>
            );
          }}
        </Rows>
        {name === "Done" && visible.length > 3 && (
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
        <h1>Software Factory{import.meta.env.MODE === "production" ? "" : ` / ${import.meta.env.MODE}`}</h1>
        <b>{count} need you</b>
        {sidebar.map((name) => (
          <span key={name}>
            {items.filter((item) => item.group === name).length} {name.toLowerCase()}
          </span>
        ))}
        <Alerts openAll={openAll} />
      </header>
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
      {queue.data && (
        <Triggers
          tasks={queue.data}
          reveal={(id) => {
            setTab("");
            setAllDone(true);
            requestAnimationFrame(() => document.getElementById(`task-${id}`)?.focus());
          }}
        />
      )}
      <nav aria-label="Pipelines">
        {tabs.map((key) => {
          const rows = pending.filter((i) => !key || i.task.pipeline === key);
          return (
            <button
              type="button"
              key={key}
              ref={selected === key ? selectedTab : undefined}
              aria-pressed={selected === key}
              onClick={() => {
                positions.current.set(selected, window.scrollY);
                setTab(key);
              }}
            >
              {key ? key.charAt(0).toUpperCase() + key.slice(1) : "All"} · {rows.length}
              {rows[0] && <small>oldest {age(now, rows[0].since)}</small>}
            </button>
          );
        })}
      </nav>
      {active && (
        <TaskDialog
          item={active}
          expansion={expansion}
          slots={slots}
          siblings={siblings}
          close={() => history.back()}
          open={openTask}
        />
      )}
      <QuestionDrafts tasks={queue.data ?? []}>
        <div className="board">
          <div>
            {queue.data && !pending.some((i) => !selected || i.task.pipeline === selected) && (
              <p>Nothing needs you here.</p>
            )}
            {effort.map(group)}
          </div>
          <aside>{sidebar.map(group)}</aside>
        </div>
      </QuestionDrafts>
    </>
  );
}
