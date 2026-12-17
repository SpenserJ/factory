import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import { join } from "node:path"
import test from "node:test"
import { fixture } from "./fixture.ts"

test("setup errors preserve only a previously paused request", async t => {
  const { cli, home } = fixture(t)
  const missing = join(home, "missing")
  await assert.rejects(cli("queue", "dev", "app#1", "--workspace", missing), /ENOENT/)
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout)
  await assert.rejects(cli("start", paused.id, "--workspace", missing), /ENOENT/)
  assert.deepEqual(JSON.parse((await cli("list")).stdout), [paused])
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
  assert.deepEqual(JSON.parse((await cli("list")).stdout)[1], paused)
  const other = adopt()
  await cli("start", paused.id, "--workspace", other.workspace)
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

test("an idle turn cannot complete a Step without a Handoff", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "idle")
  const run = JSON.parse((await cli("queue", "dev", "app#4", "--workspace", workspace)).stdout)
  let result = run
  for (let i = 0; i < 20 && result.status === "running"; i++) {
    await wait(50)
    result = JSON.parse((await cli("show", run.id)).stdout)
  }
  assert.equal(result.status, "failed")
  assert.match(result.error, /without a Handoff/)
})
