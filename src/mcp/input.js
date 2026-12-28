// Correct JSON Schema, but some models refuse every tool over one of these. The
// descriptions say the same in words.
const NOT_EVERYWHERE = new Set([
  "$schema",
  "additionalProperties",
  "propertyNames",
]);

function simplify(schema) {
  if (Array.isArray(schema)) return schema.map(simplify);
  if (schema === null || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !NOT_EVERYWHERE.has(key))
      .map(([key, value]) => [key, simplify(value)]),
  );
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const isBlank = (value) =>
  value === null || (typeof value === "string" && value.trim() === "");

/** One field as it was meant, or undefined if it wasn't really given. */
function meant(value, type, name) {
  if (name === "body" && value !== null) {
    // Some programs turn a text that looks like JSON into an object on the way.
    return typeof value === "object" ? JSON.stringify(value) : value;
  }
  if (isBlank(value)) return undefined;
  if (type === "string" && typeof value === "number") return String(value);
  if (type === "array") {
    const list = typeof value === "string" ? parsed(value) : value;
    return [list].flat().filter((item) => !isBlank(item));
  }
  if (typeof value === "string" && type !== "string") return parsed(value);
  return value;
}

/**
 * Makes a tool's input work for any model, not only the ones that follow a
 * schema to the letter. Some fill in every field, with null or "" for what they
 * don't use, or write numbers, lists and objects as text.
 *
 * Only the fields themselves are read this way. What is inside headers and
 * cookies is left as it is, because there null and "" mean something.
 */
export function forAnyModel(schema) {
  const standard = schema["~standard"];
  const shown = simplify(
    standard.jsonSchema.input({ target: "draft-2020-12" }),
  );
  const read = (input) =>
    Object.fromEntries(
      Object.entries(input)
        .filter(([name]) => Object.hasOwn(shown.properties, name))
        .map(([name, value]) => [
          name,
          meant(value, shown.properties[name].type, name),
        ])
        .filter(([, value]) => value !== undefined),
    );
  return {
    "~standard": {
      ...standard,
      validate: (input) => standard.validate(read(input)),
      jsonSchema: { ...standard.jsonSchema, input: () => shown },
    },
  };
}
