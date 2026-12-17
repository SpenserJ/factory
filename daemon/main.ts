import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { join } from "node:path"
import { input, paused, resolveRequest, runSchema, start, type RequestRecord, type Run } from "@factory/shared"
import { home, host, loadConfig, origin, port, tokenPath } from "@factory/shared/local"
import { failed, prepare, runDir, show } from "./run.ts"

const file = join(home, "paused.json")
const token = randomBytes(32).toString("hex")
let records: RequestRecord[]
const runs = new Map<string, Run>()
const active = new Map<string, { answer(id: string, body: unknown): boolean, stop(): Promise<Run> }>()
const shutdown = new AbortController()
const starting = new Set<RequestRecord>()
const tickets = new Set<string>()
const session = randomBytes(32).toString("hex")
const cookie = `factory_${port}=${session}`
const listeners = new Set<ServerResponse>()
const web = new URL("../web/dist/", import.meta.url)

function replace(path: string, body: string) {
  const tmp = `${path}.${randomUUID()}`
  writeFileSync(tmp, body, { mode: 0o600, flag: "wx" })
  renameSync(tmp, path)
}

function notify(data = "changed") {
  for (const stream of listeners) stream.write(`data: ${data}\n\n`)
}

function save(next: typeof records) {
  replace(file, JSON.stringify(next))
  records = next
  notify()
}

function saveRun(run: Run) {
  replace(join(runDir, `${run.id}.json`), JSON.stringify(run))
  runs.set(run.id, run)
  notify()
}

async function kickoff(record: RequestRecord | Run, path: string | null | undefined = record.workspace) {
  starting.add(record)
  try {
    const owned = record.workspaceOwnership === "factory" && path === record.workspace
    const session = await prepare(record, owned ? undefined : path ?? undefined, shutdown.signal,
      (step, attempt, offset, text) => notify(JSON.stringify({ id: record.id, step, attempt, offset, text })), saveRun,
      workspace => {
        record.workspace = workspace
        record.workspaceOwnership = "factory"
        save(records.includes(record) ? records : [...records, record])
      })
    try {
      saveRun(session.run)
    } catch (error) {
      session.close()
      throw error
    }
    // A durable Run supersedes its paused request even if the daemon exits between writes.
    if (records.includes(record)) {
      records = records.filter(r => r.id !== record.id)
      try { replace(file, JSON.stringify(records)) } catch (error) { console.error(error) }
    }
    const finished = session.execute().then(run => {
      if (!shutdown.signal.aborted) saveRun(run)
      return run
    }).finally(() => active.delete(record.id))
    void finished.catch(console.error)
    active.set(record.id, { answer: session.answer, stop: async () => {
      await session.stop()
      return finished
    } })
    return session.run
  } catch (error) {
    if (records.includes(record)) {
      const message = error instanceof Error ? error.message : String(error)
      save(records.map(r => r === record ? { ...record, error: message } : r))
    }
    throw error
  } finally {
    starting.delete(record)
  }
}

function stop() {
  for (const session of active.values()) void session.stop().catch(console.error)
  shutdown.abort()
  unlinkSync(tokenPath)
  server.close()
  server.closeAllConnections()
}

const server = createServer(async (req, res) => {
  function send(status: number, value: unknown) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
    res.end(JSON.stringify(value))
  }
  const { headers, method, url } = req
  if (headers.host !== host || (headers.origin !== undefined && headers.origin !== origin))
    return send(403, "Forbidden")
  if (method === "GET" && url?.startsWith("/login/")) {
    if (!tickets.delete(url.slice(7))) return send(401, "Invalid or expired link")
    res.writeHead(303, {
      Location: "/", "Set-Cookie": `${cookie}; HttpOnly; SameSite=Strict; Path=/`,
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    })
    return res.end()
  }
  const cli = headers.authorization === `Bearer ${token}`
  if (!cli && !headers.cookie?.split(/;\s*/).includes(cookie)) return send(401, "Unauthorized")
  try {
    if (cli && method === "POST" && url === "/open") {
      const ticket = randomBytes(32).toString("hex")
      tickets.add(ticket)
      setTimeout(() => tickets.delete(ticket), 60000).unref()
      return send(200, `${origin}/login/${ticket}`)
    }
    if (cli && method === "POST" && url === "/stop") {
      res.once("finish", stop)
      return send(200, "Stopped")
    }
    if (method === "GET" && url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" })
      listeners.add(res)
      res.on("close", () => listeners.delete(res))
      res.write("data: connected\n\n")
      return
    }
    if (method === "GET" && (url === "/" || /^\/assets\/[\w-]+\.(js|css)$/.test(url!))) {
      const asset = new URL(url === "/" ? "index.html" : url!.slice(1), web)
      if (!existsSync(asset)) return send(404, "Build the interface with pnpm build")
      const mime = url === "/" ? "text/html" : url!.endsWith(".css") ? "text/css" : "text/javascript"
      res.writeHead(200, { "Content-Type": mime, "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'" })
      return res.end(readFileSync(asset))
    }
    if (method === "GET" && url === "/paused") return send(200, records)
    if (method === "GET" && url === "/tasks") return send(200, [...runs.values(), ...records])
    if (method === "GET" && url?.startsWith("/runs/")) {
      const run = runs.get(url.slice(6))
      if (run) return send(200, show(run))
    }
    const recovery = url?.match(/^\/(stop-step|retry|clear)\/([^/]+)(?:\/(\d+))?$/)
    if (method === "POST" && recovery) {
      const [, command, id, expected] = recovery
      const run = runs.get(id!)
      if (!run) return send(404, "Run not found")
      if (expected !== undefined && Number(expected) !== (run.generation ?? run.attempts?.length ?? 0))
        return send(409, "Step attempt changed. Refresh and try again.")
      if (command === "stop-step") {
        const session = active.get(run.id)
        if (!session) return send(409, "Step is not running")
        return send(200, await session.stop())
      }
      const clear = command === "clear"
      if (run.status !== (clear ? "blocked" : "failed"))
        return send(409, clear ? "Clear requires a blocked Step" : "Retry requires a failed Step")
      if (starting.has(run)) return send(409, "Run in progress")
      return send(201, await kickoff(run))
    }
    if (method === "POST" && url && (url.startsWith("/answer/") || url.startsWith("/start/") ||
        (cli && (url === "/paused" || url === "/queue")))) {
      req.setEncoding("utf8")
      let body = ""
      for await (const chunk of req) {
        body += chunk
        if (body.length > 65536) return send(413, "Request too large")
      }
      if (url.startsWith("/answer/")) {
        const [, , run, question] = url.split("/")
        if (!run || !question || !active.get(run)?.answer(question, JSON.parse(body)))
          return send(409, "Question no longer pending")
        return send(200, "Answered")
      }
      if (url.startsWith("/start/")) {
        const record = records.find(r => url === `/start/${r.id}`)
        if (!record) return send(404, "Paused request not found")
        if (starting.has(record)) return send(409, "Run in progress")
        return send(201, await kickoff(record, start.parse(JSON.parse(body)).workspace))
      }
      const { pipeline, args, workspace } = input.parse(JSON.parse(body))
      const { params, key } = resolveRequest(loadConfig(), pipeline, args)
      const existing = [...starting, ...records, ...runs.values()].find(r => r.pipeline === pipeline &&
        JSON.stringify(r.key) === JSON.stringify(key))
      if (existing && starting.has(existing)) return send(409, "Run in progress")
      if (existing && "status" in existing)
        return send(409, existing.status === "running" || existing.status === "waiting" ? "Run in progress" : `Task already ran: ${existing.id}`)
      if (existing) return send(409, `Already paused: ${existing.id}`)
      const record = { id: randomUUID(), pipeline, params, key, workspace }
      if (url === "/queue") return send(201, await kickoff(record))
      save([...records, record])
      return send(201, record)
    }
    if (method === "DELETE" && url?.startsWith("/paused/")) {
      if ([...starting].some(r => url === `/paused/${r.id}`)) return send(409, "Run in progress")
      const next = records.filter(r => url !== `/paused/${r.id}`)
      if (next.length !== records.length) {
        save(next)
        return send(200, "Removed")
      }
    }
    send(404, "Not found")
  } catch (error) {
    send(400, error instanceof Error ? error.message : "Invalid request")
  }
})

server.listen(port, "127.0.0.1", () => {
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(runDir)) {
    if (!name.endsWith(".json")) continue
    const run = runSchema.parse(JSON.parse(readFileSync(join(runDir, name), "utf8")))
    if (run.status === "running" || run.status === "waiting")
      saveRun(failed(run, "Daemon restarted during Step"))
    else runs.set(run.id, run)
  }
  records = existsSync(file) ? paused.parse(JSON.parse(readFileSync(file, "utf8"))).filter(r => !runs.has(r.id)) : []
  replace(tokenPath, token)
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  console.log(`Listening on ${origin}`)
})
