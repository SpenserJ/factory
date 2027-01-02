import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  defined,
  formatReply,
  type Answers,
  type Question,
  type RequestRecord,
  type Run,
  type SessionEvent,
} from "@factory/shared";
import { refresh, request } from "./client.ts";
import { currentOutput, outputQuery } from "./output.ts";
import { Markdown } from "./markdown.tsx";
import { identity } from "./sources.tsx";

type Toggle = { "aria-expanded": boolean; onClick: () => void };
type Source = RequestRecord & Pick<Run, "runId" | "generation" | "steps">;

type Draft = {
  fields: Record<string, { selected: string[]; text: string }>;
  mode: "edit" | "preview" | "sending";
  error?: string;
};
type Replies = Record<string, Draft | "sent">;
const RepliesContext = createContext<{
  replies: Replies;
  setReplies: React.Dispatch<React.SetStateAction<Replies>>;
} | null>(null);

function replyKey(runId: string, questionId: string) {
  return JSON.stringify([runId, questionId]);
}

export function QuestionDrafts({ tasks, children }: { tasks: (Run | RequestRecord)[]; children: React.ReactNode }) {
  const [replies, setReplies] = useState<Replies>({});
  useEffect(() => {
    const pending = new Set<string>();
    for (const task of tasks) {
      if ("runId" in task) for (const q of task.questions ?? []) pending.add(replyKey(task.runId, q.id));
    }
    setReplies((old) => {
      const closed = Object.keys(old).filter((key) => !pending.has(key));
      if (!closed.length) return old;
      const next = { ...old };
      for (const key of closed) delete next[key];
      return next;
    });
  }, [tasks]);
  return <RepliesContext.Provider value={{ replies, setReplies }}>{children}</RepliesContext.Provider>;
}

export function Exchange({ events, tools }: { events: SessionEvent[]; tools?: (id: string) => Toggle }) {
  const groups: SessionEvent[][] = [];
  for (const event of events) {
    const last = groups.at(-1);
    if ((event.kind === "tool" || event.kind === "assistant") && last?.[0]?.kind === event.kind) last.push(event);
    else groups.push([event]);
  }
  return (
    <div className="exchange">
      {groups.map((group) => {
        const { id, kind, text, plainFrom } = defined(group[0]);
        if (plainFrom !== undefined) return null;
        if (kind === "tool")
          return (
            <Disclosure key={id} label="Tool activity" toggle={tools?.(id)}>
              {group.map((tool) => (
                <p key={tool.id}>{tool.text}</p>
              ))}
            </Disclosure>
          );
        if (kind === "assistant") {
          const message = group.map((chunk) => chunk.text).join("");
          return tools ? <Markdown key={id}>{message}</Markdown> : <span key={id}>{message}</span>;
        }
        return (
          <div key={id}>
            <strong>{kind === "human" ? "Your reply" : "Question"}</strong>
            <p>{text}</p>
          </div>
        );
      })}
    </div>
  );
}

function Disclosure({ label, children, toggle }: { label: string; children: React.ReactNode; toggle?: Toggle }) {
  const [open, setOpen] = useState(false);
  const control = toggle ?? { "aria-expanded": open, onClick: () => setOpen(!open) };
  return (
    <>
      <button type="button" {...control}>
        {label}
      </button>
      {control["aria-expanded"] && children}
    </>
  );
}

function RawOutput({ id, context }: { id: string; context: NonNullable<Question["context"]> }) {
  const result = useQuery({
    queryKey: ["session-output", id, context.runId, context.generation, context.step, context.position],
    queryFn: outputQuery(id, context.generation, context.runId).queryFn,
  });
  if (result.isPending) return <p>Loading...</p>;
  if (result.error) return <p role="alert">{result.error.message}</p>;
  const output = currentOutput(result.data[context.step], context, context.sessionId);
  const text = output?.sessionOutput ?? output?.output;
  if (!text) return <p>Raw output unavailable</p>;
  return (
    <section aria-label="Raw Session output">
      <pre>{text}</pre>
    </section>
  );
}

function SessionContext({ run, question, jump }: { run: Source; question: Question; jump: () => void }) {
  const context = question.context;
  if (
    !context?.sessionId ||
    context.runId !== run.runId ||
    context.generation !== run.generation ||
    !run.steps?.some((step) => step.name === context.step && step.sessionId === context.sessionId)
  )
    return <p>Recent context unavailable</p>;
  const { events = [], position } = context;
  const ask = events[position];
  const before = events
    .slice(0, position)
    .filter((event, index) => event.kind !== "assistant" || ask?.plainFrom === undefined || index < ask.plainFrom);
  const reply = before.findLastIndex((event) => event.kind === "human");
  if (ask?.kind !== "ask" || ask.id !== question.id || context.uncertainReply || (context.resumed && reply < 0))
    return (
      <>
        <p>Recent context unavailable</p>
        <Disclosure label="Raw Session output">
          <RawOutput id={run.id} context={context} />
        </Disclosure>
      </>
    );
  return (
    <>
      <button type="button" onClick={jump}>
        Jump to reply
      </button>
      {reply > 0 && (
        <Disclosure label="Earlier Session history">
          <Exchange events={before.slice(0, reply)} />
        </Disclosure>
      )}
      <Exchange events={before.slice(Math.max(0, reply))} />
    </>
  );
}

export function QuestionCard({ run, question }: { run: Source; question: Question }) {
  const card = useRef<HTMLDivElement>(null);
  const page = useContext(RepliesContext);
  if (!page) throw Error("QuestionCard requires QuestionDrafts");
  const { replies, setReplies } = page;
  const key = replyKey(run.runId, question.id);
  const reply = replies[key];
  const { fields: drafts, mode, error }: Draft = !reply || reply === "sent" ? { fields: {}, mode: "edit" } : reply;
  const save = (mode: Draft["mode"], fields = drafts) => setReplies((old) => ({ ...old, [key]: { fields, mode } }));
  const fields: Question["items"] = question.items.length ? question.items : [{ id: "reply", prompt: "Reply" }];
  const answers: Answers = Object.fromEntries(
    fields.map(({ id, multiSelect }) => {
      const draft = drafts[id];
      const selected = draft?.selected ?? [];
      const text = draft?.text?.trim() ?? "";
      const values = text ? [...selected, text] : selected;
      return [id, multiSelect ? values : values.join("\n")];
    }),
  );
  const send = useMutation({
    networkMode: "always",
    mutationFn: () => request(`/answer/${run.id}/${run.runId}/${question.id}`, "POST", answers),
    onSettled: (_, error) => {
      setReplies((old) => {
        const current = old[key];
        if (!current || current === "sent") return old;
        return { ...old, [key]: error ? { ...current, mode: "preview", error: error.message } : "sent" };
      });
      return refresh();
    },
  });
  if (reply === "sent") return <p role="status">Reply sent</p>;
  const complete = Object.values(answers).every((answer) => answer.length > 0);
  return (
    <div className="question" ref={card}>
      <h3>{question.message}</h3>
      <details>
        <summary>Conversation</summary>
        <SessionContext
          run={run}
          question={question}
          jump={() =>
            card.current?.querySelector<HTMLElement>("fieldset input, fieldset textarea, pre[tabindex]")?.focus()
          }
        />
      </details>
      {mode !== "edit" ? (
        <>
          <p>
            Task: {identity(run)} · Run {run.number}: {run.runId} · Step: {question.step ?? "unavailable"} · Question:{" "}
            {question.id}
          </p>
          <pre tabIndex={-1}>{formatReply(question.items, answers)}</pre>
          <button
            className="primary"
            type="button"
            disabled={mode === "sending"}
            onClick={() => {
              save("sending");
              send.mutate();
            }}
          >
            Send reply
          </button>
          <button type="button" disabled={mode === "sending"} onClick={() => save("edit")}>
            Edit
          </button>
        </>
      ) : (
        <>
          {fields.map(({ id, prompt, context, options = [], multiSelect, recommended }) => {
            const { selected = [], text = "" } = drafts[id] ?? {};
            const update = (changes: { selected?: string[]; text?: string }) =>
              save("edit", { ...drafts, [id]: { selected, text, ...changes } });
            const suggested = recommended ? [recommended.answer].flat() : [];
            const isOption = (value: string) => options.some((option) => option.id === value);
            return (
              <fieldset key={id}>
                <legend>{prompt}</legend>
                {context && <p>{context}</p>}
                {recommended && (
                  <p>
                    Recommended: {[recommended.answer].flat().join(", ")} {recommended.reason}
                    <button
                      type="button"
                      onClick={() =>
                        update({
                          selected: suggested.filter(isOption),
                          text: suggested.filter((value) => !isOption(value)).join("\n") || text,
                        })
                      }
                    >
                      Use recommendation
                    </button>
                  </p>
                )}
                {options.map((option) => (
                  <label key={option.id}>
                    <input
                      type={multiSelect ? "checkbox" : "radio"}
                      name={`${key}:${id}`}
                      checked={selected.includes(option.id)}
                      onChange={(event) => {
                        if (!multiSelect) update({ selected: [option.id] });
                        else
                          update({
                            selected: event.target.checked
                              ? [...selected, option.id]
                              : selected.filter((value) => value !== option.id),
                          });
                      }}
                    />
                    {option.label} {option.description}
                  </label>
                ))}
                {!multiSelect && selected.length > 0 && (
                  <button type="button" onClick={() => update({ selected: [] })}>
                    Clear selection
                  </button>
                )}
                <textarea
                  aria-label={prompt}
                  placeholder={options.length ? "Add context or write your own answer" : "Your answer"}
                  value={text}
                  onChange={(event) => update({ text: event.target.value })}
                />
              </fieldset>
            );
          })}
          <button className="primary" type="button" disabled={!complete} onClick={() => save("preview")}>
            Preview reply
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
