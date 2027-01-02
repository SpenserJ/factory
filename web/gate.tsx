import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  defined,
  placement,
  reviewReply,
  splitApproval,
  type Batch,
  type Decision,
  type Finding,
  type Selections,
} from "@factory/shared";
import { refresh, request } from "./client.ts";
import { Markdown, Patch } from "./markdown.tsx";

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
        const choice = defined(choices[i]);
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
            <Markdown>{f.body}</Markdown>
            <p>
              Recommendation: {f.recommendation.action}. {f.recommendation.reason}
            </p>
            <Markdown>{f.draftComment}</Markdown>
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
      <p>Selection only, not a post: {items.map((item) => `${item.id} ${item.action}`).join(", ")}</p>
      {reply && (
        <>
          <h4>Preview reply</h4>
          <pre>{reply}</pre>
        </>
      )}
      <button className="primary" type="button" disabled={action.isPending} onClick={() => action.mutate()}>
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

function DraftText({ text }: { text: string }) {
  const [raw, setRaw] = useState(false);
  return (
    <>
      <Markdown>{text}</Markdown>
      <details onToggle={(event) => setRaw(event.currentTarget.open)}>
        <summary>Exact Markdown</summary>
        {raw && <pre>{text}</pre>}
      </details>
    </>
  );
}

export function Gate({
  id,
  runId,
  generation,
  batch,
  name,
  onError,
}: {
  id: string;
  runId?: string;
  generation: number;
  batch: Batch;
  name?: string;
  onError?: (error: Error) => void;
}) {
  const reconcile = batch.phase === "reconcile";
  const publication = batch.publication;
  const items = batch.items.filter(
    (item) => !reconcile || (item.include && !batch.posted.some((p) => p.id === item.id)),
  );
  const [choices, setChoices] = useState(() =>
    items.map(({ id, include, note, review, content }) => ({
      id,
      include,
      content: batch.replies ? content : undefined,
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
        items: choices.map(({ id, include, note, result, url, event, content }) =>
          reconcile
            ? { id, include: result === "missing", url: result === "posted" ? url : undefined }
            : { id, include, note, event, content: include ? content : undefined },
        ),
      }),
    onError,
    onSettled: refresh,
  });
  const count = choices.filter((c) => (reconcile ? c.result === "missing" : c.include)).length;
  const split = reconcile ? undefined : splitApproval(batch, choices);
  const notes = choices.some((c) => c.note.trim());
  const review = items.find((item) => item.review);
  const verdict = choices.find((choice) => choice.id === review?.id && choice.include)?.event;
  const hunks = useQuery<(string | null)[]>({
    queryKey: ["review-hunks", id, runId, generation, review?.commit],
    queryFn: () => request(`/review-hunks/${id}/${runId}/${generation}`),
    enabled: !!runId && !!review?.review?.comments.length,
    retry: false,
  });
  return (
    <div className="question">
      <h3>
        {name ?? "Posting Gate"}:{" "}
        {reconcile
          ? "Confirm uncertain posts"
          : batch.phase === "revise"
            ? "Material changes require renewed approval"
            : review && verdict
              ? `${verdicts[verdict]} review on ${review.target.locator}`
              : batch.replies
                ? "Review GitHub replies"
                : "Review Draft"}
      </h3>
      {hunks.error && <p role="alert">{hunks.error.message}</p>}
      {publication && (
        <>
          <p>
            Reviewed commit: <code>{publication.revision}</code>
          </p>
          <p>
            {publication.remote === publication.revision ? (
              "No push."
            ) : (
              <>
                Push from <code>{publication.remote ?? "new branch"}</code> to the reviewed commit.
              </>
            )}{" "}
            {publication.live
              ? `Reuse ${publication.live.url} and edit only changed fields.`
              : "Create the Produced PR."}
          </p>
          <p>
            {publication.mode === "first-time"
              ? "First time: after confirmation, approval also allows later reviewed pushes and title, description or attachment link edits on this exact PR in this Run. New uploads still require approval."
              : "Every time: approve only this publication. Future changes require fresh approval."}{" "}
            Skipping grants no permission. Comments, reviews and merges need separate decisions.
          </p>
        </>
      )}
      {split && <p>File in this order. Send back changes for revision, or deselect all to skip.</p>}
      {!reconcile && (
        <p>
          {count} of {items.length} selected.{" "}
          {split !== "send-back" && (count ? "Only selected posts will be published." : "Continue without posting.")}
        </p>
      )}
      {items.map((item, i) => {
        const choice = defined(choices[i]);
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
            {publication?.live && (
              <>
                <h4>Live title and description</h4>
                <DraftText text={`${publication.live.title}\n\n${publication.live.body}`} />
              </>
            )}
            {item.attachments?.map((attachment, index) => {
              const src = `/attachment/${id}/${runId}/${generation}/${batch.items.indexOf(item)}/${index}`;
              return (
                <figure key={attachment.path} className="attachment">
                  <figcaption>
                    {!choice.include ? "Excluded" : attachment.url ? "Uploaded" : "Upload on approval"}:{" "}
                    {attachment.path}
                  </figcaption>
                  {attachment.type.startsWith("video/") ? (
                    <video controls muted preload="none" aria-label={attachment.path} src={src} />
                  ) : attachment.type.startsWith("image/") ? (
                    <img src={src} alt={attachment.path} />
                  ) : (
                    <a href={src} download={attachment.path.split("/").at(-1)}>
                      Download {attachment.path}
                    </a>
                  )}
                </figure>
              );
            })}
            {publication && <h4>Proposed PR</h4>}
            {batch.replies && !reconcile && (
              <label>
                Reply Markdown for {item.id}
                <textarea value={choice.content} onChange={(e) => edit({ content: e.target.value })} />
              </label>
            )}
            <DraftText text={choice.content ?? item.content} />
            {item.review?.comments.map((comment, index) => (
              <div key={index}>
                <code>{placement({ ...comment, startLine: comment.start_line })}</code>
                {hunks.data?.[index] && !hunks.error ? (
                  <Patch text={hunks.data[index]} />
                ) : (
                  <p>{hunks.isFetching ? "Loading diff..." : "Diff unavailable for this location"}</p>
                )}
                <DraftText text={comment.body} />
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
                {!batch.replies && (
                  <label>
                    Notes or edits
                    <textarea value={choice.note} onChange={(e) => edit({ note: e.target.value })} />
                  </label>
                )}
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
          {count
            ? batch.replies
              ? "Return missing reply to approval"
              : `Retry ${count} missing`
            : "Record completion"}
        </button>
      ) : (
        <>
          {notes && (
            <p role="status">Send back all notes for a revised preview, or clear them before approval or skipping.</p>
          )}
          <button
            className="primary"
            type="button"
            disabled={
              action.isPending ||
              notes ||
              split === "send-back" ||
              choices.some((c) => c.include && c.content?.trim() === "")
            }
            onClick={() => action.mutate("approve")}
          >
            {verdict ? `Submit review: ${verdicts[verdict]}` : count ? `Approve (${count})` : "Skip posting"}
          </button>
          {!batch.replies && (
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
