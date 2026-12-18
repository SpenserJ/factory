import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { reviewRequest, type Activation, type Run } from "@factory/shared";
import { loadConfig } from "@factory/shared/local";
import { z } from "zod";
import type { createTasks } from "./tasks.ts";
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

function parseCandidate(value: unknown) {
  if (pullIdentity.safeParse(value).success) return pull.parse(value);
}

const review = z.object({
  user: author,
  state: z.enum(["PENDING", "DISMISSED", "APPROVED", "COMMENTED", "CHANGES_REQUESTED"]),
});

async function read(path: string, signal: AbortSignal, paginate = false): Promise<unknown> {
  const flags = paginate ? ["--paginate", "--slurp"] : [];
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", ...flags, path], {
    signal,
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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
        run.activations.push({ id: randomUUID(), trigger, rule, sourceRun: run.runId ?? run.id, result: "pending" });
      }
    } catch (error) {
      run.triggerError = message(error);
    }
  }

  async function scan(a: Activation, save: () => void) {
    function removed() {
      a.error = "Trigger removed from configuration";
      return "skipped" as const;
    }
    const { repo, target } = a.rule;
    const path = `repos/${repo}/pulls`;
    const config = loadConfig();
    if (!config.triggers[a.trigger]) return removed();
    const viewer = user.parse(await read("user", signal)).login;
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
    if (!a.selection) {
      const pages = await read(`${path}?state=open&sort=created&direction=asc&per_page=100`, signal, true);
      const candidates = z
        .array(z.array(z.unknown()))
        .nonempty()
        .parse(pages)
        .flat()
        .map(parseCandidate)
        .filter((pr) => pr !== undefined);
      candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
      for (const candidate of candidates) {
        if (!(await eligible(candidate))) continue;
        a.selection = candidate.number;
        save();
        break;
      }
    }
    if (!a.selection) return "empty";
    const current = parseCandidate(await read(`${path}/${a.selection}`, signal));
    if (!current || current.number !== a.selection || !(await eligible(current))) return "skipped";
    signal.throwIfAborted();
    const latest = loadConfig();
    if (!latest.triggers[a.trigger]) return removed();
    const request = reviewRequest(latest, a.rule, a.selection);
    if (request.key[target.pr] !== `${repo}#${a.selection}` || request.reviewTarget !== request.key[target.pr])
      throw Error("Review target changed");
    if (reserved(a.selection)) return "skipped";
    const queued = tasks.queue({ ...request, pulls: [...request.pulls] }, false, a.id);
    if (typeof queued === "string") throw Error(queued);
    await queued;
    return "accepted";
  }

  let tail = Promise.resolve();
  function schedule(run: Run) {
    for (const a of run.activations ?? []) {
      if (a.result !== "pending") continue;
      tail = tail
        .then(async () => {
          if (signal.aborted) return;
          // The preallocated Task ID proves acceptance even if kickoff failed or the daemon exited.
          const accepted = () => tasks.run(a.id) ?? tasks.request(a.id);
          const save = () => tasks.saveActivations(run);
          try {
            a.result = accepted() ? "accepted" : await scan(a, save);
          } catch (error) {
            if (signal.aborted) return;
            a.error = message(error);
            a.result = accepted() ? "accepted" : "failed";
          }
          if (a.result === "accepted") a.task = a.id;
          save();
        })
        .catch(console.error);
    }
  }

  function list() {
    const runs = tasks.allRuns();
    return {
      triggers: loadConfig().triggers,
      activations: runs.flatMap((run) => run.activations ?? []),
      errors: runs
        .filter((run) => run.triggerError)
        .map((run) => ({ sourceRun: run.runId ?? run.id, error: run.triggerError })),
    };
  }
  return { observe, schedule, list };
}
