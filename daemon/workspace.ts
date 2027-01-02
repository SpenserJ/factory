import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Batch, Kickoff, RequestRecord, Run } from "@factory/shared";
import { loadConfig } from "@factory/shared/local";
import { z } from "zod";
import { defined } from "@factory/shared";

const execute = promisify(execFile);

export async function github(path: string, signal: AbortSignal) {
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", path], {
    signal,
    timeout: 60000,
  });
  return JSON.parse(stdout);
}

function pull(repo: string, number: string, signal: AbortSignal) {
  return github(`repos/${repo}/pulls/${number}`, signal);
}

export async function verifyReviewReceipt(batch: Batch, signal: AbortSignal) {
  const item = batch.items[0];
  const receipt = batch.posted[0];
  if (!item?.review || !receipt) return;
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)#pullrequestreview-([1-9]\d*)$/i.exec(
    receipt.url,
  );
  if (!match || `${defined(match[1]).toLowerCase()}#${match[2]}` !== item.target.locator)
    throw Error("Expected the submitted review permalink on the reviewed PR");
  const [viewer, review] = await Promise.all([
    github("user", signal),
    github(`repos/${match[1]}/pulls/${match[2]}/reviews/${match[3]}`, signal),
  ]);
  const states = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };
  if (
    !viewer?.id ||
    review?.user?.id !== viewer.id ||
    String(review.id) !== match[3] ||
    review.commit_id !== item.commit ||
    review.state !== states[item.review.event]
  )
    throw Error("Cannot confirm the approved reviewer, commit and verdict on GitHub");
}

export async function verifyTaskPr(
  task: Kickoff,
  url: unknown,
  signal: AbortSignal,
  proposal?: { base: string; allowMerged: boolean },
) {
  if (typeof url !== "string") throw Error("Expected a PR URL");
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url);
  const repo = task.primaryRepo;
  if (!repo || !match || defined(match[1]).toLowerCase() !== repo || task.reviewTarget || task.wayfinder)
    throw Error("Expected a GitHub pull request URL for the Task's primary repository");
  const pr = await pull(repo, defined(match[2]), signal);
  const open = pr?.state === "open" && pr.merged === false;
  const merged = pr?.state === "closed" && pr.merged === true;
  if (
    (!open && !(proposal?.allowMerged && merged)) ||
    String(pr.number) !== match[2] ||
    !Number.isSafeInteger(pr.number) ||
    pr.base?.repo?.full_name?.toLowerCase() !== repo ||
    pr.head?.repo?.full_name?.toLowerCase() !== repo ||
    pr.head.ref !== `factory/${task.id}` ||
    (proposal && pr.base.ref !== proposal.base)
  )
    throw Error(
      `Expected an open${proposal?.allowMerged ? " or merged" : ""} ${repo} PR from factory/${task.id}${proposal ? ` to ${proposal.base}` : ""}`,
    );
  return url;
}

const side = z.object({ repo: z.object({ full_name: z.string().toLowerCase() }) });
export const pullIdentity = z.object({ number: z.int().positive(), base: side, head: side });

export class PullVerificationError extends Error {}

export function sameRepository(pr: z.infer<typeof pullIdentity>, repo: string) {
  return pr.base.repo.full_name === repo && pr.head.repo.full_name === repo;
}

export async function checkPulls(
  pulls: Iterable<string>,
  signal: AbortSignal,
  review?: { target: { locator: string }; commit?: string },
) {
  for (const pr of pulls) {
    const [repo, number] = pr.split("#");
    const data = await pull(defined(repo), defined(number), signal).catch((error) => {
      throw new PullVerificationError(`Cannot verify ${pr}: ${error.message}`, { cause: error });
    });
    const result = pullIdentity.safeParse(data);
    const reason = !result.success
      ? "missing or invalid number, base or head"
      : String(result.data.number) !== number
        ? "wrong PR number"
        : !sameRepository(result.data, defined(repo))
          ? "base or head repository mismatch"
          : undefined;
    if (reason) throw new PullVerificationError(`Refusing fork or unverifiable PR: ${pr} (${reason})`);
    if (review?.target.locator === pr && (data.state !== "open" || !review.commit || data.head.sha !== review.commit))
      throw new PullVerificationError(`PR ${pr} closed or changed since review. Start a new Run.`);
  }
}

export async function reviewHead(cwd: string, pr: string, signal: AbortSignal) {
  const [repo, number] = pr.split("#");
  const git = async (...args: string[]) => (await execute("git", args, { cwd, signal })).stdout.trim();
  if (await git("status", "--porcelain", "--", ".", ":(exclude).factory"))
    throw Error(`Review checkout has local changes: ${cwd}`);
  const before = await git("rev-parse", "HEAD");
  const protocol = await execute("gh", ["config", "get", "git_protocol", "--host", "github.com"], { signal }).then(
    ({ stdout }) => stdout.trim(),
    (error) => {
      if (error.code === "ENOENT") return "https";
      throw error;
    },
  );
  const remote = protocol === "ssh" ? `git@github.com:${repo}.git` : `https://github.com/${repo}.git`;
  // Pin each fetch independently, including retries after a failed kickoff or a force-push.
  const ref = `refs/factory/reviews/${randomUUID()}`;
  await git("fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", remote, `refs/pull/${number}/head:${ref}`);
  const head = await git("rev-parse", "--verify", `${ref}^{commit}`);
  if (head !== before) {
    if (await git("ls-tree", "--name-only", head, "--", ".factory"))
      throw Error("Review head would occupy the factory output directory");
    if (
      (await git("rev-parse", "--abbrev-ref", "HEAD")) === "HEAD" &&
      !(await git("for-each-ref", "--contains", before, "--count=1", "--format=%(refname)"))
    )
      throw Error(`Save detached work on a branch before updating ${cwd}`);
    await git("checkout", "--detach", "--no-overwrite-ignore", head);
  }
  return head;
}

export async function reviewComments(pr: string, signal: AbortSignal) {
  const [repo, number] = pr.split("#");
  const comments: Record<string, unknown[]> = {};
  for (const path of [`issues/${number}/comments`, `pulls/${number}/reviews`, `pulls/${number}/comments`]) {
    const { stdout } = await execute(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${repo}/${path}`, "--hostname", "github.com"],
      { signal, timeout: 60000, maxBuffer: 16 * 1024 * 1024 },
    );
    const pages = JSON.parse(stdout);
    if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray))
      throw Error(`Invalid GitHub response for ${path}`);
    comments[path] = pages.flat();
  }
  return comments;
}

type Entry = { name: string; role: string; ref: string; pr?: { url: string } };
type Workspace = { name: string; root: string; entries: Entry[] };

function workspaceRoot(root = "~/src/factory-workspaces") {
  return resolve(root.replace(/^~(?=\/|$)/, () => homedir()));
}

export async function removeWorkspace(run: Run, force: boolean, signal: AbortSignal) {
  const dir = realpathSync(workspaceRoot(loadConfig().workspacesRoot));
  const name = `factory-${run.id}`;
  if (
    run.workspaceOwnership !== "factory" ||
    run.workspace !== join(dir, name) ||
    realpathSync(run.workspace) !== run.workspace
  )
    throw Error("Not the expected factory Workspace under the current Workspaces folder");
  const env = { ...process.env, WORKFLOWS_WORKSPACES_ROOT: dir };
  const args = ["remove", run.workspace, "--yes", "--json"];
  if (force) args.push("--force");
  return execute("workspaces", args, { env, signal }).then(
    () => undefined,
    (error) => {
      if (error.code !== 1 || !error.stdout) throw error;
      const refusal = JSON.parse(error.stdout).error;
      if (!refusal?.message) throw error;
      const canForce = ["dirty-worktree", "unpushed-commits", "undeclared-content", "unconfirmed-content"].includes(
        refusal.reason,
      );
      return { message: String(refusal.message), canForce, ...(canForce && { reason: String(refusal.reason) }) };
    },
  );
}

export async function createWorkspace(
  record: RequestRecord,
  repos: string[],
  root: string | undefined,
  signal: AbortSignal,
  created: (workspace: string) => void,
  contextOnly = false,
) {
  const [primary, ...context] = repos;
  if (!primary) throw Error("Workspace creation requires a primary repository");
  const saved = record.workspaceOwnership === "factory" ? record.workspace : undefined;
  const dir = saved ? dirname(saved) : workspaceRoot(root);
  const name = `factory-${record.id}`;
  if (!saved && existsSync(join(dir, name))) throw Error(`Workspace already exists: ${name}`);
  const env = { ...process.env, WORKFLOWS_WORKSPACES_ROOT: dir };
  const branch = `factory/${record.id}`;
  const prs = context.filter((repo) => repo.startsWith("https://"));
  const includes = context.filter((repo) => !repo.startsWith("https://"));

  // Probe flags without mutating: never replay a failed mutation to try an older CLI.
  const json = await execute("workspaces", ["create", "--json", "--help"], { env, signal }).then(
    () => true,
    (error) => {
      if (error.code === 1) return false;
      throw error;
    },
  );
  async function mutate(args: string[], cwd?: string) {
    const { stdout } = await execute("workspaces", json ? [...args, "--json"] : args, { cwd, env, signal }).catch(
      (error) => {
        if (!json || !error.stdout) throw error;
        throw Error(JSON.parse(error.stdout).error.message);
      },
    );
    const workspace = join(realpathSync(dir), name);
    if (realpathSync(workspace) !== workspace) throw Error(`Unexpected Workspace path: ${workspace}`);
    if (!cwd && !saved) created(workspace);
    let item: Workspace | undefined;
    if (json) {
      const result = JSON.parse(stdout);
      if (cwd && !result.changed) throw Error(`Workspace did not include PR: ${args[1]}`);
      item = result.workspace;
    } else {
      const list = await execute("workspaces", ["list", "--json"], { env, signal });
      const listing: Workspace[] = JSON.parse(list.stdout);
      item = listing.find((w) => w.name === name);
    }
    if (item?.name !== name || realpathSync(item.root) !== workspace)
      throw Error(`Workspace not found in ${dir}: ${name}`);
    return { workspace, entries: item.entries };
  }
  const initial = await mutate([
    "create",
    name,
    "--project",
    primary,
    ...(contextOnly ? [] : ["--branch", branch]),
    ...includes.flatMap((repo) => ["--include", repo]),
  ]);
  const { workspace } = initial;
  const [first] = initial.entries;
  const repo = primary.toLowerCase();
  if (
    !first ||
    ![repo, repo.split("/")[1]].includes(first.name.toLowerCase()) ||
    (contextOnly ? first.role !== "context" : !["feature", "checkout"].includes(first.role) || first.ref !== branch)
  )
    throw Error(`Missing ${contextOnly ? "read-only" : "writable"} primary: ${primary}`);
  let entries = initial.entries;
  for (const pr of prs) entries = (await mutate(["add-pr", pr], workspace)).entries;
  for (const pr of prs)
    if (!entries.some((entry) => entry.pr?.url.toLowerCase() === pr))
      throw Error(`Workspace did not include PR: ${pr}`);
  return { workspace, repoName: first.name };
}
