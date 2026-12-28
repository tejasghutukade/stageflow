import { z } from "zod";

function requiredEnumList(values: readonly string[]): string {
  if (values.length <= 1) return values[0] ?? "";
  if (values.length === 2) return `${values[0]} or ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, or ${values[values.length - 1]}`;
}

export function requiredEnum<const T extends readonly [string, ...string[]]>(
  field: string,
  values: T,
) {
  const list = requiredEnumList(values);
  return z.enum(values, {
    error: (iss) => (iss.input === undefined ? `${field} is required: ${list}` : undefined),
  });
}