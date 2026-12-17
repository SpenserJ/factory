import assert from "node:assert/strict"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import { join } from "node:path"
import test from "node:test"
import { dev, fixture } from "./fixture.ts"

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
})
