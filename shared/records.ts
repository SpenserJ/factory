import { z } from "zod"
import { question } from "./questions.ts"
import { batch, pendingGate } from "./posts.ts"
import { trigger } from "./pipelines.ts"

const workspace = z.string().trim().min(1).optional()
export const start = z.strictObject({ workspace: workspace.nullable() })
export const input = z.strictObject({ workspace, pipeline: z.string(), args: z.array(z.string()) })
const request = z.strictObject({
  number: z.int().positive().default(1),
  workspace,
  workspaceOwnership: z.enum(["factory", "adopted"]).optional(),
  error: z.string().optional(),
  id: z.uuid(), pipeline: z.string(), params: z.record(z.string(), z.string()),
  key: z.record(z.string(), z.string()),
  reviewTarget: z.string().optional(),
})
const activation = z.strictObject({
  id: z.uuid(), trigger: z.string(), sourceRun: z.uuid(), rule: trigger,
  selection: z.int().positive().optional(), task: z.uuid().optional(), error: z.string().optional(),
  result: z.enum(["pending", "empty", "skipped", "accepted", "failed"]),
})
export type Activation = z.infer<typeof activation>
const status = z.enum(["running", "waiting", "done", "blocked", "failed", "cancelled", "gate", "wait"])
const attempt = z.strictObject({
  sessionId: z.string(), error: z.string().optional(), folder: z.string().optional(),
  status, log: z.string(),
  handoff: z.string().optional(),
  batch: batch.optional(),
})
const runStep = attempt.extend({
  gate: z.string().optional(), feedback: z.string().optional(),
  name: z.string(), prompt: z.string(), originalPrompt: z.string(), model: z.string().optional(),
  skipHandoffs: z.array(z.string()).optional(), contract: z.string().optional(), folder: z.string(),
  sessionId: z.string().optional(), status: status.or(z.literal("pending")), attempts: z.array(attempt),
})
export type RunStep = z.infer<typeof runStep>
const hold = z.strictObject({
  kind: z.enum(["gate", "wait"]), label: z.string(), after: z.int(),
  issue: z.string().optional(), intervalSeconds: z.int().positive().optional(),
})
export const runSchema = request.extend(attempt.shape).extend({
  runId: z.uuid().optional(),
  primaryRepo: z.string().optional(),
  activations: z.array(activation).optional(),
  triggerError: z.string().optional(),
  priorInputs: z.array(z.string()).optional(),
  hold: hold.optional(), remainingHolds: z.array(hold).optional(),
  poll: z.strictObject({
    result: z.enum(["blocked", "unknown", "error"]), error: z.string().optional(),
    failures: z.int(), nextCheck: z.number(),
  }).optional(),
  archived: z.boolean().optional(),
  archiveRefusal: z.strictObject({
    id: z.uuid(), message: z.string(), canForce: z.boolean(), reason: z.string().optional(),
  }).optional(),
  workspace: z.string(), startingSha: z.string(), step: z.string(),
  contract: z.string().optional(),
  steps: z.array(runStep).optional(), generation: z.int().optional(),
  inputs: z.strictObject({ brief: z.string(), prompt: z.string() }).optional(),
  attempts: z.array(attempt).optional(),
  questions: z.array(question).optional(),
  stalled: z.boolean().optional(),
  stopped: z.boolean().optional(),
  updatedAt: z.int().optional(),
  waitingSince: z.record(z.string(), z.int()).optional(),
})
export const paused = z.array(request)
export type RequestRecord = z.infer<typeof request>
export type Run = z.infer<typeof runSchema>

export function needs(run: Run) {
  if (run.questions?.length) return run.questions.map(question => ({
    id: question.id, kind: "Question" as const, count: question.items.length || 1,
  }))
  const gate = pendingGate(run.batch)
  const kind = gate || run.status === "gate" ? "Gate" :
    run.status === "failed" ? "Failure" : run.status === "blocked" ? "Blocked" : undefined
  if (!kind) return []
  return [{ id: `${run.number}:${run.generation ?? 0}:${kind}:${gate?.phase ?? ""}`,
    kind, count: gate?.items.length || 1 }] as const
}
