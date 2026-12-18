/// <reference types="vite/client" />
import { useEffect } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import type { RequestRecord, Run } from "@factory/shared"
import { client, queryKey, refresh, request } from "./client.ts"
import { appendOutput } from "./output.ts"
import { Flowchart } from "./pipeline.tsx"
import { AttemptHistory } from "./recovery.tsx"

function Controls({ task }: { task: RequestRecord }) {
  const action = useMutation({
    mutationFn: (workspace?: string) => workspace === undefined
      ? request(`/paused/${task.id}`, "DELETE")
      : request(`/start/${task.id}`, "POST", { workspace: workspace.trim() || null }),
    onSettled: refresh,
  })
  return <form onSubmit={event => {
    event.preventDefault()
    action.mutate(String(new FormData(event.currentTarget).get("workspace")))
  }}>
    <label>Workspace path <input name="workspace" readOnly={task.number > 1} defaultValue={task.workspace} placeholder="Leave blank to create" /></label>
    <button disabled={action.isPending}>Start</button>
    <button type="button" disabled={action.isPending} onClick={() => action.mutate(undefined)}>Remove</button>
    {(action.error || task.error) && <p role="alert">{action.error?.message ?? task.error}</p>}
  </form>
}

export function Tasks() {
  const queue = useQuery<((RequestRecord | Run) & { history?: Run[] })[]>({ queryKey, queryFn: () => request("/tasks"), retry: false })
  useEffect(() => {
    const events = new EventSource("/events")
    events.onmessage = event => {
      if (event.data === "connected") void client.invalidateQueries()
      else if (event.data === "changed") void refresh()
      else void appendOutput(JSON.parse(event.data)).catch(refresh)
    }
    return () => events.close()
  }, [])
  return <>
    <header>Software Factory{import.meta.env.MODE === "production" ? "" : ` / ${import.meta.env.MODE}`}</header>
    <h1>Tasks</h1>
    {queue.error && <p role="alert">{queue.error.message}</p>}
    {queue.isPending && <p>Loading...</p>}
    {queue.data?.length === 0 && <p>No paused Tasks</p>}
    {queue.data?.map(task => <article key={task.id}>
      <div>
        <strong>{task.pipeline}</strong>
        <div>Run {task.number}: {"status" in task ? task.status : "paused"}</div>
        {"status" in task && task.status === task.hold?.kind && <div>{task.hold.label}</div>}
        {"status" in task && task.status === "wait" && task.poll && <div>
          {task.hold?.issue}: {task.poll.error ?? task.poll.result}. Next check: {new Date(task.poll.nextCheck).toLocaleString()}
        </div>}
        {Object.entries(task.params).map(([name, value]) =>
          <div key={name}>{name}: <code>{value}</code></div>)}
      </div>
      {"status" in task ? <Flowchart run={task} /> : <Controls task={task} />}
      {task.history?.map(run => <details key={run.number}>
        <summary>Run {run.number}: {run.status}</summary>
        <code>{run.startingSha}</code>
        {(run.steps ?? [{ ...run, name: run.step }]).map(step => <section key={step.name}>
          <h3>{step.name}: {step.status}</h3>
          <AttemptHistory attempts={step.attempts} />
          <code>{step.folder}/{step.name}</code>
          <pre>{step.handoff ?? step.error}</pre>
        </section>)}
      </details>)}
    </article>)}
  </>
}
