import { z } from "zod";
import { text } from "./questions.ts";

const name = z
  .string()
  .regex(/^[a-zA-Z][\w-]*$/)
  .refine((s) => !(s in Object.prototype));
const step = z.strictObject({
  kind: z.literal("step"),
  name,
  prompt: text,
  model: text.optional(),
  skipHandoffs: z.array(name).optional(),
});
const condition = z.enum(["map-clear", "issue-unblocked", "ci-passing", "ready-to-merge", "merged"]);
function mergeWait(condition: string) {
  return condition === "merged" || condition === "ready-to-merge";
}
const event = z.enum(["ci-failed", "review-feedback"]);
export const reactionEvent = z.strictObject({ event, id: text });
export const reaction = z.strictObject({
  event,
  debounce: z.int().nonnegative().optional(),
  step,
});
const intervalSeconds = z
  .int()
  .positive()
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
  .optional();
const item = z.discriminatedUnion("kind", [
  step,
  z.strictObject({ kind: z.literal("parallel"), steps: z.array(step).min(2) }),
  z.strictObject({ kind: z.literal("gate"), name, action: z.enum(["merge", "findings", "submit-review"]).optional() }),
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
  source: z.strictObject({ pipeline: name, repo: text.optional(), inputs: literals }),
  repo: text,
  take: z.union([z.int().positive(), z.literal("all")]).optional(),
  label: text.optional(),
  target: z.union([target.extend({ pr: name }), target.extend({ issue: name })]),
});
type Trigger = z.infer<typeof trigger>;
const pipeline = z.strictObject({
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
  return p.key ?? Object.keys(p.params).filter((k) => p.params[k]!.required);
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
  for (const id of ["chart", "ticket"])
    if (config.pipelines[id]) throw Error(`Wayfinder reserves the ${id} Pipeline name`);
  const children = `Propose each new planning ticket as a github-issue in the map repository with a unique child- ID (e.g. child-1). Include its title, wayfinder:type label, full body and native sub-issue placement under the map. Explain why each is needed. Approved children will be queued paused.`;
  config.pipelines.chart = pipeline.parse({
    params: { repo: { type: "repo" }, idea: { type: "string" } },
    repos: ["{{.repo}}"],
    brief: "Chart {{.idea}} in {{.repo}}.",
    items: [
      {
        kind: "step",
        name: "chart",
        prompt: `/wayfinder {{.idea}}
Draft the map first (id map, github-issue at {{.repo}}, title, wayfinder:map label and full body). ${children}`,
      },
      { kind: "gate", name: "Publish-map-and-queue-tickets" },
      { kind: "wait", condition: "map-clear" },
      ...(config.pipelines.dev
        ? [
            {
              kind: "step",
              name: "split",
              prompt: `/to-tickets
Read the cleared GitHub map and linked resolutions directly, honoring revised decisions. Skip /to-spec. Ask Questions for missing decisions or ambiguity. Use only the map's GitHub repository. Never publish or queue. Explain the split and link DRAFT.json in your Handoff.
Draft one dependency-ordered batch of end-to-end implementation slices, never map children. Link the map URL and relevant decisions in each full body. Use {"items":[{"id":"A","title":"Title","content":"Markdown","why":"Rationale","include":true,"blockedBy":[],"target":{"kind":"github-issue","locator":"{{.repo}}","labels":["ready-for-agent"]} }]}. blockedBy lists Draft IDs. Send structural changes through a revised Draft.`,
            },
            { kind: "gate", name: "File-and-queue-dev" },
          ]
        : []),
    ],
  });
  config.pipelines.ticket = pipeline.parse({
    params: { map: { type: "work-item" }, ticket: { type: "work-item" } },
    repos: [],
    brief: "Resolve planning ticket {{.ticket}} on {{.map}}.",
    items: [
      {
        kind: "step",
        name: "ticket",
        prompt: `/wayfinder {{.map}} {{.ticket}}
Read the live GitHub map, linked decisions and ticket. Verify native parentage and open status; block on mismatch. Ask Questions as needed. Draft these IDs: resolution (github-issue-comment at {{.ticket}}), decision (github-issue-update at {{.map}}, append a Decisions-so-far gist linking the resolution), close (github-issue-close at {{.ticket}}). ${children}`,
      },
      { kind: "gate", name: "Resolve-and-queue-tickets" },
    ],
  });
  const usedSnippets = new Set<string>();
  for (const [id, p] of Object.entries(config.pipelines)) {
    for (const param of Object.values(p.params))
      if (param.default) canonical(param.type, param.default, config.defaultOwner);
    const key = keys(p);
    if (!key.length || new Set(key).size !== key.length || key.some((k) => !Object.hasOwn(p.params, k)))
      throw Error(`${id}: invalid key ${key.join(", ")}`);
    const targets = key.filter((k) => p.params[k]!.type === "pr");
    if (targets.length > 1) throw Error(`${id}: multiple PRs in key: ${targets.join(", ")}`);
    if (targets.length && !p.params[targets[0]!]!.required)
      throw Error(`${id}: review target ${targets[0]} must be required`);
    const earlier = new Set<string>();
    const storageNames = new Set<string>();
    p.repos.forEach((repo, index) => {
      if (!repo.includes("{{")) workspaceRepo(repo, index, config.defaultOwner);
    });
    const templates = [p.brief, ...p.repos];
    for (const [i, item] of p.items.entries()) {
      const previous = p.items[i - 1];
      const next = p.items[i + 1];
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
            (k) => p.params[k]!.type === "work-item" && p.params[k]!.required,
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
      }
      const steps =
        item.kind === "parallel"
          ? item.steps
          : item.kind === "step"
            ? [item]
            : item.kind === "wait"
              ? (item.reactions?.map((r) => r.step) ?? [])
              : [];
      for (const s of steps) {
        s.model ??= config.defaultModel;
        templates.push(s.prompt);
        for (const skip of s.skipHandoffs ?? [])
          if (!earlier.has(skip)) throw Error(`${id}: not an earlier Step: ${skip}`);
      }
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
    const from = config.pipelines[source.pipeline];
    const to = config.pipelines[target.pipeline];
    if (!from || !to) throw Error(`${id}: unknown source or target Pipeline`);
    if (source.repo) source.repo = canonical("repo", source.repo, config.defaultOwner);
    rule.repo = canonical("repo", rule.repo, config.defaultOwner);
    for (const [key, value] of Object.entries(source.inputs)) {
      const input = from.params[key];
      if (!input) throw Error(`${id}: unknown source input ${key}`);
      source.inputs[key] = canonical(input.type, value, config.defaultOwner);
    }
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
  const repo = remote ? remote[1]!.replace(/\.git$/, "") : owner && !value.includes("/") ? `${owner}/${value}` : value;
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo)) throw Error(`Invalid repo: ${value}`);
  return repo;
}

function canonical(type: z.infer<typeof param>["type"], value: string, owner?: string): string {
  if (type === "string") return value;
  if (type === "url" && /^https?:\/\/\S+$/i.test(value)) return canonicalUrl(value);
  if (type === "work-item") {
    const jira = /^(?:https:\/\/[^/]+\/browse\/)?([A-Z][A-Z0-9_]*-[1-9]\d*)\/?$/.exec(value);
    if (jira) return jira[1]!;
  }
  if (type === "work-item" || type === "pr") {
    const match =
      type === "pr"
        ? /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(value)
        : (/^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(value) ??
          /^((?:[\w-]+\/)?[\w.-]+)#([1-9]\d*)$/.exec(value));
    if (match) return `${canonical("repo", match[1]!, owner)}#${match[2]}`;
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
      .map((k) => [k, params[k]!]),
  );
  if (!Object.keys(key).length) throw Error(`Supply a key: ${keys(p).join(", ")}`);
  const render = (template: string): string => {
    return template.replace(reference, (_, field, snippet) => {
      if (snippet) return render(config.snippets[snippet]!);
      if (Object.hasOwn(p.vars, field)) return render(p.vars[field]!);
      return values[field] ?? "";
    });
  };
  const review = Object.keys(key).find((k) => p.params[k]!.type === "pr");
  const reviewTarget = review && key[review];
  const repos = p.repos.map((repo, index) => workspaceRepo(render(repo), index, config.defaultOwner, reviewTarget));
  const pulls = new Set(entries.flatMap(([k, param]) => (param.type === "pr" && params[k] ? [params[k]] : [])));
  for (const repo of repos) if (repo.startsWith("https://")) pulls.add(canonical("pr", repo));
  const wayfinder: "chart" | "ticket" | undefined =
    pipeline === "chart" || pipeline === "ticket" ? pipeline : undefined;
  if (wayfinder === "ticket") {
    const [repo, number] = params.map!.split("#");
    if (!number || !params.ticket!.includes("#") || params.map === params.ticket)
      throw Error("Expected distinct GitHub map and ticket issues");
    repos.push(repo!);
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
            ? item.reactions?.map((r) => ({ ...r, step: { ...r.step, prompt: render(r.step.prompt) } }))
            : undefined,
        issue: item.kind === "wait" && item.issue ? params[item.issue] : undefined,
        intervalSeconds: item.kind === "wait" ? item.intervalSeconds : undefined,
      },
    ];
  });
  const index = p.items.findIndex((item) => item.kind === "parallel");
  const group = p.items[index];
  const before = p.items[index - 1];
  const address = index < 0 ? undefined : p.items[index + 1];
  const reviews =
    group?.kind === "parallel" &&
    group.steps.length === 2 &&
    before?.kind === "step" &&
    before.name === "implement" &&
    address?.kind === "step" &&
    address.name === "address-review" &&
    !address.skipHandoffs?.length &&
    ["my-code-review", "code-review"].every((name) =>
      group.steps.some((s) => s.name === name && render(s.prompt).split(/\s/)[0] === `/${name}`),
    );
  const unsupported = p.items.some((item) => item.kind === "parallel" && (item !== group || !reviews));
  const steps = unsupported
    ? undefined
    : p.items.flatMap((item, i) => {
        const next = p.items[i + 1];
        const members = item.kind === "parallel" ? item.steps : item.kind === "step" ? [item] : [];
        return members.map((s) => ({
          ...s,
          prompt: render(s.prompt),
          review: next?.kind === "gate" && next.action === "findings" ? true : undefined,
          draftReview: next?.kind === "gate" && next.action === "submit-review" ? true : undefined,
          reviewRole:
            item.kind === "parallel" ? ("review" as const) : item === address ? ("address" as const) : undefined,
          skipHandoffs:
            item.kind === "parallel" ? [...new Set(["implement", ...(s.skipHandoffs ?? [])])] : s.skipHandoffs,
          gate: next?.kind === "gate" ? next.name : undefined,
        }));
      });
  const progress = { hold, remainingHolds };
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
