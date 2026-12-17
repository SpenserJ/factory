#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"
import { createInterface } from "node:readline/promises"
import { resolveRequest } from "@factory/shared"
import { loadConfig, origin, tokenPath } from "@factory/shared/local"

async function api(method: string, path: string, body?: unknown) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const token = readFileSync(tokenPath, "utf8")
      const response = await fetch(origin + path, {
        method, body: JSON.stringify(body), redirect: "error",
        headers: { Authorization: `Bearer ${token}` },
      })
      const result = await response.json()
      if (!response.ok) throw Error(String(result))
      return result
    } catch (error: any) {
      if (error.code !== "ENOENT" && error.cause?.code !== "ECONNREFUSED") throw error
      if (path === "/stop") return
      if (!attempt) {
        const daemon = fileURLToPath(new URL("../daemon/main.ts", import.meta.url))
        spawn(process.execPath, [daemon], { detached: true, stdio: "ignore" }).unref()
      }
      await wait(50)
    }
  }
  throw Error("Daemon unavailable. Run factory serve for details.")
}

async function main([command, ...args]: string[]) {
  if (command === "serve") {
    await import("../daemon/main.ts")
    return
  }
  if (command === "open") {
    const url = String(await api("POST", "/open"))
    if (args.includes("--print")) console.log(url)
    else execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url])
    return
  }
  if (command === "stop") return api("POST", "/stop")
  if (command && ["stop-step", "retry", "clear"].includes(command) && args.length === 1)
    return api("POST", `/${command}/${encodeURIComponent(args[0]!)}`)
  if (command === "list") return api("GET", "/tasks")
  if (command === "show" && args.length === 1) return api("GET", `/runs/${encodeURIComponent(args[0]!)}`)
  if (command === "remove" && args.length === 1) return api("DELETE", `/paused/${encodeURIComponent(args[0]!)}`)
  const index = args.indexOf("--workspace")
  let workspace
  if (index >= 0) {
    const path = args.splice(index, 2)[1]
    if (!path?.trim() || path.startsWith("--")) throw Error("Missing Workspace path")
    workspace = resolve(path)
  }
  if (command === "start" && args.length === 1)
    return api("POST", `/start/${encodeURIComponent(args[0]!)}`, { workspace })
  if (command !== "queue")
    throw Error("Usage: factory queue [--paused] <pipeline> [params...] [--workspace <path>]")
  const paused = args.includes("--paused")
  if (paused) args.splice(args.indexOf("--paused"), 1)
  const pipeline = args.shift()
  if (!pipeline) throw Error("Missing Pipeline name")
  const config = loadConfig()
  if (process.stdin.isTTY && Object.hasOwn(config.pipelines, pipeline)) {
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      for (const [i, [name, param]] of Object.entries(config.pipelines[pipeline]!.params).entries())
        if (param.required && !args[i]?.trim()) args[i] = await rl.question(`${name}: `)
    } finally {
      rl.close()
    }
  }
  resolveRequest(config, pipeline, args)
  return api("POST", paused ? "/paused" : "/queue", { pipeline, args, workspace })
}

main(process.argv.slice(2)).then(result => {
  if (result !== undefined) console.log(JSON.stringify(result))
}).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
