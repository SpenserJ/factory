import { z } from "zod";
import { text } from "./questions.ts";
import { location } from "./findings.ts";
import { defined } from "./defined.ts";

const repo = /^(?:https:\/\/github\.com\/)?[\w-]+\/[\w.-]+\/?$/;
const githubRef = /^[\w-]+\/[\w.-]+#[1-9]\d*$/;
const pull = /^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*(?:[/?#]\S*)?$/;
const issue = /^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/issues\/[1-9]\d*(?:[/?#]\S*)?$/;
function destination<T extends string>(kind: T, ...formats: RegExp[]) {
  return z.strictObject({
    kind: z.literal(kind),
    locator: text.refine((value) => formats.some((format) => format.test(value)), `Invalid ${kind} locator`),
  });
}
const target = z.discriminatedUnion("kind", [
  destination("github-issue", repo),
  destination("github-pr", repo),
  destination("github-issue-comment", githubRef, issue),
  destination("github-issue-update", githubRef, issue),
  destination("github-issue-close", githubRef, issue),
  destination("github-pr-comment", githubRef, pull),
  destination("github-pr-review-comment", githubRef, pull),
  destination("jira-comment", /^(?:https:\/\/[^/]+\/browse\/)?[A-Z][A-Z0-9_]*-[1-9]\d*\/?$/),
  destination("confluence-comment", /^(?:[1-9]\d*|https:\/\/[^/]+\/wiki\/\S+)$/),
  destination("slack-message", /^(?:[CDG][A-Z0-9]+(?::\d+\.\d+)?|https:\/\/[\w.-]+\.slack\.com\/archives\/\S+)$/),
]);
const item = z.strictObject({
  id: text,
  target,
  content: z.string().refine((value) => value.trim().length > 0),
  why: text,
  include: z.boolean().default(true),
  sourceFinding: text.optional(),
  location: location.optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
});
const splitTarget = destination("github-issue", /^[\w-]+\/[\w.-]+$/).extend({
  labels: z.array(text).refine((labels) => labels.includes("ready-for-agent")),
});
const slice = item.pick({ id: true, content: true, why: true, include: true }).extend({
  target: splitTarget,
  title: text,
  blockedBy: z.array(text),
});
export const splitDraft = z.strictObject({ items: z.array(slice).nonempty() });
export const draft = z.strictObject({
  items: z
    .array(item)
    .nonempty()
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, "Draft IDs must be unique"),
});
const receipt = z.strictObject({ id: text, url: z.url({ protocol: /^https?$/ }) });
const reviewEvent = z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]);
export const reviewDraft = z.strictObject({ event: reviewEvent, body: item.shape.content, why: text });
const review = z.strictObject({
  event: reviewEvent,
  comments: z.array(
    z.strictObject({
      path: text,
      line: z.int().positive(),
      side: z.enum(["LEFT", "RIGHT"]),
      start_line: z.int().positive().optional(),
      start_side: z.enum(["LEFT", "RIGHT"]).optional(),
      body: item.shape.content,
    }),
  ),
});
export const results = z.object({
  posted: z.array(receipt),
  missing: z.array(text),
  uncertain: z.array(text).default([]),
});
export const livePr = z.strictObject({ url: z.url(), title: z.string(), body: z.string() });
export const attachmentUrl = z
  .string()
  .regex(/^https:\/\/github\.com\/user-attachments\/(?:assets\/[\w-]+|files\/\d+\/[\w-][\w.-]*)$/);
export const attachments = z.array(
  z.strictObject({
    path: z.string(),
    digest: z.string(),
    type: z.string(),
    url: attachmentUrl.optional(),
    uploading: z.boolean().optional(),
  }),
);
export type Attachment = z.infer<typeof attachments>[number];
export const batch = z.strictObject({
  replies: z.literal(true).optional(),
  publication: z
    .strictObject({
      mode: z.enum(["every-time", "first-time"]),
      revision: z.string(),
      remote: z.string().nullable(),
      live: livePr.optional(),
      pushing: z.boolean().optional(),
      pushed: z.boolean().optional(),
      writing: z.boolean().optional(),
      number: z.int().positive().optional(),
    })
    .optional(),
  items: z.array(
    item.extend({
      attachments: attachments.optional(),
      target: z.union([splitTarget, target, destination("github-pr-review", githubRef)]),
      title: text.optional(),
      blockedBy: z.array(text).optional(),
      review: review.optional(),
      note: z.string().optional(),
    }),
  ),
  posted: z.array(receipt),
  phase: z.enum(["preview", "posting", "retry", "reconcile", "revise", "revising", "complete", "unpublished"]),
});
export type Batch = z.infer<typeof batch>;
export function remaining(batch: Batch) {
  return batch.items.filter((item) => item.include && !batch.posted.some((p) => p.id === item.id));
}

export const decision = z.strictObject({
  generation: z.int(),
  action: z.enum(["approve", "send-back", "reconcile"]),
  items: z.array(
    z.strictObject({
      id: text,
      include: z.boolean(),
      content: item.shape.content.optional(),
      event: reviewEvent.optional(),
      note: z.string().optional(),
      url: receipt.shape.url.optional(),
    }),
  ),
});
export type Decision = z.infer<typeof decision>;
export function splitApproval(batch: Batch, choices: Decision["items"]) {
  if (!batch.items[0]?.blockedBy) return;
  const changed = choices.some(
    (choice, i) => choice.note?.trim() || choice.include !== defined(batch.items[i]).include,
  );
  return changed && choices.some((choice) => choice.include) ? "send-back" : "approve";
}
export function pendingGate(batch: Batch | undefined) {
  return batch && ["preview", "revise", "reconcile"].includes(batch.phase) ? batch : undefined;
}
