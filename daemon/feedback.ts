import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { defined, type Batch, type Run, type RunStep } from "@factory/shared";
import { github, reviewComments } from "./workspace.ts";
import { enqueueGroup, replyState } from "./merge.ts";
import { CheckError } from "./scheduler.ts";

const execute = promisify(execFile);

const entry = z.looseObject({
  id: z.int().positive(),
  pull_request_review_id: z.int().nullable().optional(),
  in_reply_to_id: z.int().positive().nullable().optional(),
});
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
  const handled = new Set<string>();
  for (const item of feedbackItems(run)) {
    handled.add(item.id);
    const receipt = item.receipt && githubReceipt(item.receipt);
    if (receipt) handled.add(receipt.id);
  }
  for (const step of [...run.steps, ...(run.retired ?? [])]) {
    for (const { url } of step.batch?.posted ?? []) {
      const receipt = githubReceipt(url);
      if (receipt?.pull && receipt.ref === current.pr) handled.add(receipt.id);
    }
  }
  const hold = enqueueGroup(
    current,
    "review-feedback",
    Object.keys(events).filter((id) => !handled.has(id)),
  );
  // A receipt may arrive after the comment was observed at a reconciliation Gate.
  if (handled.size && hold.pending) {
    const pending = hold.pending
      .map((group) =>
        group.event !== "review-feedback" ? group : { ...group, ids: group.ids.filter((id) => !handled.has(id)) },
      )
      .filter((group) => group.ids.length);
    return { ...hold, pending };
  }
  return hold;
}

function feedbackItems(run: Run) {
  return (run.routing?.feedback ?? []).flatMap((batch) => (batch.pr === run.hold?.pr ? batch.items : []));
}

export async function replyGate(run: Run, events: Discussion, signal: AbortSignal): Promise<Batch | undefined> {
  const ready = feedbackItems(run).filter((item) => item.state === "ready-for-response");
  if (!ready.length) return;
  const pr = defined(run.hold?.pr);
  const state = ready.some((item) => item.requests.length) ? await replyState(pr, signal, run) : undefined;
  if (typeof state === "string" && state !== "open") return;
  const items: Batch["items"] = [];
  for (const item of ready) {
    if (item.requests.length && (state !== "open" || item.confirmedRevision !== run.publicationReceipt?.revision))
      continue;
    const source = events[item.id];
    if (!source) continue;
    const root = source.in_reply_to_id ?? source.id;
    items.push({
      id: item.id,
      content: item.responsePlan,
      why: item.decision,
      include: true,
      target: item.id.startsWith("inline:")
        ? {
            kind: "github-pr-review-comment",
            locator: `https://github.com/${pr.replace("#", "/pull/")}#discussion_r${root}`,
          }
        : { kind: "github-pr-comment", locator: pr },
    });
  }
  if (!items.length) return;
  return { replies: true, phase: "preview", items, posted: [] };
}

type Reply = Batch["items"][number];

function checkReceipt(pr: string, item: Reply, url: string) {
  const receipt = githubReceipt(url);
  const inline = item.target.kind === "github-pr-review-comment";
  if (!receipt?.pull || receipt.ref !== pr || receipt.kind !== (inline ? "inline" : "comment"))
    throw Error(`Expected a reply permalink on ${pr}`);
  return receipt.id;
}

async function reconcileReply(run: Run, item: Reply, url: string | undefined, signal: AbortSignal) {
  const pr = defined(run.hold?.pr);
  const [events, viewer] = await Promise.all([discussion(pr, signal), github("user", signal)]);
  const seen = new Set(run.hold?.seen?.filter((e) => e.event === "review-feedback").map((e) => e.id));
  for (const plan of feedbackItems(run)) {
    const prior = plan.receipt && githubReceipt(plan.receipt);
    if (prior) seen.add(prior.id);
  }
  const user = z.object({ id: z.int().positive() });
  const author = user.parse(viewer);
  const matches = Object.entries(events).filter(([id, event]) => {
    if (
      seen.has(id) ||
      typeof event.body !== "string" ||
      event.body.replaceAll("\r\n", "\n").trim() !== item.content.trim() ||
      user.parse(event.user).id !== author.id
    )
      return false;
    return item.target.kind === "github-pr-comment"
      ? id.startsWith("comment:")
      : id.startsWith("inline:") && item.target.locator.endsWith(`#discussion_r${event.in_reply_to_id}`);
  });
  if (url) {
    const id = checkReceipt(pr, item, url);
    if (!matches.some(([key]) => key === id)) throw Error("Cannot verify the approved reply on GitHub");
  } else if (matches.length) throw Error("A matching reply exists. Record its permalink instead of retrying.");
}

export async function postReplies(
  run: Run,
  batch: Batch,
  signal: AbortSignal,
  checkpoint: (run: Run) => void,
): Promise<Run> {
  if (batch.phase !== "posting") throw Error("Edit replies directly before approving");
  const pr = defined(run.hold?.pr);
  const [repo, number] = pr.split("#");
  let next = structuredClone(run);
  const plans = feedbackItems(next);
  const plan = (item: Reply) => defined(plans.find((p) => p.id === item.id && p.state === "ready-for-response"));
  for (const item of batch.items) {
    const response = plan(item);
    response.responsePlan = item.content;
    response.replyHalt = undefined;
    if (!item.include) response.state = "skipped";
  }
  if (run.batch?.phase === "reconcile") {
    const item = defined(batch.items[0]);
    const url = batch.posted[0]?.url;
    await reconcileReply(run, item, url, signal);
    if (url) {
      const response = plan(item);
      response.state = "posted";
      response.receipt = url;
    }
  } else {
    const selected = batch.items.filter((i) => i.include);
    for (const [index, item] of selected.entries()) {
      const response = plan(item);
      const state = await replyState(pr, signal, response.requests.length ? run : undefined).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof CheckError || error instanceof SyntaxError) return "unknown";
        throw error;
      });
      if (state !== "open") {
        for (const unsent of selected.slice(index)) {
          const held = plan(unsent);
          if (state === "clear") held.replyHalt = "PR merged. No further replies will be sent.";
          else if (state === "closed") held.replyHalt = "PR closed. Reopen it and retry for fresh approval.";
          else {
            const reason =
              typeof state === "object"
                ? `The PR ${state.mismatch} no longer matches the confirmed publication.`
                : "Could not verify that the expected PR is open.";
            const action = held.requests.length
              ? "Restore the confirmed publication or republish"
              : "Verify the PR is open";
            held.replyHalt = `${reason} ${action} for fresh approval.`;
          }
        }
        break;
      }
      signal.throwIfAborted();
      // Persist only the write at risk. After interruption, untouched replies get fresh approval.
      next = {
        ...next,
        generation: next.generation + 1,
        batch: { replies: true, phase: "reconcile", posted: [], items: [item] },
      };
      checkpoint(structuredClone(next));
      const path =
        item.target.kind === "github-pr-comment"
          ? `issues/${number}/comments`
          : `pulls/${number}/comments/${item.target.locator.split("#discussion_r")[1]}/replies`;
      const { stdout } = await execute(
        "gh",
        ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/${path}`, "-f", `body=${item.content}`],
        { signal, timeout: 30000 },
      );
      const receipt = z.object({ id: z.int().positive(), html_url: z.url() }).parse(JSON.parse(stdout));
      if (checkReceipt(pr, item, receipt.html_url).split(":")[1] !== String(receipt.id))
        throw Error("Mismatched reply ID");
      response.receipt = receipt.html_url;
      response.state = "posted";
      if (index + 1 < selected.length) {
        next = {
          ...next,
          generation: next.generation + 1,
          batch: { replies: true, phase: "preview", posted: [], items: selected.slice(index + 1) },
        };
        checkpoint(structuredClone(next));
      }
    }
  }
  return { ...next, status: "wait", generation: next.generation + 1, batch: undefined, poll: undefined };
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
