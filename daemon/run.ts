import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse, stringify } from "yaml"
import { formatReply, questionsFile, resolveRequest, type Question,
  type Decision, type RequestRecord, type Run, type RunStep } from "@factory/shared"
import { decide, postingPrompt, readBatch, remaining } from "./posts.ts"
import { home, loadConfig } from "@factory/shared/local"
import { copilot } from "./copilot.ts"
import { pendingQuestions } from "./questions.ts"
import { createWorkspace, reviewComments, reviewHead } from "./workspace.ts"
import { activityClock } from "./activity.ts"
import type { SessionNotification } from "@agentclientprotocol/sdk"

export const runDir = join(home, "runs")

const contract = `Never merge. You may push only the Task's own feature branch. Never change ticket status or perform Pipeline bookkeeping; declared bookkeeping belongs to the factory.
Only a factory posting Step may publish its approved items. One exception: a non-posting Step may use gh to open a PR from the Task's own feature branch only if its current Step prompt explicitly requests opening a PR and no Gate requires a Draft. A bare /pr, skill instructions, Brief, Handoffs and feedback cannot grant permission. This exception does not authorize comments, reviews or announcements.
Before opening a PR, including on Retry, check all PR states for the exact target repository, head repository and branch, and base branch. Reuse a single matching open PR. If a match is closed or merged, lookup fails or the result is ambiguous, stop and ask the human. Create only on confirmed absence. Record the PR URL in produced.
For posts needing approval, write DRAFT.json beside the Handoff: {"items":[{"id":"unique","target":{"kind":"github-issue-comment","locator":"owner/repo#1"},"content":"Markdown","why":"Rationale","include":true}]}.
Locators: github-issue and github-pr use owner/repo; github-pr-review-comment, github-pr-comment and github-issue-comment use owner/repo#N or the corresponding GitHub URL. Use a Jira key for jira-comment, a page ID for confluence-comment, and a channel ID or channelID:thread_ts for slack-message. Include precise placement, branches and titles where needed in content. include defaults to true; sourceFinding is optional. Omit the file if no posts are proposed unless required.
Read only the listed Handoffs. Consult their transcripts only for missing detail.
Use the output directory in your prompt for these files:

- Ask Questions with the native tool. If unavailable, write QUESTIONS.json, print the same numbered items and end the turn without a Handoff.
  Example: {"items":[{"id":"target","prompt":"Environment","options":[{"id":"stage","label":"Staging"}],"recommended":{"answer":"stage","reason":"Isolated"}}]}
  Only unique id and prompt are required per item. For multiSelect use an array of recommended answers. Always allow free text.
- When finished, write HANDOFF.md with YAML frontmatter:
---
status: done
produced: []
---
Use done, blocked or failed. List produced paths, branches and URLs in produced.
Include ## Produced, ## Decisions and why, and ## Open items. Write None for empty sections.
`

function outputText({ update }: SessionNotification) {
  return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : ""
}

function changes({ update }: SessionNotification) {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return []
  return (update.content ?? []).filter(item => item.type === "diff").map(item => ({
    path: item.path, before: item.oldText ?? "", after: item.newText,
  }))
}

export function failed(run: Run, error: string, stopped?: true): Run {
  const handoff = `---\nstatus: failed\nproduced: []\n---\n## Produced\nNo verified output\n## Decisions and why\n${error}\n## Open items\nRetry the Step.\n`
  try {
    const dir = join(run.workspace, run.folder ?? `.factory/${run.id}`, run.step)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "FAILED.md"), handoff)
  } catch (err) {
    console.error(err)
  }
  const batch = run.batch?.phase === "posting" ? { ...run.batch, phase: "reconcile" as const } : run.batch
  const result = { status: "failed" as const, error, handoff, batch }
  const steps = run.steps?.map(step => step.name === run.step ? { ...step, ...result } : step)
  return { ...run, steps, questions: undefined, stalled: undefined, stopped, ...result }
}

export function cancelled(run: Run): Run {
  const steps = run.steps?.map(step => step.status === "running" || step.status === "waiting"
    ? { ...step, status: "cancelled" as const } : step)
  return { ...run, steps, status: "cancelled", poll: undefined, batch: undefined, questions: undefined, stalled: undefined,
    handoff: undefined, error: undefined }
}

async function initialInputs(record: RequestRecord, path: string | undefined, signal: AbortSignal,
  created: (workspace: string) => void) {
  const config = loadConfig()
  const pipeline = config.pipelines[record.pipeline]
  if (!pipeline) throw Error(`Unknown Pipeline: ${record.pipeline}`)
  const args = Object.entries(pipeline.params).map(([name, param]) => {
    const value = record.params[name] ?? ""
    return param.type === "pr" && value ? `https://github.com/${value.replace("#", "/pull/")}` : value
  })
  const { repos, brief, steps: plan, key, hold, remainingHolds, reviewTarget: pr } = resolveRequest(config, record.pipeline, args)
  if (JSON.stringify(key) !== JSON.stringify(record.key)) throw Error("Pipeline key changed")
  if (!plan?.length) throw Error("Kickoff requires a Pipeline of sequential Steps with at least one top-level Step")
  const { workspace, repoName } = path ? { workspace: realpathSync(path), repoName: repos[0] }
    : await createWorkspace(record, repos, config.workspacesRoot, signal, created)
  function checkout(name: string) {
    const direct = [name, name.toLowerCase()].map(repo => join(workspace, repo))
      .find(path => existsSync(join(path, ".git")))
    if (direct || !name.includes("/")) return direct
    const spec = join(workspace, ".workflows/workspace.json")
    const [owner, short] = name.toLowerCase().split("/")
    if (!existsSync(spec) || JSON.parse(readFileSync(spec, "utf8")).defaultOwner !== owner) return
    const bare = join(workspace, short!)
    if (existsSync(join(bare, ".git"))) return bare
  }
  const primary = repoName && checkout(repoName)
  const cwd = primary || workspace
  if (!existsSync(join(cwd, ".git"))) throw Error(`Not a Git repository: ${cwd}`)
  const repo = pr?.split("#")[0]
  const review = repo && (repo === repos[0]?.toLowerCase() ? cwd : checkout(repo))
  if (pr && !review) throw Error(`Missing review checkout: ${repo}`)
  const startingSha = pr && review ? await reviewHead(review, pr, signal) :
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, encoding: "utf8" }).trim()
  return { workspace, startingSha, brief, plan, hold, remainingHolds, pr, primaryRepo: repos[0]?.toLowerCase() }
}

export async function prepare(record: RequestRecord | Run, path: string | undefined, signal: AbortSignal,
  notify: (step: string, attempt: number, offset: number, text: string) => void, publish: (run: Run) => void,
  created: (workspace: string) => void, last?: Run, finished?: Run, decision?: Decision) {
  if (path !== undefined && !isAbsolute(path)) throw Error("Supply an absolute Workspace path")
  const previous = "status" in record ? record : undefined
  if (previous && !previous.inputs) throw Error("Cannot recover this Step: the original prompt was not saved")
  const workspaceOwnership = last ? last.workspaceOwnership ?? "adopted" : path ? "adopted" : "factory"
  const runId = previous ? previous.runId ?? previous.id : last ? randomUUID() : record.id
  const resuming = previous?.status === "wait"
  const { workspace, startingSha, brief, plan: inputsPlan, hold, remainingHolds, pr, primaryRepo } = previous?.inputs ? {
    workspace: realpathSync(previous.workspace),
    hold: previous.hold && { ...previous.hold }, pr: previous.reviewTarget, primaryRepo: previous.primaryRepo,
    remainingHolds: structuredClone(previous.remainingHolds ?? []),
    startingSha: previous.startingSha, brief: previous.inputs.brief,
    plan: previous.steps?.map(s => ({ ...s, prompt: s.originalPrompt })) ??
      [{ name: previous.step, prompt: previous.inputs.prompt, model: undefined, skipHandoffs: undefined, gate: undefined }],
  } : await initialInputs(record, path, signal, created)
  const plan: Pick<RunStep, "name" | "prompt" | "model" | "skipHandoffs" | "gate" | "feedback">[] = [...inputsPlan]
  let generation = last ? (last.generation ?? last.attempts?.length ?? 0) + 1 : 0
  const folder = `.factory/runs/${runId}`
  const directory = (step: RunStep) => `${step.folder}/${step.name}`
  mkdirSync(join(workspace, folder), { recursive: true })
  const priorInputs = previous?.priorInputs ?? []
  if (!previous && finished) {
    priorInputs.push(`Read-only inputs from Run ${finished.number} at ${finished.startingSha}:`)
    for (const step of finished.steps ?? [{ name: finished.step, folder: finished.folder ?? `.factory/${finished.id}` }]) {
      const base = `${step.folder}/${step.name}`
      if (!existsSync(join(workspace, base))) continue
      for (const file of readdirSync(join(workspace, base)))
        if (/^(HANDOFF\.md|(findings|decisions|posted)\.json)$/i.test(file)) priorInputs.push(`${base}/${file}`)
    }
  }
  // Current discussion matters even when every earlier Run was cancelled or failed.
  if (!previous && last && pr) {
    const file = `${folder}/COMMENTS.json`
    writeFileSync(join(workspace, file), await reviewComments(pr, signal))
    priorInputs.push(`Current PR discussion: ${file}`)
  }
  writeFileSync(join(workspace, folder, "BRIEF.md"), `${brief}\n`)
  writeFileSync(join(workspace, folder, "CONTRACT.md"), contract)
  let start = previous?.steps?.findIndex(s => s.name === previous.step) ?? 0
  const revision = decision?.action === "send-back"
  const selection = previous?.batch && decision ? decide(previous.batch, decision) : undefined
  const posting = previous?.batch?.phase === "retry" ? { ...previous.batch, phase: "posting" as const }
    : revision ? undefined : selection
  if (posting && previous?.batch?.phase === "preview") {
    const source = plan[start]!
    plan.splice(++start, 0, { ...source, name: `${source.name}.post`, gate: undefined })
    if (hold) hold.after++
    for (const later of remainingHolds) later.after++
  }
  const steps = resuming ? structuredClone(previous.steps!) : previous?.steps?.slice(0, start) ?? []
  for (const { name, prompt: original, model, skipHandoffs, gate, feedback: earlier } of plan.slice(steps.length)) {
    const batch = steps.length === start ? posting : undefined
    const prompt = batch ? postingPrompt(batch) : original
    const retry = name === previous?.step ? previous : undefined
    const attempts = [...retry?.attempts ?? []]
    if (retry) {
      const { sessionId, error, folder, status, log, handoff } = retry
      attempts.push({ sessionId, error, folder, status, log, handoff, batch: retry.batch })
    }
    const suffix = retry ? `/${randomUUID()}` : ""
    const parent = `${folder}/steps${suffix}`
    const dir = `${parent}/${name}`
    const inputs = steps.filter(s => !skipHandoffs?.includes(s.name.split(".")[0]!))
      .map(s => `Read ${directory(s)}/HANDOFF.md (optional: ${directory(s)}/TRANSCRIPT.md)`)
    const history = priorInputs.filter(path => !skipHandoffs?.some(name => path.includes(`/${name}/`) || path.includes(`/${name}.post/`)))
    let message = [`Brief: ${brief}`, `\nStep prompt:\n${prompt}`,
      `\nFollow ${folder}/CONTRACT.md.`, `Output: ${dir}`, ...inputs, ...history].join("\n")
    const requiredGate = gate ?? (retry && revision ? "posts" : undefined)
    if (requiredGate) message += `\nGate ${requiredGate} requires DRAFT.json with a done Handoff. Draft even explicitly requested PRs. Do not publish.`
    else if (!batch) message += "\nThis is not a posting Step. Draft all posts except PR creation explicitly permitted by the contract."
    // Send-back feedback must survive a failed or blocked revision attempt, so it is kept on the Step.
    const feedback = retry && revision ? `Revise DRAFT.json and write a new Handoff in the new output directory. Preserve earlier versions. Human selections and notes:\n${JSON.stringify(selection?.items)}\nPrevious Handoff:\n${retry.handoff}`
      : retry && !batch ? earlier : undefined
    if (feedback) message += `\n${feedback}`
    if (retry && batch) message += `\nPrior results are not permission to repost. Only process the listed IDs.`
    else if (retry && !revision && retry.status === "blocked") message += `\nBlocker cleared. Previous Handoff:\n${retry.handoff}`
    else if (retry && !revision) message += `\nPrevious attempt failed: ${retry.error ?? retry.handoff}`
    steps.push({ name, model, gate: requiredGate, feedback, batch, skipHandoffs, originalPrompt: prompt, prompt: message, folder: parent, attempts,
      status: "pending", log: join(runDir, `${runId}.${name}${suffix.replace("/", "-")}.jsonl`) })
  }
  let current = steps[start]!
  let turn = ""
  const transcript: { role: string, text: string }[] = []
  let clock: ReturnType<typeof activityClock> | undefined
  const controller = new AbortController()
  let cancelling = false
  const sessionSignal = AbortSignal.any([signal, controller.signal])
  async function launch(step: RunStep) {
    transcript.length = 0
    const dir = join(workspace, directory(step))
    mkdirSync(dir, { recursive: true })
    if (existsSync(join(dir, "HANDOFF.md"))) throw Error(`Existing Handoff for ${step.name}`)
    writeFileSync(step.log, "", { mode: 0o600 })
    let offset = 0
    const attempt = generation
    const session = await copilot(workspace, event => {
      clock?.update(event.update)
      appendFileSync(step.log, JSON.stringify(event) + "\n")
      const text = outputText(event)
      turn += text
      if (changes(event).length) notify(step.name, attempt, offset, "")
      if (text) {
        const last = transcript.at(-1)
        if (last?.role === "Agent") last.text += text
        else transcript.push({ role: "Agent", text })
        notify(step.name, attempt, offset, text)
      }
      offset += text.length
    }, sessionSignal, ask, step.model, revision && step === steps[start] ? previous?.sessionId : undefined,
    step.batch?.phase === "posting")
    step.sessionId = session.sessionId
    step.status = "running"
    return session
  }
  function snapshot(step: RunStep): Run {
    return { id: record.id, number: record.number, runId, hold, remainingHolds, priorInputs,
      pipeline: record.pipeline, params: record.params, key: record.key, primaryRepo, reviewTarget: pr,
      workspace, workspaceOwnership, startingSha, contract, inputs: { brief, prompt: step.originalPrompt }, steps: structuredClone(steps),
      generation, folder: step.folder, attempts: step.attempts,
      step: step.name, log: step.log, sessionId: step.sessionId ?? "", error: step.error,
      handoff: step.handoff, batch: step.batch, status: step.batch?.phase === "preview" ? "waiting" :
        step.status === "pending" ? "running" : step.status }
  }
  const { ask, answer } = pendingQuestions(sessionSignal, transcript, () => turn, questions => {
    if (questions.length) clock?.pause()
    else clock?.reply()
    current.status = questions.length ? "waiting" : "running"
    publish({ ...snapshot(current), questions: questions.length ? questions : undefined })
  })
  async function complete(step: RunStep, session: Awaited<ReturnType<typeof copilot>>) {
    const questions = `${directory(step)}/QUESTIONS.json`
    const file = join(workspace, questions)
    const handoff = `${directory(step)}/HANDOFF.md`
    let message = step.prompt
    transcript.push({ role: "Prompt", text: message })
    let repairs = 0
    let title = ""
    while (true) {
      turn = ""
      await session.prompt(message)
      if (existsSync(join(workspace, handoff))) {
        try {
          if (existsSync(file)) throw Error("Write either a Handoff or Questions, not both. Remove the other file.")
          const result = readHandoff(join(workspace, handoff))
          const batch = readBatch(step, join(workspace, directory(step)), result.status, result.header)
          if (batch?.phase === "complete") {
            const produced = [...new Set([...result.header.produced, ...batch.posted.map(p => p.url)])]
            const header = stringify({ ...result.header, produced, posted: batch.posted })
            result.handoff = `---\n${header}---\n${result.body}`
            writeFileSync(join(workspace, handoff), result.handoff)
          }
          return { status: result.status, handoff: result.handoff, batch }
        } catch (error) {
          if (repairs++ >= 2) throw error
          message = `Repair ${handoff} or its Draft and end the turn. Do not repeat any external writes. Validation error: ${error}`
          transcript.push({ role: "Prompt", text: message })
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
            transcript.push({ role: "Prompt", text: message })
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
  }
  function held(step: RunStep): Run {
    return { ...snapshot(step), status: hold!.kind, handoff: undefined }
  }
  const allConfirmed = posting && !remaining(posting).length
  // Persist the transition out of a Wait before launching its Session.
  let session = hold?.after === 0 || allConfirmed || resuming ? undefined : await launch(current)
  return {
    run: hold?.after === 0 ? held(current) : snapshot(current), close: () => session?.close(),
    stop(cancel = false) {
      if (controller.signal.aborted) return
      cancelling = cancel
      controller.abort()
      return session?.close()
    },
    answer,
    async execute(): Promise<Run> {
      for (let i = start; ; i++) {
        try {
          if (i !== start || resuming) session = await launch(current)
          if (hold?.after === 0) return held(current)
          if (!session) {
            const dir = join(workspace, directory(current))
            mkdirSync(dir, { recursive: true })
            const posted = posting!.posted
            const produced = posted.map(p => p.url)
            const header = stringify({ status: "done", produced, posted, missing: [] })
            const reason = decision?.action === "approve" ? "Human chose Skip posting. No remaining items selected."
              : "No posts remaining after human confirmation."
            current.handoff = `---\n${header}---\n## Produced\n${produced.join("\n") || "None"}\n## Decisions and why\n${reason}\n## Open items\nNone\n`
            writeFileSync(join(dir, "HANDOFF.md"), current.handoff, { flag: "wx" })
            current.batch = { ...posting!, phase: "complete" }
            current.status = "done"
          } else try {
            if (i !== start || resuming) publish(snapshot(current))
            clock = activityClock(stalled => publish({ ...snapshot(current), stalled }))
            Object.assign(current, await complete(current, session))
          } finally {
            clock?.pause()
            await session.close()
            const markdown = transcript.map(({ role, text }) => `## ${role}\n\n${text}`).join("\n\n")
            writeFileSync(join(workspace, directory(current), "TRANSCRIPT.md"), `${markdown}\n`, { mode: 0o600, flag: "wx" })
          }
          sessionSignal.throwIfAborted()
        } catch (error) {
          if (cancelling) return cancelled(snapshot(current))
          return controller.signal.aborted ? failed(snapshot(current), "Step stopped by user", true)
            : failed(snapshot(current), `Copilot Session failed: ${error}`)
        }
        if (current.batch?.phase === "preview") return snapshot(current)
        if (current.status === "done" && hold?.after === i + 1) return held(current)
        const next = steps[i + 1]
        if (current.status !== "done" || !next) return snapshot(current)
        current = next
        generation++
        publish(snapshot(current))
      }
    },
  }
}

function populatedSections(body: string) {
  const sections = new Set<string>()
  let title = ""
  let fence = ""
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = ""
      continue
    }
    if (marker) fence = marker
    else if (/^#{1,2}\s/.test(line)) title = /^##\s+(.+)/.exec(line)?.[1]?.trim() ?? ""
    else if (title && line.trim()) sections.add(title)
  }
  return sections
}

function readHandoff(path: string) {
  if (!existsSync(path)) throw Error("Copilot ended the turn without a Handoff")
  const text = readFileSync(path, "utf8")
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  const data = header && parse(header[1]!)
  if (!header || !["done", "blocked", "failed"].includes(data?.status) || !Array.isArray(data.produced))
    throw Error("Invalid Handoff: expected status done, blocked or failed and a produced list")
  const sections = populatedSections(text.slice(header[0].length))
  if (!["Produced", "Decisions and why", "Open items"].every(title => sections.has(title)) ||
      !data.produced.every((item: unknown) => typeof item === "string" && item.trim()))
    throw Error("Incomplete Handoff: populate all three contract sections and use nonempty strings in produced")
  return { status: data.status, handoff: text, header: data, body: text.slice(header[0].length) }
}

function outputFor(log: string) {
  let output = ""
  const diffs: ReturnType<typeof changes> = []
  if (!existsSync(log)) return { output, diffs }
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (!line) continue
    const event = JSON.parse(line)
    output += outputText(event)
    diffs.push(...changes(event))
  }
  return { output, diffs }
}

export function show(run: Run) {
  const steps = run.steps?.map(step => ({ ...step, ...outputFor(step.log) }))
  const { output, diffs } = steps?.find(s => s.name === run.step) ?? outputFor(run.log)
  return { ...run, steps, output, diffs }
}
