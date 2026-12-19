import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  placement,
  reviewReply,
  splitApproval,
  type Batch,
  type Decision,
  type Finding,
  type Selections,
} from "@factory/shared";
import { refresh, request } from "./client.ts";

export function FindingsGate({
  id,
  generation,
  findings,
  draftReview,
  selections,
}: {
  id: string;
  generation: number;
  findings: Finding[];
  draftReview?: boolean;
  selections?: Selections;
}) {
  const [choices, setChoices] = useState(() =>
    findings.map((f) => {
      const earlier = selections?.find((s) => s.id === f.id);
      return {
        id: f.id,
        keep: (earlier && earlier.action !== "ask" ? earlier.action : f.recommendation.action) === "keep",
        note: "",
      };
    }),
  );
  const items: Selections = choices.map(({ id, keep, note }) =>
    note.trim() ? { id, action: "ask", note } : { id, action: keep ? "keep" : "drop" },
  );
  const reply = reviewReply(items);
  const count = choices.filter((c) => c.keep).length;
  const action = useMutation({
    mutationFn: () => request(`/findings/${id}`, "POST", { generation, items }),
    onSettled: refresh,
  });
  return (
    <div className="question">
      <h3>Review Findings</h3>
      {findings.map((f, i) => {
        const choice = choices[i]!;
        const edit = (change: Partial<typeof choice>) =>
          setChoices((old) => old.map((c, j) => (j === i ? { ...c, ...change } : c)));
        return (
          <fieldset key={f.id} disabled={action.isPending}>
            <legend>
              {f.id}: {f.severity} · {f.title}
            </legend>
            <code>{placement(f.location)}</code> · {f.category}
            {f.priorUrl && (
              <p>
                <a href={f.priorUrl}>Previous comment</a>
              </p>
            )}
            <pre>{f.body}</pre>
            <p>
              Recommendation: {f.recommendation.action}. {f.recommendation.reason}
            </p>
            <pre>{f.draftComment}</pre>
            {["Keep", "Drop"].map((label) => (
              <label key={label}>
                <input
                  type="radio"
                  name={`${id}-${f.id}`}
                  disabled={!!choice.note.trim()}
                  checked={!choice.note.trim() && choice.keep === (label === "Keep")}
                  onChange={() => edit({ keep: label === "Keep" })}
                />
                {label}
              </label>
            ))}
            <label>
              Ask or refine
              <textarea value={choice.note} onChange={(e) => edit({ note: e.target.value })} />
            </label>
          </fieldset>
        );
      })}
      {reply && (
        <>
          <h4>Preview reply</h4>
          <pre>{reply}</pre>
        </>
      )}
      <button type="button" disabled={action.isPending} onClick={() => action.mutate()}>
        {reply
          ? "Ask or refine"
          : draftReview
            ? `Draft review (${count} kept)`
            : count
              ? `Draft ${count} kept`
              : "Continue without posting"}
      </button>
      {action.error && <p role="alert">{action.error.message}</p>}
    </div>
  );
}

const verdicts = { APPROVE: "Approve", REQUEST_CHANGES: "Request changes", COMMENT: "Comment" };

export function Gate({
  id,
  generation,
  batch,
  name,
  onError,
}: {
  id: string;
  generation: number;
  batch: Batch;
  name?: string;
  onError?: (error: Error) => void;
}) {
  const reconcile = batch.phase === "reconcile";
  const items = batch.items.filter(
    (item) => !reconcile || (item.include && !batch.posted.some((p) => p.id === item.id)),
  );
  const [choices, setChoices] = useState(() =>
    items.map(({ id, include, note, review }) => ({
      id,
      include,
      event: review?.event,
      note: note ?? "",
      result: "",
      url: "",
    })),
  );
  const action = useMutation({
    mutationFn: (action: Decision["action"]) =>
      request(`/gate/${id}`, "POST", {
        generation,
        action,
        items: choices.map(({ id, include, note, result, url, event }) =>
          reconcile
            ? { id, include: result === "missing", url: result === "posted" ? url : undefined }
            : { id, include, note, event },
        ),
      }),
    onError,
    onSettled: refresh,
  });
  const count = choices.filter((c) => (reconcile ? c.result === "missing" : c.include)).length;
  const split = reconcile ? undefined : splitApproval(batch, choices);
  return (
    <div className="question">
      <h3>
        {name ?? "Posting Gate"}:{" "}
        {reconcile
          ? "Confirm uncertain posts"
          : batch.phase === "revise"
            ? "Material changes require renewed approval"
            : "Review Draft"}
      </h3>
      {split && <p>File in this order. Send back changes for revision, or deselect all to skip.</p>}
      {!reconcile && (
        <p>
          {count} of {items.length} selected.{" "}
          {split !== "send-back" && (count ? "Only selected posts will be published." : "Continue without posting.")}
        </p>
      )}
      {items.map((item, i) => {
        const choice = choices[i]!;
        const edit = (change: Partial<typeof choice>) =>
          setChoices((old) => old.map((c, j) => (j === i ? { ...c, ...change } : c)));
        return (
          <fieldset key={item.id} disabled={action.isPending}>
            <legend>
              {item.id}: {item.target.kind} at {item.target.locator}
            </legend>
            {item.blockedBy && (
              <>
                <h4>{item.title}</h4>
                <p>Blocked by: {item.blockedBy.join(", ") || "None"}</p>
                {"labels" in item.target && <p>Labels: {item.target.labels.join(", ")}</p>}
              </>
            )}
            {item.location && <code>{placement(item.location)}</code>}
            {item.review && (
              <>
                <p>
                  Reviewed commit: <code>{item.commit}</code>
                </p>
                <p>
                  {reconcile ? "Submitted verdict" : "Recommended verdict"}: {verdicts[item.review.event]}
                </p>
                {!reconcile && (
                  <label>
                    Review action{" "}
                    <select
                      value={choice.event}
                      onChange={(e) => edit({ event: e.target.value as keyof typeof verdicts })}
                    >
                      {Object.entries(verdicts).map(([event, label]) => (
                        <option key={event} value={event}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <h4>Review body</h4>
              </>
            )}
            <pre>{item.content}</pre>
            {item.review?.comments.map((comment, index) => (
              <div key={index}>
                <code>{placement({ ...comment, startLine: comment.start_line })}</code>
                <pre>{comment.body}</pre>
              </div>
            ))}
            <p>Why: {item.why}</p>
            {reconcile ? (
              <>
                {item.note && <p>Approved edits: {item.note}</p>}
                <label>
                  Result{" "}
                  <select value={choice.result} onChange={(e) => edit({ result: e.target.value })}>
                    <option value="">Check destination first</option>
                    <option value="posted">Already posted</option>
                    <option value="missing">Missing</option>
                  </select>
                </label>
                {choice.result === "posted" && (
                  <label>
                    Posted URL <input type="url" value={choice.url} onChange={(e) => edit({ url: e.target.value })} />
                  </label>
                )}
              </>
            ) : (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={choice.include}
                    onChange={(e) => edit({ include: e.target.checked })}
                  />
                  Include
                </label>
                <label>
                  Notes or edits
                  <textarea value={choice.note} onChange={(e) => edit({ note: e.target.value })} />
                </label>
              </>
            )}
          </fieldset>
        );
      })}
      {reconcile ? (
        <button
          type="button"
          disabled={action.isPending || choices.some((c) => !c.result || (c.result === "posted" && !c.url))}
          onClick={() => action.mutate("reconcile")}
        >
          {count ? `Retry ${count} missing` : "Record completion"}
        </button>
      ) : (
        <>
          <button
            type="button"
            disabled={action.isPending || split === "send-back"}
            onClick={() => action.mutate("approve")}
          >
            {count && choices[0]?.event
              ? `Submit review: ${verdicts[choices[0].event]}`
              : count
                ? `${!split && choices.some((c) => c.include && c.note.trim()) ? "Approve with edits" : "Approve"} (${count})`
                : "Skip posting"}
          </button>
          {batch.phase === "preview" && (
            <button type="button" disabled={action.isPending} onClick={() => action.mutate("send-back")}>
              Send back
            </button>
          )}
        </>
      )}
      {action.error && <p role="alert">{action.error.message}</p>}
    </div>
  );
}
