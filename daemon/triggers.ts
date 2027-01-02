import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { isDeepStrictEqual, promisify } from "node:util";
import { defined, triggerRequest, type Activation, type Run } from "@factory/shared";
import { configPath, loadConfig } from "@factory/shared/local";
import { z } from "zod";
import type { createTasks } from "./tasks.ts";
import { retryAt } from "./blockers.ts";
import { currentIssue, eligibleIssue, holdsClaim, issues, soleAssignee, user } from "./claims.ts";
import { backoff, CheckError, schedule as check, waitUntil } from "./scheduler.ts";
import { createSchedules } from "./schedules.ts";
import { pullIdentity, sameRepository } from "./workspace.ts";

const execute = promisify(execFile);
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

class RateLimited extends CheckError {}
class RequestRejected extends Error {}

function githubError(output: string, reason: string) {
  const status = Number(/^HTTP\/\S+ (\d+)/.exec(output)?.[1]);
  const retry = retryAt(output);
  if (status === 429 || (status === 403 && (retry || /rate limit/i.test(reason))))
    return new RateLimited(reason, retry);
  return status >= 400 && status < 500 && status !== 408 && !retry && !/rate limit/i.test(reason)
    ? new RequestRejected(reason)
    : new CheckError(reason, retry);
}

const pageBoundary = /\r?\n(?=HTTP\/\S+ \d{3}\b)/;
async function github(
  path: string,
  signal: AbortSignal,
  options?: true | { method: "POST" | "DELETE"; login: string },
): Promise<unknown> {
  const flags =
    options === true ? ["--paginate"] : options ? ["-X", options.method, "-f", `assignees[]=${options.login}`] : [];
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
    if (!separator || !/^HTTP\/\S+ 20[01]\b/.test(page))
      throw githubError(page, `Unexpected GitHub response for ${path}`);
    return JSON.parse(page.slice(separator.index).trim());
  });
  return options === true ? pages : pages[0];
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function readIssueData<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new CheckError(error.message);
    throw error;
  }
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

function fail(work: Activation | Item, error: unknown, interval?: number) {
  work.error = message(error);
  if (error instanceof CheckError) {
    work.failures = (work.failures ?? 0) + 1;
    work.nextCheck = backoff(interval, work.failures, error.retryAt);
  } else {
    work.result = "failed";
    delete work.nextCheck;
  }
}

function dueAt(a: Activation) {
  if (a.rule.selection && !a.items) return a.poll?.nextCheck ?? 0;
  if (!a.items) return a.nextCheck ?? 0;
  let due = Infinity;
  for (const item of a.items) if (item.result === "pending") due = Math.min(due, item.nextCheck ?? 0);
  return due === Infinity ? 0 : due;
}

export function createTriggers(tasks: ReturnType<typeof createTasks>, signal: AbortSignal) {
  const calendar = createSchedules(signal, refresh);
  function entries(): { run: Run | undefined; a: Activation }[] {
    return [
      ...tasks.allRuns().flatMap((run) => (run.activations ?? []).map((a) => ({ run, a }))),
      ...calendar.activations.map((a) => ({ run: undefined, a })),
    ];
  }

  function persist(run: Run | undefined, a: Activation) {
    if (run) tasks.saveActivations(run);
    else calendar.save(a);
  }

  let order = 0;
  function snapshot(config: ReturnType<typeof loadConfig>, trigger: string) {
    const rule = defined(config.triggers[trigger]);
    const { target } = rule;
    const inputs = triggerRequest(config, rule, 1).params;
    delete inputs["issue" in target ? target.issue : target.pr];
    for (const [key, value] of Object.entries(inputs))
      if (defined(config.pipelines[target.pipeline]).params[key]?.type === "pr")
        inputs[key] = `https://github.com/${value.replace("#", "/pull/")}`;
    return {
      id: randomUUID(),
      trigger,
      rule: { ...rule, target: { ...target, inputs } },
      order: ++order,
      result: "pending" as const,
    };
  }

  // Commit matching rules in the same atomic write as the successful Run.
  function observe(run: Run) {
    try {
      const config = loadConfig();
      try {
        reconcile(config);
      } catch (error) {
        console.error(error);
      }
      for (const [trigger, rule] of Object.entries(config.triggers)) {
        const { source } = rule;
        if (
          rule.enabled === false ||
          "cron" in source ||
          source.pipeline !== run.pipeline ||
          (source.repo && source.repo !== run.primaryRepo) ||
          Object.entries(source.inputs).some(([key, value]) => run.params[key] !== value)
        )
          continue;
        run.activations ??= [];
        run.activations.push({ ...snapshot(config, trigger), sourceRun: run.runId });
      }
    } catch (error) {
      run.triggerError = message(error);
    }
  }

  function pool(repo: string, signal: AbortSignal) {
    const path = `repos/${repo}/pulls`;
    let identity: Promise<string> | undefined;
    function viewer() {
      identity ??= github("user", signal).then((value) => user.parse(value).login);
      return identity;
    }
    let listing: Promise<z.infer<typeof pull>[]> | undefined;
    let throughOrder = Infinity;
    async function list() {
      const pages = await github(`${path}?state=open&sort=created&direction=asc&per_page=100`, signal, true);
      throughOrder = Math.min(throughOrder, order);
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
      const pages = await github(`${path}/${number}/reviews?per_page=100`, signal, true);
      const login = await viewer();
      return z
        .array(z.array(review))
        .nonempty()
        .parse(pages)
        .flat()
        .some((r) => r.user?.login === login && r.state !== "PENDING" && r.state !== "DISMISSED");
    }
    const listings = new Map<string, Promise<ReturnType<typeof issues>>>();
    async function listIssues(label: string) {
      const pages = await github(
        `repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=100`,
        signal,
        true,
      );
      throughOrder = Math.min(throughOrder, order);
      return issues(pages);
    }
    return {
      viewer,
      issues(label: string) {
        if (!listings.has(label))
          listings.set(
            label,
            readIssueData(() => listIssues(label)),
          );
        return defined(listings.get(label));
      },
      includes: (a: Activation) => (a.order ?? 0) <= throughOrder,
      candidates: () => (listing ??= list()),
      reviewed(number: number, fresh: boolean) {
        if (fresh) return reviewed(number);
        if (!reviews.has(number)) reviews.set(number, reviewed(number));
        return defined(reviews.get(number));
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
      const current = recheck.parse(await github(`${path}/${number}`, signal));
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
      const request = triggerRequest(latest, a.rule, number, a.order !== undefined);
      if (
        !("pr" in target) ||
        request.key[target.pr] !== `${repo}#${number}` ||
        request.reviewTarget !== request.key[target.pr]
      )
        throw Error("Review target changed");
      return start(a, id, request);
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

  async function start(a: Activation, id: string, request: ReturnType<typeof triggerRequest>) {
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

  function available(a: Activation, number: number, config: ReturnType<typeof loadConfig>) {
    const request = triggerRequest(config, a.rule, number, true);
    if (
      tasks
        .reservations()
        .some((task) => task.pipeline === request.pipeline && isDeepStrictEqual(task.key, request.key))
    )
      return;
    return request;
  }

  function reservedClaim(a: Activation, number: number, except?: Item) {
    return entries().some(
      ({ a: other }) =>
        other.rule.repo === a.rule.repo &&
        other.items?.some((item) => item !== except && item.selection === number && holdsClaim(item)),
    );
  }

  async function selectIssues(a: Activation, shared: ReturnType<typeof pool>, stale: Set<number>) {
    const { repo, label, take = 1 } = a.rule;
    if (!label) throw Error("Missing implementation label");
    const selected = new Set<number>();
    const candidates = await shared.issues(label);
    const config = scanConfig();
    let unknown: CheckError | undefined;
    for (const candidate of candidates) {
      const { number } = candidate;
      if (candidate.assignees.length || stale.has(number) || reservedClaim(a, number)) continue;
      try {
        if (!eligibleIssue(candidate, repo, label) || !available(a, number, config)) continue;
      } catch (error) {
        if (!(error instanceof CheckError)) throw error;
        unknown = error;
        continue;
      }
      selected.add(number);
      if (selected.size === take) break;
    }
    if (!selected.size && unknown) throw unknown;
    return [...selected];
  }

  async function claimIssue(a: Activation, item: Item, save: () => void, signal: AbortSignal) {
    const { repo, label } = a.rule;
    const number = item.selection;
    const path = `repos/${repo}/issues/${number}`;
    const login = await readIssueData(async () => user.parse(await github("user", signal)).login);
    const inspect = () => readIssueData(async () => currentIssue(await github(path, signal), repo, number));
    let current = await inspect();
    function request() {
      signal.throwIfAborted();
      const config = scanConfig();
      if (!enabled(config.triggers[a.trigger])) reconcile(config);
      if (a.result !== "pending" || item.result !== "pending") return;
      if (!label || !eligibleIssue(current, repo, label) || reservedClaim(a, number, item)) return;
      return available(a, number, config);
    }
    if (!item.claim) {
      if (current.assignees.length) return "skipped";
      const candidate = request();
      if (!candidate) return "skipped";
      // A restart after intent but before a verified response cannot prove who assigned us.
      item.claim = { login, key: candidate.key, state: "assigning" };
      save();
      try {
        const assigned = currentIssue(
          await github(`${path}/assignees`, signal, { method: "POST", login }),
          repo,
          number,
        );
        if (!soleAssignee(assigned, login)) throw Error(`Expected only ${login} on ${repo}#${number}`);
      } catch (error) {
        // A rejected request is safe to retry. A lost response may hide a successful assignment.
        if (error instanceof RateLimited || error instanceof RequestRejected) {
          delete item.claim;
          if (a.result !== "pending") save();
          throw error;
        }
        item.claim.state = "uncertain";
        const reason = `Confirm or reject assignment: ${message(error)}`;
        item.error = item.error ? `${item.error}; ${reason}` : reason;
        save();
        throw Error(reason);
      }
      item.claim.state = "verified";
      save();
      current = await inspect();
    }
    if (item.claim.state !== "verified" || item.claim.login !== login)
      throw Error(`Cannot verify Claim for ${item.claim.login}`);
    if (!soleAssignee(current, login)) {
      if (!current.assignees.some((u) => u.login === login)) item.claim.state = "uncertain";
      throw Error(`Expected only ${login} on ${repo}#${number}`);
    }
    const latest = request();
    if (!latest || !isDeepStrictEqual(latest.key, item.claim.key))
      throw Error(`Claimed issue ${repo}#${number} no longer eligible`);
    return start(a, item.id, latest);
  }

  async function batch(run: Run | undefined, a: Activation, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const save = () => persist(run, a);
    const { select, queue } = selection(a, shared, signal);
    const implementation = "issue" in a.rule.target;
    const stale = new Set<number>();
    const single = (a.rule.take ?? 1) === 1;
    do {
      if (!a.items) {
        try {
          // Pre-batch snapshots use the Activation ID as the Task ID.
          const numbers = a.selection
            ? [a.selection]
            : implementation
              ? await selectIssues(a, shared, stale)
              : await select();
          if (a.result !== "pending") return;
          reset(a);
          if (a.rule.selection && !numbers.length) {
            a.poll = {
              result: stale.size ? "skipped" : "empty",
              failures: 0,
              nextCheck: Date.now() + (a.rule.intervalSeconds ?? 60) * 1000,
            };
            save();
            return;
          }
          delete a.poll;
          a.items = numbers.map((selection) => ({ selection, id: single ? a.id : randomUUID(), result: "pending" }));
          if (single) a.selection = numbers[0];
          if (!numbers.length) a.result = "empty";
        } catch (error) {
          signal.throwIfAborted();
          if (a.result === "pending") {
            fail(a, error, a.rule.intervalSeconds);
            if (a.rule.selection && a.nextCheck)
              a.poll = { result: "error", failures: defined(a.failures), nextCheck: a.nextCheck };
          }
        }
        save();
        if (!a.items?.length) return;
      }
      for (const item of a.items) {
        signal.throwIfAborted();
        if (a.result !== "pending") return;
        if (item.result !== "pending" || (item.nextCheck ?? 0) > Date.now()) continue;
        delete item.nextCheck;
        try {
          const result = accepted(item)
            ? "accepted"
            : implementation
              ? await claimIssue(a, item, save, signal)
              : await queue(item.selection, item.id);
          if (a.result !== "pending") return settleInterrupted(run, a, item);
          reset(item);
          item.result = result === "cancelled" ? "skipped" : result;
        } catch (error) {
          if (a.result !== "pending") return settleInterrupted(run, a, item);
          signal.throwIfAborted();
          if (!accepted(item)) fail(item, error, a.rule.intervalSeconds);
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
      if (a.rule.selection && a.result === "skipped" && !a.items[0]?.claim) {
        stale.add(defined(a.selection));
        delete a.items;
        delete a.selection;
        a.result = "pending";
      }
      save();
    } while (!a.items && a.result === "pending");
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

  function settleInterrupted(run: Run | undefined, a: Activation, item: Item) {
    if (item.result === "pending") finish(run, a, a.result);
  }

  function finish(run: Run | undefined, a: Activation, result: Activation["result"], error?: string) {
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
    persist(run, a);
    if (result === "cancelled") {
      const worker = workers.get(a.rule.repo);
      if (worker && !pending(a.rule.repo).length) worker.abort();
    }
  }

  function reconcile(config: ReturnType<typeof loadConfig>) {
    const rules = config.triggers;
    for (const { run, a } of entries()) {
      if (starting.get(a.id) === a.id || (a.result !== "pending" && a.result !== "failed")) continue;
      if (run && !rules[a.trigger] && !a.rule.selection && "pr" in a.rule.target) {
        if (a.result === "pending") finish(run, a, "skipped", "Trigger removed from configuration");
      } else if (!enabled(rules[a.trigger])) finish(run, a, "cancelled", "Trigger disabled or removed");
    }
    if (calendar.update(rules, (name, scheduledAt) => ({ ...snapshot(config, name), scheduledAt }))) schedule();
  }

  function refresh() {
    try {
      reconcile(loadConfig());
    } catch (error) {
      console.error(error);
    }
  }
  watchFile(configPath, { interval: 250, persistent: false }, refresh);
  signal.addEventListener("abort", () => unwatchFile(configPath, refresh));

  async function poll(run: Run | undefined, a: Activation, shared: ReturnType<typeof pool>, signal: AbortSignal) {
    const save = () => persist(run, a);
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
        if (oldest.a.rule.selection && "pr" in oldest.a.rule.target) await poll(oldest.run, oldest.a, shared, signal);
        else await batch(oldest.run, oldest.a, shared, signal);
        if (!oldest.run && oldest.a.result !== "pending") refresh();
      }
    }
  }

  function restore() {
    for (const { run, a } of entries()) {
      order = Math.max(order, a.order ?? 0);
      if ("issue" in a.rule.target && a.items?.length) {
        let changed = false;
        for (const item of a.items) {
          if (item.task) continue;
          const state = item.claim?.state;
          if (item.result === "pending" && accepted(item)) {
            reset(item);
            item.result = "accepted";
            item.task = item.id;
            if (item.id === a.id) a.task = item.id;
            changed = true;
          } else if (
            item.claim &&
            (state === "assigning" || state === "releasing" || (state === "uncertain" && item.result === "pending"))
          ) {
            item.claim.state = "uncertain";
            fail(item, Error("Interrupted assignment change: confirm or reject ownership"));
            changed = true;
          }
        }
        if (changed) {
          if (a.result !== "cancelled") a.result = batchResult(a.items);
          persist(run, a);
        }
      }
      if (a.result === "cancelled" && a.items?.some((item) => item.result === "pending")) finish(run, a, "cancelled");
      if (a.result === "pending" && !a.items && accepted(a)) finish(run, a, "accepted");
    }
    refresh();
    schedule();
  }

  function overlaps(a: Activation) {
    const active = a.scheduledAt !== undefined && calendar.pending(a.trigger);
    return active && active !== a;
  }

  const resolving = new Set<string>();
  async function resolveClaim(run: Run | undefined, a: Activation, item: Item, action: string) {
    const { claim, selection: number } = item;
    if (!claim || item.task || accepted(item) || starting.has(a.id) || resolving.has(item.id))
      return "Claim unavailable";
    const cancelled = () => a.result === "cancelled";
    if (item.result === "pending" && !item.nextCheck) return "Claim in progress";
    if (action === "release" ? claim.state !== "verified" : claim.state !== "uncertain")
      return "Invalid action for Claim";
    const { repo } = a.rule;
    const path = `repos/${repo}/issues/${number}`;
    resolving.add(item.id);
    if (item.result === "pending") {
      fail(item, Error("Release requested"));
      a.result = batchResult(defined(a.items));
      persist(run, a);
    }
    try {
      if (action === "reject") {
        claim.state = "rejected";
      } else {
        const login = user.parse(await github("user", signal)).login;
        if (login !== claim.login) throw Error(`Expected authenticated user ${claim.login}`);
        const current = currentIssue(await github(path, signal), repo, number);
        if (action === "confirm") {
          if (!soleAssignee(current, login)) throw Error(`Expected only ${login} on ${repo}#${number}`);
          claim.state = "verified";
        } else {
          if (!current.assignees.some((u) => u.login === login)) {
            claim.state = "uncertain";
            throw Error(`${login} is no longer assigned; reject the Claim to leave GitHub untouched`);
          }
          if (
            tasks
              .reservations()
              .some((task) => task.pipeline === a.rule.target.pipeline && isDeepStrictEqual(task.key, claim.key))
          )
            throw Error("Task already exists");
          claim.state = "releasing";
          persist(run, a);
          const released = currentIssue(
            await github(`${path}/assignees`, signal, { method: "DELETE", login }),
            repo,
            number,
          );
          if (released.assignees.some((u) => u.login === login)) throw Error(`Could not release ${login}`);
          claim.state = "released";
        }
      }
      refresh();
      if (action === "confirm" && !cancelled() && overlaps(a))
        throw Error("Ownership verified. Retry after the other scheduled Activation finishes");
      reset(item);
      if (action !== "confirm" || cancelled()) item.result = "skipped";
      if (!cancelled()) {
        a.result = batchResult(defined(a.items));
        if (item.id === a.id) delete a.error;
      }
      persist(run, a);
      return a;
    } catch (error) {
      if (claim.state === "releasing") claim.state = error instanceof RateLimited ? "verified" : "uncertain";
      fail(item, Error(message(error)));
      if (!cancelled()) a.result = batchResult(defined(a.items));
      persist(run, a);
      return defined(item.error);
    } finally {
      resolving.delete(item.id);
      if (!run) refresh();
      schedule();
    }
  }

  async function change(id: string, action: string) {
    refresh();
    if (action === "confirm" || action === "reject" || action === "release") {
      for (const { run, a } of entries()) {
        const item = a.items?.find((item) => item.id === id);
        if (item) return resolveClaim(run, a, item, action);
      }
      return "Claim unavailable";
    }
    const entry = entries().find(({ a }) => a.id === id);
    if (!entry || starting.has(id)) return "Activation unavailable";
    const { a, run } = entry;
    if (a.result === "cancelled") return "Activation cannot be changed";
    if (action === "cancel" && (a.result === "pending" || a.result === "failed")) finish(run, a, "cancelled");
    else if (action === "retry") {
      if (a.result !== "failed" && !(a.result === "pending" && a.items?.some((item) => item.result === "failed")))
        return "No failed work for this Activation";
      if (overlaps(a)) return "Retry after the other scheduled Activation finishes";
      const failed = a.items?.filter(
        (item) => item.result === "failed" && item.claim?.state !== "uncertain" && !resolving.has(item.id),
      );
      if (failed && !failed.length) return "Confirm or reject uncertain ownership first";
      for (const item of failed ?? []) reset(item);
      reset(a);
      finish(run, a, "pending");
      schedule();
    } else return "Activation cannot be changed";
    if (!run) refresh();
    return a;
  }

  function list() {
    const config = loadConfig();
    reconcile(config);
    const runs = tasks.allRuns();
    return {
      triggers: config.triggers,
      schedules: calendar.schedules,
      activations: entries().map(({ a }) => a),
      errors: runs.filter((run) => run.triggerError).map((run) => ({ sourceRun: run.runId, error: run.triggerError })),
    };
  }
  return { observe, schedule, restore, list, change };
}
