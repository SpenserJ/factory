import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import { join } from "node:path"
import test from "node:test"
import { fixture } from "./fixture.ts"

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
