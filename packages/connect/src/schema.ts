// @openparachute/connect/schema: look at a vault's types, say what fits, and add only what the person agrees to.
// It reads with GET, and its one write is PUT /api/types/<name> holding only fields the type lacks. It never changes,
// removes, renames or moves anything, and never touches a record.
import { ConnectError, type Reach } from "./index.ts";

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
  /** The app works without it: when the vault has no such type, adding it isn't offered. */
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

export interface Declaration {
  uses: Use[];
  types: TypeDocument[];
  /** The manifest's `access` rows. When given, they must match `uses`. */
  access?: { type?: string }[];
}

export interface FieldFinding {
  field: string;
  /** same: as the app expects. undeclared: the type doesn't list it, and it works anyway. differs: another shape.
   *  refuses: the vault would reject what the app writes. needed: a new record must have it, and the app doesn't know it. */
  kind: "same" | "undeclared" | "differs" | "refuses" | "needed";
  /** Each side in words, for the screen. */
  vault?: string;
  app?: string;
}

export interface TypeReport {
  type: string;
  state: "fits" | "notes" | "missing" | "cannot-write";
  /** Records of this type in the folder (or anywhere, when the app names none). null, here and below: can't tell. */
  records: number | null;
  /** Of this type, outside the folder. */
  elsewhere: number | null;
  /** In the folder, without the type. */
  untyped: number | null;
  fields: FieldFinding[];
}

export interface Report {
  types: TypeReport[];
  /** May this sign-in add types and fields? null: can't tell until it is tried. */
  canChangeTypes: boolean | null;
  /** What inspect read of each type. plan() passes it on, and apply() compares. */
  seen?: Record<string, string>;
}

export type Step =
  | { kind: "define"; type: string; description: string; fields: Record<string, FieldSpec> }
  | { kind: "add-fields"; type: string; fields: Record<string, FieldSpec> };

export interface Plan {
  steps: Step[];
  /** What inspect read, as text. apply() refuses a step whose type has moved since. */
  seen: string;
}

export interface Applied {
  done: Step[];
  refused: { step: Step; why: "needs-admin" | "changed" | "offline" | "refused"; message: string }[];
}

/** What this module needs of a session: any engine's will do. */
export interface SchemaSession {
  api(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  reach(): Reach;
}

type Fields = Record<string, FieldSpec>;
/** A field as /effective gives it: `many` has become cardinality, and `target_tags` target_types. */
interface VaultField extends Omit<Partial<FieldSpec>, "fields"> {
  enum?: unknown[];
  strict?: boolean;
  required?: boolean;
  indexed?: boolean;
  open?: boolean;
  fields?: Record<string, VaultField>;
}

// ── the declaration ─────────────────────────────────────────────────────────────────────────────────────────

const need = (ok: unknown, message: string): void => {
  if (!ok) throw new ConnectError("bad_declaration", message);
};

function checkFields(where: string, fields: Fields = {}): void {
  for (const [name, f] of Object.entries(fields)) {
    const at = `${where}.${name}`;
    // strict, required and unique can make a write fail; indexed and default bind records that aren't the app's; an
    // enum puts a warning on every value the app didn't think of.
    for (const k in f) need(/^(type|cardinality|description|target_types|fields)$/.test(k), `${at}: may not set ${k}`);
    checkFields(at, f.fields);
  }
}

interface Wanted {
  type: string;
  folder?: string;
  fields: Fields;
  description: string;
  /** Not offered when the vault has no such type. */
  optional?: boolean;
  /** The app's own: its new fields are offered without being asked for. */
  own?: boolean;
}

const wanted = (d: Declaration): Wanted[] => [
  ...d.uses.map((u) => ({ ...u, description: u.label })),
  ...d.types.map((t) => ({ ...t, type: t.id, description: t.description ?? t.label, own: true })),
];

/** Has the name a domain: a dot before its first slash? */
const dotted = (type: string) => /^[^/]*\./.test(type);

function check(d: Declaration): void {
  const rows = d.access?.map((a) => a.type);
  for (const { type, fields, optional, own } of wanted(d)) {
    need(!own !== dotted(type), `${type} has ${own ? "no" : "a"} domain`);
    need(own || optional || !rows || rows.includes(type), `${type}: access and uses differ`);
    checkFields(type, fields);
  }
  for (const type of rows ?? []) need(!type || dotted(type) || /^parachute\//.test(type) || d.uses.some((u) => u.type === type), `${type}: access and uses differ`);
}

// ── comparing one field ─────────────────────────────────────────────────────────────────────────────────────

const isMany = (f: VaultField) => f.cardinality === "many" || f.type === "array";

/** Would the vault find the app's value the right kind of thing? */
function kindFits(v: VaultField, a: VaultField): boolean {
  // Without a type anything goes, but one value or many still counts where the vault says which.
  const any = !v.type || v.type === "json";
  if (any && !v.cardinality) return true;
  // A list takes any list, a number a whole one, and text a date or a link.
  return isMany(v) === isMany(a) && (any || v.type === a.type || v.type === "array" || (v.type === "number" ? a.type === "integer" : v.type === "string" && /date|ref/.test(a.type!)));
}

/** Would the vault take whatever the app writes there, were it strict? */
function takes(v: VaultField, a: VaultField): boolean {
  const known = a.fields ?? {};
  return (
    kindFits(v, a) &&
    // The vault holds only single values to a closed list.
    (isMany(a) || !v.enum?.length) &&
    (v.open !== false || Object.keys(known).every((k) => v.fields?.[k])) &&
    Object.entries(v.fields ?? {}).every(([k, f]) => (known[k] ? takes(f, known[k]) : !f.required))
  );
}

/** Does the vault's field take a link to a type with one of these names? */
const links = (v: VaultField, names: string[]) => !v.target_types || names.some((n) => v.target_types!.includes(n));

const targets = (a: VaultField) => a.target_types ?? [""];

const alike = (v: VaultField, a: VaultField) => takes(v, a) && !v.enum?.length && targets(a).every((t) => links(v, [t])) && (!v.type || v.type === a.type);

/** For a person; a kind not here is its own word. */
const WORDS: Record<string, string> = { string: "text", integer: "whole number", boolean: "yes or no", reference: "link", array: "anything", json: "anything" };

const words = (f: VaultField): string =>
  (isMany(f) ? "list of " : "") + (WORDS[f.type ?? "json"] ?? f.type) + (f.enum?.length ? `, one of: ${f.enum.join(", ")}` : "") + (f.strict ? ", strict" : "");

async function compare(s: SchemaSession, fields: Fields, vault: Record<string, VaultField>, records: { fields?: Record<string, unknown> }[]): Promise<FieldFinding[]> {
  const out: FieldFinding[] = [];
  for (const field in { ...fields, ...vault }) {
    const a = fields[field];
    const v = vault[field];
    let kind: FieldFinding["kind"] = "needed";
    let odd = 0;
    if (a) {
      const used = records.map((r) => r.fields?.[field]).filter((x) => x != null);
      // One value where the app expects a list, or the reverse.
      if (a.type !== "json") odd = used.filter((x) => Array.isArray(x) !== isMany(a)).length;
      if (v) {
        let bad = v.strict ? !takes(v, a) : v.indexed && !kindFits(v, a);
        // A link to a type whose parent the field names is taken too.
        for (const t of targets(a)) if (v.strict && !links(v, [t])) bad ||= !links(v, (t && (await effective(s, t))?.effective_parents) || []);
        kind = alike(v, a) ? "same" : bad ? "refuses" : "differs";
      }
      // Nobody declared it, but most records hold another shape: describing it the app's way would be untrue.
      else kind = odd * 2 > used.length ? "differs" : "undeclared";
    } else if (!v!.strict || !v!.required) continue; // A default doesn't help: the vault fills it in after it refuses.
    out.push({ field, kind, vault: (v ? words(v) : "not described") + (odd ? `; ${odd} differ` : ""), app: a && words(a) });
  }
  return out;
}

// ── reading the vault ───────────────────────────────────────────────────────────────────────────────────────

const typePath = (type: string) => `/api/types/${encodeURIComponent(type)}`;
/** The vault's own words for a refusal: each field's, when it names them. */
const said = (body: any): string => body?.violations?.map(said).join(" ") ?? body?.message ?? body?.error ?? "The vault refused.";

/** null: there is no such type. Throws "refused" when the vault says no, and "offline" when it can't be had just now. */
async function call(s: SchemaSession, method: string, path: string, sent?: unknown): Promise<any> {
  const { status, body } = await s.api(method, path, sent);
  if (status === 404 && (body as any)?.error_type === "tag_not_found") return null;
  const later = status === 429 || status > 501;
  if (status > 299) throw new ConnectError(later ? "offline" : "refused", later ? "Couldn't reach the vault." : said(body), status, body);
  return body;
}

const effective = (s: SchemaSession, type: string) => call(s, "GET", typePath(type) + "/effective");

/** One type's fields as the vault holds records to them, with those its parents give it. null: no such type. */
const look = async (s: SchemaSession, type: string): Promise<Record<string, VaultField> | null> =>
  (await call(s, "GET", typePath(type))) && (await effective(s, type))?.effective_fields;

const list = (s: SchemaSession, query: Record<string, string>) => call(s, "GET", `/api/records?${new URLSearchParams(query)}`);
const count = async (s: SchemaSession, query: Record<string, string>): Promise<number> => (await list(s, { ...query, "aggregate[op]": "count" }))[0].value;

/** Look, with GET only: what the vault has of each declared type, and how it differs from what the app expects. */
export async function inspect(s: SchemaSession, d: Declaration): Promise<Report> {
  check(d);
  const { level, types: held, owner } = s.reach();
  const seen: Record<string, string> = {};
  const types = await Promise.all(
    wanted(d).map(async ({ type, folder, fields }): Promise<TypeReport> => {
      const vault = await look(s, type);
      seen[type] = JSON.stringify(vault);
      const at: Record<string, string> = folder ? { path_prefix: folder } : {};
      // Only a whole-vault sign-in sees the records in the folder that aren't of the type.
      const around = folder ? (held === "all" ? await count(s, at) : null) : 0;
      // A key held to types is told "no such type" of one it can't see, so that isn't said to be missing.
      const hidden = !vault && ![held].flat().some((h) => h === "all" || `${type}/`.startsWith(`${h}/`));
      let all = hidden ? null : 0;
      let records = all;
      let found: FieldFinding[] = [];
      if (vault) {
        let page;
        [all, records, page] = await Promise.all([count(s, { type }), count(s, { type, ...at }), list(s, { type, ...at, limit: "50", include_body: "false" })]);
        found = await compare(s, fields, vault, page);
      }
      return {
        type,
        // same and undeclared are fine; differs, needed and refuses, before "s", are worth a note.
        state: !vault && !hidden ? "missing" : hidden || level === "read" ? "cannot-write" : found.every((f) => f.kind > "s") ? "fits" : "notes",
        records,
        elsewhere: all && all - records!,
        untyped: around && around - records!,
        fields: found,
      };
    }),
  );
  return { types, canChangeTypes: level === "read" || Array.isArray(held) || owner === false ? false : level === "admin" || null, seen };
}

// ── adding ──────────────────────────────────────────────────────────────────────────────────────────────────

/** A step with only some of its fields; no step when it has nothing left to do. */
function part(s: Step, keep: (field: string) => unknown): Step[] {
  const fields = { ...s.fields };
  for (const k in fields) if (!keep(k)) delete fields[k];
  return s.kind === "define" || Object.keys(fields).length ? [{ ...s, fields }] : [];
}

/** From inspect's report on this same declaration: the smallest additions that would make the vault's types say what the
 *  app knows. Sends nothing. A type of the person's own is only ever added when missing; `describeFields` also offers
 *  the fields it doesn't list. */
export function plan(r: Report, d: Declaration, o?: { describeFields?: boolean }): Plan {
  const steps = wanted(d).flatMap(({ type, fields, description, optional, own }, i): Step[] => {
    const t = r.types[i];
    if (t?.state === "missing") return optional ? [] : [{ kind: "define", type, description, fields }];
    return part({ kind: "add-fields", type, fields }, (k) => (own || o?.describeFields) && t?.fields.some((f) => f.field === k && f.kind === "undeclared"));
  });
  return { steps, seen: JSON.stringify(r.seen ?? {}) };
}

/** Do exactly this plan. Each type is looked at just before it is written, and again after. It throws when access has
 *  ended or the vault won't be read, unless something may have been written by then: that is in what it returns. */
export async function apply(s: SchemaSession, p: Plan): Promise<Applied> {
  for (const { type, fields } of p.steps) checkFields(type, fields);
  const seen = JSON.parse(p.seen);
  const out: Applied = { done: [], refused: [] };
  const moved = new ConnectError("changed", "Look again.");
  // Access has ended, or the vault answered and said no: neither is the vault being away.
  const final = (e: any) => /^(ended|refused)$/.test(e.code);
  let sent = false;
  for (const step of p.steps) {
    const { type, fields } = step;
    try {
      if (JSON.stringify(await look(s, type)) !== seen[type]) throw moved;
      sent = true;
      // Only a new type gets a description; undefined isn't sent.
      const lost = await call(s, "PUT", typePath(type), { description: (step as { description?: string }).description, fields }).then(() => moved, (e) => e);
      if (final(lost)) throw lost;
      // Written, or the answer was lost: look, don't repeat.
      const now = await look(s, type);
      if (!Object.keys(fields).every((k) => now?.[k] && alike(now[k], fields[k]!))) throw lost;
      seen[type] = JSON.stringify(now);
      out.done.push(step);
    } catch (e: any) {
      if (final(e) && !sent) throw e;
      const { types, owner } = s.reach();
      const no = e.status === 403;
      out.refused.push({
        step,
        why: no ? "needs-admin" : final(e) ? "refused" : e === moved ? "changed" : "offline",
        message: no && owner === false ? "Only the owner can add this." : no && Array.isArray(types) ? "Your key can't add this. Ask from Parachute, or sign in with the whole vault." : e.message,
      });
    }
  }
  return out;
}

/**
 * Look, ask, add. `ask` gets the plan and the report, and nothing is sent unless it answers true. It isn't asked when
 * there is nothing to add, or when this sign-in is known not to be allowed to (the report says so). If another app
 * changes a type meanwhile, what is still missing of what was agreed is added, and nothing more. If the vault
 * refuses or can't be reached, it throws the reason: `code` is the `why` of apply().
 */
export async function ensure(
  s: SchemaSession,
  d: Declaration,
  ask: (p: Plan, r: Report) => Promise<boolean>,
  o?: { describeFields?: boolean },
): Promise<Report> {
  let report = await inspect(s, d);
  let next = plan(report, d, o);
  if (!next.steps.length || report.canChangeTypes === false || !(await ask(next, report))) return report;
  for (let tries = 5; next.steps.length && tries--; ) {
    const { refused } = await apply(s, next);
    const no = refused.find((x) => x.why !== "changed");
    if (no) throw new ConnectError(no.why, no.message);
    report = await inspect(s, d);
    // Another app got there first: what is left of the same steps, and nothing the person hasn't agreed to.
    next = plan(report, d, { describeFields: true });
    next.steps = next.steps.flatMap((n) => refused.flatMap(({ step }) => (n.type === step.type && (n.kind === step.kind || n.kind !== "define") ? part(n, (k) => step.fields[k]) : [])));
  }
  return report;
}
