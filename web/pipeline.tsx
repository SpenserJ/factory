import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Exchange } from "./questions.tsx";
import { useRef, useState, type ReactNode } from "react";
import { Markdown, Patch } from "./markdown.tsx";
import { handoffSummary, parseHandoff, reviewPair, type Run, type RunStep } from "@factory/shared";
import { outputQuery, type Output } from "./output.ts";
import { AttemptHistory } from "./recovery.tsx";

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

function Diffs({ data, patches }: { data: Output; patches: RegExpMatchArray[] }) {
  return (
    <>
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
        <Patch key={i} text={match[1]!} />
      ))}
    </>
  );
}

function attemptKey(run: Run, step: RunStep) {
  // Generation advances during normal progress, but a retry gets a new log.
  return JSON.stringify([
    run.id,
    run.runId,
    run.number,
    step.name,
    step.log || step.sessionId || run.generation,
    step.attempts?.length,
  ]);
}

export function Flowchart({
  run,
  expansion,
  stepName,
  kind,
  merge,
  overview,
  controls,
  children,
}: {
  run: Run;
  expansion: ReturnType<typeof useExpansion>;
  stepName: string;
  kind?: string;
  merge: boolean;
  overview: ReactNode;
  controls: ReactNode;
  children: ReactNode;
}) {
  const steps = run.steps ?? [{ ...run, name: run.step }];
  const generation = run.generation ?? run.attempts?.length ?? 0;
  const details = useQuery(outputQuery(run.id, generation, run.runId));
  const [selection, select] = useState<string>();
  const [tab, setTab] = useState<string>();
  const pane = useRef<HTMLElement>(null);
  const pair = run.steps && reviewPair(run);
  const holds = [...(run.pastHolds ?? []), ...(run.hold ? [run.hold] : []), ...(run.remainingHolds ?? [])];
  const currentHold = run.hold && (merge || run.status === run.hold.kind) && !run.hold.active ? run.hold : undefined;
  const active = currentHold
    ? `${merge ? "merge" : "hold"}:${holds.indexOf(currentHold)}`
    : `${kind === "Gate" ? "gate" : "step"}:${stepName}`;
  const selected = selection ?? active;
  const node = (id: string, name: string, status: string) => (
    <button
      type="button"
      key={id}
      aria-pressed={selected === id}
      data-status={status}
      onClick={() => {
        select(id);
        setTab(undefined);
        if (pane.current) pane.current.scrollTop = 0;
      }}
    >
      {name}: <small>{status}</small>
    </button>
  );
  function barriers(after: number) {
    return holds.map((hold, i) => {
      if (hold.after !== after) return null;
      const past = run.pastHolds?.includes(hold);
      return (
        <li key={`hold:${i}`}>
          {node(
            `hold:${i}`,
            `${hold.kind === "wait" ? "Wait" : "Gate"}: ${hold.label}`,
            past || (hold === currentHold && merge) ? "done" : hold === currentHold ? "active" : "pending",
          )}
          {hold.mergeGate && (
            <ol>
              <li>
                {node(
                  `merge:${i}`,
                  `Gate: ${hold.mergeGate}`,
                  past ? "done" : hold === currentHold && merge ? "active" : "pending",
                )}
              </li>
            </ol>
          )}
        </li>
      );
    });
  }
  const step = steps.find((s) => `step:${s.name}` === selected || `gate:${s.name}` === selected);
  const hold = holds.find((_, i) => `hold:${i}` === selected || `merge:${i}` === selected);
  const snapshot = step && details.data?.[step.name];
  const data =
    snapshot &&
    snapshot.runId === run.runId &&
    snapshot.generation === run.generation &&
    snapshot.sessionId === step?.sessionId
      ? snapshot
      : undefined;
  const text = data?.sessionOutput ?? data?.output ?? "";
  const patches = Array.from(text.matchAll(/^```(?:diff|patch)[ \t]*\r?\n([\s\S]*?)^```/gm));
  const tabs = [
    selected === active && (kind === "Question" || kind === "Gate") && kind,
    step?.handoff && "Handoff",
    step?.prompt && "Input",
    (text || data?.sessionEvents?.length) && "Session output",
    (data?.diffs?.length || patches.length) && "Diff",
  ].filter((t): t is string => !!t);
  const shown = tab && tabs.includes(tab) ? tab : tabs[0];
  return (
    <div className="inspector">
      <div className="rail">
        {overview}
        <code>{run.startingSha?.slice(0, 12)}</code>
        <ol aria-label="Pipeline">
          {barriers(0)}
          {steps.map((s, i) => {
            const branches = pair?.includes(s) ? pair : [s];
            if (branches[0] !== s) return null;
            const gate = s.gate ?? (active === `gate:${s.name}` ? "Posting" : undefined);
            return (
              <li key={s.name}>
                <div className="branches">
                  {branches.map((branch) => node(`step:${branch.name}`, branch.name, branch.status))}
                </div>
                <ol>
                  {gate && (
                    <li>
                      {node(
                        `gate:${s.name}`,
                        `Gate: ${gate}`,
                        active === `gate:${s.name}` ? "active" : s.status === "done" ? "done" : "pending",
                      )}
                    </li>
                  )}
                  {barriers(i + branches.length)}
                </ol>
              </li>
            );
          })}
        </ol>
        {controls}
      </div>
      <section className="pane" ref={pane}>
        <h2>{step?.name ?? hold?.label ?? stepName}</h2>
        {hold && (
          <p>
            {selected.startsWith("merge:") ? hold.mergeGate : hold.kind}: {hold.pr ?? hold.issue} {hold.bypassReason}
          </p>
        )}
        {details.error && <p role="alert">{details.error.message}</p>}
        <nav aria-label="Step details">
          {tabs.map((name) => (
            <button key={name} type="button" aria-pressed={shown === name} onClick={() => setTab(name)}>
              {name}
            </button>
          ))}
        </nav>
        <div hidden={selected !== active || shown !== kind}>{children}</div>
        {step && (
          <div key={step.name}>
            {step.error && <p role="alert">{step.error}</p>}
            {shown === "Handoff" && step.handoff && (
              <>
                <Markdown>{parseHandoff(step.handoff).body}</Markdown>
                <details>
                  <summary>Raw Handoff</summary>
                  <pre>{step.handoff}</pre>
                </details>
              </>
            )}
            {shown === "Session output" &&
              (data?.sessionEvents?.length ? (
                <Exchange
                  events={data.sessionEvents}
                  tools={(id) => expansion(`${attemptKey(run, step)}:tool:${id}`)}
                />
              ) : (
                <Markdown>{text}</Markdown>
              ))}
            {shown === "Diff" && data && <Diffs data={data} patches={patches} />}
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
            {shown === "Input" && (
              <div>
                Model: <code>{step.model ?? "Copilot default"}</code>
                <h3>Step prompt</h3>
                {step.originalPrompt && <pre>{step.originalPrompt}</pre>}
                <h3>Session input</h3>
                <pre>{step.prompt}</pre>
                {run.inputs?.brief && (
                  <>
                    <h3>Brief</h3>
                    <pre>{run.inputs?.brief}</pre>
                  </>
                )}
                <h3>Contract</h3>
                <pre>{step.contract ?? run.contract}</pre>
              </div>
            )}
            {step.batch?.posted.map((p) => (
              <p key={p.id}>
                {p.id}: <a href={p.url}>{p.url}</a>
              </p>
            ))}
          </div>
        )}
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
    </div>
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
        <Diffs data={data} patches={patches} />
      </details>
    </>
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

export function InlinePath({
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
  const details = useQuery({
    ...outputQuery(run.id, generation, run.runId),
    placeholderData: keepPreviousData,
    enabled: path["aria-expanded"] && steps.some((step) => expansion(attemptKey(run, step))["aria-expanded"]),
  });
  function row(step: (typeof steps)[number]) {
    const key = attemptKey(run, step);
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
                    <Markdown>{handoff.decisionMarkdown}</Markdown>
                  </>
                )}
                <button type="button" {...full}>
                  Full Handoff
                </button>
                {full["aria-expanded"] && (
                  <>
                    <Markdown>{handoff.body}</Markdown>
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
    <section className="inline-path">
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
            const toggle = expansion(attemptKey(run, step));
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
                <Markdown>{text}</Markdown>
              </div>
            );
          })}
        </section>
      )}
      {path["aria-expanded"] && (
        <>
          <div>
            {run.workspace} <code>{run.startingSha?.slice(0, 12)}</code>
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
