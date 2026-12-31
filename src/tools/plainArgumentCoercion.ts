import { Value } from "typebox/value";

export type Schema = {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: Schema | boolean;
  items?: Schema | Schema[];
  allOf?: Schema[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  $ref?: string;
} & object;

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function accepts(schema: Schema, value: unknown): boolean {
  try {
    return Value.Check(schema as never, value);
  } catch {
    return false;
  }
}

function hasType(value: unknown, type: string): boolean {
  if (type === "integer") return Number.isInteger(value);
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isObject(value);
  return typeof value === type;
}

function toType(value: unknown, type: string): unknown {
  switch (type) {
    case "number":
    case "integer": {
      if (value === null) return 0;
      if (typeof value === "boolean") return Number(value);
      if (typeof value !== "string" || value.trim() === "") return value;
      const parsed = Number(value);
      return (type === "integer" ? Number.isInteger(parsed) : Number.isFinite(parsed)) ? parsed : value;
    }
    case "boolean":
      if (value === null || value === "false" || value === 0) return false;
      return value === "true" || value === 1 ? true : value;
    case "string":
      if (value === null) return "";
      return typeof value === "number" || typeof value === "boolean" ? String(value) : value;
    case "null":
      return value === "" || value === 0 || value === false ? null : value;
    default:
      return value;
  }
}

function toUnion(value: unknown, schemas: Schema[]): unknown {
  if (schemas.some((schema) => accepts(schema, value))) return value;
  for (const schema of schemas) {
    const candidate = toSchema(value, schema);
    if (accepts(schema, candidate)) return candidate;
  }
  return value;
}

function mapItems(value: unknown[], items: Schema["items"], convert: (item: unknown, schema: Schema) => unknown): unknown[] {
  return value.map((item, index) => {
    const schema = Array.isArray(items) ? items[index] : items;
    return isObject(schema) ? convert(item, schema) : item;
  });
}

function toSchema(value: unknown, schema: Schema): unknown {
  let next = value;
  for (const nested of schema.allOf ?? []) next = toSchema(next, nested);
  if (schema.anyOf) next = toUnion(next, schema.anyOf);
  if (schema.oneOf) next = toUnion(next, schema.oneOf);

  const types = [schema.type ?? []].flat();
  if (types.length === 1 || !types.some((type) => hasType(next, type))) {
    const type = types.find((candidate) => toType(next, candidate) !== next);
    if (type !== undefined) next = toType(next, type);
  }
  if (types.includes("array") && Array.isArray(next)) return mapItems(next, schema.items, toSchema);
  if (!types.includes("object") || !isObject(next)) return next;
  const { properties = {}, additionalProperties } = schema;
  return Object.fromEntries(
    Object.entries(next).map(([key, item]) => {
      const part = Object.hasOwn(properties, key) ? properties[key] : additionalProperties;
      return [key, isObject(part) ? toSchema(item, part as Schema) : item];
    }),
  );
}

/** Models send null for an optional property they leave out. */
function dropOptionalNulls(value: unknown, schema: Schema): unknown {
  if (Array.isArray(value)) return mapItems(value, schema.items, dropOptionalNulls);
  if (!isObject(value) || !schema.properties) return value;
  const { properties, required = [] } = schema;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const part = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (!isObject(part)) return [[key, item]];
      if (item === null && !required.includes(key) && part.$ref === undefined && !accepts(part, null)) return [];
      return [[key, dropOptionalNulls(item, part)]];
    }),
  );
}

/**
 * The conversions Pi made before 1.5 for a plain JSON Schema, reproduced so that a tool reads a model's arguments the
 * same way: `"42"` becomes `42`, an empty value becomes null where null is allowed, and a union takes the first
 * branch the value can be converted to.
 */
export function coercePlainArguments(value: unknown, schema: Schema): unknown {
  return toSchema(dropOptionalNulls(value, schema), schema);
}
