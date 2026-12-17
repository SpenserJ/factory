import React, { useEffect } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query"
import type { RequestRecord } from "@factory/shared"
import "./style.css"

const client = new QueryClient()
const queryKey = ["paused"]
const refresh = () => client.invalidateQueries({ queryKey })

async function request(path: string, method = "GET") {
  const response = await fetch(path, { method })
  if (response.status === 401) throw Error("Session expired. Run factory open again.")
  if (!response.ok) throw Error("Couldn't update the queue. Refresh and try again.")
  return response.json()
}

function Paused() {
  const queue = useQuery<RequestRecord[]>({ queryKey, queryFn: () => request("/paused"), retry: false })
  const remove = useMutation({
    mutationFn: (id: string) => request(`/paused/${id}`, "DELETE"),
    onSettled: refresh,
  })
  useEffect(() => {
    const events = new EventSource("/events")
    events.onmessage = refresh
    return () => events.close()
  }, [])
  const error = queue.error ?? remove.error
  return <>
    <header>Software Factory</header>
    <h1>Paused</h1>
    {error && <p role="alert">{error.message}</p>}
    {queue.isPending && <p>Loading...</p>}
    {queue.data?.length === 0 && <p>No paused Tasks</p>}
    {queue.data?.map(task => <article key={task.id}>
      <div>
        <strong>{task.pipeline}</strong>
        {Object.entries(task.params).map(([name, value]) =>
          <div key={name}>{name}: <code>{value}</code></div>)}
      </div>
      <button disabled={remove.isPending} onClick={() => remove.mutate(task.id)}>Remove</button>
    </article>)}
  </>
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}><Paused /></QueryClientProvider>
)
