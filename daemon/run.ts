import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse } from "yaml"
import { answers, formatReply, questionsFile, resolveRequest, type Answers, type Question, type RequestRecord, type Run } from "@factory/shared"
import { home, loadConfig } from "@factory/shared/local"
import { copilot } from "./copilot.ts"
import type { SessionNotification } from "@agentclientprotocol/sdk"

export const runDir = join(home, "runs")

function outputText({ update }: SessionNotification) {
  return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : ""
}

export async function prepare(record: RequestRecord, path: string | undefined, signal: AbortSignal,
  notify: (offset: number, text: string) => void, publish: (run: Run) => void) {
  if (!path || !isAbsolute(path)) throw Error("Supply an absolute Workspace path")
  const workspace = realpathSync(path)
  const config = loadConfig()
  const pipeline = config.pipelines[record.pipeline]
  if (!pipeline) throw Error(`Unknown Pipeline: ${record.pipeline}`)
  const args = Object.entries(pipeline.params).map(([name, param]) => {
    const value = record.params[name] ?? ""
    return param.type === "pr" && value ? `https://github.com/${value.replace("#", "/pull/")}` : value
  })
  const { repos, brief, step, key } = resolveRequest(config, record.pipeline, args)
  if (JSON.stringify(key) !== JSON.stringify(record.key)) throw Error("Pipeline key changed")
  if (!step) throw Error("Kickoff requires a single Step Pipeline")
  const first = repos[0]
  const primary = first && [first, first.toLowerCase()].map(repo => join(workspace, repo))
    .find(path => existsSync(join(path, ".git")))
  const cwd = primary || workspace
  if (!existsSync(join(cwd, ".git"))) throw Error(`Not a Git repository: ${cwd}`)
  const startingSha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, encoding: "utf8" }).trim()
  const folder = `.factory/${record.id}`
  const handoff = `${folder}/${step.name}/HANDOFF.md`
  const questions = `${folder}/${step.name}/QUESTIONS.json`
  const file = join(workspace, questions)
  mkdirSync(join(workspace, folder, step.name), { recursive: true })
  writeFileSync(join(workspace, folder, "BRIEF.md"), `${brief}\n`)
  writeFileSync(join(workspace, folder, "CONTRACT.md"), `Read ${folder}/BRIEF.md for the goal.
Ask Questions with the native question tool. If unavailable, write ${questions}, print the same numbered items and end the turn without a Handoff.
Example: {"message":"Choose a target","items":[{"id":"target","prompt":"Environment","context":"Where to test","options":[{"id":"stage","label":"Staging","description":"Private"}],"multiSelect":false,"recommended":{"answer":"stage","reason":"Isolated"}}]}
Only items and each unique id and prompt are required. Use an array of answers for multiSelect recommendations. Free text is always allowed.
Do not post externally or merge. When finished, write ${handoff} as Markdown with YAML frontmatter:
---
status: done
produced: []
---
Use status done, blocked or failed. List produced paths, branches and URLs in produced.
Include the sections ## Produced, ## Decisions and why, and ## Open items.
`)
  const log = join(runDir, `${record.id}.jsonl`)
  writeFileSync(log, "", { mode: 0o600 })
  let offset = 0
  let turn = ""
  const session = await copilot(workspace, event => {
    appendFileSync(log, JSON.stringify(event) + "\n")
    const text = outputText(event)
    turn += text
    if (text) notify(offset, text)
    offset += text.length
  }, signal, ask)
  const run: Run = {
    ...record, error: undefined, workspace, startingSha, sessionId: session.sessionId, step: step.name, log, status: "running",
  }
  const pending = new Map<string, { question: Question, resolve: (reply: Answers) => void }>()
  function refresh() {
    const questions = [...pending.values()].map(p => p.question)
    publish(questions.length ? { ...run, status: "waiting", questions } : run)
  }
  function ask(message: string, items: Question["items"]) {
    const question = { id: randomUUID(), message, items }
    return new Promise<Answers>(resolve => {
      pending.set(question.id, { question, resolve })
      refresh()
    })
  }
  return {
    run, close: session.close,
    answer(id: string, body: unknown) {
      const entry = pending.get(id)
      if (!entry) return false
      const reply = answers.parse(body)
      const fields = entry.question.items.length ? entry.question.items : [{ id: "reply", multiSelect: false }]
      if (Object.keys(reply).length !== fields.length || fields.some(field =>
        !Object.hasOwn(reply, field.id) || Array.isArray(reply[field.id]) !== !!field.multiSelect))
        throw Error("Answer each Question item")
      pending.delete(id)
      refresh()
      entry.resolve(reply)
      return true
    },
    async execute(): Promise<Run> {
      try {
        let message = `Follow ${folder}/CONTRACT.md.\n${step.prompt}`
        let repairs = 0
        let title = ""
        while (true) {
          turn = ""
          await session.prompt(message)
          if (existsSync(join(workspace, handoff))) break
          let items: Question["items"] = []
          if (!repairs) title = turn || "Session is waiting for input."
          if (existsSync(file)) {
            try {
              const parsed = questionsFile.parse(JSON.parse(readFileSync(file, "utf8")))
              items = parsed.items
              title = parsed.message ?? "Question"
            } catch (error) {
              if (repairs++ < 2) {
                message = `Repair ${questions} and end the turn. Validation error: ${error}`
                continue
              }
            }
            renameSync(file, `${file}.${randomUUID()}`)
          }
          repairs = 0
          message = formatReply(items, await ask(title, items))
        }
        const text = readFileSync(join(workspace, handoff), "utf8")
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
        const data = header && parse(header[1]!)
        if (!header || !["done", "blocked", "failed"].includes(data?.status) || !Array.isArray(data.produced))
          throw Error("Invalid Handoff")
        const headings = Array.from(text.slice(header[0].length).matchAll(/^##[ \t]+(.+)$/gm), m => m[1]!.trim())
        if (!["Produced", "Decisions and why", "Open items"].every(title => headings.includes(title)) ||
            !data.produced.every((item: unknown) => typeof item === "string" && item.trim()))
          throw Error("Incomplete Handoff")
        return { ...run, status: data.status, handoff: text }
      } catch (error) {
        return { ...run, status: "failed", error: String(error) }
      } finally {
        session.close()
      }
    },
  }
}

export function show(run: Run) {
  let output = ""
  for (const line of readFileSync(run.log, "utf8").split("\n")) {
    if (!line) continue
    output += outputText(JSON.parse(line))
  }
  return { ...run, output }
}
