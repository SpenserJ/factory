import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { draft, results, type Batch, type Decision, type Kickoff, type RunStep } from "@factory/shared";
import { verifyTaskPr } from "./workspace.ts";

export function prPrompt(task: Kickoff) {
  return `
Draft exactly one github-pr item for ${task.primaryRepo}. Use open unless explicitly asked to update an existing PR. Start content with these lines, replacing placeholders, then a blank line and the full Markdown body:
Action: <open or update>
Head: factory/${task.id}
Base: <target branch>
Title: <PR title>`;
}

export function prProposal(task: Kickoff, batch: Batch) {
  const item = batch.items[0];
  const fields =
    item &&
    /^Action: (open|update)\nHead: (\S+)\nBase: (\S+)\nTitle: [^\n]*\S\n\n\s*\S/.exec(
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
    fields[2] !== `factory/${task.id}` ||
    fields[3] === fields[2]
  )
    throw Error(prPrompt(task));
  return { action: fields[1]!, base: fields[3]! };
}

export async function taskPrReceipt(task: Kickoff, batch: Batch, signal: AbortSignal) {
  const { base } = prProposal(task, batch);
  const receipt = batch.posted[0];
  if (receipt) return verifyTaskPr(task, receipt.url, signal, base);
}

export function remaining(batch: Batch) {
  return batch.items.filter((item) => item.include && !batch.posted.some((p) => p.id === item.id));
}

export function decide(batch: Batch, decision: Decision): Batch {
  const reconcile = batch.phase === "reconcile";
  if (reconcile !== (decision.action === "reconcile") || (decision.action === "send-back" && batch.phase !== "preview"))
    throw Error("Invalid Gate action");
  const pending = reconcile ? remaining(batch) : batch.items;
  if (decision.items.length !== pending.length) throw Error("Expected one decision per item");
  const posted = [...batch.posted];
  const items = pending.map((item, index) => {
    const edit = decision.items[index]!;
    if (edit.id !== item.id) throw Error("Draft changed");
    if (reconcile) {
      if (edit.note || edit.include === Boolean(edit.url)) throw Error("Confirm missing or provide a posted URL");
      if (edit.url) posted.push({ id: item.id, url: edit.url });
      return item;
    }
    if (edit.url) throw Error("Unexpected posted URL");
    return { ...item, include: edit.include, note: edit.note?.trim() || undefined };
  });
  return {
    items: reconcile ? batch.items : items,
    posted,
    phase: decision.action === "send-back" ? "preview" : "posting",
  };
}

export const postingDir = join(import.meta.dirname, "posting");

export function postingPrompt(batch: Batch) {
  const skill = join(postingDir, ".github/skills/factory-post/SKILL.md");
  return `/factory-post
This is a factory posting Step. Use the factory-post skill from ${skill}. If not listed, read that file directly. If unavailable, stop without posting.
Approved items for this attempt only:
${JSON.stringify(remaining(batch))}`;
}

function readDraft(dir: string) {
  return draft.parse(JSON.parse(readFileSync(join(dir, "DRAFT.json"), "utf8"))).items;
}

export function readBatch(step: RunStep, dir: string, status: string, header: unknown): Batch | undefined {
  const batch = step.batch;
  if (!batch) {
    if (status === "done" && (step.gate || existsSync(join(dir, "DRAFT.json"))))
      return { phase: "preview", items: readDraft(dir), posted: [] };
    return;
  }
  const { posted, missing, uncertain } = results.parse(header);
  const ids = new Set(remaining(batch).map((i) => i.id));
  for (const id of [...posted.map((p) => p.id), ...missing, ...uncertain])
    if (!ids.delete(id)) throw Error(`Unexpected or repeated post: ${id}`);
  if (ids.size || (status === "done") !== (!missing.length && !uncertain.length))
    throw Error("Account for every approved item. Use done only when all posts are confirmed.");
  const receipts = [...batch.posted, ...posted];
  if (uncertain.length) {
    if (status !== "failed") throw Error("Use failed for uncertain posts");
    return { ...batch, phase: "reconcile", posted: receipts };
  }
  if (status === "blocked") {
    const items = readDraft(dir);
    if (items.length !== missing.length || items.some((i) => !missing.includes(i.id)))
      throw Error("Revise exactly the missing IDs");
    return { phase: "revise", items, posted: receipts };
  }
  return { ...batch, phase: missing.length ? "retry" : "complete", posted: receipts };
}
