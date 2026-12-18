import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { paused, runSchema, type Decision, type RequestRecord, type Run } from "@factory/shared"
import { home } from "@factory/shared/local"
import { failed, prepare, runDir } from "./run.ts"

const file = join(home, "paused.json")

export function replace(path: string, body: string) {
  const tmp = `${path}.${randomUUID()}`
  writeFileSync(tmp, body, { mode: 0o600, flag: "wx" })
  renameSync(tmp, path)
}

export function createTasks(notify: (data?: string) => void, signal: AbortSignal,
  activate: (id: string, session: Awaited<ReturnType<typeof prepare>>, saveRun: (run: Run) => void) => void) {
  let records: RequestRecord[]
  const runs = new Map<string, Run>()
  const starting = new Set<RequestRecord>()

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

  async function kickoff(record: RequestRecord | Run, path: string | null | undefined = record.workspace, decision?: Decision) {
    starting.add(record)
    try {
      const owned = record.workspaceOwnership === "factory" && path === record.workspace
      const session = await prepare(record, owned ? undefined : path ?? undefined, signal,
        (step, attempt, offset, text) => notify(JSON.stringify({ id: record.id, step, attempt, offset, text })), saveRun,
        workspace => {
          record.workspace = workspace
          record.workspaceOwnership = "factory"
          save(records.includes(record) ? records : [...records, record])
        }, decision)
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
      activate(record.id, session, saveRun)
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

  function queue({ pipeline, params, key, workspace }: Omit<RequestRecord, "id">, pause: boolean) {
    const existing = [...starting, ...records, ...runs.values()].find(r => r.pipeline === pipeline &&
      JSON.stringify(r.key) === JSON.stringify(key))
    if (existing && starting.has(existing)) return "Run in progress"
    if (existing && "status" in existing)
      return existing.status === "running" || existing.status === "waiting" ? "Run in progress" : `Task already ran: ${existing.id}`
    if (existing) return `Already paused: ${existing.id}`
    const record = { id: randomUUID(), pipeline, params, key, workspace }
    if (!pause) return kickoff(record)
    save([...records, record])
    return record
  }

  function remove(id: string) {
    if ([...starting].some(r => r.id === id)) return "starting"
    const next = records.filter(r => r.id !== id)
    if (next.length !== records.length) {
      save(next)
      return "removed"
    }
  }

  function restore() {
    mkdirSync(runDir, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(runDir)) {
      if (!name.endsWith(".json")) continue
      const run = runSchema.parse(JSON.parse(readFileSync(join(runDir, name), "utf8")))
      if (run.status === "running" || (run.status === "waiting" && run.batch?.phase !== "preview"))
        saveRun(failed(run, "Daemon restarted during Step"))
      else runs.set(run.id, run)
    }
    records = existsSync(file) ? paused.parse(JSON.parse(readFileSync(file, "utf8"))).filter(r => !runs.has(r.id)) : []
  }

  return {
    restore, queue, remove, kickoff,
    paused: () => records,
    list: () => [...runs.values(), ...records],
    run: (id: string) => runs.get(id),
    request: (id: string) => records.find(r => r.id === id),
    isStarting: (record: RequestRecord) => starting.has(record),
  }
}
