import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse } from "yaml"
import { resolveRequest, type RequestRecord, type Run } from "@factory/shared"
import { home, loadConfig } from "@factory/shared/local"
import { copilot } from "./copilot.ts"
import type { SessionNotification } from "@agentclientprotocol/sdk"

export const runDir = join(home, "runs")

function outputText({ update }: SessionNotification) {
  return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : ""
}

export async function prepare(record: RequestRecord, path: string | undefined, signal: AbortSignal,
  notify: (offset: number, text: string) => void) {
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
  mkdirSync(join(workspace, folder, step.name), { recursive: true })
  writeFileSync(join(workspace, folder, "BRIEF.md"), `${brief}\n`)
  writeFileSync(join(workspace, folder, "CONTRACT.md"), `Read ${folder}/BRIEF.md for the goal.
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
  const session = await copilot(workspace, event => {
    appendFileSync(log, JSON.stringify(event) + "\n")
    const text = outputText(event)
    if (text) notify(offset, text)
    offset += text.length
  }, signal)
  const run: Run = {
    ...record, error: undefined, workspace, startingSha, sessionId: session.sessionId, step: step.name, log, status: "running",
  }
  return {
    run, close: session.close,
    async execute(): Promise<Run> {
      try {
        await session.prompt(`Follow ${folder}/CONTRACT.md.\n${step.prompt}`)
        if (!existsSync(join(workspace, handoff))) throw Error("Copilot ended the turn without a Handoff")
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
