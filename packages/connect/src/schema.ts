// @openparachute/connect/schema: look at a vault's types, say what fits, and add only what the person agrees to.

export type FieldType = "string" | "number" | "integer" | "boolean" | "date" | "reference" | "array" | "object" | "json";

/** A field as an app may describe it. Nothing here can make another app's write fail. */
export interface FieldSpec {
  type: FieldType;
  cardinality?: "one" | "many";
  description?: string;
  target_types?: string[];
  fields?: Record<string, FieldSpec>;
}

/** A type of the person's own that the app reads or writes, and the fields it knows. */
export interface Use {
  type: string;
  folder?: string;
  label: string;
  why: string;
  optional?: boolean;
  fields: Record<string, FieldSpec>;
}

/** A type the app brings, under its own domain. */
export interface TypeDocument {
  parachute_type: 1;
  id: string;
  version: string;
  label: string;
  description?: string;
  fields: Record<string, FieldSpec>;
}
