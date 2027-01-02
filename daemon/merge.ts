import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Run } from "@factory/shared";
import { retryAt } from "./blockers.ts";
import { CheckError } from "./scheduler.ts";
import { defined } from "@factory/shared";

const execute = promisify(execFile);
type Hold = NonNullable<Run["hold"]>;
type Event = NonNullable<Hold["seen"]>[number];

export function producedPr(url?: string) {
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url ?? "");
  return match ? `${defined(match[1]).toLowerCase()}#${match[2]}` : undefined;
}

export function watchedPr(run: Run) {
  return run.hold?.pr ?? producedPr(run.prUrl);
}

async function github(args: string[], signal: AbortSignal) {
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "--include", ...args], {
    signal,
    timeout: 30000,
  }).catch((error) => {
    if (/^HTTP\/\S+ 404\b/.test(error.stdout)) return { stdout: "" };
    throw new CheckError(error.stderr?.trim() || error.message, retryAt(error.stdout ?? ""));
  });
  if (!stdout) return;
  const separator = /\r?\n\r?\n/.exec(stdout);
  if (!separator || !/^HTTP\/\S+ 200\b/.test(stdout))
    throw new CheckError("Unexpected GitHub response", retryAt(stdout));
  const response = JSON.parse(stdout.slice(separator.index).trim());
  if (response?.errors) throw new CheckError("GitHub returned GraphQL errors", retryAt(stdout));
  return response;
}

async function openPull(pr: string | undefined, signal: AbortSignal) {
  if (!pr) return "missing";
  const [repo, number] = pr.split("#");
  const pull = await github([`repos/${repo}/pulls/${number}`], signal);
  if (pull === undefined) return "missing";
  if (pull?.number !== Number(number) || pull.base?.repo?.full_name?.toLowerCase() !== repo) return "unknown";
  if (pull.state === "closed" && pull.merged === true) return "clear";
  if (pull.merged !== false) return "unknown";
  if (pull.state === "closed") return "closed";
  if (pull.state !== "open") return "unknown";
  if (pull.head?.repo?.full_name?.toLowerCase() !== repo) return "unverifiable";
  return { pull };
}

export async function mergeState(pr: string | undefined, signal: AbortSignal) {
  const result = await openPull(pr, signal);
  return typeof result === "string" ? result : "open";
}

export async function replyState(pr: string, signal: AbortSignal, expected?: Pick<Run, "id" | "publicationReceipt">) {
  const result = await openPull(pr, signal);
  if (typeof result === "string") return result;
  if (!expected) return "open";
  const { pull } = result;
  const receipt = expected.publicationReceipt;
  if (!receipt || producedPr(receipt.url) !== pr || pull.head.ref !== `factory/${expected.id}`)
    return { mismatch: "identity" };
  if (pull.head.sha !== receipt.revision) return { mismatch: "revision" };
  if (pull.base.ref !== receipt.base) return { mismatch: "base branch" };
  if (pull.title !== receipt.title) return { mismatch: "title" };
  if (pull.body === undefined || (pull.body ?? "").replaceAll("\r\n", "\n") !== receipt.body)
    return { mismatch: "description" };
  return "open";
}

const query = (
  withWorkflow: boolean,
) => `query($owner:String!, $repo:String!, $number:Int!, $checks:String, $threads:String, $withThreads:Boolean!) {
  repository(owner:$owner,name:$repo) {
    pullRequest(number:$number) {
      state headRefOid mergeStateStatus reviewDecision isDraft
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100,after:$checks) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes { __typename ... on CheckRun { id name status conclusion ${withWorkflow ? "checkSuite { workflowRun { databaseId workflow { databaseId } } }" : ""} } ... on StatusContext { id context state } }
        }
      } } } }
      reviewThreads(first:100,after:$threads) @include(if:$withThreads) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { id isResolved path comments(first:1) { nodes { url } } }
      }
    }
  }
}`;

function connection<T extends z.ZodType>(node: T) {
  return z.object({
    totalCount: z.int().nonnegative(),
    nodes: z.array(node),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  });
}
const check = z.discriminatedUnion("__typename", [
  z.object({
    __typename: z.literal("CheckRun"),
    id: z.string(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    checkSuite: z
      .object({
        workflowRun: z
          .object({
            databaseId: z.int().positive().nullable(),
            workflow: z.object({ databaseId: z.int().positive().nullable() }).nullable(),
          })
          .nullish(),
      })
      .nullish(),
  }),
  z.object({ __typename: z.literal("StatusContext"), id: z.string(), context: z.string(), state: z.string() }),
]);
const thread = z.object({
  id: z.string(),
  path: z.string(),
  isResolved: z.boolean(),
  comments: z.object({ nodes: z.array(z.object({ url: z.url({ protocol: /^https$/ }) })).min(1) }),
});
const page = z.object({
  state: z.string(),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  mergeStateStatus: z.string(),
  reviewDecision: z.enum(["APPROVED", "REVIEW_REQUIRED", "CHANGES_REQUESTED"]).nullable(),
  isDraft: z.boolean(),
  commits: z.object({
    nodes: z.tuple([
      z.object({
        commit: z.object({
          oid: z.string(),
          statusCheckRollup: z.object({ contexts: connection(check) }).nullable(),
        }),
      }),
    ]),
  }),
  reviewThreads: connection(thread).optional(),
});

type Page<T> = { nodes: T[]; totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

function collect<T extends { id: string }>(target: Map<string, T>, data: Page<T>) {
  const before = target.size;
  for (const node of data.nodes) target.set(node.id, node);
  const { hasNextPage, endCursor } = data.pageInfo;
  if (
    target.size !== before + data.nodes.length ||
    (hasNextPage
      ? !endCursor || target.size === before || target.size >= data.totalCount
      : target.size !== data.totalCount)
  )
    throw new CheckError("Incomplete GitHub page");
  return hasNextPage ? endCursor : null;
}

export async function inspectPr(hold: Hold, signal: AbortSignal) {
  const state = await mergeState(hold.pr, signal);
  const watchCi = hold.reactions?.find((r) => r.event === "ci-failed");
  if (state !== "open" || (!watchCi && !hold.source && (!hold.mergeGate || hold.active || hold.pending?.length)))
    return state;
  const [owner, repo, number] = defined(hold.pr).split(/[/#]/);
  const checks = new Map<string, z.infer<typeof check>>();
  const threads = new Map<string, z.infer<typeof thread>>();
  let checkCursor: string | null | undefined;
  let threadCursor: string | null | undefined = hold.mergeGate ? undefined : null;
  let sha: string | undefined;
  let pull: z.infer<typeof page>;
  do {
    const args = [
      "graphql",
      "-f",
      `query=${query(!!watchCi && "triage" in watchCi)}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${repo}`,
      "-F",
      `number=${number}`,
      "-F",
      `withThreads=${threadCursor !== null}`,
    ];
    if (checkCursor) args.push("-f", `checks=${checkCursor}`);
    if (threadCursor) args.push("-f", `threads=${threadCursor}`);
    const response = await github(args, signal);
    const parsed = page.safeParse(response?.data?.repository?.pullRequest);
    if (!parsed.success) return "unknown";
    pull = parsed.data;
    if (pull.state === "MERGED") return "clear";
    if (pull.state !== "OPEN") return "closed";
    const commit = pull.commits.nodes[0].commit;
    if (commit.oid !== pull.headRefOid || (sha && sha !== commit.oid)) return "unknown";
    sha = commit.oid;
    if (checkCursor !== null) {
      if (checkCursor && !commit.statusCheckRollup) return "unknown";
      checkCursor = commit.statusCheckRollup ? collect(checks, commit.statusCheckRollup.contexts) : null;
    }
    if (threadCursor !== null) {
      if (!pull.reviewThreads) return "unknown";
      threadCursor = collect(threads, pull.reviewThreads);
    }
  } while (checkCursor || threadCursor);

  const blockers: string[] = [];
  const ciFailures: string[] = [];
  const workflows = new Map<string, { id: number; run: number }>();
  const recordFailure = (id: string) => ciFailures.push(`${sha}:${id}`);
  if (pull.isDraft) blockers.push("Draft PR");
  if (pull.mergeStateStatus !== "CLEAN") blockers.push(`Merge status: ${pull.mergeStateStatus}`);
  if (pull.reviewDecision === "REVIEW_REQUIRED") blockers.push("Required approvals");
  if (pull.reviewDecision === "CHANGES_REQUESTED") blockers.push("Changes requested");
  for (const item of checks.values()) {
    if (item.__typename === "StatusContext") {
      if (item.state !== "SUCCESS") blockers.push(`${item.context}: ${item.state}`);
      if (item.state === "FAILURE" || item.state === "ERROR") recordFailure(item.id);
    } else if (item.status !== "COMPLETED" || !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(item.conclusion ?? "")) {
      blockers.push(`${item.name}: ${item.status === "COMPLETED" ? (item.conclusion ?? "UNKNOWN") : item.status}`);
      if (item.status === "COMPLETED" && (item.conclusion === "FAILURE" || item.conclusion === "TIMED_OUT")) {
        recordFailure(item.id);
        const run = item.checkSuite?.workflowRun;
        if (run?.databaseId && run.workflow?.databaseId)
          workflows.set(`${sha}:${item.id}`, { id: run.workflow.databaseId, run: run.databaseId });
      }
    }
  }
  return {
    ciFailures,
    workflows,
    blockers,
    readiness: {
      sha,
      mergeStatus: pull.mergeStateStatus,
      review: pull.reviewDecision ?? "Not required",
      threads: [...threads.values()]
        .filter((t) => !t.isResolved)
        .map((t) => ({ path: t.path, url: defined(t.comments.nodes[0]).url })),
    },
  };
}

export function collectFailures(hold: Hold, failures: string[], workflows: Map<string, { id: number; run: number }>) {
  const current = new Set(failures);
  const rule = defined(hold.reactions?.find((r) => r.event === "ci-failed"));
  const stale: string[] = [];
  const pending = hold.pending
    ?.map((group) => {
      if (group.event !== "ci-failed") return group;
      if (!("step" in rule)) stale.push(...group.ids.filter((id) => !current.has(id)));
      return { ...group, ids: group.ids.filter((id) => current.has(id)) };
    })
    .filter((group) => group.ids.length);
  let next: Hold = { ...hold, pending };
  if ("triage" in rule) {
    for (const id of failures) next = enqueueGroup(next, "ci-failed", [id], workflows.get(id));
  } else next = enqueueGroup(next, "ci-failed", failures);
  return { hold: next, stale };
}

export async function squash(pr: string, sha: string, signal: AbortSignal) {
  const [repo, number] = pr.split("#");
  await execute(
    "gh",
    ["pr", "merge", `https://github.com/${repo}/pull/${number}`, "--squash", "--match-head-commit", sha],
    { signal, timeout: 30000 },
  );
}

export async function firstAttempt(
  pr: string,
  workflow: { id: number; run: number },
  sha: string,
  signal: AbortSignal,
) {
  const [repo] = pr.split("#");
  const run = await github([`repos/${repo}/actions/runs/${workflow.run}`], signal);
  if (run?.id !== workflow.run || run.workflow_id !== workflow.id || run.head_sha !== sha || run.run_attempt !== 1)
    return "unverified";
  if (["queued", "in_progress", "waiting", "pending", "requested"].includes(run.status)) return "pending";
  return run.status === "completed" && ["failure", "timed_out"].includes(run.conclusion) ? "failed" : "unverified";
}

export async function rerunFailed(pr: string, run: number, signal: AbortSignal) {
  const [repo] = pr.split("#");
  await execute(
    "gh",
    ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/actions/runs/${run}/rerun-failed-jobs`],
    { signal, timeout: 30000 },
  );
}

export function enqueue(hold: Hold, event: Event) {
  return enqueueGroup(hold, event.event, [event.id]);
}

export function enqueueGroup(hold: Hold, event: Event["event"], ids: string[], workflow?: { id: number; run: number }) {
  const rule = hold.reactions?.find((r) => r.event === event);
  if (!rule) throw Error("Reaction not configured");
  const seen = new Set(hold.seen?.filter((e) => e.event === event).map((e) => e.id));
  const fresh = ids.filter((id) => !seen.has(id));
  if (!fresh.length) return hold;
  const pending = structuredClone(hold.pending ?? []);
  let group = pending.find((p) => p.event === event && p.workflow?.id === workflow?.id);
  if (!group) {
    group = { event, ids: [], due: 0, workflow };
    pending.push(group);
  }
  group.ids.push(...fresh);
  group.due = Date.now() + (rule.debounce ?? 0) * 1000;
  return { ...hold, pending, seen: [...(hold.seen ?? []), ...fresh.map((id) => ({ event, id }))] };
}

export function dispatch(run: Run, hold: Hold) {
  const group = hold.pending?.find((p) => p.due <= Date.now());
  if (!group) return;
  const rule = defined(hold.reactions?.find((r) => r.event === group.event));
  const base = "step" in rule ? rule.step.name : "triage" in rule ? rule.triage.name : rule.event;
  const number =
    1 +
    [...run.steps, ...(run.retired ?? [])].filter((s) => s.name.startsWith(`${base}.`) && /\.\d+$/.test(s.name)).length;
  const name = `${base}.${number}`;
  const active = { name, event: group.event, ids: group.ids, workflow: group.workflow };
  return { ...run, step: name, hold: { ...hold, active, pending: defined(hold.pending).filter((p) => p !== group) } };
}
