import { z } from "zod";
import { remaining } from "./posts.ts";
import type { Run, RunStep } from "./records.ts";

export const recoveryCommand = z.enum(["cancel", "stop-step", "retry", "clear"]);
export type RecoveryCommand = z.infer<typeof recoveryCommand>;
export const recoveryTarget = z.object({ runId: z.uuid(), generation: z.int().nonnegative() });

export function recoveryPath(command: RecoveryCommand, id: string, target: Pick<Run, "runId" | "generation">) {
  return `/${command}/${encodeURIComponent(id)}/${target.runId}/${target.generation}`;
}

const version = { runId: z.uuid(), updatedAt: z.int() };
export const recoveryAction = z.discriminatedUnion("action", [
  z.strictObject({ ...version, action: z.literal("extra"), note: z.string().trim() }),
  z.strictObject({ ...version, action: z.literal("fresh-after-failed-resume") }),
  z.strictObject({ ...version, action: z.literal("check") }),
  z.strictObject({
    ...version,
    action: z.literal("move"),
    destination: z.string(),
    mode: z.enum(["resume", "fresh"]),
    note: z.string().trim(),
    bypass: z.boolean(),
  }),
]);
export type RecoveryAction = z.infer<typeof recoveryAction>;

export function reviewPair(run: Run) {
  const reviewers = run.steps?.filter((step) => step.reviewRole === "review");
  return reviewers?.length === 2 ? reviewers : undefined;
}

export function preserveReview(role: RunStep["reviewRole"], status: RunStep["status"]) {
  return role === "review" && status === "done";
}

export function retryScope(run: Run) {
  if (run.hold?.intervention) return "recheck";
  if (run.batch?.phase === "retry" && !remaining(run.batch).length) return "verify";
  const pair = reviewPair(run);
  if (pair?.some((step) => step.name === run.step && step.status === "failed"))
    return pair.some((step) => preserveReview(step.reviewRole, step.status)) ? "failed-review" : "both-reviews";
  return "fresh";
}

export function recoverable(run: Run) {
  return !run.archived && !!run.pulls && !["cancelled", "done"].includes(run.status);
}

export function checkable(run: Run) {
  const hold = run.hold;
  return (
    recoverable(run) &&
    hold?.kind === "wait" &&
    !hold.active &&
    (run.status === "wait" ||
      (run.status === "gate" && !!hold.mergeGate && !!run.poll?.readiness) ||
      hold.intervention === "wait") &&
    (hold.label === "merged" ||
      !!hold.mergeGate ||
      (!!hold.issue && ["issue-unblocked", "map-clear"].includes(hold.label)))
  );
}

export function priorSession(step: RunStep) {
  return step.sessionId || step.attempts.findLast((a) => a.sessionId)?.sessionId;
}

export function destinations(run: Run) {
  return run.steps.filter(
    (s, i) =>
      (!s.name.includes(".") || s.name === run.hold?.active?.name) &&
      !(s.reviewRole === "review" && run.steps[i - 1]?.reviewRole === "review"),
  );
}

export function preview(run: Run, destination: string) {
  const { steps, hold } = run;
  const target = steps.findIndex((s) => s.name === destination);
  const step = steps[target];
  if (!step || !destinations(run).includes(step)) throw Error("Invalid recovery destination");
  const reaction = hold?.active?.name === destination;
  const atBarrier =
    hold && !hold.active && (run.status === "wait" || (run.status === "gate" && !run.findings) || hold.intervention);
  let cursor = atBarrier ? hold.after : steps.findIndex((s) => s.name === run.step);
  if (steps[cursor]?.reviewRole === "review") cursor = steps.findIndex((s) => s.reviewRole === "review");
  const start = Math.min(cursor, target);
  const rewindFloor = run.rewindFloor ?? (run.pastHolds ? 0 : cursor);
  const skipped = steps.slice(start, target).filter((s) => !s.name.includes("."));
  const crossed = [...(hold ? [hold] : []), ...run.remainingHolds].filter((h) => h.after <= target && !reaction);
  const barrier = crossed.find((h) => h.kind === "gate" || h.mergeGate);
  const gated = steps
    .slice(start, target)
    .find((s) => s.gate || s.batch?.phase === "preview" || s.batch?.phase === "revise" || s.review);
  const group = steps.slice(target, target + (step.reviewRole === "review" ? 2 : 1));
  const sessions = group.map(priorSession);
  let error: string | undefined;
  const posting = steps.find((s) => s.name === run.step && s.name.endsWith(".post"));
  if (posting && (!posting.batch || ["posting", "reconcile"].includes(posting.batch.phase)))
    error = "Stop posting and reconcile uncertain writes before moving.";
  else if (
    posting?.batch?.phase === "retry" &&
    (!posting.batch.publication || posting.batch.publication.pushing || posting.batch.publication.writing)
  )
    error = "Finish posting or verification with Retry before moving.";
  else if (posting?.batch?.phase === "revising") error = "Finish revising the missing posts before moving.";
  else if (target < rewindFloor)
    error = "Earlier Gates and Waits were not recorded for this Run. Cannot safely rewind.";
  else if (barrier)
    error = `Cannot cross Gate ${barrier.mergeGate ?? barrier.label}. Decide it first or return to a preceding Step.`;
  else if (gated) error = `Decide the Gate for ${gated.name} first or move to ${gated.name} to prepare it.`;
  else if (
    skipped.some(
      (s) =>
        s.reviewRoutes ||
        (s.reviewReturn && run.routing?.returns[s.reviewReturn - 1]?.work?.some((w) => w.destination === s.name)),
    )
  )
    error = "Finish the assigned changes and both routed reviews before moving ahead.";
  else if (step.reviewRole === "address" && steps.some((s) => s.reviewRole === "review" && s.status !== "done"))
    error = "Move to the review pair first. Both reviews must finish before address-review.";
  return {
    start,
    target,
    group,
    sessions,
    error,
    rewindFloor,
    restart: !atBarrier && target === cursor,
    resume:
      sessions.every(Boolean) &&
      group.every(
        (s) =>
          (s.status === "pending" || s.status === "skipped"
            ? s.attempts.findLast((a) => a.sessionId)?.status
            : s.status) === "done",
      ),
    interrupted: steps.filter((s) => ["running", "waiting"].includes(s.status) && s.sessionId),
    skipped: skipped.map((s) => s.name),
    affected: steps
      .slice(start)
      .filter((s) => s.handoff)
      .map((s) => s.name),
    bypassed: crossed.filter((h) => h.kind === "wait").map((h) => h.label),
    revisit: [
      ...steps.slice(target, cursor + 1).flatMap((s) => (s.gate ? [s.gate] : [])),
      ...(run.pastHolds ?? []).filter((h) => h.after > target).map((h) => h.mergeGate ?? h.label),
    ],
  };
}
