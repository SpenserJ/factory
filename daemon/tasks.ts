import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  defined,
  checkable,
  draft,
  needs,
  paused,
  pendingGate,
  recoverable,
  type RecoveryAction,
  restoreRun,
  serializeRun,
  type Batch,
  type Decision,
  type RequestRecord,
  type Run,
  type Selections,
} from "@factory/shared";
import { home, runDir } from "@factory/shared/local";
import { failed, prepare } from "./run.ts";
import { mergeGate } from "./gates.ts";
import { removeWorkspace } from "./workspace.ts";
import { blockers } from "./blockers.ts";
import { childTickets, mapRef } from "./wayfinder.ts";
import { clearedMap, devRequests, splitMapping } from "./split.ts";
import { backoff, schedule } from "./scheduler.ts";
import { collectFailures, dispatch, enqueue, inspectPr, mergeState, squash, watchedPr } from "./merge.ts";
import { MissingPullInputsError } from "./run-inputs.ts";
import { collectFeedback, discussion, postReplies, replyGate } from "./feedback.ts";
import { decide } from "./posts.ts";
import { move, route } from "./recovery.ts";
import { applyEvent, discardFailure, isObsolete, recordEvent } from "./wait-routing.ts";
import { replace } from "./replace.ts";

const file = join(home, "paused.json");

export function failedMove(run: Run, error: unknown) {
  const step = defined(run.steps.find((s) => s.name === run.step));
  const attempt = randomUUID();
  step.folder = `.factory/runs/${run.runId}/steps/${attempt}`;
  step.log = join(runDir, `${run.runId}.${step.name}-${attempt}.jsonl`);
  return failed(
    { ...run, folder: step.folder, log: step.log, visit: step.visit },
    `Cannot start ${step.name}: ${error}`,
  );
}

function contains(root: string, path?: string) {
  return path === root || path?.startsWith(`${root}/`);
}

export function createTasks(
  notify: (data?: string) => void,
  signal: AbortSignal,
  finish: (run: Run) => void,
  activate: (id: string, session: Awaited<ReturnType<typeof prepare>>) => void,
  alert: (kind: string, count: number) => void,
) {
  let records: RequestRecord[];
  const runs = new Map<string, Run>();
  const history = new Map<string, Run[]>();
  const starting = new Map<RequestRecord, string | undefined>();
  const isStarting = (record: RequestRecord) => [...starting.keys()].some((r) => r.id === record.id);
  const archiving = new Set<string>();
  const checks = new Map<string, AbortController>();

  function watchingGate(run: Run) {
    return mergeGate(run) || (run.hold?.active && pendingGate(run.batch));
  }

  function intervene(run: Run, reason: string) {
    const error = run.hold?.pr
      ? `${run.hold.pr}: PR ${reason}. Resolve and Retry.`
      : "No recorded Task PR. Requeue with a PR Step or explicit PR.";
    const next: Run = {
      ...run,
      status: "failed",
      error,
      poll: undefined,
      batch: undefined,
      hold: { ...defined(run.hold), intervention: mergeGate(run) ? "wait" : run.status },
    };
    saveRun(next);
    return next;
  }

  async function advance(run: Run) {
    const after = defined(run.hold).after;
    const [hold, ...remainingHolds] = run.remainingHolds;
    const steps = run.hold?.active
      ? run.steps.map((s) => (s.name === run.step && s.status !== "done" ? { ...s, status: "cancelled" as const } : s))
      : run.steps;
    const advanced = {
      ...run,
      pastHolds: run.pastHolds && [...run.pastHolds, { ...defined(run.hold), active: undefined }],
      hold,
      remainingHolds,
      steps,
      poll: undefined,
      error: undefined,
      batch: run.hold?.active ? undefined : run.batch,
    };
    const next = steps[after];
    if (hold?.after === after) saveRun({ ...advanced, status: hold.kind }, "advance");
    else if (!next)
      finish({ ...advanced, status: "done", handoff: steps.findLast((s) => s.status === "done")?.handoff });
    else return kickoff({ ...advanced, status: "wait", step: next.name });
    return defined(runs.get(run.id));
  }

  function watch(run: Run) {
    checks.get(run.id)?.abort();
    checks.delete(run.id);
    const { hold: current, remainingHolds: later, steps } = run;
    const issue = current?.issue;
    const map = current?.label === "map-clear";
    const merge = current?.kind === "wait" && (current.label === "merged" || current.mergeGate);
    if (
      (run.status !== "wait" && !watchingGate(run)) ||
      !current ||
      (!merge && ((!map && current.label !== "issue-unblocked") || !issue)) ||
      !later ||
      !steps?.length ||
      records.some((r) => r.id === run.id && r.number > run.number)
    )
      return;
    const controller = new AbortController();
    checks.set(run.id, controller);
    const polling = AbortSignal.any([signal, controller.signal]);
    const previous =
      (run.poll?.result === "open" || run.poll?.readiness) &&
      !current.active &&
      !current.decision &&
      current.pending?.length
        ? { ...run.poll, nextCheck: Math.min(run.poll.nextCheck, ...current.pending.map((p) => p.due)) }
        : run.poll;
    let events: Awaited<ReturnType<typeof discussion>> | undefined;
    let replies: Batch | undefined;
    void schedule(polling, previous, current.intervalSeconds, async () => {
      if (!merge) return blockers(defined(issue), polling, map ? "map" : "open");
      const state = await inspectPr(current, polling);
      if (
        (state === "open" || typeof state === "object") &&
        current.reactions?.some((r) => r.event === "review-feedback")
      ) {
        events = await discussion(defined(current.pr), polling);
        if (!current.active && !current.decision) replies = await replyGate(run, events, polling);
      }
      return state;
    })
      .then(async (poll) => {
        if (polling.aborted || runs.get(run.id) !== run) return;
        if (poll.result === "closed" || poll.result === "missing" || poll.result === "unverifiable") {
          intervene(run, poll.result);
          return;
        }
        let hold = events ? collectFeedback(run, events) : current;
        let waiting: Run = mergeGate(run) ? { ...run, status: "wait" } : run;
        const observed = poll.result;
        const inspection = typeof observed === "object" && !Array.isArray(observed);
        if (inspection && hold.reactions?.some((r) => r.event === "ci-failed")) {
          const failures = collectFailures(hold, observed.ciFailures, observed.workflows);
          hold = failures.hold;
          if (failures.stale.length)
            waiting = recordEvent(
              waiting,
              { event: "ci-failed", ids: failures.stale },
              "stale",
              "Queued checks no longer fail on the current head.",
            );
        }
        if (replies) {
          saveRun({
            ...waiting,
            hold,
            status: "gate",
            generation: run.generation + 1,
            poll: undefined,
            batch: replies,
          });
          return;
        }
        if (inspection && hold.mergeGate && !hold.active && !hold.pending?.length && !hold.decision) {
          const { blockers, readiness } = observed;
          const ready = !blockers.length;
          const changed = !mergeGate(run) || !isDeepStrictEqual(run.poll?.readiness, readiness);
          saveRun({
            ...waiting,
            hold,
            status: ready ? "gate" : "wait",
            generation: ready && changed ? run.generation + 1 : run.generation,
            poll: { ...poll, result: ready ? "open" : "blocked", blockers, readiness },
          });
          return;
        }
        const result = inspection ? "open" : observed;
        const reaction = result === "open" && !hold.active && !hold.decision ? dispatch(waiting, hold) : undefined;
        if (result !== "clear" && !reaction && !(inspection && hold.decision)) {
          saveRun(
            {
              ...waiting,
              hold,
              poll: Array.isArray(result) ? { ...poll, result: "blocked", blockers: result } : { ...poll, result },
            },
            "event",
          );
          return;
        }
        try {
          const active = reaction?.hold.active;
          const direct = active && hold.reactions?.some((r) => r.event === active.event && "target" in r);
          let snapshot: string | undefined;
          if (active?.event === "review-feedback" && events) {
            snapshot = `.factory/runs/${run.runId}/${direct ? `feedback-${randomUUID()}` : active.name}.json`;
            replace(join(run.workspace, snapshot), JSON.stringify(events));
          }
          const decision = hold.decision ?? (direct ? active : undefined);
          if (inspection && decision) {
            const barrier = direct ? { ...hold, pending: reaction?.hold.pending } : hold;
            const next = await applyEvent(
              { ...waiting, hold: barrier },
              decision,
              observed,
              polling,
              (reserved) => saveRun(reserved, "reserve"),
              snapshot,
            );
            if (polling.aborted) return;
            if (next.status === "running") await kickoff(next, next.workspace, undefined, true);
            else saveRun(next.hold?.decision ? { ...next, poll: { ...poll, result: "open" } } : next, "event");
            return;
          }
          if (reaction) await kickoff(reaction);
          else await advance(run);
        } catch (error) {
          if (polling.aborted) return;
          if (error instanceof MissingPullInputsError) {
            const next: Run = {
              ...run,
              status: "failed",
              error: error.message,
              poll: undefined,
              batch: undefined,
              hold: { ...defined(run.hold), intervention: run.status },
            };
            saveRun(next);
            return;
          }
          const failures = (run.poll?.failures ?? 0) + 1;
          const latest = defined(runs.get(run.id));
          saveRun({
            ...latest,
            status: mergeGate(latest) ? "wait" : latest.status,
            poll: {
              result: "error",
              error: `Cannot resume: ${error}`,
              failures,
              nextCheck: backoff(current.intervalSeconds, failures),
            },
          });
        }
      })
      .catch((error) => {
        if (!polling.aborted) console.error(error);
      });
  }

  function save(next: typeof records) {
    replace(file, JSON.stringify(next));
    records = next;
    notify();
  }

  function remember(run: Run) {
    const last = runs.get(run.id);
    if (last && last.number !== run.number) {
      const older = history.get(run.id) ?? [];
      older.push(last.number < run.number ? last : run);
      history.set(
        run.id,
        older.sort((a, b) => b.number - a.number),
      );
      if (last.number > run.number) return;
    }
    runs.set(run.id, run);
  }

  function stamp(run: Run, now: number, previous?: Run) {
    run.updatedAt = now;
    run.waitingSince = Object.fromEntries(needs(run).map(({ id }) => [id, previous?.waitingSince?.[id] ?? now]));
  }

  function persist(run: Run) {
    replace(join(runDir, `${run.runId}.json`), serializeRun(run));
  }

  function queueChildren(run: Run) {
    if (!run.wayfinder || run.batch?.phase !== "complete") return;
    const reserved = [...records, ...starting.keys(), ...runs.values()];
    if (run.step === "split.post") {
      if (run.status !== "done" || !run.batch.posted.length) return;
      const mapping = splitMapping(run.batch, clearedMap(run));
      const refs = run.batch.items.filter((i) => i.include).map((i) => defined(mapping.get(i.id)).ref);
      const requests = devRequests(refs)
        .filter(({ key }) => !reserved.some((r) => r.pipeline === "dev" && isDeepStrictEqual(r.key, key)))
        .map((request) => ({ ...request, id: randomUUID(), number: 1 }));
      if (requests.length) save([...records, ...requests]);
      return;
    }
    const map = run.params.map ?? mapRef(run.batch);
    if (!map) return;
    const children = childTickets(run.batch).filter(
      (ticket) => !reserved.some((r) => r.pipeline === "ticket" && r.key.map === map && r.key.ticket === ticket),
    );
    // Reserve the whole batch before recording completion. Reconciliation after a crash finds the same keys.
    if (children.length)
      save([
        ...records,
        ...children.map((ticket) => ({
          id: randomUUID(),
          number: 1,
          pipeline: "ticket",
          wayfinder: "ticket" as const,
          params: { map, ticket },
          key: { map, ticket },
        })),
      ]);
  }

  function saveRun(
    run: Run,
    source: "snapshot" | "event" | "advance" | "reserve" = "snapshot",
    observe?: (run: Run) => void,
  ) {
    const previous = runs.get(run.id);
    // Session snapshots predate events accepted while the reaction was running.
    if (
      source === "snapshot" &&
      previous?.runId === run.runId &&
      previous.hold?.active &&
      run.hold &&
      (run.hold.active || (run.status === "wait" && run.step === previous.step))
    ) {
      run.hold = { ...run.hold, seen: previous.hold.seen, pending: previous.hold.pending };
      const active = previous.hold.active;
      if (
        !run.hold.active &&
        active.event === "ci-failed" &&
        (run.poll?.result === "unknown" || run.poll?.result === "error")
      ) {
        // The startup check was inconclusive. Keep already-seen IDs eligible for the next verified poll.
        run.hold.pending = [
          { event: active.event, ids: active.ids, workflow: active.workflow, due: run.poll.nextCheck },
          ...(run.hold.pending ?? []),
        ];
      }
    }
    if (run.status === "wait" && (run.hold?.label === "merged" || run.hold?.mergeGate) && !run.hold.pr)
      run.hold = { ...run.hold, pr: watchedPr(run) };
    if (previous?.batch?.phase !== "complete") {
      try {
        queueChildren(run);
      } catch (error) {
        if (run.step !== "split.post" || !run.batch) throw error;
        run = failed({ ...run, batch: { ...run.batch, phase: "retry" } }, `Cannot queue split: ${error}`);
      }
    }
    if (run.status === "done") observe?.(run);
    // Rescheduling an unchanged Wait does not invalidate a recovery preview.
    const heartbeat =
      previous?.poll &&
      run.poll &&
      isDeepStrictEqual(run, { ...previous, poll: { ...previous.poll, nextCheck: run.poll.nextCheck } });
    if (!heartbeat) stamp(run, Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1), previous);
    persist(run);
    remember(run);
    if (
      source !== "reserve" &&
      !(source === "event" && isStarting(run)) &&
      (run.status === "wait" || watchingGate(run) || checks.has(run.id))
    )
      watch(run);
    notify();
    for (const { id, kind, count } of needs(run)) {
      // The human already knows about blockers and Steps they stopped.
      const quiet = kind === "Blocked" || (kind === "Failure" && run.stopped);
      if (!quiet && previous?.waitingSince?.[id] === undefined) alert(kind, count);
    }
    return run;
  }

  function receive(run: Run, event: Parameters<typeof enqueue>[1]) {
    const hold = run.hold;
    if (
      !hold ||
      (hold.label !== "merged" && !hold.mergeGate) ||
      (run.status !== "wait" && !hold.active && !mergeGate(run)) ||
      run.status === "cancelled" ||
      hold.intervention ||
      records.some((r) => r.id === run.id)
    )
      return false;
    // Producer IDs cannot prove which commit failed. A busy reaction already repolls on return.
    if (event.event === "ci-failed") {
      if (!hold.reactions?.some((r) => r.event === event.event)) throw Error("Reaction not configured");
      if (!hold.active && run.poll && !run.poll.failures)
        saveRun({ ...run, poll: { ...run.poll, nextCheck: Date.now() } }, "event");
      return true;
    }
    const next = enqueue(hold, event);
    if (next !== hold) saveRun({ ...run, status: mergeGate(run) ? "wait" : run.status, hold: next }, "event");
    return true;
  }

  async function approveMerge(run: Run) {
    const hold = defined(run.hold);
    const shown = defined(run.poll?.readiness);
    checks.get(run.id)?.abort();
    starting.set(run, run.workspace);
    let merged = false;
    try {
      const latest = await inspectPr(hold, signal);
      if (runs.get(run.id) !== run) return "Merge Gate no longer pending";
      if (latest !== "clear") {
        if (typeof latest === "string" || latest.blockers.length || !isDeepStrictEqual(latest.readiness, shown)) {
          const next: Run = { ...run, status: "wait", poll: undefined };
          saveRun(next);
          return "Merge readiness changed. Review the latest checks before approving again.";
        }
        await squash(defined(hold.pr), shown.sha, signal);
        if ((await mergeState(hold.pr, signal)) !== "clear") throw Error("GitHub has not confirmed the merge");
      }
      merged = true;
      return await advance(defined(runs.get(run.id)));
    } catch (error) {
      // The saved Gate resumes polling after restart, which recognizes a merge already sent.
      if (signal.aborted) return defined(runs.get(run.id));
      return intervene(
        defined(runs.get(run.id)),
        merged ? `merged, but cannot resume: ${error}` : `merge failed: ${error}`,
      );
    } finally {
      starting.delete(run);
      const latest = defined(runs.get(run.id));
      if (latest.status === "wait" && checks.get(run.id)?.signal.aborted) watch(latest);
    }
  }

  async function kickoff(
    record: RequestRecord | Run,
    path: string | null | undefined = record.workspace,
    decision?: Decision,
    moving = false,
  ): Promise<Run> {
    try {
      const last = runs.get(record.id);
      if (last && path && path !== last.workspace) throw Error("Cannot replace a Task's Workspace");
      const target = last?.workspace ?? path;
      const workspace = target && isAbsolute(target) ? realpathSync(target) : undefined;
      if (workspace && [...archiving].some((root) => contains(root, workspace)))
        throw Error("Workspace is being archived");
      starting.set(record, workspace);
      if ("status" in record && record.batch?.replies && decision) {
        // Keep crash recovery durable without alerting the human while a write is still in flight.
        let checkpoint: Run | undefined;
        try {
          const waiting = await postReplies(record, decide(record.batch, decision), signal, (next) => {
            persist(next);
            checkpoint = next;
          });
          return saveRun(waiting);
        } catch (error) {
          if (checkpoint) saveRun(checkpoint);
          throw error;
        }
      }
      if ("status" in record && record.hold?.intervention) {
        const step = defined(record.steps.find((s) => s.name === record.step));
        const next: Run = {
          ...record,
          status: record.hold.intervention,
          generation: record.generation + 1,
          error: undefined,
          batch: step.batch,
          hold: { ...record.hold, intervention: undefined },
        };
        saveRun(next);
        return next;
      }
      if (!moving && "status" in record && record.hold?.active && record.status !== "wait") {
        checks.get(record.id)?.abort();
        const state = await mergeState(record.hold.pr, signal);
        if (state !== "open") {
          const latest = defined(runs.get(record.id));
          if (state === "clear") return await advance(latest);
          if (pendingGate(record.batch)) return intervene(latest, state);
          throw Error(`Cannot resume reaction: PR ${state}`);
        }
      }
      const owned = !last && record.workspaceOwnership === "factory" && path === record.workspace;
      const finished = last?.status === "done" ? last : history.get(record.id)?.find((r) => r.status === "done");
      const session = await prepare(
        record,
        last?.workspace ?? (owned ? undefined : (path ?? undefined)),
        signal,
        (chunk) => notify(JSON.stringify({ id: record.id, ...chunk })),
        saveRun,
        (workspace) => {
          record.workspace = workspace;
          record.workspaceOwnership = "factory";
          save(records.includes(record) ? records : [...records, record]);
        },
        last,
        finished,
        decision,
        moving,
      );
      if ((moving || last?.status === "wait") && runs.get(record.id) !== last) {
        session.close();
        const latest = defined(runs.get(record.id));
        watch(latest);
        if (moving) throw Error("Run changed. Refresh and try again.");
        return latest;
      }
      try {
        saveRun(session.run);
      } catch (error) {
        session.close();
        throw error;
      }
      // A durable Run supersedes its paused request even if the daemon exits between writes.
      if (records.includes(record)) {
        records = records.filter((r) => r.id !== record.id);
        try {
          replace(file, JSON.stringify(records));
        } catch (error) {
          console.error(error);
        }
      }
      if (session.run.status === "running") activate(record.id, session);
      return session.run;
    } catch (error) {
      if (records.includes(record)) {
        const message = error instanceof Error ? error.message : String(error);
        save(records.map((r) => (r === record ? { ...record, error: message } : r)));
      }
      throw error;
    } finally {
      starting.delete(record);
      const latest = runs.get(record.id);
      if (latest && watchingGate(latest) && checks.get(record.id)?.signal.aborted) watch(latest);
    }
  }

  async function recover(run: Run, action: RecoveryAction, session?: { stop(): Promise<Run> }) {
    if (
      !recoverable(run) ||
      isStarting(run) ||
      records.some((r) => r.id === run.id) ||
      run.runId !== action.runId ||
      run.updatedAt !== action.updatedAt ||
      runs.get(run.id) !== run
    )
      throw Error("Run changed. Refresh and try again.");
    if (run.routing?.pending) {
      if (action.action !== "extra" || run.status !== "blocked") throw Error("Cancel the Run or allow one extra visit");
      const pending = run.routing.pending;
      if (pending.trigger) {
        const batch = pending.trigger;
        const state = await inspectPr(defined(run.hold), signal);
        if (runs.get(run.id) !== run) throw Error("Run changed. Refresh and try again.");
        if (typeof state === "string" && state !== "clear" && state !== "closed")
          throw Error(`Cannot verify PR: ${state}`);
        if (isObsolete(batch, state)) {
          const waiting: Run = {
            ...run,
            status: "wait",
            error: undefined,
            routing: { ...run.routing, pending: undefined },
          };
          return saveRun(
            discardFailure(
              waiting,
              batch,
              typeof state === "string" ? [] : state.ciFailures,
              "PR or checks changed before the extra visit.",
            ),
          );
        }
      }
      return kickoff(route(run, pending, action.note), run.workspace, undefined, true);
    }
    if (action.action === "extra") throw Error("No pending return");
    if (action.action === "fresh-after-failed-resume") {
      const next = structuredClone(run);
      const step = next.steps.find((s) => s.name === run.step);
      if (run.status !== "failed" || step?.visit?.continuity !== "resume") throw Error("No failed resume");
      step.visit = { returnNumber: step.visit.returnNumber, continuity: "fresh" };
      return kickoff(next);
    }
    if (action.action === "check") {
      if (!checkable(run)) throw Error("No active Wait to check");
      return saveRun(
        {
          ...run,
          status: "wait",
          error: undefined,
          poll: undefined,
          generation: run.generation + 1,
          hold: { ...defined(run.hold), intervention: undefined },
        },
        "advance",
      );
    }
    // Validate the entire jump before interrupting a Session or poll.
    let next = move(run, action);
    starting.set(run, run.workspace);
    checks.get(run.id)?.abort();
    try {
      if (session) {
        await session.stop();
        const stopped = defined(runs.get(run.id));
        if (!stopped.stopped || stopped.generation !== run.generation)
          throw Error("Step changed while stopping. Refresh and try again.");
        next = move(stopped, action);
      }
      const beforeLaunch = runs.get(run.id);
      try {
        return await kickoff(next, next.workspace, undefined, true);
      } catch (error) {
        if (runs.get(run.id) !== beforeLaunch) throw error;
        return saveRun(failedMove(next, error), "advance");
      }
    } finally {
      starting.delete(run);
    }
  }

  async function select(run: Run, selections: Selections) {
    const findings = run.findings;
    if (
      !findings ||
      !run.reviewTarget ||
      selections.length !== findings.length ||
      selections.some((s, i) => s.id !== findings[i]?.id)
    )
      throw Error("Expected one decision per Finding");
    const index = run.steps.findIndex((step) => step.name === run.step);
    const source = defined(run.steps[index]);
    const dir = join(run.workspace, source.folder, source.name);
    replace(join(dir, "DECISIONS.json"), JSON.stringify(selections));
    if (selections.some((s) => s.action === "ask")) return kickoff({ ...run, selections });

    const items = findings
      .filter((_, i) => defined(selections[i]).action === "keep")
      .map((f) => ({
        id: f.id,
        sourceFinding: f.id,
        content: f.draftComment,
        why: f.body,
        location: f.location,
        ...("surface" in f.location ? {} : { commit: run.startingSha }),
        target: {
          kind: "surface" in f.location ? "github-pr-comment" : "github-pr-review-comment",
          locator: run.reviewTarget,
        },
      }));
    let batch: Batch | undefined;
    if (items.length && !run.steps[index + 1]?.draftReview) {
      const proposed = draft.parse({ items });
      replace(join(dir, "DRAFT.json"), JSON.stringify(proposed));
      batch = { ...proposed, phase: "preview", posted: [] };
    }
    const steps = run.steps.map((step) => (step === source ? { ...step, selections, batch } : step));
    const next = { ...run, steps, selections, batch, findings: undefined, generation: run.generation + 1 };
    if (batch) next.status = "waiting";
    else if (run.hold?.after === index + 1) next.status = run.hold.kind;
    else if (steps[index + 1]) return kickoff({ ...next, step: defined(steps[index + 1]).name });
    else next.status = "done";
    finish(next);
    return next;
  }

  async function archive(run: Run, action: string, refusal?: string) {
    if (
      run.status !== "done" ||
      run.archived ||
      archiving.has(run.workspace) ||
      isStarting(run) ||
      records.some((r) => r.id === run.id) ||
      (action === "confirm" ? !!run.archiveRefusal : !refusal || refusal !== run.archiveRefusal?.id) ||
      (action === "delete" && !run.archiveRefusal?.canForce)
    )
      return "Archive unavailable. Refresh and try again.";
    archiving.add(run.workspace);
    try {
      if (action === "cancel") {
        saveRun({ ...run, archiveRefusal: undefined });
        return;
      }
      if (run.workspaceOwnership === "factory" && action !== "keep") {
        let failure: Awaited<ReturnType<typeof removeWorkspace>>;
        try {
          if (
            [...starting.values()].some((path) => contains(run.workspace, path)) ||
            [...records, ...runs.values()].some(
              (other) =>
                other.id !== run.id &&
                !("archived" in other && other.archived) &&
                contains(run.workspace, other.workspace),
            )
          )
            throw Error("Another Task uses this Workspace");
          failure = await removeWorkspace(run, action === "delete", signal);
        } catch (error) {
          failure = { message: error instanceof Error ? error.message : String(error), canForce: false };
        }
        if (failure) {
          saveRun({ ...run, archiveRefusal: { id: randomUUID(), ...failure } });
          return;
        }
      }
      saveRun({ ...run, archived: true, archiveRefusal: undefined });
    } finally {
      archiving.delete(run.workspace);
    }
  }

  function queue(
    { pipeline, params, key, workspace, reviewTarget, wayfinder, pulls }: Omit<RequestRecord, "id" | "number">,
    pause: boolean,
    activationId?: string,
  ) {
    const matches = (r: RequestRecord) => r.pipeline === pipeline && JSON.stringify(r.key) === JSON.stringify(key);
    if ([...starting.keys()].some(matches)) return "Run in progress";
    const pending = records.find(matches);
    if (pending) return `Already paused: ${pending.id}`;
    const existing = [...runs.values()].find((run) => !run.archived && matches(run));
    if (activationId && existing) return "Task already exists";
    if (existing && archiving.has(existing.workspace)) return "Workspace is being archived";
    if (existing && (pendingGate(existing.batch) || !["done", "failed", "cancelled"].includes(existing.status)))
      return "Run in progress";
    if (existing && workspace && workspace !== existing.workspace) return "Cannot replace a Task's Workspace";
    const record: RequestRecord = {
      id: existing?.id ?? activationId ?? randomUUID(),
      inputsSnapshotted: activationId ? true : undefined,
      number: (existing?.number ?? 0) + 1,
      pipeline,
      params,
      key,
      reviewTarget,
      wayfinder,
      pulls,
      workspace: existing?.workspace ?? workspace,
      workspaceOwnership: existing?.workspaceOwnership,
    };
    if (!pause) return kickoff(record);
    save([...records, record]);
    return record;
  }

  function remove(id: string) {
    if ([...starting.keys()].some((r) => r.id === id)) return "starting";
    const next = records.filter((r) => r.id !== id);
    if (next.length !== records.length) {
      save(next);
      return "removed";
    }
  }

  function restore() {
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(runDir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(runDir, name);
      const run = restoreRun(readFileSync(path, "utf8"));
      if (!run) {
        const warning = `Skipping invalid or incompatible Run: ${path}`;
        if (process.send && process.connected) process.send(warning);
        else console.warn(warning);
        continue;
      }
      if (!run.updatedAt) stamp(run, Math.floor(statSync(path).mtimeMs));
      if (
        (run.status === "running" || (run.status === "waiting" && run.batch?.phase !== "preview")) &&
        !run.steps.some((s) => s.accepted)
      )
        saveRun(failed(run, "Daemon restarted during Step"));
      else remember(run);
    }
    records = existsSync(file)
      ? paused.parse(JSON.parse(readFileSync(file, "utf8"))).filter((r) => r.number > (runs.get(r.id)?.number ?? 0))
      : [];
    for (const run of runs.values()) {
      if ((run.status === "running" || run.status === "waiting") && run.steps.some((s) => s.accepted)) {
        void kickoff(run, run.workspace, undefined, true).catch((error) =>
          saveRun(failed(run, `Cannot restore completion: ${error}`)),
        );
      } else watch(run);
    }
  }

  function allRuns() {
    return [...runs.values(), ...[...history.values()].flat()];
  }

  return {
    allRuns,
    saveActivations(run: Run) {
      const latest = runs.get(run.id);
      persist(latest?.runId === run.runId ? latest : run);
    },
    reservations: () => [...starting.keys(), ...records, ...allRuns()],
    restore,
    queue,
    remove,
    kickoff,
    recover,
    select,
    archive,
    saveRun,
    isStarting,
    receive,
    approveMerge,
    paused: () => records,
    list: () => [
      ...[...runs.values()]
        .filter((run) => !run.archived && !records.some((r) => r.id === run.id))
        .map((run) => ({ ...run, history: history.get(run.id) ?? [] })),
      ...records.map((record) => {
        const last = runs.get(record.id);
        return last ? { ...record, history: [last, ...(history.get(record.id) ?? [])] } : record;
      }),
    ],
    history: (id: string) => history.get(id) ?? [],
    run: (id: string) => runs.get(id),
    request: (id: string) => records.find((r) => r.id === id),
  };
}
