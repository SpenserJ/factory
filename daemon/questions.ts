import { randomUUID } from "node:crypto";
import { answers, formatReply, type Answers, type Question } from "@factory/shared";

export function pendingQuestions(
  sessionSignal: AbortSignal,
  transcript: { role: string; text: string }[],
  turn: () => string,
  publish: (questions: Question[]) => void,
) {
  const pending = new Map<string, { question: Question; resolve: (reply: Answers) => void }>();
  function refresh() {
    publish([...pending.values()].map((p) => p.question));
  }
  function ask(message: string, items: Question["items"]) {
    const question = { id: randomUUID(), message, items };
    if (message !== turn()) transcript.push({ role: "Question", text: message });
    return new Promise<Answers>((resolve) => {
      pending.set(question.id, { question, resolve });
      refresh();
    });
  }
  return {
    ask,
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
      transcript.push({ role: "Human", text: formatReply(entry.question.items, reply) });
      refresh();
      entry.resolve(reply);
      return true;
    },
  };
}
