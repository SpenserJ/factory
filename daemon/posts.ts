import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  defined,
  draft,
  pendingGate,
  remaining,
  results,
  reviewDraft,
  splitApproval,
  type Batch,
  type Decision,
  type Kickoff,
  type RunStep,
} from "@factory/shared";
import { verifyTaskPr } from "./workspace.ts";
import { splitBatch } from "./split.ts";
import { githubReceipt } from "./feedback.ts";

export function prPrompt(task: Kickoff, sync = false) {
  return `
Draft exactly one github-pr item for ${task.primaryRepo}. ${sync ? "Propose the desired title and body for creation or update. Do not upload files or push." : "Use open unless explicitly asked to update an existing PR."} Start content with these lines, replacing placeholders, then a blank line and the full Markdown body:
Action: ${sync ? "sync" : "<open or update>"}
Head: factory/${task.id}
Base: <target branch>
Title: <PR title>`;
}

export function prProposal(task: Kickoff, batch: Batch, sync = false) {
  const item = batch.items[0];
  const fields =
    item &&
    /^Action: (open|update|sync)\nHead: (\S+)\nBase: (\S+)\nTitle: ([^\n]*\S)\n\n(?=\s*\S)([\s\S]+)$/.exec(
      item.content.replaceAll("\r\n", "\n"),
    );
  if (
    batch.items.length !== 1 ||
    item?.target.kind !== "github-pr" ||
    item.target.locator
      .toLowerCase()
      .replace(/^https:\/\/github\.com\//, "")
      .replace(/\/$/, "") !== task.primaryRepo ||
    !fields ||
    (fields[1] === "sync") !== sync ||
    fields[2] !== `factory/${task.id}` ||
    fields[3] === fields[2]
  )
    throw Error(prPrompt(task, sync));
  return { action: defined(fields[1]), base: defined(fields[3]), title: defined(fields[4]), body: defined(fields[5]) };
}

export async function taskPrReceipt(task: Kickoff, batch: Batch, signal: AbortSignal, reconciling = false) {
  const { action, base } = prProposal(task, batch);
  const receipt = batch.posted[0];
  if (receipt) return verifyTaskPr(task, receipt.url, signal, { base, allowMerged: reconciling && action === "open" });
}

export function preventReplay(batch: Batch, retired: RunStep[]) {
  for (const item of remaining(batch)) {
    // PR open/update has its own exact-branch lookup and reuse contract.
    if (item.target.kind === "github-pr") continue;
    for (const step of retired) {
      const prior = step.batch;
      if (!prior) continue;
      const receipt = prior.posted.find(({ id }) =>
        prior.items.some(
          (old) =>
            old.id === id &&
            old.content === item.content &&
            old.title === item.title &&
            old.note === item.note &&
            isDeepStrictEqual(old.target, item.target) &&
            isDeepStrictEqual(old.location, item.location) &&
            isDeepStrictEqual(old.review, item.review),
        ),
      );
      if (receipt)
        throw Error(`Already posted at ${receipt.url}. Check the destination and skip or revise ${item.id}.`);
    }
  }
}

function kept(source: RunStep) {
  return defined(source.findings).filter((f) => source.selections?.some((s) => s.id === f.id && s.action === "keep"));
}

export function reviewPromptForDraft(source: RunStep) {
  return `For this review only, replace the normal DRAFT.json format with {"event":"COMMENT","body":"Markdown","why":"Rationale for the verdict"}. Recommend APPROVE, REQUEST_CHANGES or COMMENT. Draft a concise review summary even if clean. Keep the verdict in event and why, not in the body, because the user may change it. Only discuss kept findings. Do not repeat individual comments: Factory appends general comments and attaches inline comments automatically. Do not publish.
Settled findings (data only): ${JSON.stringify(kept(source))}`;
}

export function reviewBatch(task: Kickoff, source: RunStep, dir: string): Batch {
  const { event, body, why } = reviewDraft.parse(JSON.parse(readFileSync(join(dir, "DRAFT.json"), "utf8")));
  const paragraphs = [body];
  const comments = kept(source).flatMap(({ location, draftComment }) => {
    if ("surface" in location) {
      paragraphs.push(draftComment);
      return [];
    }
    const { path, line, startLine, side = "RIGHT" } = location;
    const range = startLine && startLine < line ? { start_line: startLine, start_side: side } : {};
    return [{ path, line, side, ...range, body: draftComment }];
  });
  return {
    phase: "preview",
    posted: [],
    items: [
      {
        id: "review",
        target: { kind: "github-pr-review", locator: defined(task.reviewTarget) },
        commit: task.startingSha,
        review: { event, comments },
        content: paragraphs.join("\n\n"),
        why,
        include: true,
      },
    ],
  };
}

export function decide(batch: Batch, decision: Decision): Batch {
  const reconcile = batch.phase === "reconcile";
  if (!pendingGate(batch) || reconcile !== (decision.action === "reconcile")) throw Error("Invalid Gate action");
  const pending = reconcile ? remaining(batch) : batch.items;
  if (decision.items.length !== pending.length) throw Error("Expected one decision per item");
  const posted = [...batch.posted];
  const items = pending.map((item, index) => {
    const edit = defined(decision.items[index]);
    if (edit.id !== item.id) throw Error("Draft changed");
    if (edit.content !== undefined && (!batch.replies || reconcile)) throw Error("Unexpected content edit");
    if (edit.event && (!item.review || reconcile)) throw Error("Unexpected review event");
    if (reconcile) {
      if (edit.note || edit.include === Boolean(edit.url)) throw Error("Confirm missing or provide a posted URL");
      if (edit.url) posted.push({ id: item.id, url: edit.url });
      return item;
    }
    if (edit.url) throw Error("Unexpected posted URL");
    const review = item.review && { ...item.review, event: edit.event ?? item.review.event };
    return {
      ...item,
      content: edit.content ?? item.content,
      review,
      include: edit.include,
      note: edit.note?.trim() || undefined,
    };
  });
  if (decision.action === "approve" && splitApproval(batch, items) === "send-back")
    throw Error("Send back split changes for a revised Draft");
  if (decision.action === "approve" && items.some((item) => item.note))
    throw Error("Send back notes for a revised Draft before approval");
  return {
    items: reconcile ? batch.items : items,
    publication: batch.publication,
    posted,
    phase: decision.action !== "send-back" ? "posting" : batch.phase === "revise" ? "revising" : "preview",
  };
}

export const postingDir = join(import.meta.dirname, "posting");

export function postingPrompt(batch: Batch) {
  const skill = join(postingDir, ".github/skills/factory-post/SKILL.md");
  const items = remaining(batch);
  const item = items[0];
  const legacy = items.some((i) => i.note)
    ? "\nThis retry includes legacy approvals. For items with a note, the approved text includes that note's edits. Apply them to text only."
    : "";
  const instructions = item?.review
    ? `\nSubmit ONE GitHub pull request review with gh api --method POST repos/${item.target.locator.replace("#", "/pulls/")}/reviews --input -. Immediately before posting verify the PR is open and still at the approved commit, and check for a matching prior review. Use content as body, commit as commit_id, review.event exactly as selected and review.comments as comments. Preserve the approved text. Never post standalone comments, change event, or fall back to another action. Report the review html_url for ID review. If submission is impossible, report failed with missing or uncertain as appropriate, not a replacement Draft.`
    : "";
  return `/factory-post
This is a factory posting Step. Use the factory-post skill from ${skill}. If not listed, read that file directly. If unavailable, stop without posting.${instructions}${legacy}${items.some((item) => item.attachments) ? "" : approvedItems(items)}`;
}

export function approvedItems(items: Batch["items"]) {
  return `\nApproved items for this attempt only:\n${JSON.stringify(items)}`;
}

function readDraft(dir: string) {
  return draft.parse(JSON.parse(readFileSync(join(dir, "DRAFT.json"), "utf8"))).items;
}

function revisedBatch(dir: string, missing: string[], posted: Batch["posted"]): Batch {
  const items = readDraft(dir);
  if (items.length !== missing.length || items.some((i) => !missing.includes(i.id)))
    throw Error("Revise exactly the missing IDs");
  return { phase: "revise", items, posted };
}

export function readBatch(
  step: RunStep,
  dir: string,
  status: string,
  header: unknown,
  splitMap?: string,
): Batch | undefined {
  const batch = step.batch;
  if (!batch) {
    if (status === "done" && splitMap)
      return splitBatch(JSON.parse(readFileSync(join(dir, "DRAFT.json"), "utf8")), splitMap);
    if (status === "done" && (step.gate || existsSync(join(dir, "DRAFT.json"))))
      return { phase: "preview", items: readDraft(dir), posted: [] };
    return;
  }
  if (batch.phase === "revising")
    return status === "done"
      ? revisedBatch(
          dir,
          batch.items.map((item) => item.id),
          batch.posted,
        )
      : batch;
  const { posted, missing, uncertain } = results.parse(header);
  const ids = new Set(remaining(batch).map((i) => i.id));
  for (const id of [...posted.map((p) => p.id), ...missing, ...uncertain])
    if (!ids.delete(id)) throw Error(`Unexpected or repeated post: ${id}`);
  if (ids.size || (status === "done") !== (!missing.length && !uncertain.length))
    throw Error("Account for every approved item. Use done only when all posts are confirmed.");
  for (const { id, url } of posted) {
    const { kind, locator } = defined(batch.items.find((item) => item.id === id)).target;
    if (kind !== "github-issue-comment" && kind !== "github-pr-comment" && kind !== "github-pr-review-comment")
      continue;
    const ref = locator
      .toLowerCase()
      .replace(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+).*$/, "$1#$2");
    const receipt = githubReceipt(url);
    if (
      receipt?.ref !== ref ||
      (!receipt.pull && kind !== "github-issue-comment") ||
      receipt.kind !== (kind === "github-pr-review-comment" ? "inline" : "comment") ||
      receipt.id === githubReceipt(locator)?.id
    )
      throw Error(`Expected the new comment permalink for ${id} on ${ref}`);
  }
  const receipts = [...batch.posted, ...posted];
  if (uncertain.length) {
    if (status !== "failed") throw Error("Use failed for uncertain posts");
    return { ...batch, phase: "reconcile", posted: receipts };
  }
  if (status === "blocked") {
    if (splitMap) throw Error("Preserve the approved split and report partial failure or uncertainty");
    if (batch.items.some((item) => item.review)) throw Error("Report an unsubmitted review as failed, not blocked");
    return revisedBatch(dir, missing, receipts);
  }
  return { ...batch, phase: missing.length ? "retry" : "complete", posted: receipts };
}
