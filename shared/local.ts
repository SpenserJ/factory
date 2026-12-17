import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseConfig } from "./index.ts"

const dir = process.env.FACTORY_HOME ?? join(homedir(), ".factory")
mkdirSync(dir, { recursive: true, mode: 0o700 })
export const home = realpathSync(dir)
// Binding the same loopback port serializes daemon startup for this state directory.
export const port = 20000 + createHash("sha256").update(home).digest().readUInt16BE() % 25000
export const host = `127.0.0.1:${port}`
export const origin = `http://${host}`
export const tokenPath = join(home, "token")
export const loadConfig = () => parseConfig(JSON.parse(readFileSync(join(home, "config.json"), "utf8")))
