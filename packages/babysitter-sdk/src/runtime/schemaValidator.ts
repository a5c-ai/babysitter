/**
 * Lightweight JSON Schema validator for process input/output schemas.
 * Supports a subset of JSON Schema draft-07: type checks (string, number,
 * integer, boolean, array, object), required fields, nested object properties,
 * array items, allowed values (enum, const), item counts (minItems, maxItems)
 * and number ranges (minimum, maximum). It ignores every other keyword;
 * `warnIgnoredKeywords` names those that would constrain a value.
 * No external dependencies.
 */

import { isDeepStrictEqual } from "node:util";

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validate data against a JSON Schema (subset).
 * If schema is undefined/null, returns valid (no constraints).
 */
export function validateAgainstSchema(
  data: unknown,
  schema: Record<string, unknown> | undefined | null,
  _path = "",
): ValidationResult {
  const errors: string[] = [];

  // No schema = no constraints (backward compat)
  if (!schema) {
    return { valid: true, errors: [] };
  }

  const schemaType = schema.type as string | undefined;

  // Type check at current level
  if (schemaType) {
    const typeError = checkType(data, schemaType, _path);
    if (typeError) {
      errors.push(typeError);
      return { valid: false, errors };
    }
  }

  errors.push(...checkConstraints(data, schema, _path));

  // Array items validation
  if (schemaType === "array" && Array.isArray(data) && schema.items) {
    const itemSchema = schema.items as Record<string, unknown>;
    for (let i = 0; i < (data as unknown[]).length; i++) {
      const itemPath = _path ? `${_path}[${i}]` : `[${i}]`;
      const nested = validateAgainstSchema((data as unknown[])[i], itemSchema, itemPath);
      errors.push(...nested.errors);
    }
  }

  // Object-level validation: required fields and properties
  if (schemaType === "object" && typeof data === "object" && data !== null) {
    const obj = data as Record<string, unknown>;
    const required = (schema.required as string[]) ?? [];
    const properties = (schema.properties as Record<string, Record<string, unknown>>) ?? {};

    // Check required fields
    for (const field of required) {
      if (!(field in obj)) {
        const fieldPath = _path ? `${_path}.${field}` : field;
        errors.push(`Missing required field: ${fieldPath}`);
      }
    }

    // Validate property types for present fields
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in obj) {
        const fieldPath = _path ? `${_path}.${key}` : key;
        const nested = validateAgainstSchema(obj[key], propSchema, fieldPath);
        errors.push(...nested.errors);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Keywords that describe a schema and constrain no value, so nothing is lost when they are ignored. */
const ANNOTATION_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "definitions",
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

/** Warn when `schema` has keywords that are ignored, so that a value that passes is not taken as fully checked. */
export function warnIgnoredKeywords(schema: Record<string, unknown>, schemaName: string): void {
  const ignored = findIgnoredKeywords(schema);
  if (ignored.length === 0) return;
  console.warn(
    `[babysitter] ${schemaName} has keywords that are not checked: ${ignored.join(", ")}. ` +
      "Checked: type and const; enum (a list); minItems, maxItems, minimum and maximum (a number); " +
      'required and properties next to type "object"; items (one schema) next to type "array".',
  );
}

/**
 * List the constraints in `schema` that `validateAgainstSchema` ignores, each
 * with its place in the data: `"enum" at status`, `"maximum" at checks[].score`.
 */
export function findIgnoredKeywords(schema: Record<string, unknown>, _path = ""): string[] {
  const ignored = Object.keys(schema)
    .filter((keyword) => !ANNOTATION_KEYWORDS.has(keyword) && !isCheckedKeyword(keyword, schema))
    .map((keyword) => `"${keyword}" at ${_path || "root"}`);

  if (schema.type === "object") {
    const properties = (schema.properties as Record<string, unknown>) ?? {};
    for (const [key, propSchema] of Object.entries(properties)) {
      if (isJsonSchemaRecord(propSchema)) {
        ignored.push(...findIgnoredKeywords(propSchema, _path ? `${_path}.${key}` : key));
      }
    }
  }
  if (schema.type === "array" && isJsonSchemaRecord(schema.items)) {
    ignored.push(...findIgnoredKeywords(schema.items, `${_path}[]`));
  }

  return ignored;
}

/** Whether `validateAgainstSchema` acts on `keyword`, given the rest of `schema`. */
function isCheckedKeyword(keyword: string, schema: Record<string, unknown>): boolean {
  switch (keyword) {
    case "type":
    case "const":
      return true;
    case "enum":
      return Array.isArray(schema.enum);
    case "minItems":
    case "maxItems":
    case "minimum":
    case "maximum":
      return typeof schema[keyword] === "number";
    case "required":
    case "properties":
      return schema.type === "object";
    case "items":
      return schema.type === "array" && isJsonSchemaRecord(schema.items);
    default:
      return false;
  }
}

export function isJsonSchemaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check the keywords that do not depend on `type`. Each one applies only if its own value has the right form. */
function checkConstraints(value: unknown, schema: Record<string, unknown>, path: string): string[] {
  const label = path || "root";
  const { enum: allowed, const: constant, minItems, maxItems, minimum, maximum } = schema;
  const errors: string[] = [];

  // The enum and const errors leave out the rejected value, because it may be a secret.
  if (Array.isArray(allowed) && !allowed.some((item) => isSameValue(value, item))) {
    errors.push(`Expected ${label} to be one of ${JSON.stringify(allowed)}`);
  }
  if (constant !== undefined && !isSameValue(value, constant)) {
    errors.push(`Expected ${label} to be ${JSON.stringify(constant)}`);
  }
  if (Array.isArray(value)) {
    if (typeof minItems === "number" && value.length < minItems) {
      errors.push(`Expected ${label} to have at least ${minItems} item(s), got ${value.length}`);
    }
    if (typeof maxItems === "number" && value.length > maxItems) {
      errors.push(`Expected ${label} to have at most ${maxItems} item(s), got ${value.length}`);
    }
  }
  if (typeof value === "number") {
    if (typeof minimum === "number" && value < minimum) {
      errors.push(`Expected ${label} to be at least ${minimum}, got ${value}`);
    }
    if (typeof maximum === "number" && value > maximum) {
      errors.push(`Expected ${label} to be at most ${maximum}, got ${value}`);
    }
  }

  return errors;
}

/** `===` comes first because `isDeepStrictEqual` takes 0 and -0 as different. */
function isSameValue(a: unknown, b: unknown): boolean {
  return a === b || isDeepStrictEqual(a, b);
}

function checkType(
  value: unknown,
  expectedType: string,
  path: string,
): string | null {
  const label = path || "root";
  switch (expectedType) {
    case "string":
      if (typeof value !== "string")
        return `Expected ${label} to be string, got ${typeof value}`;
      break;
    case "number":
      if (typeof value !== "number")
        return `Expected ${label} to be number, got ${typeof value}`;
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value))
        return `Expected ${label} to be integer, got ${typeof value === "number" ? "float" : typeof value}`;
      break;
    case "boolean":
      if (typeof value !== "boolean")
        return `Expected ${label} to be boolean, got ${typeof value}`;
      break;
    case "array":
      if (!Array.isArray(value))
        return `Expected ${label} to be array, got ${typeof value}`;
      break;
    case "object":
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return `Expected ${label} to be object, got ${Array.isArray(value) ? "array" : typeof value}`;
      break;
    default:
      return `Unknown schema type "${expectedType}" at ${label}`;
  }
  return null;
}
