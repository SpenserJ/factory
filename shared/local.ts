import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { parseConfig } from "./index.ts"

const { FACTORY_HOME, XDG_CONFIG_HOME } = process.env
const configRoot = XDG_CONFIG_HOME && isAbsolute(XDG_CONFIG_HOME) ? XDG_CONFIG_HOME : join(homedir(), ".config")
const configPath = join(FACTORY_HOME ?? join(configRoot, "factory"), "config.json")
const dir = FACTORY_HOME ?? join(homedir(), ".factory")
mkdirSync(dir, { recursive: true, mode: 0o700 })
export const home = realpathSync(dir)
export const runDir = join(home, "runs")
// Binding the same loopback port serializes daemon startup for this state directory.
export const port = 20000 + createHash("sha256").update(home).digest().readUInt16BE() % 25000
export const host = `127.0.0.1:${port}`
export const origin = `http://${host}`
export const tokenPath = join(home, "token")
export const loadConfig = () => parseConfig(JSON.parse(readFileSync(configPath, "utf8")))
