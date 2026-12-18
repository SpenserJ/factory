import { z } from "zod";
import { text } from "./questions.ts";
import { location } from "./findings.ts";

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
export const batch = z.strictObject({
  items: z.array(
    item.extend({
      target: z.union([target, destination("github-pr-review", githubRef)]),
      review: review.optional(),
      note: z.string().optional(),
    }),
  ),
  posted: z.array(receipt),
  phase: z.enum(["preview", "posting", "retry", "reconcile", "revise", "complete"]),
});
export type Batch = z.infer<typeof batch>;
export const decision = z.strictObject({
  generation: z.int(),
  action: z.enum(["approve", "send-back", "reconcile"]),
  items: z.array(
    z.strictObject({
      id: text,
      include: z.boolean(),
      event: reviewEvent.optional(),
      note: z.string().optional(),
      url: receipt.shape.url.optional(),
    }),
  ),
});
export type Decision = z.infer<typeof decision>;
export function pendingGate(batch: Batch | undefined) {
  return batch && ["preview", "revise", "reconcile"].includes(batch.phase) ? batch : undefined;
}
