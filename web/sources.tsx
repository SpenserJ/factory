import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  sourcePath,
  type RequestRecord,
  type Run,
  type Source,
  type SourceText,
  type TaskContext,
} from "@factory/shared";
import { request } from "./client.ts";

export function identity(task: RequestRecord) {
  const fields = Object.entries(task.key);
  const key = fields
    .map(([name, value]) => (fields.length === 1 && (name === "issue" || name === "pr") ? value : `${name}: ${value}`))
    .join(" / ");
  return `${task.pipeline} · ${key}`;
}

function Excerpt({ text, decision }: { text: string; decision: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const question = decision ? text.split(/^#+[ \t]+Question:?[ \t]*\r?$/im)[1]?.split(/^#+\s/m)[0] : undefined;
  const preview = (question ?? text)
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(#+\s|#\d+$|---|none$|n\/a$|(?:fixes|closes|resolves) #\d+$)/i.test(line))
    .slice(0, 2)
    .join("\n");
  return (
    <>
      <p className={expanded ? "source-full" : "source-preview"}>{expanded ? text : preview}</p>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Hide source" : "Show source"}
      </button>
    </>
  );
}

function SourceInfo({
  id,
  source,
  visible,
  compact,
}: {
  id: string;
  source: Source;
  visible: boolean;
  compact: boolean;
}) {
  const path = sourcePath(source);
  const { data, error, errorUpdatedAt, refetch, isFetching, isPending } = useQuery<SourceText>({
    queryKey: ["source", path],
    queryFn: ({ signal }) => request(`/sources/${id}/${path}`, "GET", undefined, signal),
    enabled: visible,
    staleTime: Infinity,
    retry: false,
  });
  const [reading, setReading] = useState<SourceText>();
  const revoked = data?.access === "denied" || data?.access === "missing";
  if (revoked && reading) setReading(undefined);
  const changed =
    reading &&
    data?.access === "available" &&
    (reading.title !== data.title || reading.description !== data.description);
  if (!changed && data?.access === "available" && reading !== data) setReading(data);
  const staleAt = error ? errorUpdatedAt : data?.access === "stale" ? data.checkedAt : undefined;
  const url = data?.access === "available" ? (data.url ?? source.url) : (reading?.url ?? source.url);
  if (compact) return reading?.title ? <strong>{reading.title}</strong> : null;
  return (
    <div className="source">
      <b>{source.role}</b>
      {["Related PR", "Produced PR"].includes(source.role) && ` · ${source.key}`}
      <div>
        {reading?.title ? (
          url ? (
            <a href={url} target="_blank" rel="noreferrer">
              {reading.title}
            </a>
          ) : isPending ? (
            "Loading source..."
          ) : (
            reading.title
          )
        ) : (
          "Source unavailable"
        )}
      </div>
      {reading?.description && <Excerpt text={reading.description} decision={source.role === "Decision"} />}
      {changed && (
        <div>
          <span>Source changed</span>{" "}
          <button type="button" onClick={() => setReading(data)}>
            Show changes
          </button>
        </div>
      )}
      {staleAt !== undefined && (
        <div>
          {error && <p role="alert">{error.message}</p>}
          <span>Stale · last checked {new Date(reading?.checkedAt ?? staleAt).toLocaleString()}</span>{" "}
          <button type="button" disabled={isFetching} onClick={() => void refetch()}>
            Retry source
          </button>
        </div>
      )}
    </div>
  );
}

export function Sources({
  task,
  visible,
  compact = false,
}: {
  task: RequestRecord | Run;
  visible: boolean;
  compact?: boolean;
}) {
  const run = "status" in task ? task : undefined;
  const { data, error, refetch, isFetching, isPending } = useQuery<TaskContext>({
    queryKey: ["source", "context", task.id, task.number, run?.runId, run?.prUrl, run?.step, run?.status],
    queryFn: () => request(`/sources/${task.id}`),
    placeholderData: keepPreviousData,
    enabled: visible,
    staleTime: Infinity,
    retry: false,
  });
  const brief = run?.inputs?.brief ?? data?.brief;
  if (compact)
    return data?.sources?.[0] ? <SourceInfo id={task.id} source={data.sources[0]} visible={visible} compact /> : null;
  return (
    <>
      {data?.sources?.length
        ? data.sources.map((source) => (
            <SourceInfo key={sourcePath(source)} id={task.id} source={source} visible={visible} compact={false} />
          ))
        : !isPending && (task.wayfinder !== "chart" || error) && <p>Source unavailable</p>}
      {error && <p role="alert">{error.message}</p>}
      {error && (
        <button type="button" disabled={isFetching} onClick={() => void refetch()}>
          Retry source
        </button>
      )}
      {data?.briefError && <p role="alert">Brief unavailable: {data.briefError}</p>}
      {brief && (
        <details>
          <summary>Brief</summary>
          <p>{brief}</p>
        </details>
      )}
    </>
  );
}
