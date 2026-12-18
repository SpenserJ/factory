import { useQuery } from "@tanstack/react-query";
import type { Run } from "@factory/shared";
import { outputQuery, type Output } from "./output.ts";
import { AttemptHistory } from "./recovery.tsx";

function SessionOutput({ data, expanded }: { data?: Output; expanded: boolean }) {
  if (!data) return null;
  const patches = Array.from(data.output.matchAll(/^```(?:diff|patch)[ \t]*\r?\n([\s\S]*?)^```/gm));
  return (
    <>
      {data.output && (
        <details open={expanded}>
          <summary>Session output</summary>
          <pre>{data.output}</pre>
        </details>
      )}
      <details>
        <summary>Diff ({data.diffs.length + patches.length})</summary>
        {!data.diffs.length && !patches.length && <p>No recorded diffs</p>}
        {data.diffs.map(({ path, before, after }, i) => (
          <div key={i}>
            <code>{path}</code>
            <pre>
              <del>{before}</del>
              {"\n"}
              <ins>{after}</ins>
            </pre>
          </div>
        ))}
        {patches.map((match, i) => (
          <pre key={i}>{match[1]}</pre>
        ))}
      </details>
    </>
  );
}

export function Flowchart({ run, expanded, anchor = run.id }: { run: Run; expanded: boolean; anchor?: string }) {
  const steps = run.steps ?? [{ ...run, name: run.step }];
  const generation = run.generation ?? run.attempts?.length ?? 0;
  const details = useQuery(outputQuery(run.id, generation));
  return (
    <section>
      <div>
        {run.workspace} at <code>{run.startingSha.slice(0, 12)}</code>
      </div>
      {details.error && <p role="alert">{details.error.message}</p>}
      <ol aria-label="Pipeline">
        {steps.map((step) => (
          <li key={step.name} id={`${anchor}-${step.name}`}>
            <h2>
              {step.name}: {step.status}
            </h2>
            <AttemptHistory attempts={step.attempts} />
            {"recovery" in step && step.recovery && (
              <p>
                Requested recovery mode: {step.recovery.mode}. {step.recovery.note}
              </p>
            )}
            {step.sessionId && (
              <div>
                Session <code>{step.sessionId}</code>
              </div>
            )}
            {"originalPrompt" in step && (
              <details>
                <summary>Inputs</summary>
                Model: <code>{step.model ?? "Copilot default"}</code>
                <h3>Prompt</h3>
                <pre>{step.prompt}</pre>
                {step.contract && (
                  <>
                    <h3>Brief</h3>
                    <pre>{run.inputs?.brief}</pre>
                  </>
                )}
                <h3>Contract</h3>
                <pre>{step.contract ?? run.contract}</pre>
              </details>
            )}
            <SessionOutput data={details.data?.[step.name]} expanded={expanded && step.name === run.step} />
            {step.handoff && (
              <>
                <h3>Handoff</h3>
                <pre>{step.handoff}</pre>
              </>
            )}
            {step.batch?.posted.map((p) => (
              <p key={p.id}>
                {p.id}: <a href={p.url}>{p.url}</a>
              </p>
            ))}
          </li>
        ))}
      </ol>
      {run.pastHolds?.map(
        (hold, i) =>
          hold.bypassReason && (
            <p key={i}>
              Bypassed {hold.label}: {hold.bypassReason}
            </p>
          ),
      )}
      {run.retired?.map((step) => (
        <details key={step.log}>
          <summary>Historical: {step.name}</summary>
          <AttemptHistory attempts={step.attempts} />
          <code>
            {step.sessionId} {step.log}
          </code>
          <pre>{step.handoff ?? step.error}</pre>
          {step.batch?.posted.map((receipt) => (
            <p key={receipt.id}>{receipt.url}</p>
          ))}
        </details>
      ))}
    </section>
  );
}
