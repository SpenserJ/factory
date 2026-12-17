import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse } from "yaml"
import { answers, formatReply, questionsFile, resolveRequest, type Answers, type Question, type RequestRecord, type Run } from "@factory/shared"
import { home, loadConfig } from "@factory/shared/local"
import { copilot } from "./copilot.ts"
import { activityClock } from "./activity.ts"
import type { SessionNotification } from "@agentclientprotocol/sdk"

export const runDir = join(home, "runs")

function completion(run: Run, text: string): Run {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  const data = header && parse(header[1]!)
  if (!header || !["done", "blocked", "failed"].includes(data?.status) || !Array.isArray(data.produced))
    throw Error("Invalid Handoff: expected status done, blocked or failed and a produced list")
  const headings = Array.from(text.slice(header[0].length).matchAll(/^##[ \t]+(.+)$/gm), m => m[1]!.trim())
  if (!["Produced", "Decisions and why", "Open items"].every(title => headings.includes(title)) ||
      !data.produced.every((item: unknown) => typeof item === "string" && item.trim()))
    throw Error("Incomplete Handoff: include all three contract headings and nonempty strings in produced")
  return { ...run, status: data.status, handoff: text }
}

export function failed(run: Run, error: string): Run {
  const handoff = `---\nstatus: failed\nproduced: []\n---\n## Produced\nNo verified output\n## Decisions and why\n${error}\n## Open items\nRetry the Step.\n`
  try {
    writeFileSync(join(run.workspace, run.folder ?? `.factory/${run.id}`, run.step, "FAILED.md"), handoff)
  } catch (err) {
    console.error(err)
  }
  return { ...run, questions: undefined, stalled: undefined, status: "failed", error, handoff }
}

function outputText({ update }: SessionNotification) {
  return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : ""
}

function initialInputs(record: RequestRecord, workspace: string) {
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
  return { startingSha, brief, prompt: step.prompt, name: step.name }
}

export async function prepare(record: RequestRecord | Run, path: string | undefined, signal: AbortSignal,
  notify: (offset: number, text: string) => void, publish: (run: Run) => void) {
  if (!path || !isAbsolute(path)) throw Error("Supply an absolute Workspace path")
  const workspace = realpathSync(path)
  const previous = "status" in record ? record : undefined
  if (previous && !previous.inputs) throw Error("Cannot recover this Step: the original prompt was not saved")
  const step = previous?.inputs
    ? { ...previous.inputs, startingSha: previous.startingSha, name: previous.step }
    : initialInputs(record, workspace)
  const { startingSha, brief, prompt } = step
  const attempts = [...previous?.attempts ?? []]
  if (previous) {
    const { sessionId, error, folder, status, log, handoff } = previous
    attempts.push({ sessionId, error, folder, status, log, handoff })
  }
  const suffix = previous ? `/${randomUUID()}` : ""
  const folder = `.factory/${record.id}${suffix}`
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
  const log = join(runDir, `${record.id}${suffix.replace("/", "-")}.jsonl`)
  writeFileSync(log, "", { mode: 0o600 })
  let offset = 0
  let turn = ""
  let clock: ReturnType<typeof activityClock> | undefined
  const session = await copilot(workspace, event => {
    clock?.update(event.update)
    appendFileSync(log, JSON.stringify(event) + "\n")
    const text = outputText(event)
    turn += text
    if (text) notify(offset, text)
    offset += text.length
  }, signal, ask)
  const run: Run = {
    id: record.id, pipeline: record.pipeline, params: record.params, key: record.key,
    workspace, startingSha, sessionId: session.sessionId, step: step.name, log, status: "running",
    inputs: { brief, prompt }, attempts, folder,
  }
  const pending = new Map<string, { question: Question, resolve: (reply: Answers) => void }>()
  function refresh() {
    const questions = [...pending.values()].map(p => p.question)
    if (questions.length) clock?.pause()
    else clock?.reply()
    publish(questions.length ? { ...run, status: "waiting", questions } : run)
  }
  function ask(message: string, items: Question["items"]) {
    const question = { id: randomUUID(), message, items }
    return new Promise<Answers>(resolve => {
      pending.set(question.id, { question, resolve })
      refresh()
    })
  }
  let stopped = false
  return {
    run, close: session.close,
    stop() {
      stopped = true
      return session.close()
    },
    answer(id: string, body: unknown) {
      if (stopped) return false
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
      clock = activityClock(stalled => publish({ ...run, stalled }))
      try {
        let message = `Follow ${folder}/CONTRACT.md.\n${prompt}`
        if (previous?.status === "blocked") message += `\nBlocker cleared. Previous Handoff:\n${previous.handoff}`
        else if (previous) message += `\nPrevious attempt failed: ${previous.error ?? previous.handoff}`
        let repairs = 0
        let title = ""
        while (true) {
          turn = ""
          await session.prompt(message)
          if (existsSync(join(workspace, handoff))) {
            try {
              if (existsSync(file)) throw Error("Write either a Handoff or Questions, not both. Remove the other file.")
              return completion(run, readFileSync(join(workspace, handoff), "utf8"))
            } catch (error) {
              if (repairs++ >= 2) throw error
              message = `Repair ${handoff} and end the turn. Validation error: ${error}`
              continue
            }
          }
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
          const reply = await Promise.race([ask(title, items), session.exited])
          if (!reply) throw Error("Copilot exited while waiting for a reply")
          message = formatReply(items, reply)
        }
      } catch (error) {
        return failed(run, stopped ? "Step stopped by user" : `Copilot Session failed: ${error}`)
      } finally {
        clock.pause()
        await session.close()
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
