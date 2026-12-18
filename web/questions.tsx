import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { formatReply, type Answers, type Question } from "@factory/shared";
import { refresh, request } from "./client.ts";

export function QuestionCard({ run, question }: { run: string; question: Question }) {
  const [drafts, setDrafts] = useState<Record<string, { selected: string[]; text: string }>>({});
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
  const [preview, setPreview] = useState(false);
  const send = useMutation({
    mutationFn: () => request(`/answer/${run}/${question.id}`, "POST", answers),
    onSettled: refresh,
  });
  const complete = Object.values(answers).every((answer) => answer.length > 0);
  return (
    <div className="question">
      <h3>{question.message}</h3>
      {preview ? (
        <>
          <pre>{formatReply(question.items, answers)}</pre>
          <button type="button" disabled={send.isPending} onClick={() => send.mutate()}>
            Send reply
          </button>
          <button type="button" disabled={send.isPending} onClick={() => setPreview(false)}>
            Edit
          </button>
        </>
      ) : (
        <>
          {fields.map(({ id, prompt, context, options = [], multiSelect, recommended }) => {
            const { selected = [], text = "" } = drafts[id] ?? {};
            const update = (changes: { selected?: string[]; text?: string }) =>
              setDrafts({ ...drafts, [id]: { selected, text, ...changes } });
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
                      name={`${question.id}:${id}`}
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
          <button type="button" disabled={!complete} onClick={() => setPreview(true)}>
            Preview reply
          </button>
        </>
      )}
      {send.error && <p role="alert">{send.error.message}</p>}
    </div>
  );
}
