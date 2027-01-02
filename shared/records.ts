import { z } from "zod";
import { question, text } from "./questions.ts";
import { batch, attachments, livePr, pendingGate } from "./posts.ts";
import { reaction, reactionEvent, routes, trigger } from "./pipelines.ts";
import { findings, selections, roundFindings, responses } from "./findings.ts";
import { handoffFields } from "./fields.ts";

const workspace = z.string().trim().min(1).optional();
export const start = z.strictObject({ workspace: workspace.nullable() });
export const input = z.strictObject({ workspace, pipeline: z.string(), args: z.array(z.string()) });
const request = z.strictObject({
  wayfinder: z.enum(["chart", "ticket"]).optional(),
  number: z.int().positive().default(1),
  workspace,
  workspaceOwnership: z.enum(["factory", "adopted"]).optional(),
  error: z.string().optional(),
  id: z.uuid(),
  pipeline: z.string(),
  params: z.record(z.string(), z.string()),
  inputsSnapshotted: z.literal(true).optional(),
  key: z.record(z.string(), z.string()),
  reviewTarget: z.string().optional(),
  pulls: z.array(z.string().regex(/^[\w-]+\/[\w.-]+#[1-9]\d*$/)).optional(),
});
const recovery = {
  error: z.string().optional(),
  failures: z.int().positive().optional(),
  nextCheck: z.int().optional(),
};
const activationItem = z.strictObject({
  id: z.uuid(),
  selection: z.int().positive(),
  claim: z
    .strictObject({
      login: z.string().min(1),
      key: z.record(z.string(), z.string()),
      state: z.enum(["assigning", "uncertain", "verified", "releasing", "released", "rejected"]),
    })
    .optional(),
  result: z.enum(["pending", "skipped", "accepted", "failed"]),
  task: z.uuid().optional(),
  ...recovery,
});
const activationFields = z.strictObject({
  id: z.uuid(),
  trigger: z.string(),
  rule: trigger,
  order: z.int().nonnegative().optional(),
  poll: z
    .strictObject({
      result: z.enum(["empty", "skipped", "error"]),
      nextCheck: z.number(),
      failures: z.int().nonnegative(),
    })
    .optional(),
  items: z.array(activationItem).optional(),
  selection: z.int().positive().optional(),
  task: z.uuid().optional(),
  ...recovery,
  result: z.enum(["pending", "empty", "skipped", "accepted", "failed", "cancelled"]),
});
const activation = activationFields.extend({ sourceRun: z.uuid() });
export const scheduled = activationFields.extend({ scheduledAt: z.int() });
export type Activation =
  (z.infer<typeof activation> & { scheduledAt?: never }) | (z.infer<typeof scheduled> & { sourceRun?: never });
const status = z.enum(["running", "waiting", "done", "blocked", "failed", "cancelled", "gate", "wait"]);
export const returnDetails = z.strictObject({ outcome: text, reason: text, revision: text, evidence: text });
const change = z.strictObject({ outcome: text, instructions: text });
const feedbackItem = z.strictObject({
  id: text,
  decision: text,
  responsePlan: text,
  requests: z.array(change),
  noReply: z.literal(true).optional(),
});
export const feedbackPlans = z.array(feedbackItem).min(1);
const feedbackBatch = z.strictObject({
  source: text,
  pr: text,
  revision: text,
  reason: text,
  items: z.array(
    feedbackItem.extend({
      requests: z.array(change.extend({ destination: text, delivered: z.boolean() })),
      state: z.enum(["awaiting-publication", "ready-for-response", "no-reply"]),
    }),
  ),
});
const workflow = z.strictObject({ id: z.int().positive(), run: z.int().positive() });
const eventBatch = z.strictObject({
  event: reactionEvent.shape.event,
  ids: z.array(z.string()),
  workflow: workflow.optional(),
});
const returnRequest = z.strictObject({
  ...returnDetails.shape,
  source: z.string(),
  destination: z.string(),
  work: z.array(z.strictObject({ reviewer: text, destination: text, finding: roundFindings.element })).optional(),
  guidance: z.string().optional(),
  trigger: eventBatch.extend({ pr: z.string() }).optional(),
});
const reviewResult = {
  roundFindings: roundFindings.optional(),
  responses: responses.optional(),
};
const attempt = z.strictObject({
  ...reviewResult,
  reviewSha: z.string().optional(),
  reviewInputs: z.string().optional(),
  visit: z
    .strictObject({
      returnNumber: z.int().positive(),
      resumeId: z.string().optional(),
      continuity: z.enum(["fresh", "resume", "resumed", "reused"]),
    })
    .optional(),
  recovery: z
    .strictObject({ note: z.string(), bypassed: z.array(z.string()), mode: z.enum(["resume", "fresh"]) })
    .optional(),
  sessionId: z.string(),
  error: z.string().optional(),
  folder: z.string().optional(),
  status,
  log: z.string(),
  handoff: z.string().optional(),
  batch: batch.optional(),
  findings: findings.optional(),
  selections: selections.optional(),
});
const runStep = attempt.extend({
  handoffFields: handoffFields.optional(),
  reviewRoutes: routes.optional(),
  reviewReturn: z.int().positive().optional(),
  routes: z
    .preprocess((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.entries(value).map(([outcome, route]) => [
          outcome,
          typeof route === "string" ? { target: route, description: `Request ${outcome}.` } : route,
        ]),
      );
    }, routes)
    .optional(),
  accepted: z
    .strictObject({
      ...reviewResult,
      status: z.enum(["done", "blocked", "failed"]),
      handoff: z.string(),
      batch: batch.optional(),
      findings: findings.optional(),
      returnRequest: returnDetails.optional(),
      plans: feedbackPlans.optional(),
      rerun: text.optional(),
      prUrl: z.url().optional(),
    })
    .optional(),
  onRevisit: z.enum(["resume", "fresh"]).optional(),
  review: z.boolean().optional(),
  draftReview: z.boolean().optional(),
  reviewRole: z.enum(["review", "address"]).optional(),
  ownPr: z.enum(["every-time", "first-time"]).optional(),
  findingIds: z.array(z.string()).optional(),
  gate: z.string().optional(),
  feedback: z.string().optional(),
  name: z.string(),
  prompt: z.string(),
  originalPrompt: z.string(),
  model: z.string().optional(),
  skipHandoffs: z.array(z.string()).optional(),
  contract: z.string().optional(),
  folder: z.string(),
  sessionId: z.string().optional(),
  status: status.or(z.enum(["pending", "skipped"])),
  attempts: z.array(attempt),
});
export type RunStep = z.infer<typeof runStep>;
const hold = z.strictObject({
  bypassReason: z.string().optional(),
  kind: z.enum(["gate", "wait"]),
  label: z.string(),
  after: z.int(),
  mergeGate: z.string().optional(),
  pr: z.string().optional(),
  reactions: z.array(reaction).optional(),
  source: z.string().optional(),
  pending: z.array(eventBatch.extend({ due: z.number() })).optional(),
  active: eventBatch.extend({ name: z.string() }).optional(),
  decision: eventBatch
    .extend({
      request: returnDetails.optional(),
      plans: feedbackPlans.optional(),
      rerun: text.optional(),
      handled: text.optional(),
      interrupted: z.boolean().optional(),
    })
    .optional(),
  seen: z.array(reactionEvent).optional(),
  intervention: status.optional(),
  issue: z.string().optional(),
  intervalSeconds: z.int().positive().optional(),
});
const kickoff = request.omit({ error: true }).extend({
  runId: z.uuid(),
  workspace: z.string(),
  startingSha: z.string(),
  checkout: z.string().optional(),
  attachmentRoot: z.string().optional(),
  previousReviewSha: z.string().optional(),
  brief: z.string(),
  primaryRepo: z.string().optional(),
  priorInputs: z.array(z.string()),
});
const allowance = z.strictObject({ limit: z.int().positive(), remaining: z.int().nonnegative() });
const routing = z.strictObject({
  feedback: z.array(feedbackBatch).optional(),
  bySource: z.record(z.string(), allowance),
  events: z
    .array(
      eventBatch.extend({
        pr: z.string(),
        disposition: z.enum(["reserved", "rerun", "uncertain", "stale", "handled"]),
        reason: text,
      }),
    )
    .optional(),
  returns: z.array(returnRequest),
  pending: returnRequest.optional(),
});
const position = z.strictObject({
  publicationReceipt: livePr
    .extend({ base: z.string(), revision: z.string(), granted: z.boolean(), attachments: attachments.optional() })
    .optional(),
  routing: routing.optional(),
  rewindFloor: z.int().nonnegative().optional(),
  pastHolds: z.array(hold).optional(),
  retired: z.array(runStep).optional(),
  hold: hold.optional(),
  remainingHolds: z.array(hold),
});
const progress = attempt.extend(position.shape).extend({
  prUrl: z.url().optional(),
  activations: z.array(activation).optional(),
  triggerError: z.string().optional(),
  poll: z
    .strictObject({
      result: z.enum(["blocked", "unknown", "error", "open"]),
      error: z.string().optional(),
      blockers: z.array(z.string()).optional(),
      readiness: z
        .strictObject({
          sha: z.string(),
          review: z.string(),
          mergeStatus: z.string(),
          threads: z.array(z.strictObject({ path: z.string(), url: z.url() })),
        })
        .optional(),
      failures: z.int(),
      nextCheck: z.number(),
    })
    .optional(),
  archived: z.boolean().optional(),
  archiveRefusal: z
    .strictObject({
      id: z.uuid(),
      message: z.string(),
      canForce: z.boolean(),
      reason: z.string().optional(),
    })
    .optional(),
  step: z.string(),
  contract: z.string().optional(),
  steps: z.array(runStep).min(1),
  generation: z.int().nonnegative(),
  prompt: z.string(),
  attempts: z.array(attempt).optional(),
  questions: z.array(question).optional(),
  stalled: z.boolean().optional(),
  stopped: z.boolean().optional(),
  updatedAt: z.int().optional(),
  waitingSince: z.record(z.string(), z.int()).optional(),
});
export const paused = z.array(request);
export type RequestRecord = z.infer<typeof request>;
export type Kickoff = z.infer<typeof kickoff>;
const savedRun = z.strictObject({ kickoff, progress });
const sharedLimitRun = savedRun.extend({
  progress: progress.extend({ routing: routing.omit({ bySource: true }).extend(allowance.shape) }),
});
type SavedRun = z.infer<typeof savedRun>;

export function runView({ kickoff: { brief, ...facts }, progress: { prompt, ...state } }: SavedRun) {
  return { ...facts, ...state, inputs: { brief, prompt } };
}
export type Run = ReturnType<typeof runView>;

// Project the flat browser and CLI view by schema, without a second list of fields to keep in sync.
const facts = kickoff.strip();
const state = progress.strip();
const cursor = position.strip();

function kickoffFor(run: Run) {
  return facts.parse({ ...run, brief: run.inputs.brief });
}

export function recoverInputs(run: Run) {
  return { kickoff: kickoffFor(run), progress: cursor.parse(run) };
}

export function serializeRun(run: Run) {
  return JSON.stringify({ kickoff: kickoffFor(run), progress: state.parse({ ...run, prompt: run.inputs.prompt }) });
}

export function restoreRun(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  const result = savedRun.safeParse(value);
  if (result.success) return runView(result.data);

  const legacy = sharedLimitRun.safeParse(value);
  if (!legacy.success) return;
  const { kickoff, progress } = legacy.data;
  const { limit, remaining, ...history } = progress.routing;
  const bySource = Object.fromEntries(
    progress.steps.filter((s) => s.routes).map((s) => [s.name, { limit, remaining }]),
  );
  return runView({ kickoff, progress: { ...progress, routing: { ...history, bySource } } });
}

export function needs(run: Run) {
  if (run.questions?.length)
    return run.questions.map((question) => ({
      id: question.id,
      kind: "Question" as const,
      count: question.items.length || 1,
    }));
  const gate = pendingGate(run.batch);
  const kind =
    gate || run.status === "gate"
      ? "Gate"
      : run.status === "failed"
        ? "Failure"
        : run.status === "blocked"
          ? "Blocked"
          : undefined;
  if (!kind) return [];
  return [
    {
      id: `${run.number}:${run.generation}:${kind}:${gate?.phase ?? ""}`,
      kind,
      count: gate?.items.length || run.findings?.length || 1,
    },
  ] as const;
}
