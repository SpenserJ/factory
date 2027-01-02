import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { defined, type Batch, type Kickoff, type Run, type RunStep } from "@factory/shared";
import { prProposal } from "./posts.ts";

const execute = promisify(execFile);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const side = z.object({ repo: z.object({ full_name: z.string().toLowerCase() }), ref: z.string() });
const pull = z.object({
  number: z.int().positive(),
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  base: side,
  head: side.extend({ sha }),
  title: z.string(),
  body: z.string().nullable(),
});

function git(task: Kickoff, signal: AbortSignal, ...args: string[]) {
  return execute("git", args, { cwd: defined(task.checkout), signal, timeout: 60000 }).then(({ stdout }) =>
    stdout.trim(),
  );
}

export async function cleanRevision(task: Kickoff, signal: AbortSignal) {
  if (
    (await git(task, signal, "symbolic-ref", "HEAD")) !== `refs/heads/factory/${task.id}` ||
    (await git(task, signal, "status", "--porcelain", "--", ".", ":(exclude).factory"))
  )
    throw Error(`Expected a clean checkout of factory/${task.id}. Commit locally and repeat both reviews.`);
  return sha.parse(await git(task, signal, "rev-parse", "--verify", "HEAD"));
}

async function inspect(task: Kickoff, base: string, revision: string, signal: AbortSignal) {
  const repo = defined(task.primaryRepo);
  const head = `factory/${task.id}`;
  const ref = `refs/heads/${head}`;
  const origin = await git(task, signal, "remote", "get-url", "--push", "--all", "origin");
  if (
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i
      .exec(origin)?.[1]
      ?.toLowerCase() !== repo
  )
    throw Error(`Expected a single GitHub push destination for ${repo}`);
  await git(task, signal, "check-ref-format", `refs/heads/${base}`);
  const query = new URLSearchParams({ state: "all", head: `${repo.split("/")[0]}:${head}`, per_page: "100" });
  const { stdout } = await execute(
    "gh",
    ["api", "--hostname", "github.com", "--paginate", "--slurp", `repos/${repo}/pulls?${query}`],
    { signal, timeout: 60000, maxBuffer: 16 * 1024 * 1024 },
  );
  const matches = z.array(z.array(pull)).nonempty().parse(JSON.parse(stdout)).flat();
  const pr = matches[0];
  if (
    matches.length > 1 ||
    (pr &&
      (pr.head.repo.full_name !== repo ||
        pr.head.ref !== head ||
        pr.base.repo.full_name !== repo ||
        pr.base.ref !== base))
  )
    throw Error(`Ambiguous or changed PR identity for ${repo}:${head} to ${base}`);
  if (pr && (pr.state !== "open" || pr.merged_at !== null))
    throw Error(
      `PR #${pr.number} closed or merged. Publication stopped. Check unpublished revision ${revision} and Draft.`,
    );
  const line = await git(task, signal, "ls-remote", "--refs", origin, ref);
  const remote = line ? sha.parse(line.split("\t")[0]) : null;
  if ((remote && line !== `${remote}\t${ref}`) || (pr && pr.head.sha !== remote))
    throw Error("Cannot confirm remote head against GitHub");
  if (remote && remote !== revision) {
    try {
      await git(task, signal, "--no-replace-objects", "merge-base", "--is-ancestor", remote, revision);
    } catch (cause) {
      throw Error(`Cannot verify fast-forward from remote head ${remote} to ${revision}. Push stopped.`, { cause });
    }
  }
  if ((await cleanRevision(task, signal)) !== revision)
    throw Error("Local revision changed. Repeat both reviews before publishing.");
  const live = pr && { url: `https://github.com/${repo}/pull/${pr.number}`, title: pr.title, body: pr.body ?? "" };
  return { live, remote, origin, ref, number: pr?.number };
}

export async function previewPublication(
  task: Kickoff,
  batch: Batch,
  mode: NonNullable<RunStep["ownPr"]>,
  steps: RunStep[],
  receipt: Run["publicationReceipt"],
  url: string | undefined,
  signal: AbortSignal,
) {
  const { base, title, body } = prProposal(task, batch, true);
  const reviews = steps.filter((s) => s.reviewRole === "review");
  const revision = reviews[0]?.reviewSha;
  if (!revision || reviews.length !== 2 || reviews.some((s) => s.status !== "done" || s.reviewSha !== revision))
    throw Error("Both reviewers must complete on the same clean revision");
  const { live, remote } = await inspect(task, base, revision, signal);
  if (
    (url && live?.url !== url.replace(/\/$/, "").toLowerCase()) ||
    (receipt && (receipt.base !== base || receipt.url !== live?.url || receipt.revision !== remote))
  )
    throw Error("PR identity or remote head changed since publication. Check unpublished work.");
  const unchanged = live && live.title === title && live.body === body && remote === revision;
  const authorized =
    mode === "first-time" && receipt?.granted && receipt.title === live?.title && receipt.body === live?.body;
  batch.publication = { mode, revision, remote, live };
  return unchanged || (authorized && defined(batch.items[0]).include);
}

export async function publishPr(task: Kickoff, batch: Batch, signal: AbortSignal, save: () => void) {
  const plan = defined(batch.publication);
  const { base, title, body } = prProposal(task, batch, true);
  const { revision, remote, live } = plan;
  const read = () => inspect(task, base, revision, signal);
  let now = await read();
  if (plan.number && now.number !== plan.number) throw Error("PR identity changed after publication");
  const matches = () =>
    now.live && (!live || now.live.url === live.url) && now.live.title === title && now.live.body === body;
  if (!isDeepStrictEqual(now.live, live) && !(plan.writing && matches()))
    throw Error("PR changed after preview. Check unpublished work before continuing.");
  if (now.remote !== revision) {
    if (plan.pushed || plan.writing || now.remote !== remote) throw Error("Unexpected remote head. Push stopped.");
    plan.pushing = true;
    save();
    // Ancestry was checked above. The explicit lease also rejects a race, even on a new branch.
    await git(
      task,
      signal,
      "push",
      "--no-follow-tags",
      `--force-with-lease=${now.ref}:${remote ?? ""}`,
      now.origin,
      `${revision}:${now.ref}`,
    );
    now = await read();
    if (now.remote !== revision || !isDeepStrictEqual(now.live, live))
      throw Error("Cannot confirm push and PR identity");
  } else if (remote !== revision && !plan.pushing) {
    throw Error("Remote changed before push");
  }
  if (remote !== revision) {
    plan.pushed = true;
    save();
  }
  if (!matches()) {
    const repo = defined(task.primaryRepo);
    const path = `repos/${repo}/pulls${live ? `/${now.number}` : ""}`;
    const fields = [
      ...(!live ? ["-f", `head=factory/${task.id}`, "-f", `base=${base}`] : []),
      ...(live?.title !== title ? ["-f", `title=${title}`] : []),
      ...(live?.body !== body ? ["-f", `body=${body}`] : []),
    ];
    plan.writing = true;
    save();
    const { stdout } = await execute(
      "gh",
      ["api", "--hostname", "github.com", "--method", live ? "PATCH" : "POST", path, ...fields],
      {
        signal,
        timeout: 60000,
      },
    );
    plan.number = z.object({ number: z.int().positive() }).parse(JSON.parse(stdout)).number;
    save();
    now = await read();
    if (now.number !== plan.number || now.remote !== revision || !matches())
      throw Error("Cannot confirm published revision and PR metadata");
  }
  return {
    ...defined(now.live),
    base,
    revision,
    granted: plan.mode === "first-time" && !!(plan.pushed || plan.writing),
  };
}
