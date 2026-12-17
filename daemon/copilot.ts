import { client, ndJsonStream, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"

export async function copilot(cwd: string, update: (event: SessionNotification) => void, signal: AbortSignal) {
  const child = spawn("copilot", ["--acp", "--stdio"], { cwd, stdio: ["pipe", "pipe", "inherit"], signal })
  const connection = client()
    .onNotification("session/update", ({ params }) => update(params))
    .onRequest("session/request_permission", ({ params }) => {
      const allow = params.options.find(option => option.kind === "allow_once")
      return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } }
        : { outcome: { outcome: "cancelled" } }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>))
  child.on("error", error => connection.close(error))
  child.stdin.on("error", error => connection.close(error))
  function close() {
    connection.close()
    child.kill()
  }
  try {
    const options = { cancellationSignal: AbortSignal.timeout(60000), stopWaitingOnCancel: true }
    await connection.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, options)
    const { sessionId } = await connection.agent.request("session/new", { cwd, mcpServers: [] }, options)
    return {
      sessionId, close,
      async prompt(text: string) {
        const result = await connection.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
        if (result.stopReason !== "end_turn") throw Error(`Copilot stopped: ${result.stopReason}`)
      },
    }
  } catch (error) {
    close()
    throw error
  }
}
