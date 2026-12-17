import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query"
import { formatReply, type Answers, type Question, type RequestRecord, type Run } from "@factory/shared"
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
    {(action.error || task.error) && <p role="alert">{action.error?.message ?? task.error}</p>}
  </form>
}

function outputQuery(id: string) {
  return {
    queryKey: ["run", id],
    queryFn: async (): Promise<string> => (await request(`/runs/${id}`)).output,
    staleTime: Infinity,
  }
}

async function appendOutput({ id, offset, text }: { id: string, offset: number, text: string }) {
  const query = outputQuery(id)
  // A chunk can arrive while the initial or reconnect snapshot is in flight.
  await client.ensureQueryData(query)
  if (client.isFetching(query)) await client.fetchQuery({ ...query, staleTime: 0 })
  const output = client.getQueryData<string>(query.queryKey) ?? ""
  if (output.length === offset) client.setQueryData(query.queryKey, output + text)
  else if (output.length < offset) await client.invalidateQueries(query)
}

function QuestionCard({ run, question }: { run: string, question: Question }) {
  const [drafts, setDrafts] = useState<Record<string, { selected: string[], text: string }>>({})
  const fields: Question["items"] = question.items.length ? question.items : [{ id: "reply", prompt: "Reply" }]
  const answers: Answers = Object.fromEntries(fields.map(({ id, multiSelect }) => {
    const draft = drafts[id]
    const selected = draft?.selected ?? []
    const text = draft?.text?.trim() ?? ""
    if (!multiSelect) return [id, selected[0] ?? text]
    return [id, text ? [...selected, text] : selected]
  }))
  const [preview, setPreview] = useState(false)
  const send = useMutation({
    mutationFn: () => request(`/answer/${run}/${question.id}`, "POST", answers),
    onSettled: refresh,
  })
  const complete = Object.values(answers).every(answer => answer.length > 0)
  return <div className="question">
    <h3>{question.message}</h3>
    {preview ? <>
      <pre>{formatReply(question.items, answers)}</pre>
      <button disabled={send.isPending} onClick={() => send.mutate()}>Send reply</button>
      <button disabled={send.isPending} onClick={() => setPreview(false)}>Edit</button>
    </> : <>
      {fields.map(({ id, prompt, context, options = [], multiSelect, recommended }) => {
        const { selected = [], text = "" } = drafts[id] ?? {}
        const choose = (selected: string[], text: string) => setDrafts({ ...drafts, [id]: { selected, text } })
        const suggested = recommended ? [recommended.answer].flat() : []
        const isOption = (value: string) => options.some(option => option.id === value)
        return <fieldset key={id}>
          <legend>{prompt}</legend>
          {context && <p>{context}</p>}
          {recommended && <p>Recommended: {[recommended.answer].flat().join(", ")} {recommended.reason}
            <button onClick={() => choose(suggested.filter(isOption),
              suggested.filter(value => !isOption(value)).join("\n") || (multiSelect ? "" : text))}>Use recommendation</button></p>}
          {options.map(option => <label key={option.id}>
            <input type={multiSelect ? "checkbox" : "radio"} name={`${question.id}:${id}`}
              checked={selected.includes(option.id)} onChange={event => {
                if (!multiSelect) choose([option.id], text)
                else choose(event.target.checked ? [...selected, option.id] : selected.filter(value => value !== option.id), text)
              }} />
            {option.label} {option.description}
          </label>)}
          {!multiSelect && options.length > 0 && <label>
            <input type="radio" name={`${question.id}:${id}`} checked={!selected.length && !!drafts[id]}
              onChange={() => choose([], text)} />
            Custom answer
          </label>}
          <textarea aria-label={prompt} placeholder={options.length ? "Other answer" : "Your answer"}
            value={text} onChange={event => choose(multiSelect ? selected : [], event.target.value)} />
        </fieldset>
      })}
      <button disabled={!complete} onClick={() => setPreview(true)}>Preview reply</button>
    </>}
    {send.error && <p role="alert">{send.error.message}</p>}
  </div>
}

function Session({ run }: { run: Run }) {
  const details = useQuery(outputQuery(run.id))
  return <section>
    <h2>{run.step}: {run.status}</h2>
    <div>{run.workspace}</div>
    <div>Session <code>{run.sessionId}</code> at <code>{run.startingSha.slice(0, 12)}</code></div>
    {details.error && <p role="alert">{details.error.message}</p>}
    <pre>{details.data}</pre>
    {run.questions?.map(question => <QuestionCard key={question.id} run={run.id} question={question} />)}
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
      else void appendOutput(JSON.parse(event.data)).catch(refresh)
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
