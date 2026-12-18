import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import { join } from "node:path"
import test from "node:test"
import { dev, fixture } from "./fixture.ts"

test("queue creates a writable primary with context and records factory ownership", async t => {
  const { cli, configure, suite } = fixture(t)
  const { root, sha } = suite()
  configure({ dev: { ...dev, repos: ["example/app", "other/docs"] } })
  const run = JSON.parse((await cli("queue", "dev", "app#1")).stdout)
  assert.ok(run.workspace.startsWith(`${root}/`))
  assert.ok(existsSync(join(run.workspace, "other/docs")))
  assert.equal(run.startingSha, sha)
  assert.equal(JSON.parse((await cli("show", run.id)).stdout).workspaceOwnership, "factory")
})

test("Start pins a declared PR and the Session can add context from the Workspace root", async t => {
  const { cli, configure, suite } = fixture(t)
  const { root } = suite()
  configure({ dev: { ...dev, params: { issue: { type: "pr" } }, repos: ["Example/app", "{{.issue}}"] } })
  const pr = "https://github.com/other/lib/pull/42"
  const paused = JSON.parse((await cli("queue", "--paused", "dev", pr)).stdout)
  assert.ok(!existsSync(root))
  const run = JSON.parse((await cli("start", paused.id)).stdout)
  assert.equal(readFileSync(join(run.workspace, "other/lib/pin"), "utf8"), pr)
  assert.ok(existsSync(join(run.workspace, "other/extra")))
})

test("a skipped dependency PR leaves Start paused without launching a Session", async t => {
  const { cli, configure, suite } = fixture(t)
  suite()
  const pr = "https://github.com/example/app/pull/42"
  configure({ dev: { ...dev, repos: ["example/app", pr] } })
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#3")).stdout)
  await assert.rejects(cli("start", paused.id), /did not include PR/)
  const [request] = JSON.parse((await cli("list")).stdout)
  assert.equal(request.id, paused.id)
  assert.match(request.error, /app\/pull\/42/)
  assert.equal(request.sessionId, undefined)
})

test("queue retains a created Workspace across a failed launch and retries setup on Start", async t => {
  const { cli, configure, suite, home } = fixture(t)
  const { root } = suite()
  configure({ dev: { ...dev, repos: ["example/app", "https://github.com/other/lib/pull/42"] } })
  writeFileSync(join(home, "reject"), "")
  await assert.rejects(cli("queue", "dev", "app#4"), /Session refused/)
  await cli("stop")
  const [request] = JSON.parse((await cli("list")).stdout)
  assert.equal(request.workspaceOwnership, "factory")
  assert.ok(request.workspace.startsWith(`${root}/`))
  renameSync(join(home, "reject"), join(home, "skip"))
  await assert.rejects(cli("start", request.id), /did not include PR/)
  renameSync(join(home, "skip"), join(home, "ready"))
  const run = JSON.parse((await cli("start", request.id)).stdout)
  assert.equal(run.workspace, request.workspace)
  assert.equal(run.workspaceOwnership, "factory")
})

test("older Runs remain readable but never retry using current configuration", async t => {
  const { cli, adopt, home } = fixture(t)
  const { workspace, sha } = adopt()
  const id = crypto.randomUUID()
  const log = join(home, "runs", `${id}.jsonl`)
  mkdirSync(join(home, "runs"))
  writeFileSync(log, "")
  writeFileSync(join(home, "runs", `${id}.json`), JSON.stringify({
    id, workspace, log, startingSha: sha, status: "failed", sessionId: "old", step: "implement",
    pipeline: "dev", params: { issue: "example/app#1" }, key: { issue: "example/app#1" },
  }))
  assert.equal(JSON.parse((await cli("show", id)).stdout).sessionId, "old")
  await assert.rejects(cli("retry", id), /original prompt/)
})

test("Retry after restart and process loss keeps each attempt and the original inputs", async t => {
  const { cli, adopt, configure } = fixture(t)
  const { workspace } = adopt()
  const { id } = JSON.parse((await cli("queue", "dev", "app#2", "--workspace", workspace)).stdout)
  assert.equal(JSON.parse((await cli("show", id)).stdout).workspaceOwnership, "adopted")
  const show = async () => JSON.parse((await cli("show", id)).stdout)
  for (let i = 0; i < 20 && !(await show()).output; i++) await wait(50)
  await cli("stop")
  const first = await show()
  assert.match(first.handoff, /Daemon restarted/)
  configure({})
  writeFileSync(join(workspace, "edit"), "keep me")
  writeFileSync(join(workspace, "finish"), "exit")
  writeFileSync(join(workspace, "retry"), first.error)
  await cli("retry", id)
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50)
  const second = await show()
  assert.equal(second.status, "failed")
  assert.equal(second.output, "Working now")
  assert.notEqual(second.sessionId, first.sessionId)
  writeFileSync(join(workspace, "retry"), second.error)
  writeFileSync(join(workspace, "finish"), "")
  await cli("retry", id)
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50)
  const done = await show()
  assert.equal(done.status, "done")
  assert.deepEqual(done.attempts.map((a: typeof first) => a.log), [first.log, second.log])
  assert.equal(done.attempts[0].handoff, first.handoff)
  assert.equal(readFileSync(join(workspace, "edit"), "utf8"), "keep me")
  await assert.rejects(cli("retry", id), /failed/i)
})

test("Stop Step interrupts a pending Question without stopping the daemon", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "idle")
  const { id } = JSON.parse((await cli("queue", "dev", "app#2", "--workspace", workspace)).stdout)
  const show = async () => JSON.parse((await cli("show", id)).stdout)
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50)
  assert.equal((await show()).status, "waiting")
  await cli("stop-step", id)
  const result = await show()
  assert.equal(result.status, "failed")
  assert.match(result.error, /stopped/i)
  assert.equal(result.questions, undefined)
  await assert.rejects(cli("stop-step", id), /not running/i)
})

test("the declared repo's spelling takes precedence over the Workspace root", async t => {
  const { cli, configure, adopt } = fixture(t)
  const { workspace, sha } = adopt()
  renameSync(join(workspace, "example"), join(workspace, "Example"))
  configure({ dev: { ...dev, repos: ["Example/app"] } })
  const run = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout)
  assert.equal(run.startingSha, sha)
})

test("setup errors preserve only a previously paused request", async t => {
  const { cli, home } = fixture(t)
  const missing = join(home, "missing")
  await assert.rejects(cli("queue", "dev", "app#1", "--workspace", missing), /ENOENT/)
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout)
  await assert.rejects(cli("start", paused.id, "--workspace", missing), /ENOENT/)
  await cli("stop")
  const [retained] = JSON.parse((await cli("list")).stdout)
  assert.equal(retained.id, paused.id)
  assert.match(retained.error, /ENOENT/)
})

test("concurrent kickoff excludes the same Task but never waits for another Task to finish", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  const next = adopt()
  const queue = (issue: string) => cli("queue", "dev", issue, "--workspace", workspace)
  const attempts = await Promise.allSettled([queue("app#1"), queue("Example/App#1")])
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1)
  await assert.rejects(queue("app#1"), /in progress/i)
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#2", "--workspace", next.workspace)).stdout)
  writeFileSync(join(next.workspace, "reject"), "")
  await assert.rejects(cli("start", paused.id), /Session refused/)
  assert.match(JSON.parse((await cli("list")).stdout)[1].error, /Session refused/)
  const other = adopt()
  const started = await cli("start", paused.id, "--workspace", other.workspace)
  assert.equal(JSON.parse(started.stdout).error, undefined)
  assert.deepEqual(JSON.parse((await cli("list")).stdout).map((r: { status: string }) => r.status), ["running", "running"])
})

test("immediate kickoff records the Session, repo HEAD, live output and durable Handoff", { timeout: 12000 }, async t => {
  const { cli, adopt } = fixture(t)
  const { workspace, sha } = adopt()
  const run = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout)
  assert.match(run.sessionId, /^copilot-\d+$/)
  assert.equal(run.startingSha, sha)
  assert.equal(readFileSync(join(workspace, ".factory/runs", run.id, "BRIEF.md"), "utf8").trim(), "Fix example/app#1")
  const show = async () => JSON.parse((await cli("show", run.id)).stdout)
  for (let i = 0; i < 20 && !(await show()).output; i++) await wait(50)
  assert.equal((await show()).output, "Working now")
  writeFileSync(join(workspace, "finish"), "")
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50)
  await cli("stop")
  const completed = await show()
  assert.equal(completed.status, "done")
  assert.match(completed.handoff, /No changes needed/)
  assert.equal(completed.output, "Working now")
})

test("an interrupted launch does not report the previous Step's Session or output", async t => {
  const { cli, configure, adopt } = fixture(t)
  const { workspace } = adopt()
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "next", prompt: "/next" }] } })
  writeFileSync(join(workspace, "finish"), "hold-next")
  const { id } = JSON.parse((await cli("queue", "dev", "app#7", "--workspace", workspace)).stdout)
  const starting = join(workspace, "starting-next")
  for (let i = 0; i < 60 && !existsSync(starting); i++) await wait(50)
  assert.ok(existsSync(starting))
  const run = JSON.parse((await cli("show", id)).stdout)
  assert.equal(run.step, "next")
  assert.equal(run.output, "")
  assert.ok(!run.sessionId && !run.handoff)
  await cli("stop")
  const stopped = JSON.parse((await cli("show", id)).stdout)
  assert.equal(stopped.step, "next")
  assert.equal(stopped.steps[0].status, "done")
  assert.equal(stopped.steps[1].status, "failed")
})

test("Clear resumes the blocked Step and passes its successful attempt to the next Step", async t => {
  const { cli, adopt, configure } = fixture(t)
  const { workspace } = adopt()
  configure({ dev: { ...dev, items: [...dev.items,
    { kind: "step", name: "review", prompt: "/review", model: "sonnet", skipHandoffs: ["implement"] },
    { kind: "step", name: "finish", prompt: "/finish" },
  ] } })
  writeFileSync(join(workspace, "finish"), "")
  writeFileSync(join(workspace, "block-review"), "")
  const { id } = JSON.parse((await cli("queue", "dev", "app#8", "--workspace", workspace)).stdout)
  async function settled() {
    for (let i = 0; i < 20; i++) {
      const run = JSON.parse((await cli("show", id)).stdout)
      if (run.status !== "running") return run
      await wait(50)
    }
    assert.fail("Pipeline did not settle")
  }
  const blocked = await settled()
  assert.equal(blocked.step, "review")
  assert.equal(blocked.status, "blocked")
  await cli("stop")
  configure({})
  renameSync(join(workspace, "block-review"), join(workspace, "cleared"))
  await cli("clear", id)
  const done = await settled()
  assert.equal(done.status, "done")
  const [implement, review, finish] = done.steps
  assert.equal(implement.sessionId, blocked.steps[0].sessionId)
  assert.equal(review.attempts[0].log, blocked.log)
  assert.equal(review.output, "Read blocked Handoff")
  assert.equal(review.model, "sonnet")
  assert.ok(!review.prompt.includes(`${implement.folder}/implement/`))
  assert.ok(!finish.prompt.includes(`${blocked.folder}/review/`))
  assert.ok(finish.prompt.includes(`${review.folder}/review/HANDOFF.md`))
  assert.ok(finish.prompt.includes(`${review.folder}/review/TRANSCRIPT.md`))
})

test("fresh Steps receive the Brief, a shared contract and only permitted Workspace inputs", async t => {
  const { cli, configure, adopt } = fixture(t)
  const { workspace } = adopt()
  const publish = "/pr Push the branch and open a pull request."
  configure({ dev: { ...dev, items: [...dev.items,
    { kind: "step", name: "review", prompt: "/review {{.issue}}", model: "sonnet", skipHandoffs: ["implement"] },
    { kind: "step", name: "finish", prompt: publish },
  ] } }, {}, "mai-code-2-flash")
  writeFileSync(join(workspace, "finish"), "")
  const { id } = JSON.parse((await cli("queue", "dev", "app#5", "--workspace", workspace)).stdout)
  const show = async () => JSON.parse((await cli("show", id)).stdout)
  let run = await show()
  for (let i = 0; i < 20 && run.status === "running"; i++) {
    await wait(50)
    run = await show()
  }
  assert.equal(run.status, "done", run.error)
  await cli("stop")
  const { steps } = await show()
  assert.deepEqual(steps.map((s: { output: string }) => s.output), ["Working now", "/review example/app#5", publish])
  assert.equal(new Set(steps.map((s: { sessionId: string }) => s.sessionId)).size, 3)
  const folder = `.factory/runs/${id}`
  const received = (name: string) => JSON.parse(readFileSync(
    join(workspace, folder, "steps", name, "HANDOFF.md.received"), "utf8"))
  const review = received("review")
  assert.deepEqual(review.args, ["--model", "sonnet"])
  assert.ok(!review.message.includes("implement"))
  const finish = received("finish")
  assert.deepEqual(received("implement").args, ["--model", "mai-code-2-flash"])
  assert.deepEqual(finish.args, ["--model", "mai-code-2-flash"])
  for (const step of steps) {
    const { message, instructions } = received(step.name)
    assert.match(instructions, /Do not post externally or merge unless the current Step prompt explicitly requests that action/)
    assert.ok(message.startsWith(`Brief: Fix example/app#5\n\nStep prompt:\n${step.originalPrompt}\n\nFollow ${folder}/CONTRACT.md.\nOutput: `))
    assert.equal(message.includes(publish), step.name === "finish")
    assert.ok(!message.includes(".jsonl") && !instructions.includes(".jsonl"))
    assert.ok(!instructions.includes(folder))
    assert.equal(message, step.prompt)
  }
  for (const step of steps.slice(0, 2)) {
    const dir = `${folder}/steps/${step.name}`
    assert.ok(finish.message.includes(`${dir}/HANDOFF.md`))
    assert.ok(finish.message.includes(`${dir}/TRANSCRIPT.md`))
    const transcript = readFileSync(join(workspace, dir, "TRANSCRIPT.md"), "utf8")
    assert.ok(transcript.includes(step.prompt) && transcript.includes(step.output))
    assert.ok(!transcript.includes("agent_message_chunk"))
  }
})

test("an idle turn waits for a reply without completing the Step", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "idle")
  const run = JSON.parse((await cli("queue", "dev", "app#4", "--workspace", workspace)).stdout)
  let result = run
  for (let i = 0; i < 20 && result.status === "running"; i++) {
    await wait(50)
    result = JSON.parse((await cli("show", run.id)).stdout)
  }
  assert.equal(result.status, "waiting")
  assert.equal(result.questions[0].message, "Working now")
  assert.equal(result.handoff, undefined)
})

test("after two failed repairs the original ask remains as one plain Question", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "broken")
  const run = JSON.parse((await cli("queue", "dev", "app#6", "--workspace", workspace)).stdout)
  let result = run
  for (let i = 0; i < 20 && result.status === "running"; i++) {
    await wait(50)
    result = JSON.parse((await cli("show", run.id)).stdout)
  }
  assert.equal(result.status, "waiting")
  assert.match(result.output, /Repair 1Repair 2$/)
  assert.equal(result.questions[0].message, "Working now: Which database?")
  assert.deepEqual(result.questions[0].items, [])
})

test("a Handoff cannot finish a turn with unresolved Questions until repaired", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "conflict")
  const { id } = JSON.parse((await cli("queue", "dev", "app#4", "--workspace", workspace)).stdout)
  const show = async () => JSON.parse((await cli("show", id)).stdout)
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50)
  const result = await show()
  assert.equal(result.status, "done")
  assert.equal(result.output, "Working nowRepair 1")
})

for (const [mode, reason] of [["truncated", /Incomplete Handoff/],
  ["empty", /Incomplete Handoff/], ["fenced", /Incomplete Handoff/],
  ["blocked", null], ["failed", null]] as const)
test(`${mode} output cannot advance the Pipeline`, async t => {
  const { cli, adopt, configure } = fixture(t)
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "next", prompt: "/next" }] } })
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), mode)
  const run = JSON.parse((await cli("queue", "dev", "app#4", "--workspace", workspace)).stdout)
  let result = run
  for (let i = 0; i < 20 && result.status === "running"; i++) {
    await wait(50)
    result = JSON.parse((await cli("show", run.id)).stdout)
  }
  assert.equal(result.status, mode === "blocked" ? "blocked" : "failed")
  if (reason) {
    assert.match(result.error, reason)
    assert.equal(result.output, "Working nowRepair 1Repair 2")
    assert.match(result.handoff, /status: failed/)
  } else assert.ok(result.steps[0].handoff.includes(`status: ${mode}`))
  assert.equal(result.steps[1].status, "pending")
  assert.equal(result.steps[1].sessionId, undefined)
})
