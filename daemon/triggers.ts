import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { promisify } from "node:util";
import { reviewRequest, type Activation, type Run } from "@factory/shared";
import { configPath, loadConfig } from "@factory/shared/local";
import { z } from "zod";
import type { createTasks } from "./tasks.ts";
import { retryAt } from "./blockers.ts";
import { CheckError, schedule as check, waitUntil } from "./scheduler.ts";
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
    const viewer = read("user", signal).then((value) => user.parse(value).login);
    let listing: Promise<z.infer<typeof pull>[]> | undefined;
    async function list() {
      const pages = await read(`${path}?state=open&sort=created&direction=asc&per_page=100`, signal, true);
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
      const login = await viewer;
      return z
        .array(z.array(review))
        .nonempty()
        .parse(pages)
        .flat()
        .some((r) => r.user?.login === login && r.state !== "PENDING" && r.state !== "DISMISSED");
    }
    return {
      viewer,
      candidates: () => (listing ??= list()),
      reviewed(number: number, fresh: boolean) {
        if (fresh) return reviewed(number);
        if (!reviews.has(number)) reviews.set(number, reviewed(number));
        return reviews.get(number)!;
      },
    };
  }

  const starting = new Set<string>();
  async function scan(a: Activation, save: () => void, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const { repo, target } = a.rule;
    const path = `repos/${repo}/pulls`;
    const viewer = await shared.viewer;
    const config = scanConfig();
    if (!enabled(config.triggers[a.trigger])) return "cancelled";
    function reserved(number: number) {
      const pr = `${repo}#${number}`;
      return tasks.reservations().some((task) => {
        if (task.reviewTarget) return task.reviewTarget === pr;
        // Older Task records predate the explicit review target.
        const params = config.pipelines[task.pipeline]?.params;
        return Object.entries(task.key).some(([key, value]) => params?.[key]?.type === "pr" && value === pr);
      });
    }
    async function eligible(candidate: z.infer<typeof pull>, fresh = false) {
      if (
        candidate.state !== "open" ||
        candidate.draft ||
        candidate.user?.login === viewer ||
        !sameRepository(candidate, repo) ||
        reserved(candidate.number)
      )
        return false;
      return !(await shared.reviewed(candidate.number, fresh));
    }
    const stale = new Set<number>();
    while (a.result === "pending") {
      if (!a.selection) {
        for (const candidate of await shared.candidates()) {
          if (a.result !== "pending") return "cancelled";
          if (stale.has(candidate.number) || !(await eligible(candidate))) continue;
          if (a.result !== "pending") return "cancelled";
          a.selection = candidate.number;
          save();
          break;
        }
      }
      if (!a.selection) return stale.size ? "skipped" : "empty";
      const current = recheck.parse(await read(`${path}/${a.selection}`, signal));
      if (a.result !== "pending") return "cancelled";
      if (current.number !== a.selection) throw new CheckError("Wrong PR number");
      if (!("head" in current) || !(await eligible(current, true)) || reserved(a.selection)) {
        if (!a.rule.selection) return "skipped";
        stale.add(a.selection);
        delete a.selection;
        save();
        continue;
      }
      signal.throwIfAborted();
      const latest = scanConfig();
      if (a.result !== "pending" || !enabled(latest.triggers[a.trigger])) return "cancelled";
      const request = reviewRequest(latest, a.rule, a.selection);
      if (request.key[target.pr] !== `${repo}#${a.selection}` || request.reviewTarget !== request.key[target.pr])
        throw Error("Review target changed");
      starting.add(a.id);
      try {
        const queued = tasks.queue({ ...request, pulls: [...request.pulls] }, false, a.id);
        if (typeof queued === "string") throw Error(queued);
        await queued;
        return "accepted";
      } finally {
        starting.delete(a.id);
      }
    }
    return "cancelled";
  }

  function accepted(a: Activation) {
    return tasks.run(a.id) ?? tasks.request(a.id);
  }

  function finish(run: Run, a: Activation, result: Activation["result"], error?: string) {
    a.result = result;
    if (result === "cancelled" && a.error) a.error = error ? `${a.error}; ${error}` : a.error;
    else a.error = error;
    delete a.poll;
    if (result === "accepted") a.task = a.id;
    tasks.saveActivations(run);
    if (result === "cancelled") {
      const worker = workers.get(a.rule.repo);
      if (worker && !pending(a.rule.repo).length) worker.abort();
    }
  }

  function reconcile(rules: ReturnType<typeof loadConfig>["triggers"]) {
    for (const { run, a } of entries()) {
      if (starting.has(a.id) || (a.result !== "pending" && a.result !== "failed")) continue;
      if (!enabled(rules[a.trigger])) finish(run, a, "cancelled", "Trigger disabled or removed");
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
        if (
          a.rule.selection &&
          (error instanceof CheckError || error instanceof z.ZodError || error instanceof SyntaxError)
        )
          throw error;
        if (a.result === "pending" && !signal.aborted) a.error = message(error);
        return "failed" as const;
      }
    });
    if (a.result !== "pending") return;
    const { result, error, nextCheck, failures } = outcome;
    if (accepted(a)) finish(run, a, "accepted");
    else if (result === "error" || (a.rule.selection && (result === "empty" || result === "skipped"))) {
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
      if (!a.poll) sleeping.get(repo)?.abort();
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
      const next = Math.min(...searches.map(({ a }) => a.poll?.nextCheck ?? 0));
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
        const due = pending(repo).filter(({ a }) => (a.poll?.nextCheck ?? 0) <= now);
        const oldest = due.sort((x, y) => (x.a.order ?? 0) - (y.a.order ?? 0))[0];
        if (!oldest) break;
        await poll(oldest.run, oldest.a, shared, signal);
      }
    }
  }

  function restore() {
    for (const { run, a } of entries()) {
      order = Math.max(order, a.order ?? 0);
      if (a.result === "pending" && accepted(a)) finish(run, a, "accepted");
    }
    if (entries().some(({ a }) => a.result === "pending" || a.result === "failed")) refresh();
    schedule();
  }

  function change(id: string, action: string) {
    refresh();
    const entry = entries().find(({ a }) => a.id === id);
    if (!entry || starting.has(id)) return "Activation unavailable";
    const { a, run } = entry;
    if (action === "cancel" && (a.result === "pending" || a.result === "failed")) finish(run, a, "cancelled");
    else if (action === "retry" && a.result === "failed") {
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
