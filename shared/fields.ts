import { z } from "zod";
import { text } from "./questions.ts";

type Field = { description?: string } & (
  | { type: "string"; enum?: string[] }
  | { type: "number" | "boolean" }
  | { type: "array"; items: Field }
  | { type: "object"; properties: Record<string, Field> }
);

const key = z
  .string()
  .regex(/^[A-Za-z][\w-]*$/)
  .refine((name) => !(name in Object.prototype));
const description = text.optional();
const field: z.ZodType<Field> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("string"), description, enum: z.array(text).min(1).optional() }),
    z.strictObject({ type: z.enum(["number", "boolean"]), description }),
    z.strictObject({ type: z.literal("array"), description, items: field }),
    z.strictObject({ type: z.literal("object"), description, properties: z.record(key, field) }),
  ]),
);

export const handoffFields = z
  .record(key, field)
  .refine(
    (fields) =>
      Object.keys(fields).length > 0 && !Object.hasOwn(fields, "findings") && !Object.hasOwn(fields, "responses"),
    "Provide Handoff fields other than reserved findings and responses",
  );

function validator(spec: Field): z.ZodType {
  const value =
    spec.type === "array"
      ? z.array(validator(spec.items))
      : spec.type === "object"
        ? z.strictObject(fieldShape(spec.properties))
        : spec.type === "boolean"
          ? z.boolean()
          : spec.type === "number"
            ? z.number()
            : spec.type === "string" && spec.enum
              ? z.enum(spec.enum)
              : z.string();
  return spec.description ? value.describe(spec.description) : value;
}

export function fieldShape(fields: Record<string, Field>): Record<string, z.ZodType> {
  return Object.fromEntries(Object.entries(fields).map(([key, spec]) => [key, validator(spec)]));
}
