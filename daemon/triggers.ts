import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { promisify } from "node:util";
import { reviewRequest, type Activation, type Run } from "@factory/shared";
import { configPath, loadConfig } from "@factory/shared/local";
import { z } from "zod";
import type { createTasks } from "./tasks.ts";
import { retryAt } from "./blockers.ts";
import { backoff, CheckError, schedule as check, waitUntil } from "./scheduler.ts";
import { pullIdentity, sameRepository } from "./workspace.ts";

const execute = promisify(execFile);
const user = z.object({ login: z.string().min(1).toLowerCase() });
const author = user.nullable();
const pull = pullIdentity.extend({
  created_at: z.iso.datetime(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  user: author,
});
const deletedHead = pull.extend({ head: z.object({ repo: z.null() }) }).transform(({ number }) => ({ number }));
const recheck = z.union([pull, deletedHead]);

function parseCandidate(value: unknown) {
  if (pullIdentity.safeParse(value).success) return pull.parse(value);
  // A missing head repository excludes the PR, but malformed listings are not empty Pools.
  pull.omit({ base: true, head: true }).parse(value);
}

const review = z.object({
  user: author,
  state: z.enum(["PENDING", "DISMISSED", "APPROVED", "COMMENTED", "CHANGES_REQUESTED"]),
});

function githubError(output: string, reason: string) {
  const status = Number(/^HTTP\/\S+ (\d+)/.exec(output)?.[1]);
  const retry = retryAt(output);
  return status >= 400 && status < 500 && status !== 408 && status !== 429 && !retry && !/rate limit/i.test(reason)
    ? new Error(reason)
    : new CheckError(reason, retry);
}

const pageBoundary = /\r?\n(?=HTTP\/\S+ \d{3}\b)/;
async function read(path: string, signal: AbortSignal, paginate = false): Promise<unknown> {
  const flags = paginate ? ["--paginate"] : [];
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "--include", ...flags, path], {
    signal,
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  }).catch((error) => {
    throw githubError(error.stdout?.split(pageBoundary).at(-1) ?? "", error.stderr?.trim() || error.message);
  });
  // With --include, gh separates complete HTTP responses with a newline.
  const pages = stdout.split(pageBoundary).map((page) => {
    const separator = /\r?\n\r?\n/.exec(page);
    if (!separator || !/^HTTP\/\S+ 200\b/.test(page)) throw githubError(page, `Unexpected GitHub response for ${path}`);
    return JSON.parse(page.slice(separator.index).trim());
  });
  return paginate ? pages : pages[0];
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function scanConfig() {
  try {
    return loadConfig();
  } catch (error) {
    throw new CheckError(`Cannot load Trigger configuration: ${message(error)}`);
  }
}

function enabled(rule: Activation["rule"] | undefined) {
  return rule !== undefined && rule.enabled !== false;
}

type Item = NonNullable<Activation["items"]>[number];

function reset(work: Activation | Item) {
  work.result = "pending";
  delete work.error;
  delete work.nextCheck;
  delete work.failures;
}

function fail(work: Activation | Item, error: unknown) {
  work.error = message(error);
  if (error instanceof CheckError) {
    work.failures = (work.failures ?? 0) + 1;
    work.nextCheck = backoff(undefined, work.failures, error.retryAt);
  } else {
    work.result = "failed";
    delete work.nextCheck;
  }
}

function dueAt(a: Activation) {
  if (a.rule.selection) return a.poll?.nextCheck ?? 0;
  if (!a.items) return a.nextCheck ?? 0;
  let due = Infinity;
  for (const item of a.items) if (item.result === "pending") due = Math.min(due, item.nextCheck ?? 0);
  return due === Infinity ? 0 : due;
}

export function createTriggers(tasks: ReturnType<typeof createTasks>, signal: AbortSignal) {
  function entries() {
    return tasks.allRuns().flatMap((run) => (run.activations ?? []).map((a) => ({ run, a })));
  }

  let order = 0;
  // Commit matching rules in the same atomic write as the successful Run.
  function observe(run: Run) {
    try {
      const config = loadConfig();
      reconcile(config.triggers);
      for (const [trigger, rule] of Object.entries(config.triggers)) {
        const { source } = rule;
        if (
          rule.enabled === false ||
          source.pipeline !== run.pipeline ||
          (source.repo && source.repo !== run.primaryRepo) ||
          Object.entries(source.inputs).some(([key, value]) => run.params[key] !== value)
        )
          continue;
        const { target } = rule;
        const inputs = reviewRequest(config, rule, 1).params;
        delete inputs[target.pr];
        for (const [key, value] of Object.entries(inputs))
          if (config.pipelines[target.pipeline]!.params[key]?.type === "pr")
            inputs[key] = `https://github.com/${value.replace("#", "/pull/")}`;
        run.activations ??= [];
        run.activations.push({
          id: randomUUID(),
          trigger,
          rule: { ...rule, target: { ...target, inputs } },
          order: ++order,
          sourceRun: run.runId,
          result: "pending",
        });
      }
    } catch (error) {
      run.triggerError = message(error);
    }
  }

  function pool(repo: string, signal: AbortSignal) {
    const path = `repos/${repo}/pulls`;
    let identity: Promise<string> | undefined;
    function viewer() {
      identity ??= read("user", signal).then((value) => user.parse(value).login);
      return identity;
    }
    let listing: Promise<z.infer<typeof pull>[]> | undefined;
    let throughOrder = Infinity;
    async function list() {
      const pages = await read(`${path}?state=open&sort=created&direction=asc&per_page=100`, signal, true);
      throughOrder = order;
      const candidates = z
        .array(z.array(z.unknown()))
        .nonempty()
        .parse(pages)
        .flat()
        .map(parseCandidate)
        .filter((pr) => pr !== undefined);
      return candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
    }
    const reviews = new Map<number, Promise<boolean>>();
    async function reviewed(number: number) {
      const pages = await read(`${path}/${number}/reviews?per_page=100`, signal, true);
      const login = await viewer();
      return z
        .array(z.array(review))
        .nonempty()
        .parse(pages)
        .flat()
        .some((r) => r.user?.login === login && r.state !== "PENDING" && r.state !== "DISMISSED");
    }
    return {
      viewer,
      includes: (a: Activation) => (a.order ?? 0) <= throughOrder,
      candidates: () => (listing ??= list()),
      reviewed(number: number, fresh: boolean) {
        if (fresh) return reviewed(number);
        if (!reviews.has(number)) reviews.set(number, reviewed(number));
        return reviews.get(number)!;
      },
    };
  }

  const starting = new Map<string, string>();
  function selection(a: Activation, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const { repo, target } = a.rule;
    const path = `repos/${repo}/pulls`;
    let config: ReturnType<typeof loadConfig> | undefined;
    function reserved(number: number, config: ReturnType<typeof loadConfig>) {
      const pr = `${repo}#${number}`;
      return tasks.reservations().some((task) => {
        if (task.reviewTarget) return task.reviewTarget === pr;
        // Older Task records predate the explicit review target.
        const params = config.pipelines[task.pipeline]?.params;
        return Object.entries(task.key).some(([key, value]) => params?.[key]?.type === "pr" && value === pr);
      });
    }
    async function eligible(candidate: z.infer<typeof pull>, fresh = false) {
      const viewer = await shared.viewer();
      config ??= scanConfig();
      if (
        candidate.state !== "open" ||
        candidate.draft ||
        candidate.user?.login === viewer ||
        !sameRepository(candidate, repo) ||
        reserved(candidate.number, config)
      )
        return false;
      return !(await shared.reviewed(candidate.number, fresh));
    }
    async function select(stale = new Set<number>()) {
      const take = a.rule.take ?? 1;
      const selected = new Set<number>();
      await shared.viewer();
      for (const candidate of await shared.candidates()) {
        if (a.result !== "pending") break;
        if (stale.has(candidate.number) || !(await eligible(candidate))) continue;
        selected.add(candidate.number);
        if (selected.size === take) break;
      }
      return [...selected];
    }
    async function queue(number: number, id: string) {
      const current = recheck.parse(await read(`${path}/${number}`, signal));
      if (a.result !== "pending") return "cancelled";
      if (current.number !== number) {
        const detail = `Expected PR #${number}, received #${current.number}`;
        throw a.rule.selection ? new CheckError(detail) : Error(detail);
      }
      if (!("head" in current) || !(await eligible(current, true))) return "skipped";
      signal.throwIfAborted();
      const latest = scanConfig();
      if (a.result !== "pending" || !enabled(latest.triggers[a.trigger])) return "cancelled";
      if (reserved(number, latest)) return "skipped";
      // Legacy Activations predate both firing order and resolved input snapshots.
      const request = reviewRequest(latest, a.rule, number, a.order !== undefined);
      if (request.key[target.pr] !== `${repo}#${number}` || request.reviewTarget !== request.key[target.pr])
        throw Error("Review target changed");
      starting.set(a.id, id);
      try {
        const queued = tasks.queue({ ...request, pulls: [...request.pulls] }, false, id);
        if (typeof queued === "string") throw Error(queued);
        await queued;
        return "accepted" as const;
      } finally {
        starting.delete(a.id);
      }
    }
    return { select, queue };
  }

  async function scan(a: Activation, save: () => void, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const { select, queue } = selection(a, shared, signal);
    const stale = new Set<number>();
    while (a.result === "pending") {
      if (!enabled(scanConfig().triggers[a.trigger])) return "cancelled";
      if (!a.selection) {
        const [number] = await select(stale);
        if (a.result !== "pending") return "cancelled";
        if (!number) return stale.size ? "skipped" : "empty";
        a.selection = number;
        save();
      }
      const result = await queue(a.selection, a.id);
      if (result !== "skipped") return result;
      stale.add(a.selection);
      delete a.selection;
      save();
    }
    return "cancelled";
  }

  function accepted(a: Activation | Item) {
    return tasks.run(a.id) ?? tasks.request(a.id);
  }

  async function batch(run: Run, a: Activation, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const save = () => tasks.saveActivations(run);
    const { select, queue } = selection(a, shared, signal);
    const single = (a.rule.take ?? 1) === 1;
    if (!a.items) {
      try {
        // Pre-batch snapshots use the Activation ID as the Task ID.
        const numbers = a.selection ? [a.selection] : await select();
        if (a.result !== "pending") return;
        reset(a);
        a.items = numbers.map((selection) => ({ selection, id: single ? a.id : randomUUID(), result: "pending" }));
        if (single) a.selection = numbers[0];
        if (!numbers.length) a.result = "empty";
      } catch (error) {
        signal.throwIfAborted();
        if (a.result === "pending") fail(a, error);
      }
      save();
      if (!a.items?.length) return;
    }
    for (const item of a.items) {
      signal.throwIfAborted();
      if (a.result !== "pending") return;
      if (item.result !== "pending" || (item.nextCheck ?? 0) > Date.now()) continue;
      try {
        const result = accepted(item) ? "accepted" : await queue(item.selection, item.id);
        if (a.result !== "pending") return settleInterrupted(run, a, item);
        reset(item);
        item.result = result === "cancelled" ? "skipped" : result;
      } catch (error) {
        if (a.result !== "pending") return settleInterrupted(run, a, item);
        signal.throwIfAborted();
        if (!accepted(item)) fail(item, error);
        else {
          reset(item);
          item.result = "accepted";
        }
      }
      if (item.result === "accepted") item.task = item.id;
      if (single) {
        a.task = item.task;
        a.error = item.error;
      }
      save();
    }
    a.result = batchResult(a.items);
    save();
  }

  function batchResult(items: Item[]) {
    return items.some((i) => i.result === "pending")
      ? "pending"
      : items.some((i) => i.result === "failed")
        ? "failed"
        : items.some((i) => i.result === "accepted")
          ? "accepted"
          : "skipped";
  }

  function settleInterrupted(run: Run, a: Activation, item: Item) {
    if (item.result === "pending") finish(run, a, a.result);
  }

  function finish(run: Run, a: Activation, result: Activation["result"], error?: string) {
    a.result = result;
    if (result === "cancelled" && a.error) a.error = error ? `${a.error}; ${error}` : a.error;
    else a.error = error;
    delete a.poll;
    if (result === "cancelled" || result === "skipped") {
      delete a.nextCheck;
      for (const item of a.items ?? []) {
        if (item.result !== "pending") continue;
        const claimed = accepted(item);
        if (!claimed && starting.get(a.id) === item.id) continue;
        reset(item);
        if (claimed) {
          item.result = "accepted";
          item.task = item.id;
          if (item.id === a.id) a.task = item.id;
        } else {
          item.result = "skipped";
          item.error = error;
        }
      }
      if (result === "skipped" && a.items) a.result = batchResult(a.items);
    }
    if (result === "accepted") a.task = a.id;
    tasks.saveActivations(run);
    if (result === "cancelled") {
      const worker = workers.get(a.rule.repo);
      if (worker && !pending(a.rule.repo).length) worker.abort();
    }
  }

  function reconcile(rules: ReturnType<typeof loadConfig>["triggers"]) {
    for (const { run, a } of entries()) {
      if (starting.get(a.id) === a.id || (a.result !== "pending" && a.result !== "failed")) continue;
      if (!rules[a.trigger] && !a.rule.selection) {
        if (a.result === "pending") finish(run, a, "skipped", "Trigger removed from configuration");
      } else if (!enabled(rules[a.trigger])) finish(run, a, "cancelled", "Trigger disabled or removed");
    }
  }

  function refresh() {
    try {
      reconcile(loadConfig().triggers);
    } catch (error) {
      console.error(error);
    }
  }
  watchFile(configPath, { interval: 250, persistent: false }, refresh);
  signal.addEventListener("abort", () => unwatchFile(configPath, refresh));

  async function poll(run: Run, a: Activation, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const save = () => tasks.saveActivations(run);
    const outcome = await check(signal, a.poll, a.rule.intervalSeconds, async () => {
      try {
        return await scan(a, save, shared, signal);
      } catch (error) {
        if (error instanceof CheckError || error instanceof z.ZodError || error instanceof SyntaxError) throw error;
        if (a.result === "pending" && !signal.aborted) a.error = message(error);
        return "failed" as const;
      }
    });
    if (a.result !== "pending") return;
    const { result, error, nextCheck, failures } = outcome;
    if (accepted(a)) finish(run, a, "accepted");
    else if (result === "error" || result === "empty" || result === "skipped") {
      a.poll = { result, nextCheck, failures };
      a.error = error;
      save();
    } else finish(run, a, result, result === "failed" ? a.error : undefined);
  }

  const workers = new Map<string, AbortController>();
  const sleeping = new Map<string, AbortController>();
  function pending(repo: string) {
    return entries().filter(({ a }) => a.rule.repo === repo && a.result === "pending");
  }

  function schedule() {
    if (signal.aborted) return;
    for (const { a } of entries()) {
      if (a.result !== "pending") continue;
      const { repo } = a.rule;
      if (dueAt(a) <= Date.now()) sleeping.get(repo)?.abort();
      if (workers.has(repo)) continue;
      const worker = new AbortController();
      workers.set(repo, worker);
      const stop = AbortSignal.any([signal, worker.signal]);
      void drain(repo, stop)
        .catch((error) => {
          if (stop.aborted) return;
          console.error(error);
          setTimeout(schedule, 1000).unref();
        })
        .finally(() => {
          workers.delete(repo);
          if (stop.aborted && !signal.aborted) schedule();
        });
    }
  }

  async function drain(repo: string, signal: AbortSignal) {
    while (!signal.aborted) {
      const searches = pending(repo);
      if (!searches.length) return;
      const next = Math.min(...searches.map(({ a }) => dueAt(a)));
      if (next > Date.now()) {
        const timer = new AbortController();
        sleeping.set(repo, timer);
        const wake = AbortSignal.any([signal, timer.signal]);
        try {
          await waitUntil(wake, next);
        } catch (error) {
          if (!wake.aborted) throw error;
        } finally {
          sleeping.delete(repo);
        }
        continue;
      }
      const now = Date.now();
      const shared = pool(repo, signal);
      // Include new completions arriving during the read, but never reuse this snapshot for a later poll.
      while (!signal.aborted) {
        const due = pending(repo).filter(({ a }) => shared.includes(a) && dueAt(a) <= now);
        const oldest = due.sort((x, y) => (x.a.order ?? 0) - (y.a.order ?? 0))[0];
        if (!oldest) break;
        if (oldest.a.rule.selection) await poll(oldest.run, oldest.a, shared, signal);
        else await batch(oldest.run, oldest.a, shared, signal);
      }
    }
  }

  function restore() {
    for (const { run, a } of entries()) {
      order = Math.max(order, a.order ?? 0);
      if (a.result === "cancelled" && a.items?.some((item) => item.result === "pending")) finish(run, a, "cancelled");
      if (a.result === "pending" && !a.items && accepted(a)) finish(run, a, "accepted");
    }
    if (entries().some(({ a }) => a.result === "pending" || a.result === "failed")) refresh();
    schedule();
  }

  function change(id: string, action: string) {
    refresh();
    const entry = entries().find(({ a }) => a.id === id);
    if (!entry || starting.has(id)) return "Activation unavailable";
    const { a, run } = entry;
    if (a.result === "cancelled") return "Activation cannot be changed";
    if (action === "cancel" && (a.result === "pending" || a.result === "failed")) finish(run, a, "cancelled");
    else if (action === "retry") {
      if (a.result !== "failed" && !(a.result === "pending" && a.items?.some((item) => item.result === "failed")))
        return "No failed work for this Activation";
      for (const item of a.items ?? []) if (item.result === "failed") reset(item);
      reset(a);
      finish(run, a, "pending");
      schedule();
    } else return "Activation cannot be changed";
    return a;
  }

  function list() {
    const { triggers } = loadConfig();
    reconcile(triggers);
    const runs = tasks.allRuns();
    return {
      triggers,
      activations: runs.flatMap((run) => run.activations ?? []),
      errors: runs.filter((run) => run.triggerError).map((run) => ({ sourceRun: run.runId, error: run.triggerError })),
    };
  }
  return { observe, schedule, restore, list, change };
}
