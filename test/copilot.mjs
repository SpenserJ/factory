#!/usr/bin/env node
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { setTimeout as wait } from "node:timers/promises"

assert.deepEqual(process.argv.slice(2), ["--acp", "--stdio"])
const sessionId = "assigned-by-copilot"
const send = body => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }))
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (method === "session/new") {
    assert.equal(params.cwd, process.cwd())
    assert.deepEqual(params.mcpServers, [])
    if (existsSync("reject")) send({ id, error: { code: -32603, message: "Session refused" } })
    else send({ id, result: { sessionId } })
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId)
    const message = params.prompt[0].text
    const contract = message.split("\n")[0].match(/\.factory\/[\w/-]+\.md/)[0]
    assert.match(message, /\/implement/)
    const instructions = readFileSync(contract, "utf8")
    const handoff = instructions.match(/\.factory\/[\w/-]+\/HANDOFF\.md/)[0]
    const chunk = text => send({ method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    } } })
    chunk("Working now")
    while (!existsSync("continue") && !existsSync("finish")) await wait(25)
    if (existsSync("continue")) chunk(", still running")
    while (!existsSync("finish")) await wait(25)
    const mode = readFileSync("finish", "utf8")
    const header = "---\nstatus: done\nproduced: []\n---\n"
    if (mode !== "idle")
      writeFileSync(handoff, mode === "truncated" ? header :
        header + "## Produced\nNothing\n## Decisions and why\nNo changes needed\n## Open items\nNone\n")
    send({ id, result: { stopReason: "end_turn" } })
  }
}
