import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { dev, fixture } from "../fixture.ts"
import { record } from "./record.ts"

for (const scenario of [
  { name: "blocker-cleared", initial: "OPEN", result: "blocked", final: ["CLOSED"], outcome: "resumed" },
  { name: "blocker-unknown", initial: "UNKNOWN", result: "unknown", final: [], outcome: "confirmed-clear" },
]) {
  test(`${scenario.result} blocker status holds the Run without a Session until GitHub confirms clearance`, async t => {
    const { home, cli, configure, adopt } = fixture(t)
    const { workspace } = adopt()
    configure({ dev: { ...dev, items: [
      { kind: "wait", condition: "issue-unblocked", intervalSeconds: 1 }, ...dev.items,
    ] } })
    writeFileSync(join(home, "gh"), '#!/bin/sh\ncat "$FACTORY_HOME/response"\n', { mode: 0o700 })
    function response(states: string[]) {
      const blockedBy = { totalCount: states.length, pageInfo: { hasNextPage: false },
        nodes: states.map((state, i) => ({ state, id: String(i) })) }
      writeFileSync(join(home, "response"), "HTTP/2.0 200 OK\r\n\r\n" +
        JSON.stringify({ data: { repository: { issue: { blockedBy } } } }))
    }
    response([scenario.initial])
    const { id } = JSON.parse((await cli("queue", "dev", "app#42", "--workspace", workspace)).stdout)
    const show = async () => JSON.parse((await cli("show", id)).stdout)
    const { page, shot } = await record(t, scenario.name)
    await page.goto((await cli("open", "--print")).stdout.trim())
    await page.getByText(`example/app#42: ${scenario.result}.`).waitFor()
    const held = await show()
    assert.equal(held.status, "wait")
    assert.equal(held.sessionId, "")
    await shot(scenario.result)

    writeFileSync(join(workspace, "finish"), "")
    response(scenario.final)
    await page.getByText("implement: done").waitFor()
    assert.equal((await show()).status, "done")
    await shot(scenario.outcome)
  })
}
