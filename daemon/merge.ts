import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Run } from "@factory/shared";
import { retryAt } from "./blockers.ts";
import { CheckError } from "./scheduler.ts";

const execute = promisify(execFile);
type Hold = NonNullable<Run["hold"]>;
type Event = NonNullable<Hold["seen"]>[number];

export function watchedPr(run: Run) {
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(run.prUrl ?? "");
  return run.hold?.pr ?? (match ? `${match[1]!.toLowerCase()}#${match[2]}` : undefined);
}

export async function mergeState(pr: string | undefined, signal: AbortSignal) {
  if (!pr) return "missing";
  const [repo, number] = pr.split("#");
  const { stdout } = await execute(
    "gh",
    ["api", "--hostname", "github.com", "--include", `repos/${repo}/pulls/${number}`],
    { signal, timeout: 30000 },
  ).catch((error) => {
    if (/^HTTP\/\S+ 404\b/.test(error.stdout)) return { stdout: "" };
    throw new CheckError(error.stderr?.trim() || error.message, retryAt(error.stdout ?? ""));
  });
  if (!stdout) return "missing";
  const separator = /\r?\n\r?\n/.exec(stdout);
  if (!separator || !/^HTTP\/\S+ 200\b/.test(stdout))
    throw new CheckError("Unexpected GitHub response", retryAt(stdout));
  const pull = JSON.parse(stdout.slice(separator.index).trim());
  if (pull?.number !== Number(number) || pull.base?.repo?.full_name?.toLowerCase() !== repo) return "unknown";
  if (pull.state === "closed" && pull.merged === true) return "clear";
  if (pull.merged !== false) return "unknown";
  if (pull.state === "closed") return "closed";
  if (pull.state !== "open") return "unknown";
  if (pull.head?.repo?.full_name?.toLowerCase() !== repo) return "unverifiable";
  return "open";
}

export function enqueue(hold: Hold, event: Event) {
  return enqueueGroup(hold, event.event, [event.id]);
}

export function enqueueGroup(hold: Hold, event: Event["event"], ids: string[]) {
  const rule = hold.reactions?.find((r) => r.event === event);
  if (!rule) throw Error("Reaction not configured");
  const seen = new Set(hold.seen?.filter((e) => e.event === event).map((e) => e.id));
  const fresh = ids.filter((id) => !seen.has(id));
  if (!fresh.length) return hold;
  const pending = structuredClone(hold.pending ?? []);
  let group = pending.find((p) => p.event === event);
  if (!group) {
    group = { event, ids: [], due: 0 };
    pending.push(group);
  }
  group.ids.push(...fresh);
  group.due = Date.now() + (rule.debounce ?? 0) * 1000;
  return { ...hold, pending, seen: [...(hold.seen ?? []), ...fresh.map((id) => ({ event, id }))] };
}

export function dispatch(run: Run, hold: Hold) {
  const group = hold.pending?.find((p) => p.due <= Date.now());
  if (!group) return;
  const rule = hold.reactions!.find((r) => r.event === group.event)!;
  const number = 1 + run.steps.filter((s) => s.name.startsWith(`${rule.step.name}.`) && /\.\d+$/.test(s.name)).length;
  const name = `${rule.step.name}.${number}`;
  const active = { name, event: group.event, ids: group.ids };
  return { ...run, step: name, hold: { ...hold, active, pending: hold.pending!.filter((p) => p !== group) } };
}
