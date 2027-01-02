import { z } from "zod";
import { text } from "./questions.ts";

export const location = z.union([
  z.strictObject({ surface: text }),
  z
    .strictObject({
      path: text,
      line: z.int().positive(),
      startLine: z.int().positive().optional(),
      side: z.enum(["LEFT", "RIGHT"]).optional(),
    })
    .refine((l) => !l.startLine || l.startLine <= l.line, "startLine must not exceed line"),
]);

const finding = z.strictObject({
  id: z.string().regex(/^F[1-9]\d*$/),
  severity: text,
  rank: z.int().min(1).max(3),
  category: text,
  title: text,
  location,
  body: text,
  recommendation: z.strictObject({ action: z.enum(["keep", "drop"]), reason: text }),
  draftComment: z.string().refine((value) => value.trim().length > 0),
  priorUrl: z.url({ protocol: /^https?$/ }).optional(),
});
function uniqueIds(items: { id: string }[]) {
  return new Set(items.map((i) => i.id)).size === items.length;
}
export const findings = z.array(finding).refine(uniqueIds, "Finding IDs must be unique");
export const devFindings = z
  .array(finding.omit({ draftComment: true }))
  .refine(uniqueIds, "Finding IDs must be unique");
export const roundFindings = z
  .array(finding.omit({ draftComment: true }).extend({ outcome: text.optional() }))
  .refine(uniqueIds, "Finding IDs must be unique");
export const responses = z
  .array(z.strictObject({ id: text, action: z.enum(["accept", "reject"]), reason: text }))
  .refine(uniqueIds, "Response IDs must be unique");
export type Finding = z.infer<typeof finding>;

export const selections = z.array(
  z.discriminatedUnion("action", [
    z.strictObject({ id: text, action: z.enum(["keep", "drop"]) }),
    z.strictObject({ id: text, action: z.literal("ask"), note: text }),
  ]),
);
export type Selections = z.infer<typeof selections>;
export const reviewDecision = z.strictObject({ generation: z.int(), items: selections });

export function placement(value: Finding["location"]) {
  if ("surface" in value) return value.surface;
  return `${value.path}:${value.startLine ? `${value.startLine}-` : ""}${value.line} (${value.side ?? "RIGHT"})`;
}

export function reviewReply(items: Selections) {
  return items.flatMap((item) => (item.action === "ask" ? [`${item.id}: ${item.note.trim()}`] : [])).join("\n\n");
}
