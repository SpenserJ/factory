import { z } from "zod";
import type { Batch, Run, RunStep } from "@factory/shared";
import { reviewComments } from "./workspace.ts";
import { enqueueGroup } from "./merge.ts";
import { defined } from "@factory/shared";

const entry = z.looseObject({ id: z.int().positive(), pull_request_review_id: z.int().nullable().optional() });
const review = entry.extend({ state: z.string(), submitted_at: z.string().nullable().optional() });
type Discussion = Record<string, z.infer<typeof entry>>;

export async function discussion(pr: string, signal: AbortSignal) {
  const comments = await reviewComments(pr, signal);
  const number = pr.split("#")[1];
  const events: Discussion = {};
  const pending = new Set<number>();
  for (const item of entry.array().parse(comments[`issues/${number}/comments`])) events[`comment:${item.id}`] = item;
  for (const item of review.array().parse(comments[`pulls/${number}/reviews`])) {
    if (item.state === "PENDING" || !item.submitted_at) pending.add(item.id);
    // Bodyless COMMENTED reviews only wrap inline comments, which are collected separately.
    else if (item.state !== "COMMENTED" || item.body) events[`review:${item.id}`] = item;
  }
  for (const item of entry.array().parse(comments[`pulls/${number}/comments`]))
    if (!item.pull_request_review_id || !pending.has(item.pull_request_review_id)) events[`inline:${item.id}`] = item;
  return events;
}

export function githubReceipt(url: string) {
  const match =
    /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/(pull|issues)\/([1-9]\d*)(?:\/files)?#(issuecomment-|discussion_r|pullrequestreview-)([1-9]\d*)$/.exec(
      url.toLowerCase(),
    );
  if (!match) return;
  const kind = match[4] === "discussion_r" ? "inline" : match[4] === "issuecomment-" ? "comment" : "review";
  return { ref: `${match[1]}#${match[3]}`, pull: match[2] === "pull", kind, id: `${kind}:${match[5]}` };
}

export function collectFeedback(run: Run, events: Discussion) {
  const current = defined(run.hold);
  const posted = new Set<string>();
  for (const step of [...run.steps, ...(run.retired ?? [])]) {
    for (const { url } of step.batch?.posted ?? []) {
      const receipt = githubReceipt(url);
      if (receipt?.pull && receipt.ref === current.pr) posted.add(receipt.id);
    }
  }
  const hold = enqueueGroup(
    current,
    "review-feedback",
    Object.keys(events).filter((id) => !posted.has(id)),
  );
  // A receipt may arrive after the comment was observed at a reconciliation Gate.
  if (posted.size && hold.pending) {
    const pending = hold.pending
      .map((group) =>
        group.event !== "review-feedback" ? group : { ...group, ids: group.ids.filter((id) => !posted.has(id)) },
      )
      .filter((group) => group.ids.length);
    return { ...hold, pending };
  }
  return hold;
}

type Plans = NonNullable<RunStep["accepted"]>["plans"];

export function validatePlans(ids: string[], plans: Plans, routes: NonNullable<RunStep["routes"]>) {
  const missing = new Set(ids);
  for (const item of plans ?? []) {
    if (!missing.delete(item.id)) throw Error(`Unknown or duplicate decision: ${item.id}`);
    if (item.noReply && item.requests.length) throw Error(`Cannot dismiss requested work: ${item.id}`);
    const outcomes = new Set<string>();
    for (const { outcome } of item.requests) {
      if (!Object.hasOwn(routes, outcome)) throw Error(`Undeclared outcome: ${outcome}`);
      if (outcomes.has(outcome)) throw Error(`Duplicate outcome for ${item.id}: ${outcome}`);
      outcomes.add(outcome);
    }
  }
  if (missing.size) throw Error(`Missing plans: ${[...missing].join(", ")}`);
}

export function validateFeedback(ids: string[], decisions: string[], pr: string, batch?: Batch) {
  const missing = new Set(ids);
  for (const line of decisions) {
    const match = /^- ((?:comment|inline|review):\d+) (fix|reply|dismiss):\s*\S/.exec(line);
    if (match && !missing.delete(defined(match[1]))) throw Error(`Unknown or duplicate decision: ${match[1]}`);
  }
  if (missing.size) throw Error(`Missing decisions: ${[...missing].join(", ")}`);
  const base = `https://github.com/${pr.replace("#", "/pull/")}`;
  for (const { target } of batch?.items ?? []) {
    const url = target.locator.toLowerCase();
    if (target.kind === "github-pr-comment" && (url === pr || url === base)) continue;
    if (
      target.kind === "github-pr-review-comment" &&
      url.startsWith(`${base}#discussion_r`) &&
      /^\d+$/.test(url.slice(`${base}#discussion_r`.length))
    )
      continue;
    throw Error(`Draft only PR comments or thread replies on ${pr}`);
  }
}
