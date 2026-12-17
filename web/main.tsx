import React, { useEffect } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query"
import type { RequestRecord, Run } from "@factory/shared"
import "./style.css"

const client = new QueryClient()
const queryKey = ["tasks"]
const refresh = () => client.invalidateQueries({ queryKey })

async function request(path: string, method = "GET", body?: unknown) {
  const response = await fetch(path, { method, body: JSON.stringify(body) })
  if (response.status === 401) throw Error("Session expired. Run factory open again.")
  if (!response.ok) throw Error(await response.json())
  return response.json()
}

function Controls({ task }: { task: RequestRecord }) {
  const action = useMutation({
    mutationFn: (workspace?: string) => workspace === undefined
      ? request(`/paused/${task.id}`, "DELETE")
      : request(`/start/${task.id}`, "POST", { workspace }),
    onSettled: refresh,
  })
  return <form onSubmit={event => {
    event.preventDefault()
    action.mutate(String(new FormData(event.currentTarget).get("workspace")))
  }}>
    <label>Workspace path <input required name="workspace" defaultValue={task.workspace} /></label>
    <button disabled={action.isPending}>Start</button>
    <button type="button" disabled={action.isPending} onClick={() => action.mutate(undefined)}>Remove</button>
    {action.error && <p role="alert">{action.error.message}</p>}
  </form>
}

function Session({ run }: { run: Run }) {
  const details = useQuery<Run & { output: string }>({
    queryKey: ["run", run.id], queryFn: () => request(`/runs/${run.id}`),
  })
  return <section>
    <h2>{run.step}: {run.status}</h2>
    <div>{run.workspace}</div>
    <div>Session <code>{run.sessionId}</code> at <code>{run.startingSha.slice(0, 12)}</code></div>
    {details.error && <p role="alert">{details.error.message}</p>}
    <pre>{details.data?.output}</pre>
    {run.error && <p role="alert">{run.error}</p>}
    {run.handoff && <><h3>Handoff</h3><pre>{run.handoff}</pre></>}
  </section>
}

function Tasks() {
  const queue = useQuery<(RequestRecord | Run)[]>({ queryKey, queryFn: () => request("/tasks"), retry: false })
  useEffect(() => {
    const events = new EventSource("/events")
    events.onmessage = event => {
      if (event.data === "connected") void client.invalidateQueries()
      else if (event.data === "changed") void refresh()
      else void client.invalidateQueries({ queryKey: ["run", event.data] })
    }
    return () => events.close()
  }, [])
  return <>
    <header>Software Factory</header>
    <h1>Tasks</h1>
    {queue.error && <p role="alert">{queue.error.message}</p>}
    {queue.isPending && <p>Loading...</p>}
    {queue.data?.length === 0 && <p>No paused Tasks</p>}
    {queue.data?.map(task => <article key={task.id}>
      <div>
        <strong>{task.pipeline}</strong>
        {Object.entries(task.params).map(([name, value]) =>
          <div key={name}>{name}: <code>{value}</code></div>)}
      </div>
      {"status" in task ? <Session run={task} /> : <Controls task={task} />}
    </article>)}
  </>
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}><Tasks /></QueryClientProvider>
)
