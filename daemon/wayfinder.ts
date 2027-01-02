import type { Batch, Kickoff, Run } from "@factory/shared";
import { defined } from "@factory/shared";

export const planningRules = `Planning only. Never merge, implement, create or push a branch, open a PR, or queue Tasks yourself. Use GitHub alone for decisions between Tasks. Never change issue status except an explicitly approved close in a factory posting Step. Use owner/repo for github-issue and owner/repo#N for github-issue-comment, github-issue-update and github-issue-close.`;

export function planningPost(task: Kickoff, batch: Batch) {
  return `Wayfinder: only perform IDs in this attempt. ${task.wayfinder === "chart" ? "Create the map before its children." : `Use existing map ${task.params.map}.`}
Create selected child- issues as native GitHub sub-issues of the map. Verify each link before reporting success. Record plain GitHub issue URLs for map and children. Never duplicate a partially linked issue.
For a ticket, post the resolution comment, then append the decision with the comment permalink to the latest map body, preserving concurrent decisions. Close only after all other approved items are confirmed. Report the comment permalink, map URL and ticket URL respectively. Stop on conflict.
Confirmed receipts for reference only: ${JSON.stringify(batch.posted)}`;
}

export function issueRef(url: string) {
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(url);
  if (!match) throw Error(`Expected a GitHub issue URL: ${url}`);
  return `${defined(match[1]).toLowerCase()}#${match[2]}`;
}

function locatorRef(locator: string) {
  const url = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\/issues\/([1-9]\d*))?\/?$/i.exec(locator);
  return (url ? (url[2] ? `${url[1]}#${url[2]}` : defined(url[1])) : locator).toLowerCase();
}

function mapUrl(batch?: Batch) {
  return batch?.posted.find((p) => p.id === "map")?.url;
}

export function postedMap(run: Run) {
  return mapUrl(run.steps.find((step) => step.name === "chart.post")?.batch);
}

export function mapRef(batch: Batch) {
  const url = mapUrl(batch);
  return url && issueRef(url);
}

export function validatePlanning(task: Kickoff, batch: Batch, approving = false) {
  const { map, ticket } = task.params;
  const repo = task.primaryRepo;
  if (!repo) throw Error("Missing Wayfinder repository");
  const required = task.wayfinder === "chart" ? ["map"] : ["resolution", "decision", "close"];
  const included = new Set(batch.posted.map((p) => p.id));
  for (const { id, target, include } of batch.items) {
    const kind =
      id === "decision"
        ? "github-issue-update"
        : id === "resolution"
          ? "github-issue-comment"
          : id === "close"
            ? "github-issue-close"
            : "github-issue";
    const locator = id === "decision" ? map : kind === "github-issue" ? repo : ticket;
    if (!required.includes(id) && !/^child-[\w-]+$/.test(id))
      throw Error(`Invalid Wayfinder item ${id}: use ${required.join(", ")} or child- IDs`);
    if (target.kind !== kind || locatorRef(target.locator) !== locator)
      throw Error(`Wayfinder item ${id} must be ${kind} at ${locator}`);
    if (!approving || include) included.add(id);
  }
  if ((!approving || included.size) && required.some((id) => !included.has(id)))
    throw Error(`Include ${required.join(", ")} together or skip the entire batch`);
  const issues = new Set([map, ticket]);
  for (const { id, url } of batch.posted) {
    if (id === "resolution") {
      if (!/#issuecomment-\d+$/.test(url) || issueRef(defined(url.split("#")[0])) !== ticket)
        throw Error("Expected the resolution comment permalink on the ticket");
    } else {
      const ref = issueRef(url);
      if (id === "decision" || id === "close") {
        if (ref !== (id === "decision" ? map : ticket)) throw Error(`Wrong ${id} receipt`);
      } else {
        if (!ref.startsWith(`${repo}#`) || issues.has(ref)) throw Error(`Unexpected issue receipt: ${url}`);
        issues.add(ref);
      }
    }
  }
}

export function childTickets(batch: Batch) {
  return batch.posted.filter((p) => p.id.startsWith("child-")).map((p) => issueRef(p.url));
}
