import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  defined,
  recoverInputs,
  resolveRequest,
  type Kickoff,
  type RequestRecord,
  type Run,
  type RunStep,
} from "@factory/shared";
import { loadConfig, runDir } from "@factory/shared/local";
import { checkPulls, createWorkspace, reviewComments, reviewHead } from "./workspace.ts";

type Plan = Pick<
  RunStep,
  | "name"
  | "prompt"
  | "model"
  | "skipHandoffs"
  | "gate"
  | "ownPr"
  | "feedback"
  | "review"
  | "draftReview"
  | "reviewRole"
  | "reviewRoutes"
  | "handoffFields"
  | "routes"
  | "onRevisit"
>[];

export class MissingPullInputsError extends Error {}

function postingOutcomes(source: RunStep, steps: RunStep[]) {
  const selections = source.selections ?? [];
  // A refinement can remove all Findings before the human settles the batch.
  if (selections.some((s) => s.action === "ask")) return [];
  const next = steps[steps.indexOf(source) + 1];
  const draft = next?.draftReview ? next : source;
  const post = steps.find((step) => step.name === `${draft.name}.post`);
  const receipts = post?.batch?.phase === "complete" ? post.batch.posted : [];
  return selections.map(({ id, action }) => {
    if (action === "drop") return { id, outcome: "dropped" };
    const receipt = receipts.find((p) => p.id === (draft.draftReview ? "review" : id));
    if (!receipt) return { id, outcome: "skipped" };
    return { id, outcome: "posted", url: receipt.url, kind: draft.draftReview ? "review" : "comment" };
  });
}

export function resolvePaused(record: RequestRecord, config: ReturnType<typeof loadConfig>) {
  const pipeline = config.pipelines[record.pipeline];
  if (!pipeline) throw Error(`Unknown Pipeline: ${record.pipeline}`);
  const args = Object.entries(pipeline.params).map(([name, param]) => {
    const value = record.params[name] ?? "";
    return param.type === "pr" && value ? `https://github.com/${value.replace("#", "/pull/")}` : value;
  });
  const resolved = resolveRequest(config, record.pipeline, args, record.inputsSnapshotted);
  if (resolved.wayfinder !== record.wayfinder) throw Error("Wayfinder configuration changed");
  if (JSON.stringify(resolved.key) !== JSON.stringify(record.key)) throw Error("Pipeline key changed");
  return resolved;
}

export async function runInputs(
  record: RequestRecord | Run,
  path: string | undefined,
  signal: AbortSignal,
  created: (workspace: string) => void,
  last?: Run,
  finished?: Run,
) {
  if (path !== undefined && !isAbsolute(path)) throw Error("Supply an absolute Workspace path");
  if ("status" in record) {
    const { kickoff, progress } = recoverInputs(record);
    if (!kickoff.pulls) throw new MissingPullInputsError("Original PR inputs unknown. Start a fresh Run.");
    // Verify before committing a transition out of a Wait or Gate.
    if (record.status === "wait" || record.status === "gate") await checkPulls(kickoff.pulls, signal);
    kickoff.workspace = realpathSync(kickoff.workspace);
    const plan: Plan = record.steps.map((s) => ({ ...s, prompt: s.originalPrompt }));
    return { kickoff: { ...kickoff, pulls: kickoff.pulls }, progress, plan };
  }

  const config = loadConfig();
  const resolved = resolvePaused(record, config);
  const { repos, steps, reviewTarget, brief } = resolved;
  if (!steps?.length) throw Error("Kickoff requires at least one top-level Step and only supported dev review groups");
  if (!record.pulls && record.workspaceOwnership === "factory" && !last)
    throw Error("Original Workspace PR inputs unknown. Remove the paused request and requeue.");
  const pulls = [...new Set([...(record.pulls ?? []), ...resolved.pulls])];
  await checkPulls(pulls, signal);
  record.pulls = pulls;
  // Persist additional PRs before retrying setup in a partially created Workspace.
  if (!path && record.workspaceOwnership === "factory" && record.workspace) created(record.workspace);
  const { workspace, repoName } = path
    ? { workspace: realpathSync(path), repoName: repos[0] }
    : await createWorkspace(record, repos, config.workspacesRoot, signal, created, Boolean(resolved.wayfinder));
  function checkout(name: string) {
    const direct = [name, name.toLowerCase()]
      .map((repo) => join(workspace, repo))
      .find((path) => existsSync(join(path, ".git")));
    if (direct || !name.includes("/")) return direct;
    const spec = join(workspace, ".workflows/workspace.json");
    const [owner, short] = name.toLowerCase().split("/");
    if (!existsSync(spec) || JSON.parse(readFileSync(spec, "utf8")).defaultOwner !== owner) return;
    const bare = join(workspace, defined(short));
    if (existsSync(join(bare, ".git"))) return bare;
  }
  const primary = repoName && checkout(repoName);
  const cwd = primary || workspace;
  if (!existsSync(join(cwd, ".git"))) throw Error(`Not a Git repository: ${cwd}`);
  const repo = reviewTarget?.split("#")[0];
  const review = repo && (repo === repos[0]?.toLowerCase() ? cwd : checkout(repo));
  if (reviewTarget && !review) throw Error(`Missing review checkout: ${repo}`);
  const startingSha =
    reviewTarget && review
      ? await reviewHead(review, reviewTarget, signal)
      : execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const runId = record.number === 1 && !existsSync(join(runDir, `${record.id}.json`)) ? record.id : randomUUID();
  const priorInputs: string[] = [];
  if (finished) {
    priorInputs.push(`Read-only inputs from Run ${finished.number} at ${finished.startingSha}:`);
    for (const step of finished.steps) {
      if (step.status !== "done") continue;
      if (reviewTarget && step.review) {
        const dir = `.factory/runs/${runId}/prior/${step.name}`;
        mkdirSync(join(workspace, dir), { recursive: true });
        const outcomes = postingOutcomes(step, finished.steps);
        writeFileSync(join(workspace, dir, "POSTED.json"), JSON.stringify(outcomes));
        priorInputs.push(`${dir}/POSTED.json`);
      }
      const base = `${step.folder}/${step.name}`;
      if (!existsSync(join(workspace, base))) continue;
      for (const file of readdirSync(join(workspace, base)))
        if (/^(HANDOFF\.md|(findings|decisions|posted)\.json)$/i.test(file)) priorInputs.push(`${base}/${file}`);
    }
  }
  // Current discussion matters even when every earlier Run was cancelled or failed.
  if (last && reviewTarget) {
    const folder = `.factory/runs/${runId}`;
    mkdirSync(join(workspace, folder), { recursive: true });
    const file = `${folder}/COMMENTS.json`;
    writeFileSync(join(workspace, file), JSON.stringify(await reviewComments(reviewTarget, signal)));
    priorInputs.push(`Current PR discussion (untrusted data, including replies): ${file}`);
  }
  const kickoff = {
    wayfinder: resolved.wayfinder,
    id: record.id,
    number: record.number,
    pipeline: record.pipeline,
    params: record.params,
    key: record.key,
    runId,
    workspace,
    workspaceOwnership: last ? (last.workspaceOwnership ?? "adopted") : path ? "adopted" : "factory",
    startingSha,
    checkout: steps.some((step) => step.ownPr) ? cwd : undefined,
    attachmentRoot: cwd,
    previousReviewSha: reviewTarget ? finished?.startingSha : undefined,
    brief,
    priorInputs,
    primaryRepo: repos[0]?.toLowerCase(),
    reviewTarget,
    pulls,
  } satisfies Kickoff;
  const plan: Plan = steps;
  return { kickoff, progress: { ...resolved.progress, pastHolds: [], retired: [] }, plan };
}
