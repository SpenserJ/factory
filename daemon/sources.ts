import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  sourcePath,
  type RequestRecord,
  type Run,
  type Source,
  type SourceText,
  type TaskContext,
} from "@factory/shared";
import { loadConfig } from "@factory/shared/local";
import { resolvePaused } from "./run-inputs.ts";
import { retryAt } from "./blockers.ts";
import { producedPr } from "./merge.ts";
import { issueRef, postedMap } from "./wayfinder.ts";
import { z } from "zod";

const execute = promisify(execFile);

export function taskContext(task: RequestRecord | Run): TaskContext {
  const config = loadConfig();
  const params = config.pipelines[task.pipeline]?.params;
  const sources: Source[] = [];
  const context: TaskContext = { sources };
  if ("inputs" in task) context.brief = task.inputs.brief;
  else {
    try {
      context.brief = resolvePaused(task, config).brief;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      context.briefError = error.message;
    }
  }
  if (task.wayfinder === "ticket") {
    sources.push({ role: "Decision", key: task.params.ticket! }, { role: "Map", key: task.params.map! });
    return context;
  }
  if (task.wayfinder === "chart") {
    const url = "steps" in task && postedMap(task);
    if (url) sources.push({ role: "Map", key: issueRef(url), url });
    return context;
  }
  if (task.reviewTarget && Object.values(task.key).includes(task.reviewTarget))
    sources.push({ role: "Review target", key: task.reviewTarget });
  for (const [name, key] of Object.entries(task.key)) {
    if (params?.[name]?.type === "work-item" && /^[\w-]+\/[\w.-]+#[1-9]\d*$/.test(key))
      sources.push({ role: "Issue", key });
  }
  const url = "prUrl" in task ? task.prUrl : undefined;
  const produced = producedPr(url);
  if (produced && produced !== task.reviewTarget) sources.push({ role: "Produced PR", key: produced, url });
  for (const key of task.pulls ?? []) {
    if (key !== task.reviewTarget && key !== produced) sources.push({ role: "Related PR", key });
  }
  return context;
}

const metadata = z.object({
  title: z.string().trim().min(1),
  body: z.string().nullish(),
  html_url: z.string().optional(),
});

const waiting: (() => void)[] = [];
let slots = 4;

export async function readSource(source: Source): Promise<SourceText> {
  if (slots) slots--;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await fetchSource(source);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else slots++;
  }
}

async function fetchSource(source: Source): Promise<SourceText> {
  const [kind, owner, repo, number] = sourcePath(source).split("/");
  const endpoint = `repos/${owner}/${repo}/${kind}s/${number}`;
  const { stdout } = await execute("gh", ["api", "--hostname", "github.com", "--include", endpoint], {
    timeout: 10000,
  }).catch((error) => ({ stdout: String(error.stdout ?? "") }));
  const checkedAt = Date.now();
  const [headers = "", payload = ""] = stdout.split(/\r?\n\r?\n/, 2);
  const status = /^HTTP\/\S+ (\d+)/.exec(headers)?.[1];
  if (status === "404" || status === "410") return { access: "missing", checkedAt };
  if (
    status === "403" &&
    (retryAt(headers) || /^x-ratelimit-remaining:\s*0\s*$/im.test(headers) || /rate limit/i.test(payload))
  )
    return { access: "stale", checkedAt };
  if (status === "401" || status === "403") return { access: "denied", checkedAt };
  if (status !== "200") return { access: "stale", checkedAt };
  let data: z.infer<typeof metadata>;
  try {
    data = metadata.parse(JSON.parse(payload));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return { access: "stale", checkedAt };
    throw error;
  }
  const { title, body, html_url } = data;
  const path = kind === "issue" ? "issues" : "pull";
  const url = `https://github.com/${owner}/${repo}/${path}/${number}`;
  if (html_url && html_url.toLowerCase() !== url) return { access: "missing", checkedAt };
  return { access: "available", checkedAt, title, description: body ?? undefined, url: html_url };
}
