import { useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { handoffSummary, parseHandoff, reviewPair, type Run, type RunStep } from "@factory/shared";
import { outputQuery, type Output } from "./output.ts";
import { AttemptHistory } from "./recovery.tsx";
import { Exchange } from "./questions.tsx";

function StepStatus({ step }: { step: RunStep }) {
  return (
    <div>
      <span>
        {step.status}: {step.name}
      </span>
      {step.status === "failed" && (
        <div role="alert" aria-label={step.name}>
          {step.error || handoffSummary(step.handoff, "openItems") || "Error details unavailable"}
        </div>
      )}
    </div>
  );
}

export function StepProgress({ run }: { run: Run }) {
  const steps = run.steps ?? [];
  const reviewers = reviewPair(run);
  const current = steps.find((step) => step.name === run.step && step.status === "failed");
  if (!steps.length && !run.error) return null;
  return (
    <section className="progress" aria-label="Step progress">
      {!!steps.length && (
        <strong>
          {steps.filter((step) => step.status === "done").length} of {steps.length} Steps completed
        </strong>
      )}
      {steps.map((step) => {
        if (reviewers?.includes(step)) {
          if (step !== reviewers[0] || reviewers.every((s) => s.status === "pending")) return null;
          return (
            <div className="reviews" key={step.name}>
              <strong>Parallel reviews</strong>
              {reviewers.map((reviewer) => (
                <StepStatus key={reviewer.name} step={reviewer} />
              ))}
            </div>
          );
        }
        return ["running", "waiting", "blocked", "failed"].includes(step.status) ? (
          <StepStatus key={step.name} step={step} />
        ) : null;
      })}
      {run.error && run.error !== current?.error && <div role="alert">Run: {run.error}</div>}
    </section>
  );
}

type Toggle = { "aria-expanded": boolean; onClick: () => void };

function SessionOutput({ data, toggle, tools }: { data: Output; toggle: Toggle; tools: (id: string) => Toggle }) {
  const text = data.sessionOutput ?? data.output;
  const patches = Array.from(text.matchAll(/^```(?:diff|patch)[ \t]*\r?\n([\s\S]*?)^```/gm));
  return (
    <>
      {data.sessionEvents?.length || text ? (
        <>
          <button type="button" {...toggle}>
            Session output
          </button>
          {toggle["aria-expanded"] && (
            <section aria-label="Session output">
              {data.sessionEvents?.length ? <Exchange events={data.sessionEvents} tools={tools} /> : <pre>{text}</pre>}
            </section>
          )}
        </>
      ) : (
        <p>Session output unavailable</p>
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

function evidenceLink(url: string | undefined, label: ReactNode) {
  if (!url) return label;
  if (!/^https?:\/\//i.test(url))
    return (
      <>
        {label} (<code>{url}</code>)
      </>
    );
  return (
    <a href={url} target="_blank" rel="noreferrer">
      {label || url}
    </a>
  );
}

function Evidence({ text }: { text: string }) {
  return (
    <div className="evidence">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => evidenceLink(href, children),
          img: ({ src, alt }) => evidenceLink(typeof src === "string" ? src : undefined, alt),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}

export function useExpansion(): (key: string) => Toggle {
  const [open, setOpen] = useState(new Set<string>());
  return (key: string) => ({
    "aria-expanded": open.has(key),
    onClick: () =>
      setOpen((previous) => {
        const next = new Set(previous);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
  });
}

export function Flowchart({
  run,
  expansion,
  anchor = run.id,
}: {
  run: Run;
  expansion: ReturnType<typeof useExpansion>;
  anchor?: string;
}) {
  const steps = run.steps ?? [{ ...run, name: run.step }];
  const pair = reviewPair(run);
  const generation = run.generation ?? run.attempts?.length ?? 0;
  const scope = [run.id, run.runId, run.number];
  const path = expansion(JSON.stringify([...scope, "path"]));
  const earlier = expansion(JSON.stringify([...scope, "earlier"]));
  const current = steps.findIndex((step) => step.name === run.step);
  const decisions =
    earlier["aria-expanded"] && current > 0
      ? steps.slice(0, current).flatMap((step) => {
          const text = step.handoff && parseHandoff(step.handoff).decisionMarkdown;
          return text?.trim() ? [{ step, text }] : [];
        })
      : [];
  function attemptKey(step: (typeof steps)[number]) {
    // Run generation also advances on ordinary progress. A retry gets a new log even when resuming a Session.
    return JSON.stringify([...scope, step.name, step.log || step.sessionId || generation, step.attempts?.length]);
  }
  const details = useQuery({
    ...outputQuery(run.id, generation, run.runId),
    placeholderData: keepPreviousData,
    enabled: path["aria-expanded"] && steps.some((step) => expansion(attemptKey(step))["aria-expanded"]),
  });
  function row(step: (typeof steps)[number]) {
    const key = attemptKey(step);
    const toggle = expansion(key);
    const full = expansion(`${key}:handoff`);
    const handoff = toggle["aria-expanded"] && step.handoff && parseHandoff(step.handoff);
    const data = details.data?.[step.name];
    return (
      <section key={key} id={`${anchor}-${step.name}`} aria-label={step.name}>
        <h2>
          <button type="button" {...toggle}>
            {step.name}: {step.status}
          </button>
        </h2>
        {toggle["aria-expanded"] && (
          <>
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
            {step.sessionId &&
            data &&
            data.sessionId === step.sessionId &&
            data.runId === run.runId &&
            (details.isPlaceholderData
              ? step.log && data.log === step.log && data.generation !== undefined && data.generation < generation
              : data.generation === run.generation) ? (
              <SessionOutput
                data={data}
                toggle={expansion(`${key}:output`)}
                tools={(id) => expansion(`${key}:tool:${id}`)}
              />
            ) : (
              !details.isPending && <p>Session output unavailable</p>
            )}
            {handoff && (
              <>
                {!full["aria-expanded"] && handoff.decisionMarkdown.trim() && (
                  <>
                    <h3>Decisions and why</h3>
                    <Evidence text={handoff.decisionMarkdown} />
                  </>
                )}
                <button type="button" {...full}>
                  Full Handoff
                </button>
                {full["aria-expanded"] && (
                  <>
                    <Evidence text={handoff.body} />
                    <details>
                      <summary>Source text</summary>
                      <pre>{step.handoff}</pre>
                    </details>
                  </>
                )}
              </>
            )}
            {step.batch?.posted.map((p) => (
              <p key={p.id}>
                {p.id}: <a href={p.url}>{p.url}</a>
              </p>
            ))}
          </>
        )}
      </section>
    );
  }
  return (
    <section>
      <button type="button" {...path}>
        Full path
      </button>
      <button type="button" {...earlier}>
        Earlier decisions
      </button>
      {earlier["aria-expanded"] && (
        <section aria-label="Earlier decisions">
          {!decisions.length && <p>No recorded decisions</p>}
          {decisions.map(({ step, text }) => {
            const toggle = expansion(attemptKey(step));
            return (
              <div key={step.name}>
                <a
                  href={`#${anchor}-${step.name}`}
                  onClick={() => {
                    if (!path["aria-expanded"]) path.onClick();
                    if (!toggle["aria-expanded"]) toggle.onClick();
                  }}
                >
                  {step.name}
                </a>
                <Evidence text={text} />
              </div>
            );
          })}
        </section>
      )}
      {path["aria-expanded"] && (
        <>
          <div>
            {run.workspace} at <code>{run.startingSha.slice(0, 12)}</code>
          </div>
          {details.error && <p role="alert">{details.error.message}</p>}
          <ol aria-label="Pipeline">
            {steps.map((step) => {
              if (step === pair?.[1]) return null;
              return (
                <li key={step.name}>
                  {pair && step === pair[0] ? (
                    <>
                      <strong>Parallel reviews</strong>
                      {pair.map(row)}
                    </>
                  ) : (
                    row(step)
                  )}
                </li>
              );
            })}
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
        </>
      )}
    </section>
  );
}
