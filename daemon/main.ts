import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { join } from "node:path"
import { input, paused, resolveRequest, type RequestRecord } from "@factory/shared"
import { home, host, loadConfig, origin, port, tokenPath } from "@factory/shared/local"

const file = join(home, "paused.json")
const token = randomBytes(32).toString("hex")
let records: RequestRecord[]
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

function save(next: typeof records) {
  replace(file, JSON.stringify(next))
  records = next
  for (const stream of listeners) stream.write("data: changed\n\n")
}

function stop() {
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
    if (cli && method === "POST" && url === "/paused") {
      req.setEncoding("utf8")
      let body = ""
      for await (const chunk of req) {
        body += chunk
        if (body.length > 65536) return send(413, "Request too large")
      }
      const { pipeline, args } = input.parse(JSON.parse(body))
      const request = resolveRequest(loadConfig(), pipeline, args)
      const existing = records.find(r => r.pipeline === pipeline &&
        JSON.stringify(r.key) === JSON.stringify(request.key))
      if (existing) return send(409, `Already paused: ${existing.id}`)
      const record = { id: randomUUID(), ...request }
      save([...records, record])
      return send(201, record)
    }
    if (method === "DELETE" && url?.startsWith("/paused/")) {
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
  records = existsSync(file) ? paused.parse(JSON.parse(readFileSync(file, "utf8"))) : []
  replace(tokenPath, token)
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  console.log(`Listening on ${origin}`)
})
