import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { coercePlainArguments, isObject, type Schema } from "./plainArgumentCoercion.js";

type AnyTool = Pick<ToolDefinition, "name" | "parameters"> & { prepareArguments?: (args: unknown) => unknown };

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
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Converts every plain part of a schema's arguments as before; Pi still converts the TypeBox parts as it always did. */
function coercePlainParts(schema: Schema, value: unknown): unknown {
  if (!isTypeBox(schema)) return coercePlainArguments(value, schema);
  const { properties, items, required = [] } = schema;
  if (isObject(value) && properties !== undefined) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const part = Object.hasOwn(properties, key) ? properties[key] : undefined;
        // Pi drops a null sent for an optional property.
        const keep = part === undefined || !hasPlainPart(part) || (item === null && !required.includes(key));
        return [key, keep ? item : coercePlainParts(part, item)];
      }),
    );
  }
  if (Array.isArray(value) && isObject(items) && hasPlainPart(items)) return value.map((item) => coercePlainParts(items as Schema, item));
  return value;
}

/** Lists the values in the plain parts of a schema that Pi would still change. */
function changedValues(schema: Schema | undefined, given: unknown, parsed: unknown, at: string): string[] {
  const under = (key: string | number) => (at ? `${at}.${key}` : String(key));
  const typeBox = schema !== undefined && isTypeBox(schema);
  if (typeBox && !hasPlainPart(schema)) return [];
  if (Array.isArray(given) && Array.isArray(parsed)) {
    const items = typeBox ? (schema.items as Schema) : undefined;
    return given.flatMap((item, index) => changedValues(items, item, parsed[index], under(index)));
  }
  if (isObject(given) && isObject(parsed)) {
    return Object.entries(given).flatMap(([key, item]) =>
      Object.hasOwn(parsed, key) ? changedValues(typeBox ? schema.properties?.[key] : undefined, item, parsed[key], under(key)) : [],
    );
  }
  if (typeBox || Object.is(given, parsed)) return [];
  const expected = Number.isInteger(parsed) ? "integer" : typeName(parsed);
  return [`  - ${at || "root"}: expected ${expected}, got ${typeName(given)}`];
}

/**
 * Since 1.5 Pi coerces the arguments of plain JSON Schema tools further than before: `"x"` becomes `["x"]`, `1.5`
 * becomes `1` for an integer, `""` becomes `0`. A tool would then run on a value the model never sent, so these are
 * refused as they were before, and the model sees why. The conversions Pi made before still happen.
 * This covers the payload inside `emit_stage_envelope`, whose schema comes from YAML.
 */
export function withStrictArguments<T extends AnyTool>(tool: T): T {
  if (!hasPlainPart(tool.parameters)) return tool;
  const { prepareArguments } = tool;
  return {
    ...tool,
    prepareArguments: (raw: unknown) => {
      const args = coercePlainParts(tool.parameters as Schema, prepareArguments ? prepareArguments(raw) : raw);
      let parsed: unknown;
      try {
        parsed = validateToolArguments(tool as unknown as Tool, {
          type: "toolCall",
          id: "",
          name: tool.name,
          arguments: args as ToolCall["arguments"],
        });
      } catch {
        // Pi validates again right after this and reports the error.
        return args;
      }
      const errors = changedValues(tool.parameters as Schema, args, parsed, "");
      if (errors.length === 0) return args;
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
      // A caller may wrap the result in a Proxy, which cannot override a fixed property.
      configurable: true,
      value: (tool: ToolDefinition) => pi.registerTool(withStrictArguments(tool)),
    },
  }) as ExtensionAPI;
}
