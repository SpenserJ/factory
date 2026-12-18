import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { dev, fixture } from "../fixture.ts"
import { record } from "./record.ts"

for (const scenario of [
  { name: "blocker-cleared", initial: "OPEN", result: "blocked", final: ["CLOSED"], outcome: "resumed" },
  { name: "blocker-unknown", initial: "UNKNOWN", result: "unknown", final: [], outcome: "confirmed-clear" },
  { name: "jira-blocker", initial: "new", result: "blocked", final: ["done"], outcome: "handoff", jira: true },
]) {
  const issue = scenario.jira ? "APP-42" : "example/app#42"
  test(`${scenario.result} blocker status holds the Run without a Session until ${issue} is clear`, async t => {
    const { home, cli, configure, adopt } = fixture(t)
    const { workspace } = adopt()
    configure({ dev: { ...dev, items: [
      { kind: "wait", condition: "issue-unblocked", intervalSeconds: 1 }, ...dev.items,
    ] } })
    writeFileSync(join(home, scenario.jira ? "acli" : "gh"), '#!/bin/sh\ncat "$FACTORY_HOME/response"\n', { mode: 0o700 })
    function response(states: string[]) {
      if (scenario.jira) {
        const issuelinks = states.map(key => ({ type: { inward: "is blocked by" },
          inwardIssue: { key: "LIB-17", fields: { status: { statusCategory: { key } } } } }))
        return writeFileSync(join(home, "response"), JSON.stringify({ key: issue, fields: { issuelinks } }))
      }
      const blockedBy = { totalCount: states.length, pageInfo: { hasNextPage: false },
        nodes: states.map((state, i) => ({ state, id: String(i), number: i + 17, repository: { nameWithOwner: "example/lib" } })) }
      writeFileSync(join(home, "response"), "HTTP/2.0 200 OK\r\n\r\n" +
        JSON.stringify({ data: { repository: { issue: { blockedBy } } } }))
    }
    response([scenario.initial])
    const { id } = JSON.parse((await cli("queue", "dev", issue, "--workspace", workspace)).stdout)
    const show = async () => JSON.parse((await cli("show", id)).stdout)
    const { page, shot } = await record(t, scenario.name)
    await page.goto((await cli("open", "--print")).stdout.trim())
    const detail = scenario.result === "unknown" ? "Could not verify all blockers" :
      `Waiting on ${scenario.jira ? "LIB-17" : "example/lib#17"}`
    await page.getByText(`${issue}: ${scenario.result}. ${detail}.`).waitFor()
    const held = await show()
    assert.equal(held.status, "wait")
    assert.equal(held.sessionId, "")
    await shot(scenario.result)

    writeFileSync(join(workspace, "finish"), "")
    response(scenario.final)
    await page.getByText("implement: done").waitFor()
    await page.getByText(/No changes needed/).waitFor()
    assert.equal((await show()).status, "done")
    await shot(scenario.outcome)
  })
}
