import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { reviewRequest, type Activation, type Run } from "@factory/shared";
import { loadConfig } from "@factory/shared/local";
import { z } from "zod";
import { retryAt } from "./blockers.ts";
import { backoff, CheckError, waitUntil } from "./scheduler.ts";
import type { createTasks } from "./tasks.ts";
import { pullIdentity, sameRepository } from "./workspace.ts";

const execute = promisify(execFile);
const user = z.object({ login: z.string().min(1).toLowerCase() });
const author = user.nullable();
const numbered = z.object({ number: z.int().positive() });
const pull = pullIdentity.extend({
  created_at: z.iso.datetime(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  user: author,
});

function parseCandidate(value: unknown) {
  numbered.parse(value);
  if (pullIdentity.safeParse(value).success) return pull.parse(value);
}

const review = z.object({
  user: author,
  state: z.enum(["PENDING", "DISMISSED", "APPROVED", "COMMENTED", "CHANGES_REQUESTED"]),
});

async function read(path: string, signal: AbortSignal, paginate = false): Promise<unknown> {
  const flags = paginate ? ["--paginate", "--slurp"] : [];
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "--include", ...flags, path], {
    signal,
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  }).catch((error: NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean }) => {
    const output = error.stdout ?? "";
    const detail = error.stderr?.trim() || error.message;
    const status = /HTTP (\d{3})/.exec(detail)?.[1] ?? [...output.matchAll(/^[[,]?HTTP\/[\d.]+ (\d{3})/gm)].at(-1)?.[1];
    const after = retryAt(output);
    if (error.killed || after || /^(408|429|5\d\d)$/.test(status ?? "")) throw new CheckError(detail, after);
    throw Error(detail);
  });
  // gh includes a header block for each page, inside the slurped array.
  return JSON.parse(stdout.replace(/^([[,]?)HTTP\/[\d.]+ \d{3}[^\n]*\n(?:[^\r\n]+\r?\n)*\r?\n/gm, "$1"));
}

function transient(detail: string) {
  return /rate limit|timeout|timed out|error connecting to|connection (reset|refused)|network is unreachable|unexpected EOF|temporary failure|no such host|ECONNRESET|ETIMEDOUT|EAI_AGAIN|HTTP (408|429|5\d\d)\b/i.test(
    detail,
  );
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type Item = NonNullable<Activation["items"]>[number];

function fail(work: Activation | Item, error: unknown) {
  work.error = message(error);
  if (
    error instanceof CheckError ||
    (error instanceof Error && !(error instanceof z.ZodError) && transient(error.message))
  ) {
    work.failures = (work.failures ?? 0) + 1;
    work.nextCheck = backoff(undefined, work.failures, error instanceof CheckError ? error.retryAt : 0);
  } else {
    work.result = "failed";
    delete work.nextCheck;
  }
}

function reset(work: Activation | Item) {
  work.result = "pending";
  delete work.error;
  delete work.nextCheck;
  delete work.failures;
}

export function createTriggers(tasks: ReturnType<typeof createTasks>, signal: AbortSignal) {
  // Commit matching rules in the same atomic write as the successful Run.
  function observe(run: Run) {
    try {
      const { triggers } = loadConfig();
      for (const [trigger, rule] of Object.entries(triggers)) {
        const { source } = rule;
        if (
          source.pipeline !== run.pipeline ||
          (source.repo && source.repo !== run.primaryRepo) ||
          Object.entries(source.inputs).some(([key, value]) => run.params[key] !== value)
        )
          continue;
        run.activations ??= [];
        run.activations.push({ id: randomUUID(), trigger, rule, sourceRun: run.runId, result: "pending" });
      }
    } catch (error) {
      run.triggerError = message(error);
    }
  }

  function poolFor(a: Activation) {
    const { repo, target } = a.rule;
    const path = `repos/${repo}/pulls`;
    const config = loadConfig();
    let viewer: string | undefined;
    function reserved(number: number) {
      const pr = `${repo}#${number}`;
      return tasks.reservations().some((task) => {
        if (task.reviewTarget) return task.reviewTarget === pr;
        // Older Task records predate the explicit review target.
        const params = config.pipelines[task.pipeline]?.params;
        return Object.entries(task.key).some(([key, value]) => params?.[key]?.type === "pr" && value === pr);
      });
    }
    async function eligible(candidate: z.infer<typeof pull>) {
      viewer ??= user.parse(await read("user", signal)).login;
      if (
        candidate.state !== "open" ||
        candidate.draft ||
        candidate.user?.login === viewer ||
        !sameRepository(candidate, repo) ||
        reserved(candidate.number)
      )
        return false;
      const pages = await read(`${path}/${candidate.number}/reviews?per_page=100`, signal, true);
      return !z
        .array(z.array(review))
        .nonempty()
        .parse(pages)
        .flat()
        .some((r) => r.user?.login === viewer && r.state !== "PENDING" && r.state !== "DISMISSED");
    }
    async function* candidates() {
      const pages = await read(`${path}?state=open&sort=created&direction=asc&per_page=100`, signal, true);
      const candidates = z
        .array(z.array(z.unknown()))
        .nonempty()
        .parse(pages)
        .flat()
        .map(parseCandidate)
        .filter((pr) => pr !== undefined);
      candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
      for (const candidate of candidates) if (await eligible(candidate)) yield candidate.number;
    }
    async function prepare(selection: number) {
      const current = parseCandidate(await read(`${path}/${selection}`, signal));
      if (current && current.number !== selection)
        throw Error(`Expected PR #${selection}, received #${current.number}`);
      if (!current || !(await eligible(current))) return;
      const request = reviewRequest(loadConfig(), a.rule, selection);
      if (request.key[target.pr] !== `${repo}#${selection}` || request.reviewTarget !== request.key[target.pr])
        throw Error("Review target changed");
      if (!reserved(selection)) return { ...request, pulls: [...request.pulls] };
    }
    return { candidates, prepare };
  }

  function removed(a: Activation, work: Activation | Item) {
    if (loadConfig().triggers[a.trigger]) return false;
    reset(work);
    work.error = "Trigger removed from configuration";
    work.result = "skipped";
    return true;
  }

  async function processItem(a: Activation, item: Item, pool: () => ReturnType<typeof poolFor>) {
    const accepted = () => tasks.run(item.id) ?? tasks.request(item.id);
    try {
      if (!accepted()) {
        if (removed(a, item)) return;
        const request = await pool().prepare(item.selection);
        signal.throwIfAborted();
        if (removed(a, item)) return;
        if (!request) {
          reset(item);
          item.result = "skipped";
          return;
        }
        const queued = tasks.queue(request, false, item.id);
        if (typeof queued === "string") throw Error(queued);
        await queued;
      }
    } catch (error) {
      signal.throwIfAborted();
      // A durable request or Run owns this item even if kickoff threw.
      if (!accepted()) return fail(item, error);
    }
    reset(item);
    item.result = "accepted";
    item.task = item.id;
  }

  async function processBatch(a: Activation, save: () => void) {
    const take = a.rule.take ?? 1;
    let instance: ReturnType<typeof poolFor> | undefined;
    const pool = () => (instance ??= poolFor(a));
    if (!a.items) {
      try {
        const selected = new Set<number>();
        // Pre-batch snapshots use the Activation ID as the Task ID.
        if (a.selection) selected.add(a.selection);
        else {
          if (removed(a, a)) return save();
          for await (const number of pool().candidates()) {
            selected.add(number);
            if (selected.size === take) break;
          }
        }
        reset(a);
        a.items = Array.from(selected, (selection) => ({
          selection,
          id: take === 1 ? a.id : randomUUID(),
          result: "pending",
        }));
        if (take === 1) a.selection = a.items[0]?.selection;
        if (!a.items.length) a.result = "empty";
      } catch (error) {
        if (signal.aborted) return;
        fail(a, error);
      }
      save();
      if (!a.items?.length) return;
    }

    for (const item of a.items) {
      if (signal.aborted) return;
      if (item.result !== "pending" || (item.nextCheck ?? 0) > Date.now()) continue;
      await processItem(a, item, pool);
      if (take === 1) {
        a.task = item.task;
        a.error = item.error;
      }
      save();
    }
    a.result = a.items.some((i) => i.result === "pending")
      ? "pending"
      : a.items.some((i) => i.result === "failed")
        ? "failed"
        : a.items.some((i) => i.result === "accepted")
          ? "accepted"
          : "skipped";
    save();
  }

  let tail = Promise.resolve();
  const scheduled = new Map<string, AbortController>();
  async function recover(run: Run, a: Activation) {
    while (a.result === "pending" && !signal.aborted) {
      const wake = new AbortController();
      scheduled.set(a.id, wake);
      let due = a.nextCheck;
      for (const item of a.items ?? [])
        if (item.result === "pending") due = Math.min(due ?? Infinity, item.nextCheck ?? 0);
      if (due && due > Date.now()) {
        try {
          await waitUntil(AbortSignal.any([signal, wake.signal]), due);
        } catch (error) {
          if (!wake.signal.aborted) throw error;
        }
      }
      // Wait outside the serialized queue so one delayed retry cannot block another Activation.
      const attempt = async () => {
        signal.throwIfAborted();
        await processBatch(a, () => tasks.saveActivations(run));
      };
      tail = tail.then(attempt, attempt);
      await tail;
    }
  }

  function schedule(run: Run) {
    for (const a of run.activations ?? []) {
      if (a.result !== "pending" || signal.aborted || scheduled.has(a.id)) continue;
      void recover(run, a)
        .catch((error) => {
          if (!signal.aborted) console.error(error);
        })
        .finally(() => scheduled.delete(a.id));
    }
  }

  function retry(id: string) {
    for (const run of tasks.allRuns()) {
      const a = run.activations?.find((a) => a.id === id);
      if (!a || (a.result !== "failed" && !a.items?.some((i) => i.result === "failed"))) continue;
      for (const item of a.items ?? []) if (item.result === "failed") reset(item);
      reset(a);
      tasks.saveActivations(run);
      scheduled.get(a.id)?.abort();
      schedule(run);
      return a;
    }
  }

  function list() {
    const runs = tasks.allRuns();
    return {
      triggers: loadConfig().triggers,
      activations: runs.flatMap((run) => run.activations ?? []),
      errors: runs.filter((run) => run.triggerError).map((run) => ({ sourceRun: run.runId, error: run.triggerError })),
    };
  }
  return { observe, schedule, list, retry };
}
