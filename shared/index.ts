import { z } from "zod"

const workspace = z.string().trim().min(1).optional()
export const start = z.strictObject({ workspace: workspace.nullable() })
export const input = z.strictObject({ workspace, pipeline: z.string(), args: z.array(z.string()) })
const request = z.strictObject({
  workspace,
  workspaceOwnership: z.enum(["factory", "adopted"]).optional(),
  error: z.string().optional(),
  id: z.uuid(), pipeline: z.string(), params: z.record(z.string(), z.string()),
  key: z.record(z.string(), z.string()),
})
const status = z.enum(["running", "waiting", "done", "blocked", "failed"])
const text = z.string().trim().min(1)
const value = z.union([text, z.array(text).nonempty()])
const questionItem = z.strictObject({
  id: text, prompt: text, context: z.string().optional(),
  options: z.array(z.strictObject({ id: text, label: text, description: z.string().optional() })).optional(),
  multiSelect: z.boolean().optional(),
  recommended: z.strictObject({ answer: value, reason: z.string().optional() }).optional(),
})
export const questionsFile = z.strictObject({
  message: text.optional(),
  items: z.array(questionItem).nonempty().refine(items => new Set(items.map(i => i.id)).size === items.length,
    "Question item IDs must be unique"),
})
const question = z.strictObject({ id: z.uuid(), message: z.string(), items: z.array(questionItem) })
export type Question = z.infer<typeof question>
export const answers = z.record(z.string(), value)
export type Answers = z.infer<typeof answers>
export function formatReply(items: Question["items"], reply: Answers) {
  if (!items.length) return String(reply.reply)
  return items.map(({ id, prompt }) => {
    const answer = reply[id]
    return `${id}: ${prompt}\n${Array.isArray(answer) ? answer.join(", ") : answer}`
  }).join("\n\n")
}
const attempt = z.strictObject({
  sessionId: z.string(), error: z.string().optional(), folder: z.string().optional(),
  status, log: z.string(),
  handoff: z.string().optional(),
})
const runStep = attempt.extend({
  name: z.string(), prompt: z.string(), originalPrompt: z.string(), model: z.string().optional(),
  skipHandoffs: z.array(z.string()).optional(), contract: z.string().optional(), folder: z.string(),
  sessionId: z.string().optional(), status: status.or(z.literal("pending")), attempts: z.array(attempt),
})
export type RunStep = z.infer<typeof runStep>
export const runSchema = request.extend(attempt.shape).extend({
  workspace: z.string(), startingSha: z.string(), step: z.string(),
  contract: z.string().optional(),
  steps: z.array(runStep).optional(), generation: z.int().optional(),
  inputs: z.strictObject({ brief: z.string(), prompt: z.string() }).optional(),
  attempts: z.array(attempt).optional(),
  questions: z.array(question).optional(),
  stalled: z.boolean().optional(),
})
export const paused = z.array(request)
export type RequestRecord = z.infer<typeof request>
export type Run = z.infer<typeof runSchema>

const name = z.string().regex(/^[a-zA-Z][\w-]*$/).refine(s => !(s in Object.prototype))
const step = z.strictObject({
  kind: z.literal("step"), name, prompt: text,
  model: text.optional(), skipHandoffs: z.array(name).optional(),
})
const condition = z.enum(["map-clear", "issue-unblocked", "ci-passing", "ready-to-merge"])
const item = z.discriminatedUnion("kind", [
  step,
  z.strictObject({ kind: z.literal("parallel"), steps: z.array(step).min(2) }),
  z.strictObject({ kind: z.literal("gate"), name, action: z.literal("merge").optional() }),
  z.strictObject({
    kind: z.literal("wait"), condition, pr: text.optional(),
    reactions: z.array(z.strictObject({
      event: z.enum(["ci-failed", "review-feedback"]),
      debounce: z.int().nonnegative().optional(), step,
    })).optional(),
  }),
])
const param = z.strictObject({
  type: z.enum(["work-item", "repo", "project", "url", "pr", "string"]),
  required: z.boolean().default(true),
})
const pipeline = z.strictObject({
  params: z.record(name, param),
  key: z.array(name).nonempty().optional(),
  vars: z.record(name, text).default({}),
  repos: z.array(text),
  brief: text,
  items: z.array(item).nonempty(),
})
const schema = z.strictObject({
  defaultModel: text.optional(),
  defaultOwner: z.string().regex(/^[\w-]+$/).optional(),
  workspacesRoot: text.optional(),
  snippets: z.record(name, text).default({}),
  pipelines: z.record(name, pipeline),
})
type Pipeline = z.infer<typeof pipeline>
type Config = z.infer<typeof schema>

function keys(p: Pipeline) {
  return p.key ?? Object.keys(p.params).filter(k => p.params[k]!.required)
}

const reference = /\{\{\s*(?:\.([\w-]+)|template "([\w-]+)" \.)\s*\}\}/g

function checkTemplates(id: string, p: Pick<Pipeline, "params" | "vars">, snippets: Config["snippets"],
  templates: string[], used: Set<string>) {
  const visiting = new Set<string>()
  const checked = new Set<string>()
  function visit(key: string, value: string | undefined) {
    if (value === undefined) throw Error(`${id}: unknown template reference ${key}`)
    if (visiting.has(key)) throw Error(`${id}: template cycle at ${key}`)
    if (checked.has(key)) return
    visiting.add(key)
    check(value)
    visiting.delete(key)
    checked.add(key)
  }
  function check(template: string) {
    const rest = template.replace(reference,
      (_, field, snippet) => {
        if (snippet) {
          used.add(snippet)
          visit(`snippet:${snippet}`, Object.hasOwn(snippets, snippet) ? snippets[snippet] : undefined)
        } else if (!Object.hasOwn(p.params, field))
          visit(field, Object.hasOwn(p.vars, field) ? p.vars[field] : undefined)
        return ""
      })
    if (/{{|}}/.test(rest)) throw Error(`${id}: invalid template`)
  }
  for (const [key, value] of Object.entries(p.vars)) {
    if (Object.hasOwn(p.params, key)) throw Error(`${id}: duplicate parameter and var ${key}`)
    visit(key, value)
  }
  for (const template of templates) check(template)
}

export function parseConfig(raw: unknown) {
  const result = schema.safeParse(raw)
  if (!result.success) throw Error(z.prettifyError(result.error))
  const config = result.data
  if (!Object.keys(config.pipelines).length) throw Error("No pipelines configured")
  const usedSnippets = new Set<string>()
  for (const [id, p] of Object.entries(config.pipelines)) {
    const key = keys(p)
    if (!key.length || new Set(key).size !== key.length || key.some(k => !Object.hasOwn(p.params, k)))
      throw Error(`${id}: invalid key ${key.join(", ")}`)
    const earlier = new Set<string>()
    const storageNames = new Set<string>()
    p.repos.forEach((repo, index) => {
      if (!repo.includes("{{")) workspaceRepo(repo, index, config.defaultOwner)
    })
    const templates = [p.brief, ...p.repos]
    for (const item of p.items) {
      if (item.kind === "wait") {
        if (item.pr) {
          if (!["ci-passing", "ready-to-merge"].includes(item.condition))
            throw Error(`${id}: pr requires a PR condition`)
          if (!item.pr.includes("{{")) canonical("pr", item.pr)
          templates.push(item.pr)
        }
        const events = item.reactions?.map(r => r.event) ?? []
        if (new Set(events).size !== events.length) throw Error(`${id}: duplicate reaction`)
      }
      const steps = item.kind === "parallel" ? item.steps :
        item.kind === "step" ? [item] :
        item.kind === "wait" ? item.reactions?.map(r => r.step) ?? [] : []
      for (const s of steps) {
        s.model ??= config.defaultModel
        templates.push(s.prompt)
        for (const skip of s.skipHandoffs ?? [])
          if (!earlier.has(skip)) throw Error(`${id}: not an earlier Step: ${skip}`)
      }
      for (const s of steps) {
        if (storageNames.has(s.name.toLowerCase())) throw Error(`${id}: duplicate Step ${s.name}`)
        storageNames.add(s.name.toLowerCase())
        earlier.add(s.name)
      }
    }
    if (!earlier.size) throw Error(`${id}: expected a Step`)
    checkTemplates(id, p, config.snippets, templates, usedSnippets)
  }
  for (const [key, text] of Object.entries(config.snippets))
    if (!usedSnippets.has(key))
      checkTemplates("snippets", { params: {}, vars: {} }, config.snippets, [text], usedSnippets)
  return config
}

function canonicalUrl(value: string) {
  const url = new URL(value)
  const { host, pathname } = url
  if (host === "docs.google.com") {
    const doc = /^\/(?:a\/[^/]+\/)?([a-z]+)\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/.exec(pathname)
    if (doc) return `https://${host}/${doc[1]}/d/${doc[2]}`
  }
  if (host.endsWith(".atlassian.net")) {
    const page = /^\/wiki\/spaces\/([^/]+)\/pages\/(?:edit-v2\/)?(\d+)(?:\/|$)/.exec(pathname)
    if (page) return `https://${host}/wiki/spaces/${page[1]}/pages/${page[2]}`
  }
  if (host.endsWith(".slack.com")) {
    const message = /^\/archives\/([A-Za-z0-9]+)\/p(\d{7,})(?:\/|$)/.exec(pathname)
    const parent = url.searchParams.get("thread_ts")
    if (message && (!parent || /^\d+\.\d{6}$/.test(parent)))
      return `https://${host}/archives/${message[1]}/p${parent?.replace(".", "") || message[2]}`
  }
  url.hash = ""
  const query = url.search
  url.search = ""
  return url.href.replace(/\/+$/, "") + query
}

function repoPath(value: string, owner?: string) {
  const remote = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)\/?$/i.exec(value)
  const repo = remote ? remote[1]!.replace(/\.git$/, "") :
    owner && !value.includes("/") ? `${owner}/${value}` : value
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo)) throw Error(`Invalid repo: ${value}`)
  return repo
}

function canonical(type: z.infer<typeof param>["type"], value: string, owner?: string): string {
  if (type === "string") return value
  if (type === "url" && /^https?:\/\/\S+$/i.test(value)) return canonicalUrl(value)
  if (type === "work-item") {
    const jira = /^(?:https:\/\/[^/]+\/browse\/)?([A-Z][A-Z0-9_]*-[1-9]\d*)\/?$/.exec(value)
    if (jira) return jira[1]!
  }
  if (type === "work-item" || type === "pr") {
    const match = type === "pr"
      ? /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(value)
      : /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(value)
        ?? /^((?:[\w-]+\/)?[\w.-]+)#([1-9]\d*)$/.exec(value)
    if (match) return `${canonical("repo", match[1]!, owner)}#${match[2]}`
  }
  if (type === "repo" || type === "project") return repoPath(value, owner).toLowerCase()
  throw Error(`Invalid ${type}: ${value}`)
}

function workspaceRepo(value: string, index: number, owner?: string) {
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//i.test(value)) return repoPath(value, owner)
  const pr = canonical("pr", value)
  if (!index) throw Error("The primary repository cannot be a PR")
  return `https://github.com/${pr.replace("#", "/pull/")}`
}

export function resolveRequest(config: Config, pipeline: string, args: string[]) {
  const p = config.pipelines[pipeline]
  if (!p || !Object.hasOwn(config.pipelines, pipeline)) throw Error(`Unknown Pipeline: ${pipeline}`)
  const entries = Object.entries(p.params)
  if (args.length > entries.length) throw Error("Too many parameters")
  const params: Record<string, string> = {}
  const values: Record<string, string> = {}
  for (const [i, [name, param]] of entries.entries()) {
    const value = args[i]?.trim()
    if (value) {
      params[name] = canonical(param.type, value, config.defaultOwner)
      values[name] = param.type === "pr" ? value : params[name]
    } else if (param.required) throw Error(`Missing parameter: ${name}`)
  }
  const key = Object.fromEntries(keys(p).sort().filter(k => params[k]).map(k => [k, params[k]!]))
  if (!Object.keys(key).length) throw Error(`Supply a key: ${keys(p).join(", ")}`)
  const render = (template: string): string => {
    return template.replace(reference, (_, field, snippet) => {
      if (snippet) return render(config.snippets[snippet]!)
      if (Object.hasOwn(p.vars, field)) return render(p.vars[field]!)
      return values[field] ?? ""
    })
  }
  const repos = p.repos.map((repo, index) => workspaceRepo(render(repo), index, config.defaultOwner))
  for (const item of p.items)
    if (item.kind === "wait" && item.pr) canonical("pr", render(item.pr))
  const steps = p.items.every(item => item.kind === "step")
    ? p.items.map(item => ({ ...item, prompt: render(item.prompt) })) : undefined
  return { pipeline, params, key, repos, brief: render(p.brief), steps }
}
