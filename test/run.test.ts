import assert from "node:assert/strict"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import { join } from "node:path"
import test from "node:test"
import { dev, fixture } from "./fixture.ts"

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
  assert.equal(run.sessionId, "assigned-by-copilot")
  assert.equal(run.startingSha, sha)
  assert.equal(readFileSync(join(workspace, ".factory", run.id, "BRIEF.md"), "utf8").trim(), "Fix example/app#1")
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

test("truncated output cannot complete a Step", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "truncated")
  const run = JSON.parse((await cli("queue", "dev", "app#4", "--workspace", workspace)).stdout)
  let result = run
  for (let i = 0; i < 20 && result.status === "running"; i++) {
    await wait(50)
    result = JSON.parse((await cli("show", run.id)).stdout)
  }
  assert.equal(result.status, "failed")
  assert.match(result.error, /Incomplete Handoff/)
  assert.equal(result.output, "Working nowRepair 1Repair 2")
  assert.match(result.handoff, /status: failed/)
})
