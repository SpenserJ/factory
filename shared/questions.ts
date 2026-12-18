import { z } from "zod";

export const text = z.string().trim().min(1);
const value = z.union([text, z.array(text).nonempty()]);
const questionItem = z.strictObject({
  id: text,
  prompt: text,
  context: z.string().optional(),
  options: z.array(z.strictObject({ id: text, label: text, description: z.string().optional() })).optional(),
  multiSelect: z.boolean().optional(),
  recommended: z.strictObject({ answer: value, reason: z.string().optional() }).optional(),
});
export const questionsFile = z.strictObject({
  message: text.optional(),
  items: z
    .array(questionItem)
    .nonempty()
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, "Question item IDs must be unique"),
});
export const question = z.strictObject({ id: z.uuid(), message: z.string(), items: z.array(questionItem) });
export type Question = z.infer<typeof question>;
export const answers = z.record(z.string(), value);
export type Answers = z.infer<typeof answers>;
export function formatReply(items: Question["items"], reply: Answers) {
  if (!items.length) return String(reply.reply);
  return items
    .map(({ id, prompt }) => {
      const answer = reply[id];
      return `${id}: ${prompt}\n${Array.isArray(answer) ? answer.join(", ") : answer}`;
    })
    .join("\n\n");
}
