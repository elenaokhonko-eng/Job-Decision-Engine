/**
 * Which key names of a user config file may be printed. A key name is printed only when the schema knows it: it is a
 * key of the object at that path, or, for a record keyed by a closed set (ISO countries, lanes, model routes), a member
 * of that set. Every other key, however harmless it looks, is written `<key #n>`, n being its 1-based position among
 * its siblings in the file. There is no name-shape rule for unknown keys: a secret can look like any identifier.
 */
import { z } from "zod";

type Segment = string | number;

/** Strips the wrappers that do not change which keys an object has. */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema;
  for (let depth = 0; depth < 20; depth += 1) {
    if (current instanceof z.ZodEffects) current = current._def.schema;
    else if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) current = current.unwrap();
    else if (current instanceof z.ZodDefault) current = current._def.innerType;
    else if (current instanceof z.ZodPipeline) current = current._def.out;
    else return current;
  }
  return current;
}

function options(schema: z.ZodTypeAny): z.ZodTypeAny[] {
  const inner = unwrap(schema);
  return inner instanceof z.ZodUnion || inner instanceof z.ZodDiscriminatedUnion ? [...(inner.options as Iterable<z.ZodTypeAny>)].flatMap(options) : [inner];
}

/** The schema of the value at `path`, or undefined when the schema does not describe it. */
export function resolveSchema(root: z.ZodTypeAny, opaque: Readonly<Record<string, z.ZodTypeAny>>, path: readonly Segment[]): z.ZodTypeAny | undefined {
  let current: z.ZodTypeAny | undefined = root;
  for (const [position, segment] of path.entries()) {
    if (current === undefined) return undefined;
    let next: z.ZodTypeAny | undefined;
    for (const option of options(current)) {
      if (option instanceof z.ZodObject) {
        const shape = option.shape as Record<string, z.ZodTypeAny>;
        if (typeof segment === "string" && Object.prototype.hasOwnProperty.call(shape, segment)) next = shape[segment];
      } else if (option instanceof z.ZodRecord) {
        next = option.valueSchema;
      } else if (option instanceof z.ZodArray) {
        if (typeof segment === "number") next = option.element;
      }
      if (next !== undefined) break;
    }
    if (position === 0 && typeof segment === "string" && next !== undefined && opaque[segment] !== undefined) next = opaque[segment];
    current = next;
  }
  return current;
}

/** True when the schema, at the object it describes, defines `key`. */
export function schemaKnowsKey(schema: z.ZodTypeAny | undefined, key: string): boolean {
  if (schema === undefined) return false;
  return options(schema).some((option) => {
    if (option instanceof z.ZodObject) return Object.prototype.hasOwnProperty.call(option.shape, key);
    if (option instanceof z.ZodRecord) {
      const keys = unwrap(option.keySchema);
      if (keys instanceof z.ZodEnum) return (keys.options as readonly string[]).includes(key);
      // A refined key (ISO country codes, region codes): known only when the refinement accepts it.
      return option.keySchema instanceof z.ZodEffects && option.keySchema.safeParse(key).success;
    }
    return false;
  });
}

/** A key written without its name: its 1-based position among its siblings in the file. */
export function maskedKey(key: string, siblings: readonly string[]): string {
  const position = siblings.indexOf(key) + 1;
  return position > 0 ? `<key #${position}>` : "<key>";
}

/** The key as it may be printed. */
export function keyLabel(parent: z.ZodTypeAny | undefined, key: string, siblings: readonly string[]): string {
  return schemaKnowsKey(parent, key) ? key : maskedKey(key, siblings);
}

/**
 * A path as it may be printed: array indexes as numbers, key names the schema knows as themselves, any other key as
 * `<key #n>`. `maskLast` writes the last segment as `<key #n>` whatever the schema says.
 */
export function printPath(
  path: readonly Segment[],
  document: unknown,
  root: z.ZodTypeAny,
  opaque: Readonly<Record<string, z.ZodTypeAny>>,
  maskLast = false,
): string {
  if (path.length === 0) return "(file)";
  let value: unknown = document;
  const parts: string[] = [];
  for (const [position, segment] of path.entries()) {
    if (typeof segment === "number") {
      parts.push(String(segment));
    } else {
      const siblings = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
      const parent = resolveSchema(root, opaque, path.slice(0, position));
      const masked = maskedKey(segment, siblings);
      parts.push(maskLast && position === path.length - 1 ? masked : keyLabel(parent, segment, siblings));
    }
    value = value !== null && typeof value === "object" ? (value as Record<Segment, unknown>)[segment] : undefined;
  }
  return parts.join(".");
}
