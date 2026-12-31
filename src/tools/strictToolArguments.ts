import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

type AnyTool = Pick<ToolDefinition, "name" | "parameters"> & { prepareArguments?: (args: unknown) => unknown };

type Schema = { properties?: Record<string, Schema>; items?: Schema } & object;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** TypeBox marks what its builders return; the mark is lost when a schema is spread or comes from JSON. */
function isTypeBox(schema: Schema): boolean {
  return Object.hasOwn(schema, "~kind");
}

function hasPlainPart(schema: unknown): boolean {
  if (!isObject(schema)) return false;
  const { properties, items } = schema as Schema;
  return !isTypeBox(schema) || Object.values(properties ?? {}).some(hasPlainPart) || hasPlainPart(items);
}

function typeName(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/** Applies `guard` to every plain part of a schema; TypeBox parts keep the conversions they always had. */
function guardPlainParts(schema: Schema, given: unknown, coerced: unknown, at: string, errors: string[]): unknown {
  if (!isTypeBox(schema)) return guard(given, coerced, at, errors);
  if (isObject(given) && isObject(coerced) && schema.properties !== undefined) {
    const next = { ...given };
    for (const [key, part] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(given, key) || !Object.hasOwn(coerced, key) || !hasPlainPart(part)) continue;
      next[key] = guardPlainParts(part, given[key], coerced[key], at ? `${at}.${key}` : key, errors);
    }
    return next;
  }
  if (Array.isArray(given) && Array.isArray(coerced) && isObject(schema.items) && hasPlainPart(schema.items)) {
    const { items } = schema;
    return given.map((item, index) => guardPlainParts(items as Schema, item, coerced[index], at ? `${at}.${index}` : String(index), errors));
  }
  return given;
}

/** The arguments to validate, with what Pi's coercion would silently change either refused or corrected. */
function guard(given: unknown, coerced: unknown, at: string, errors: string[]): unknown {
  const refuse = (expected: string) => {
    errors.push(`  - ${at || "root"}: expected ${expected}, got ${typeName(given)}`);
    return given;
  };
  if (Array.isArray(coerced)) {
    if (!Array.isArray(given)) return refuse("array");
    return given.map((item, index) => guard(item, coerced[index], at ? `${at}.${index}` : String(index), errors));
  }
  if (isObject(coerced) && isObject(given)) {
    // A null that Pi drops for an omitted optional property is absent from `coerced`; it stays for Pi to drop.
    return Object.fromEntries(
      Object.entries(given).map(([key, item]) => [
        key,
        Object.hasOwn(coerced, key) ? guard(item, coerced[key], at ? `${at}.${key}` : key, errors) : item,
      ]),
    );
  }
  if (typeof coerced === "number") {
    const changed = typeof given === "number" ? given !== coerced : typeof given === "string" && (given.trim() === "" || Number(given) !== coerced);
    if (changed) return refuse(Number.isInteger(coerced) ? "integer" : "number");
  }
  if (typeof coerced === "boolean" && typeof given === "string" && given !== String(coerced)) return refuse("boolean");
  if (typeof coerced === "string" && given === null) return "";
  return given;
}

/**
 * Since 1.5 Pi coerces the arguments of plain JSON Schema tools further than before: `"x"` becomes `["x"]`, `1.5`
 * becomes `1` for an integer, `""` becomes `0`. A tool would then run on a value the model never sent, so these are
 * refused as they were before, and the model sees why. Harmless conversions such as `"42"` to `42` still happen.
 * This covers the payload inside `emit_stage_envelope`, whose schema comes from YAML.
 */
export function withStrictArguments<T extends AnyTool>(tool: T): T {
  if (!hasPlainPart(tool.parameters)) return tool;
  const { prepareArguments } = tool;
  return {
    ...tool,
    prepareArguments: (raw: unknown) => {
      const args = prepareArguments ? prepareArguments(raw) : raw;
      let coerced: unknown;
      try {
        coerced = validateToolArguments(tool as unknown as Tool, {
          type: "toolCall",
          id: "",
          name: tool.name,
          arguments: args as ToolCall["arguments"],
        });
      } catch {
        // Pi validates again right after this and reports the error.
        return args;
      }
      const errors: string[] = [];
      const guarded = guardPlainParts(tool.parameters as Schema, args, coerced, "", errors);
      if (errors.length === 0) return guarded;
      throw new Error(
        `Validation failed for tool "${tool.name}":\n${errors.join("\n")}\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`,
      );
    },
  };
}

/** The same rule for tools an extension registers itself, such as the MCP adapter's. */
export function withStrictToolRegistration(pi: ExtensionAPI): ExtensionAPI {
  return Object.create(pi, {
    registerTool: {
      value: (tool: ToolDefinition) => pi.registerTool(withStrictArguments(tool)),
    },
  }) as ExtensionAPI;
}
