import { randomUUID } from "node:crypto";
import { answers, formatReply, type Answers, type Question } from "@factory/shared";

type Context = NonNullable<Question["context"]>;

export function pendingQuestions(
  sessionSignal: AbortSignal,
  transcript: { role: string; text: string }[],
  source: (sessionId: string | undefined) => Omit<Context, "position" | "events"> | undefined,
  publish: (questions: Question[]) => void,
) {
  const events: Context["events"] = [];
  let start = 0;
  let uncertainReply = false;
  function record(kind: "assistant" | "tool" | "human", text: string) {
    const last = events.at(-1);
    if (kind === "assistant" && last?.kind === "assistant" && events.length > start) {
      last.text += text;
      return;
    }
    events.push({ id: randomUUID(), kind, text });
  }
  const pending = new Map<string, { question: Question; resolve: (reply: Answers) => void }>();
  function refresh() {
    publish([...pending.values()].map((p) => p.question));
  }
  function ask(
    message: string,
    items: Question["items"],
    sessionId: string | undefined,
    plain?: { start: number; end: number },
  ) {
    const id = randomUUID();
    const origin = source(sessionId);
    // Repair turns can follow the original plain ask before we know we need the fallback.
    const position = plain?.end ?? events.length;
    if (origin) events.splice(position, 0, { id, kind: "ask", text: message, plainFrom: plain?.start });
    const context = origin && { ...origin, uncertainReply, position, events: events.slice(0, position + 1) };
    const question = { id, message, items, context };
    if (!plain) transcript.push({ role: "Question", text: message });
    return new Promise<Answers>((resolve) => {
      pending.set(question.id, { question, resolve });
      refresh();
    });
  }
  return {
    ask,
    record,
    beginTurn() {
      start = events.length;
    },
    plainAsk() {
      const text = events
        .slice(start)
        .filter((event) => event.kind === "assistant")
        .map((event) => event.text)
        .join("");
      return text ? { start, end: events.length, text } : undefined;
    },
    answer(id: string, body: unknown) {
      if (sessionSignal.aborted) return false;
      const entry = pending.get(id);
      if (!entry) return false;
      const reply = answers.parse(body);
      const fields = entry.question.items.length ? entry.question.items : [{ id: "reply", multiSelect: false }];
      if (
        Object.keys(reply).length !== fields.length ||
        fields.some(
          (field) => !Object.hasOwn(reply, field.id) || Array.isArray(reply[field.id]) !== !!field.multiSelect,
        )
      )
        throw Error("Answer each Question item");
      pending.delete(id);
      const text = formatReply(entry.question.items, reply);
      uncertainReply = !entry.question.context;
      if (!uncertainReply) record("human", text);
      start = events.length;
      transcript.push({ role: "Human", text });
      refresh();
      entry.resolve(reply);
      return true;
    },
  };
}
