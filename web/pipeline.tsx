import { useQuery } from "@tanstack/react-query"
import { pendingGate, type Run } from "@factory/shared"
import { outputQuery } from "./output.ts"
import { QuestionCard } from "./questions.tsx"
import { Gate } from "./gate.tsx"
import { ArchiveControls, AttemptHistory, RecoveryControls } from "./recovery.tsx"

export function Flowchart({ run }: { run: Run }) {
  const steps = run.steps ?? [{ ...run, name: run.step }]
  const generation = run.generation ?? run.attempts?.length ?? 0
  const details = useQuery(outputQuery(run.id, generation))
  const gate = pendingGate(run.batch)
  return <section>
    <div>{run.workspace} at <code>{run.startingSha.slice(0, 12)}</code></div>
    {run.stalled && <p role="alert">No Session activity for 15 minutes. The Step is still running.</p>}
    {run.status === "done" ? <ArchiveControls key={run.runId ?? run.id} run={run} /> : <RecoveryControls run={run} generation={generation} />}
    {details.error && <p role="alert">{details.error.message}</p>}
    <ol aria-label="Pipeline">
      {steps.map(step => <li key={step.name}>
        <h2>{step.name}: {step.status}</h2>
        <AttemptHistory attempts={step.attempts} />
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
        {step.batch?.posted.map(p => <p key={p.id}>{p.id}: <a href={p.url}>{p.url}</a></p>)}
        {step.name === run.step && gate && <Gate key={generation} id={run.id} generation={generation}
          batch={gate} name={"gate" in step ? step.gate : undefined} />}
      </li>)}
    </ol>
  </section>
}
