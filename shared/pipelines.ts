import { z } from "zod";
import { validateCron } from "./cron.ts";
import { text } from "./questions.ts";
import { wayfinderPipelines } from "./wayfinder.ts";
import { defined } from "./defined.ts";
import { handoffFields } from "./fields.ts";

export const parallelSourcePrefix = "parallel.";

const name = z
  .string()
  .regex(/^[a-zA-Z][\w-]*$/)
  .refine((s) => !(s in Object.prototype));
export const routes = z
  .record(name, z.strictObject({ target: name, description: text }))
  .refine((map) => Object.keys(map).length > 0, "Expected routes");
const step = z.strictObject({
  kind: z.literal("step"),
  name,
  prompt: text,
  handoff: handoffFields.optional(),
  model: text.optional(),
  skipHandoffs: z.array(name).optional(),
  routes: routes.optional(),
  returnLimit: z.int().positive().optional(),
  onRevisit: z.enum(["resume", "fresh"]).optional(),
});
const condition = z.enum(["map-clear", "issue-unblocked", "ci-passing", "ready-to-merge", "merged"]);
function mergeWait(condition: string) {
  return condition === "merged" || condition === "ready-to-merge";
}
const event = z.enum(["ci-failed", "review-feedback"]);
export const reactionEvent = z.strictObject({ event, id: text });
const eventRule = z.strictObject({
  event,
  debounce: z.int().nonnegative().optional(),
});
const routed = eventRule.extend({ returnLimit: z.int().positive() });
export const reaction = z.union([
  eventRule.extend({ step }),
  routed.extend({ target: name }),
  routed.extend({ triage: step.omit({ returnLimit: true, onRevisit: true }).extend({ routes }) }),
]);
const intervalSeconds = z
  .int()
  .positive()
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
  .optional();
const item = z.discriminatedUnion("kind", [
  step,
  z.strictObject({
    kind: z.literal("parallel"),
    steps: z.array(step).min(2),
    routes: routes.optional(),
    returnLimit: z.int().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal("gate"),
    name,
    action: z.enum(["merge", "findings", "submit-review", "own-pr"]).optional(),
    approval: z.enum(["every-time", "first-time"]).optional(),
  }),
  z.strictObject({
    kind: z.literal("wait"),
    condition,
    pr: text.optional(),
    issue: name.optional(),
    intervalSeconds,
    reactions: z.array(reaction).optional(),
  }),
]);
const param = z.strictObject({
  type: z.enum(["work-item", "repo", "project", "url", "pr", "string"]),
  required: z.boolean().default(true),
  default: text.optional(),
});
const literals = z.record(name, text).default({});
const target = z.strictObject({ pipeline: name, inputs: literals });
export const trigger = z.strictObject({
  enabled: z.boolean().optional(),
  selection: z.literal("wait-for-one").optional(),
  intervalSeconds,
  source: z.union([
    z.strictObject({ pipeline: name, repo: text.optional(), inputs: literals }),
    z.strictObject({ cron: text, timeZone: text.optional() }),
  ]),
  repo: text,
  take: z.union([z.int().positive(), z.literal("all")]).optional(),
  label: text.optional(),
  target: z.union([target.extend({ pr: name }), target.extend({ issue: name })]),
});
type Trigger = z.infer<typeof trigger>;
const pipeline = z.strictObject({
  returnLimit: z.unknown().optional(), // Ignore the former Pipeline setting without accepting other unknown keys.
  params: z.record(name, param),
  key: z.array(name).nonempty().optional(),
  vars: z.record(name, text).default({}),
  repos: z.array(text),
  brief: text,
  items: z.array(item).nonempty(),
});
const schema = z.strictObject({
  defaultModel: text.optional(),
  defaultOwner: z
    .string()
    .regex(/^[\w-]+$/)
    .optional(),
  workspacesRoot: text.optional(),
  snippets: z.record(name, text).default({}),
  pipelines: z.record(name, pipeline),
  triggers: z.record(name, trigger).default({}),
});
type Pipeline = z.infer<typeof pipeline>;
type Config = z.infer<typeof schema>;

function keys(p: Pipeline) {
  return p.key ?? Object.keys(p.params).filter((k) => p.params[k]?.required);
}

const reference = /\{\{\s*(?:\.([\w-]+)|template "([\w-]+)" \.)\s*\}\}/g;

function checkTemplates(
  id: string,
  p: Pick<Pipeline, "params" | "vars">,
  snippets: Config["snippets"],
  templates: string[],
  used: Set<string>,
) {
  const visiting = new Set<string>();
  const checked = new Set<string>();
  function visit(key: string, value: string | undefined) {
    if (value === undefined) throw Error(`${id}: unknown template reference ${key}`);
    if (visiting.has(key)) throw Error(`${id}: template cycle at ${key}`);
    if (checked.has(key)) return;
    visiting.add(key);
    check(value);
    visiting.delete(key);
    checked.add(key);
  }
  function check(template: string) {
    const rest = template.replace(reference, (_, field, snippet) => {
      if (snippet) {
        used.add(snippet);
        visit(`snippet:${snippet}`, Object.hasOwn(snippets, snippet) ? snippets[snippet] : undefined);
      } else if (!Object.hasOwn(p.params, field))
        visit(field, Object.hasOwn(p.vars, field) ? p.vars[field] : undefined);
      return "";
    });
    if (/{{|}}/.test(rest)) throw Error(`${id}: invalid template`);
  }
  for (const [key, value] of Object.entries(p.vars)) {
    if (Object.hasOwn(p.params, key)) throw Error(`${id}: duplicate parameter and var ${key}`);
    visit(key, value);
  }
  for (const template of templates) check(template);
}

export function parseConfig(raw: unknown) {
  const result = schema.safeParse(raw);
  if (!result.success) throw Error(z.prettifyError(result.error));
  const config = result.data;
  for (const [id, definition] of Object.entries(wayfinderPipelines(!!config.pipelines.dev))) {
    if (config.pipelines[id]) throw Error(`Wayfinder reserves the ${id} Pipeline name`);
    config.pipelines[id] = pipeline.parse(definition);
  }
  const usedSnippets = new Set<string>();
  for (const [id, p] of Object.entries(config.pipelines)) {
    for (const param of Object.values(p.params))
      if (param.default) canonical(param.type, param.default, config.defaultOwner);
    const key = keys(p);
    if (!key.length || new Set(key).size !== key.length || key.some((k) => !Object.hasOwn(p.params, k)))
      throw Error(`${id}: invalid key ${key.join(", ")}`);
    const targets = key.filter((k) => p.params[k]?.type === "pr");
    if (targets.length > 1) throw Error(`${id}: multiple PRs in key: ${targets.join(", ")}`);
    if (targets[0] !== undefined && !p.params[targets[0]]?.required)
      throw Error(`${id}: review target ${targets[0]} must be required`);
    const earlier = new Set<string>();
    const serial = new Set<string>();
    const storageNames = new Set<string>();
    p.repos.forEach((repo, index) => {
      if (!repo.includes("{{")) workspaceRepo(repo, index, config.defaultOwner);
    });
    const templates = [p.brief, ...p.repos];
    for (const [i, item] of p.items.entries()) {
      const previous = p.items[i - 1];
      const next = p.items[i + 1];
      if (item.kind === "parallel" && (item.routes || item.returnLimit)) {
        if (!item.routes || !item.returnLimit) throw Error(`${id}: parallel routes require a positive returnLimit`);
        if (
          previous?.kind !== "step" ||
          previous.name !== "implement" ||
          item.steps.length !== 2 ||
          !["my-code-review", "code-review"].every((name) => item.steps.some((s) => s.name === name)) ||
          p.items.some((s) => s.kind === "step" && s.name === "address-review")
        )
          throw Error(`${id}: routed dev reviews must follow implement and replace address-review`);
        for (const { target } of Object.values(item.routes))
          if (!serial.has(target)) throw Error(`${id}: not an earlier serial Step: ${target}`);
      }
      if (item.kind === "gate" && item.approval && item.action !== "own-pr")
        throw Error(`${id}: approval requires an own-pr Gate`);
      if (item.kind === "gate" && item.action === "own-pr") {
        const earlierItems = p.items.slice(0, i - 1);
        if (
          targets.length ||
          previous?.kind !== "step" ||
          !earlierItems.some((s) => s.kind === "parallel") ||
          !earlierItems.some(
            (s) => (s.kind === "step" && s.name === "address-review") || (s.kind === "parallel" && s.routes),
          ) ||
          earlierItems.some((s) => s.kind === "gate" && s.action === "own-pr")
        )
          throw Error(
            `${id}: one own-pr Gate may follow a drafting Step after routed parallel dev reviews or legacy reviews with address-review`,
          );
      }
      if (
        (item.kind === "gate" &&
          item.action === "merge" &&
          !(previous?.kind === "wait" && previous.condition === "ready-to-merge")) ||
        (item.kind === "wait" &&
          item.condition === "ready-to-merge" &&
          !(next?.kind === "gate" && next.action === "merge"))
      )
        throw Error(`${id}: ready-to-merge must be immediately followed by a merge Gate`);
      if (item.kind === "gate" && item.action === "findings" && (!targets.length || p.items[i - 1]?.kind !== "step"))
        throw Error(`${id}: a findings Gate requires a keyed PR and an immediately preceding Step`);
      const triage = p.items[i - 2];
      if (
        item.kind === "gate" &&
        item.action === "submit-review" &&
        !(previous?.kind === "step" && triage?.kind === "gate" && triage.action === "findings")
      )
        throw Error(`${id}: submit-review requires a findings Gate followed by a drafting Step`);
      if (item.kind === "wait") {
        if (item.condition === "issue-unblocked") {
          const candidates = Object.keys(p.params).filter(
            (k) => p.params[k]?.type === "work-item" && p.params[k].required,
          );
          if (!item.issue && candidates.length === 1) item.issue = candidates[0];
          if (!item.issue || !candidates.includes(item.issue))
            throw Error(`${id}: issue-unblocked must identify a required work-item parameter with issue`);
        } else if (item.issue || (item.intervalSeconds !== undefined && !mergeWait(item.condition)))
          throw Error(
            `${id}: issue requires issue-unblocked; intervalSeconds requires issue-unblocked, ready-to-merge or merged`,
          );
        if (item.pr) {
          if (!["ci-passing", "ready-to-merge", "merged"].includes(item.condition))
            throw Error(`${id}: pr requires a PR condition`);
          if (!item.pr.includes("{{")) canonical("pr", item.pr);
          templates.push(item.pr);
        }
        const events = item.reactions?.map((r) => r.event) ?? [];
        if (new Set(events).size !== events.length) throw Error(`${id}: duplicate reaction`);
        for (const rule of item.reactions ?? []) {
          if ("step" in rule) continue;
          if (!mergeWait(item.condition)) throw Error(`${id}: routed events require merged or ready-to-merge`);
          if ("target" in rule && !serial.has(rule.target))
            throw Error(`${id}: not an earlier serial Step: ${rule.target}`);
        }
      }
      const steps =
        item.kind === "parallel"
          ? item.steps
          : item.kind === "step"
            ? [item]
            : item.kind === "wait"
              ? (item.reactions?.flatMap((r): z.infer<typeof step>[] =>
                  "step" in r ? [r.step] : "triage" in r ? [r.triage] : [],
                ) ?? [])
              : [];
      for (const s of steps) {
        if (s.routes) {
          const triage = item.kind === "wait" && item.reactions?.some((r) => "triage" in r && r.triage === s);
          if (!triage && item.kind !== "step") throw Error(`${id}: only serial Steps can declare routes`);
          if (!triage && !s.returnLimit) throw Error(`${id}: ${s.name} routes require a positive returnLimit`);
          for (const { target: destination } of Object.values(s.routes))
            if (!serial.has(destination)) throw Error(`${id}: not an earlier serial Step: ${destination}`);
        }
        s.model ??= config.defaultModel;
        templates.push(s.prompt);
        for (const skip of s.skipHandoffs ?? [])
          if (!earlier.has(skip)) throw Error(`${id}: not an earlier Step: ${skip}`);
      }
      if (item.kind === "step") serial.add(item.name);
      for (const s of steps) {
        if (storageNames.has(s.name.toLowerCase())) throw Error(`${id}: duplicate Step ${s.name}`);
        storageNames.add(s.name.toLowerCase());
        earlier.add(s.name);
      }
    }
    if (!earlier.size) throw Error(`${id}: expected a Step`);
    checkTemplates(id, p, config.snippets, templates, usedSnippets);
  }
  for (const [key, text] of Object.entries(config.snippets))
    if (!usedSnippets.has(key))
      checkTemplates("snippets", { params: {}, vars: {} }, config.snippets, [text], usedSnippets);
  for (const [id, rule] of Object.entries(config.triggers)) {
    if (rule.selection && rule.take !== undefined && rule.take !== 1)
      throw Error(`${id}: wait-for-one requires take to be omitted or 1`);
    if (rule.intervalSeconds !== undefined && !rule.selection)
      throw Error(`${id}: intervalSeconds requires wait-for-one`);
    const { source, target } = rule;
    const to = config.pipelines[target.pipeline];
    if (!to) throw Error(`${id}: unknown target Pipeline`);
    if ("cron" in source) {
      try {
        validateCron(source.cron, source.timeZone);
      } catch (error) {
        throw Error(`${id}: invalid schedule: ${error instanceof Error ? error.message : error}`);
      }
    } else {
      const from = config.pipelines[source.pipeline];
      if (!from) throw Error(`${id}: unknown source Pipeline`);
      if (source.repo) source.repo = canonical("repo", source.repo, config.defaultOwner);
      for (const [key, value] of Object.entries(source.inputs)) {
        const input = from.params[key];
        if (!input) throw Error(`${id}: unknown source input ${key}`);
        source.inputs[key] = canonical(input.type, value, config.defaultOwner);
      }
    }
    rule.repo = canonical("repo", rule.repo, config.defaultOwner);
    if ("issue" in target) rule.label ??= "ready-for-agent";
    else if (rule.label) throw Error(`${id}: label requires an issue target`);
    const selected = "issue" in target ? target.issue : target.pr;
    for (const key of Object.keys(target.inputs))
      if (!to.params[key] || key === selected) throw Error(`${id}: invalid fixed input ${key}`);
    triggerRequest(config, rule, 1);
  }
  return config;
}

export function triggerRequest(config: Config, { repo, target }: Trigger, number: number, inputsSnapshotted = false) {
  const pipeline = config.pipelines[target.pipeline];
  if (!pipeline) throw Error(`Unknown Pipeline: ${target.pipeline}`);
  const selected = "issue" in target ? target.issue : target.pr;
  const type = "issue" in target ? "work-item" : "pr";
  if (
    pipeline.params[selected]?.type !== type ||
    !pipeline.params[selected].required ||
    !keys(pipeline).includes(selected)
  )
    throw Error(`${target.pipeline}: selected ${type === "pr" ? "PR" : "issue"} must be a keyed ${type} input`);
  for (const key of Object.keys(target.inputs)) if (!pipeline.params[key]) throw Error(`Unknown target input: ${key}`);
  const value = "issue" in target ? `${repo}#${number}` : `https://github.com/${repo}/pull/${number}`;
  const args = Object.keys(pipeline.params).map((key) => (key === selected ? value : (target.inputs[key] ?? "")));
  const request = resolveRequest(config, target.pipeline, args, inputsSnapshotted);
  if (
    !request.steps?.length ||
    !request.repos.some(
      (checkout) => checkout.toLowerCase() === repo || checkout === `https://github.com/${repo}/pull/${number}`,
    )
  )
    throw Error(`${target.pipeline}: target requires sequential Steps and a checkout of ${repo}`);
  return request;
}

function canonicalUrl(value: string) {
  const url = new URL(value);
  const { host, pathname } = url;
  if (host === "docs.google.com") {
    const doc = /^\/(?:a\/[^/]+\/)?([a-z]+)\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/.exec(pathname);
    if (doc) return `https://${host}/${doc[1]}/d/${doc[2]}`;
  }
  if (host.endsWith(".atlassian.net")) {
    const page = /^\/wiki\/spaces\/([^/]+)\/pages\/(?:edit-v2\/)?(\d+)(?:\/|$)/.exec(pathname);
    if (page) return `https://${host}/wiki/spaces/${page[1]}/pages/${page[2]}`;
  }
  if (host.endsWith(".slack.com")) {
    const message = /^\/archives\/([A-Za-z0-9]+)\/p(\d{7,})(?:\/|$)/.exec(pathname);
    const parent = url.searchParams.get("thread_ts");
    if (message && (!parent || /^\d+\.\d{6}$/.test(parent)))
      return `https://${host}/archives/${message[1]}/p${parent?.replace(".", "") || message[2]}`;
  }
  url.hash = "";
  const query = url.search;
  url.search = "";
  return url.href.replace(/\/+$/, "") + query;
}

function repoPath(value: string, owner?: string) {
  const remote = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)\/?$/i.exec(value);
  const repo = remote
    ? defined(remote[1]).replace(/\.git$/, "")
    : owner && !value.includes("/")
      ? `${owner}/${value}`
      : value;
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo)) throw Error(`Invalid repo: ${value}`);
  return repo;
}

function canonical(type: z.infer<typeof param>["type"], value: string, owner?: string): string {
  if (type === "string") return value;
  if (type === "url" && /^https?:\/\/\S+$/i.test(value)) return canonicalUrl(value);
  if (type === "work-item") {
    const jira = /^(?:https:\/\/[^/]+\/browse\/)?([A-Z][A-Z0-9_]*-[1-9]\d*)\/?$/.exec(value);
    if (jira) return defined(jira[1]);
  }
  if (type === "work-item" || type === "pr") {
    const match =
      type === "pr"
        ? /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(value)
        : (/^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(value) ??
          /^((?:[\w-]+\/)?[\w.-]+)#([1-9]\d*)$/.exec(value));
    if (match) return `${canonical("repo", defined(match[1]), owner)}#${match[2]}`;
  }
  if (type === "repo" || type === "project") return repoPath(value, owner).toLowerCase();
  throw Error(`Invalid ${type}: ${value}`);
}

function workspaceRepo(value: string, index: number, owner?: string, reviewTarget?: string) {
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//i.test(value)) return repoPath(value, owner);
  const pr = canonical("pr", value);
  if (!index && pr === reviewTarget) return pr.slice(0, pr.indexOf("#"));
  if (!index) throw Error("The primary repository cannot be a PR");
  return `https://github.com/${pr.replace("#", "/pull/")}`;
}

export function resolveRequest(config: Config, pipeline: string, args: string[], inputsSnapshotted = false) {
  const p = config.pipelines[pipeline];
  if (!p || !Object.hasOwn(config.pipelines, pipeline)) throw Error(`Unknown Pipeline: ${pipeline}`);
  const entries = Object.entries(p.params);
  if (args.length > entries.length) throw Error("Too many parameters");
  const params: Record<string, string> = {};
  const values: Record<string, string> = {};
  for (const [i, [name, param]] of entries.entries()) {
    const value = args[i]?.trim() || (inputsSnapshotted ? undefined : param.default);
    if (value) {
      params[name] = canonical(param.type, value, config.defaultOwner);
      values[name] = param.type === "pr" ? value : params[name];
    } else if (param.required) throw Error(`Missing parameter: ${name}`);
  }
  const key = Object.fromEntries(
    keys(p)
      .sort()
      .filter((k) => params[k])
      .map((k) => [k, defined(params[k])]),
  );
  if (!Object.keys(key).length) throw Error(`Supply a key: ${keys(p).join(", ")}`);
  const render = (template: string): string => {
    return template.replace(reference, (_, field, snippet) => {
      if (snippet) return render(defined(config.snippets[snippet]));
      if (Object.hasOwn(p.vars, field)) return render(defined(p.vars[field]));
      return values[field] ?? "";
    });
  };
  const review = Object.keys(key).find((k) => p.params[k]?.type === "pr");
  const reviewTarget = review && key[review];
  const repos = p.repos.map((repo, index) => workspaceRepo(render(repo), index, config.defaultOwner, reviewTarget));
  const pulls = new Set(entries.flatMap(([k, param]) => (param.type === "pr" && params[k] ? [params[k]] : [])));
  for (const repo of repos) if (repo.startsWith("https://")) pulls.add(canonical("pr", repo));
  const wayfinder: "chart" | "ticket" | undefined =
    pipeline === "chart" || pipeline === "ticket" ? pipeline : undefined;
  if (wayfinder === "ticket") {
    const [repo, number] = defined(params.map).split("#");
    if (!number || !defined(params.ticket).includes("#") || params.map === params.ticket)
      throw Error("Expected distinct GitHub map and ticket issues");
    repos.push(defined(repo));
  }
  for (const item of p.items) if (item.kind === "wait" && item.pr) pulls.add(canonical("pr", render(item.pr)));
  let after = 0;
  const [hold, ...remainingHolds] = p.items.flatMap((item, i) => {
    if (item.kind === "step") after++;
    if (item.kind === "parallel") after += item.steps.length;
    if (item.kind !== "wait" && !(item.kind === "gate" && item.action !== "merge" && p.items[i - 1]?.kind !== "step"))
      return [];
    const next = p.items[i + 1];
    return [
      {
        kind: item.kind,
        after,
        label: item.kind === "gate" ? item.name : item.condition,
        mergeGate: next?.kind === "gate" && next.action === "merge" ? next.name : undefined,
        pr: item.kind === "wait" && item.pr ? canonical("pr", render(item.pr)) : undefined,
        reactions:
          item.kind === "wait" && mergeWait(item.condition)
            ? item.reactions?.map((r) => {
                if ("step" in r) return { ...r, step: { ...r.step, prompt: render(r.step.prompt) } };
                if ("triage" in r) return { ...r, triage: { ...r.triage, prompt: render(r.triage.prompt) } };
                return r;
              })
            : undefined,
        source: item.kind === "wait" && item.reactions?.some((r) => !("step" in r)) ? `wait.${i + 1}` : undefined,
        issue: item.kind === "wait" && item.issue ? params[item.issue] : undefined,
        intervalSeconds: item.kind === "wait" ? item.intervalSeconds : undefined,
      },
    ];
  });
  const index = p.items.findIndex((item) => item.kind === "parallel");
  const group = p.items[index];
  const before = p.items[index - 1];
  const address = index < 0 || (group?.kind === "parallel" && group.routes) ? undefined : p.items[index + 1];
  const reviews =
    group?.kind === "parallel" &&
    group.steps.length === 2 &&
    before?.kind === "step" &&
    before.name === "implement" &&
    (group.routes ||
      (address?.kind === "step" && address.name === "address-review" && !address.skipHandoffs?.length)) &&
    ["my-code-review", "code-review"].every((name) =>
      group.steps.some((s) => s.name === name && render(s.prompt).split(/\s/)[0] === `/${name}`),
    );
  const unsupported = p.items.some((item) => item.kind === "parallel" && (item !== group || !reviews));
  const steps = unsupported
    ? undefined
    : p.items.flatMap((item, i) => {
        const next = p.items[i + 1];
        const members = item.kind === "parallel" ? item.steps : item.kind === "step" ? [item] : [];
        return members.map(({ handoff, ...s }) => ({
          ...s,
          handoffFields: handoff,
          reviewRoutes: item.kind === "parallel" ? item.routes : undefined,
          prompt: render(s.prompt),
          review: next?.kind === "gate" && next.action === "findings" ? true : undefined,
          draftReview: next?.kind === "gate" && next.action === "submit-review" ? true : undefined,
          reviewRole:
            item.kind === "parallel" ? ("review" as const) : item === address ? ("address" as const) : undefined,
          skipHandoffs:
            item.kind === "parallel" ? [...new Set(["implement", ...(s.skipHandoffs ?? [])])] : s.skipHandoffs,
          gate: item.kind === "step" && next?.kind === "gate" ? next.name : undefined,
          ownPr: next?.kind === "gate" && next.action === "own-pr" ? (next.approval ?? "every-time") : undefined,
        }));
      });
  const bySource: Record<string, { limit: number; remaining: number }> = {};
  if (group?.kind === "parallel" && group.returnLimit)
    bySource[`${parallelSourcePrefix}${index + 1}`] = { limit: group.returnLimit, remaining: group.returnLimit };
  for (const barrier of [hold, ...remainingHolds]) {
    for (const rule of barrier?.reactions ?? []) {
      if ("returnLimit" in rule)
        bySource[`${barrier?.source}.${rule.event}`] = { limit: rule.returnLimit, remaining: rule.returnLimit };
    }
  }
  for (const step of steps ?? []) {
    if (step.routes && step.returnLimit) bySource[step.name] = { limit: step.returnLimit, remaining: step.returnLimit };
  }
  const progress = {
    hold,
    remainingHolds,
    routing: Object.keys(bySource).length ? { bySource, returns: [] } : undefined,
  };
  return {
    pipeline,
    params,
    key,
    reviewTarget,
    pulls,
    repos,
    brief: render(p.brief),
    steps,
    progress,
    wayfinder,
  };
}
