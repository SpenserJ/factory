import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query"
import { formatReply, type Answers, type Question, type RequestRecord, type Run, type RunStep } from "@factory/shared"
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
      : request(`/start/${task.id}`, "POST", { workspace: workspace.trim() || undefined }),
    onSettled: refresh,
  })
  return <form onSubmit={event => {
    event.preventDefault()
    action.mutate(String(new FormData(event.currentTarget).get("workspace")))
  }}>
    <label>Workspace path <input name="workspace" defaultValue={task.workspace} required={!!task.workspace}
      placeholder={task.workspace ?? "Leave blank to create"} /></label>
    <button disabled={action.isPending}>Start</button>
    <button type="button" disabled={action.isPending} onClick={() => action.mutate(undefined)}>Remove</button>
    {(action.error || task.error) && <p role="alert">{action.error?.message ?? task.error}</p>}
  </form>
}

function outputQuery(id: string, attempt: number) {
  return {
    queryKey: ["run", id, attempt],
    queryFn: async (): Promise<Record<string, string>> => {
      const run = await request(`/runs/${id}`)
      return run.steps ? Object.fromEntries(run.steps.map((s: RunStep & { output: string }) => [s.name, s.output]))
        : { [run.step]: run.output }
    },
    staleTime: Infinity,
  }
}

async function appendOutput({ id, step, attempt, offset, text }: {
  id: string, step: string, attempt: number, offset: number, text: string
}) {
  const query = outputQuery(id, attempt)
  // A chunk can arrive while the initial or reconnect snapshot is in flight.
  await client.ensureQueryData(query)
  if (client.isFetching(query)) await client.fetchQuery({ ...query, staleTime: 0 })
  const outputs = client.getQueryData<Record<string, string>>(query.queryKey)
  const output = outputs?.[step] ?? ""
  if (output.length === offset) client.setQueryData(query.queryKey, { ...outputs, [step]: output + text })
  else if (output.length < offset) await client.invalidateQueries(query)
}

function QuestionCard({ run, question }: { run: string, question: Question }) {
  const [drafts, setDrafts] = useState<Record<string, { selected: string[], text: string }>>({})
  const fields: Question["items"] = question.items.length ? question.items : [{ id: "reply", prompt: "Reply" }]
  const answers: Answers = Object.fromEntries(fields.map(({ id, multiSelect }) => {
    const draft = drafts[id]
    const selected = draft?.selected ?? []
    const text = draft?.text?.trim() ?? ""
    const values = text ? [...selected, text] : selected
    return [id, multiSelect ? values : values.join("\n")]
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
        const update = (changes: { selected?: string[], text?: string }) =>
          setDrafts({ ...drafts, [id]: { selected, text, ...changes } })
        const suggested = recommended ? [recommended.answer].flat() : []
        const isOption = (value: string) => options.some(option => option.id === value)
        return <fieldset key={id}>
          <legend>{prompt}</legend>
          {context && <p>{context}</p>}
          {recommended && <p>Recommended: {[recommended.answer].flat().join(", ")} {recommended.reason}
            <button onClick={() => update({
              selected: suggested.filter(isOption),
              text: suggested.filter(value => !isOption(value)).join("\n") || text,
            })}>Use recommendation</button></p>}
          {options.map(option => <label key={option.id}>
            <input type={multiSelect ? "checkbox" : "radio"} name={`${question.id}:${id}`}
              checked={selected.includes(option.id)} onChange={event => {
                if (!multiSelect) update({ selected: [option.id] })
                else update({ selected: event.target.checked ? [...selected, option.id] : selected.filter(value => value !== option.id) })
              }} />
            {option.label} {option.description}
          </label>)}
          {!multiSelect && selected.length > 0 &&
            <button onClick={() => update({ selected: [] })}>Clear selection</button>}
          <textarea aria-label={prompt} placeholder={options.length ? "Add context or write your own answer" : "Your answer"}
            value={text} onChange={event => update({ text: event.target.value })} />
        </fieldset>
      })}
      <button disabled={!complete} onClick={() => setPreview(true)}>Preview reply</button>
    </>}
    {send.error && <p role="alert">{send.error.message}</p>}
  </div>
}

function Flowchart({ run }: { run: Run }) {
  const steps = run.steps ?? [{ ...run, name: run.step }]
  const generation = run.generation ?? run.attempts?.length ?? 0
  const details = useQuery(outputQuery(run.id, generation))
  const action = useMutation({
    mutationFn: (command: string) => request(`/${command}/${run.id}/${generation}`, "POST"),
    onSettled: refresh,
  })
  const command = run.status === "blocked" ? "clear" : run.status === "failed" ? "retry" : "stop-step"
  return <section>
    <div>{run.workspace} at <code>{run.startingSha.slice(0, 12)}</code></div>
    {run.stalled && <p role="alert">No Session activity for 15 minutes. The Step is still running.</p>}
    {run.status !== "done" && <button disabled={action.isPending} onClick={() => action.mutate(command)}>
      {command === "clear" ? "Clear" : command === "retry" ? "Retry" : "Stop Step"}
    </button>}
    {action.error && <p role="alert">{action.error.message}</p>}
    {details.error && <p role="alert">{details.error.message}</p>}
    <ol aria-label="Pipeline">
      {steps.map(step => <li key={step.name}>
        <h2>{step.name}: {step.status}</h2>
        {step.attempts?.map((attempt, index) => <details key={attempt.log}>
          <summary>Attempt {index + 1}: {attempt.status}</summary>
          <div>Session {attempt.sessionId}, log: <code>{attempt.log}</code></div>
          <pre>{attempt.handoff ?? attempt.error}</pre>
        </details>)}
        {step.sessionId && <div>Session <code>{step.sessionId}</code></div>}
        {"originalPrompt" in step && <details>
          <summary>Inputs</summary>
          Model: <code>{step.model ?? "Copilot default"}</code>
          <h3>Prompt</h3><pre>{step.prompt}</pre>
          {step.contract && <><h3>Brief</h3><pre>{run.inputs?.brief}</pre></>}
          <h3>Contract</h3><pre>{step.contract ?? run.contract}</pre>
        </details>}
        {details.data?.[step.name] && <pre>{details.data[step.name]}</pre>}
        {step.name === run.step && run.questions?.map(question =>
          <QuestionCard key={question.id} run={run.id} question={question} />)}
        {step.error && <p role="alert">{step.error}</p>}
        {step.handoff && <><h3>Handoff</h3><pre>{step.handoff}</pre></>}
      </li>)}
    </ol>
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
      {"status" in task ? <Flowchart run={task} /> : <Controls task={task} />}
    </article>)}
  </>
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}><Tasks /></QueryClientProvider>
)
