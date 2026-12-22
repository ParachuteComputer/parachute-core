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
/** A field as the vault may hold it. */
interface VaultField extends Omit<Partial<FieldSpec>, "fields"> {
  many?: boolean;
  target_tags?: string[];
  enum?: unknown[];
  strict?: boolean;
  required?: boolean;
  indexed?: boolean;
  open?: boolean;
  default?: unknown;
  fields?: Record<string, VaultField>;
}

// ── the declaration ─────────────────────────────────────────────────────────────────────────────────────────

const KEYS = ["type", "cardinality", "description", "target_types", "fields"];

const need = (ok: unknown, message: string): void => {
  if (!ok) throw new ConnectError("bad_declaration", message);
};

function checkFields(where: string, fields: Fields = {}): void {
  for (const [name, f] of Object.entries(fields)) {
    const at = `${where}.${name}`;
    // strict, required and unique can make a write fail; indexed and default bind records that aren't the app's; an
    // enum puts a warning on every value the app didn't think of.
    for (const k in f) need(KEYS.includes(k), `${at}: an app may not set ${k}`);
    checkFields(at, f.fields);
  }
}

/** Has the name a domain: a dot before its first slash? */
const dotted = (type: string) => /^[^/]*\./.test(type);

function check({ uses, types, access }: Declaration): void {
  const rows = access?.map((a) => a.type);
  for (const { type, optional, fields } of uses) {
    need(!dotted(type), `${type} belongs in types`);
    need(!rows || optional || rows.includes(type), `${type}: access and uses differ`);
    checkFields(type, fields);
  }
  for (const { id, fields } of types) {
    need(dotted(id), `${id} has no domain`);
    checkFields(id, fields);
  }
  for (const type of rows ?? []) need(!type || dotted(type) || /^parachute\//.test(type) || uses.some((u) => u.type === type), `${type}: access and uses differ`);
}

// ── comparing one field ─────────────────────────────────────────────────────────────────────────────────────

const isMany = (f: VaultField) => !!f.many || f.cardinality === "many" || f.type === "array";

/** Would the vault find the app's value the right kind of thing? */
function kindFits(v: VaultField, a: VaultField): boolean {
  if (!v.type || v.type === "json") return true;
  // A list takes any list, and a number a whole one.
  return isMany(v) === isMany(a) && (v.type === a.type || v.type === "array" || (a.type === "integer" && v.type === "number"));
}

/** Would the vault take whatever the app writes there, were it strict? */
function takes(v: VaultField, a: VaultField): boolean {
  const to = v.target_types ?? v.target_tags;
  const known = a.fields ?? {};
  return (
    kindFits(v, a) &&
    !v.enum?.length &&
    (!to?.length || !!a.target_types?.every((t) => to.includes(t))) &&
    (v.open !== false || Object.keys(known).every((k) => v.fields?.[k])) &&
    Object.entries(v.fields ?? {}).every(([k, f]) => (known[k] ? takes(f, known[k]) : !f.required))
  );
}

const alike = (v: VaultField, a: VaultField) => takes(v, a) && (!v.type || (v.type === a.type));

/** For a person; a kind not here is its own word. */
const WORDS: Record<string, string> = { string: "text", integer: "whole number", boolean: "yes or no", reference: "link", array: "anything", json: "anything" };

const words = (f: VaultField): string =>
  [(isMany(f) ? "list of " : "") + (WORDS[f.type ?? "json"] ?? f.type), f.enum?.length && `one of: ${f.enum.join(", ")}`, f.required && "required", f.strict && "strict"]
    .filter(Boolean)
    .join(", ");

function compare(fields: Fields, vault: Record<string, VaultField>, records: { fields?: Record<string, unknown> }[]): FieldFinding[] {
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
      if (v) kind = alike(v, a) ? "same" : (v.strict && !takes(v, a)) || (v.indexed && !kindFits(v, a)) ? "refuses" : "differs";
      // Nobody declared it, but most records hold another shape: describing it the app's way would be untrue.
      else kind = odd * 2 > used.length ? "differs" : "undeclared";
    } else if (!v!.strict || !v!.required || v!.default !== undefined) continue;
    out.push({ field, kind, vault: (v ? words(v) : "not described") + (odd ? `; another shape in ${odd}` : ""), app: a && words(a) });
  }
  return out;
}

// ── reading the vault ───────────────────────────────────────────────────────────────────────────────────────

const typePath = (type: string) => `/api/types/${encodeURIComponent(type)}`;
const later = (status: number) => status === 429 || status > 501;
/** The vault's own words for a refusal: each field's, when it names them. */
const said = (body: any): string => body?.violations?.map(said).join(" ") ?? body?.message ?? body?.error ?? "";

/** null: there is no such thing. */
async function get(s: SchemaSession, path: string): Promise<any> {
  const { status, body } = await s.api("GET", path);
  if (status === 404 && /types/.test(path)) return null;
  if (status !== 200) throw new ConnectError(later(status) ? "offline" : "refused", `The vault answered ${status}`, status, body);
  return body;
}

/** One type's fields as they are now, with those its parents give it. null: no such type. */
async function look(s: SchemaSession, type: string): Promise<Record<string, VaultField> | null> {
  const t = await get(s, typePath(type));
  return t && { ...(await get(s, `${typePath(type)}/effective`))?.effective_fields, ...t.fields };
}

const list = (s: SchemaSession, query: Record<string, string>) => get(s, `/api/records?${new URLSearchParams(query)}`);
const count = async (s: SchemaSession, query: Record<string, string>): Promise<number> => (await list(s, { ...query, "aggregate[op]": "count" }))[0].value;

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

/** Look, with GET only: what the vault has of each declared type, and how it differs from what the app expects. */
export async function inspect(s: SchemaSession, d: Declaration): Promise<Report> {
  check(d);
  const { level, types: held, owner } = s.reach();
  const limited = Array.isArray(held);
  const seen: Record<string, string> = {};
  const types = await Promise.all(
    wanted(d).map(async ({ type, folder, fields }): Promise<TypeReport> => {
      const vault = await look(s, type);
      seen[type] = JSON.stringify(vault);
      const at: Record<string, string> = folder ? { path_prefix: folder } : {};
      // Only a whole-vault sign-in sees the records in the folder that aren't of the type.
      const around = !folder ? 0 : held === "all" ? await count(s, at) : null;
      // A limited key is told "no such type" of one it can't see, so that isn't said to be missing.
      const hidden = !vault && limited && !held.some((h) => `${type}/`.startsWith(`${h}/`));
      let all = hidden ? null : 0;
      let records = all;
      let found: FieldFinding[] = [];
      if (vault) {
        let page;
        [all, records, page] = await Promise.all([count(s, { type }), count(s, { type, ...at }), list(s, { type, ...at, limit: "50", include_body: "false" })]);
        found = compare(fields, vault, page.records ?? page);
      }
      return {
        type,
        state:
          hidden || (vault && level === "read") ? "cannot-write" : !vault ? "missing" : found.every((f) => /same|und/.test(f.kind)) ? "fits" : "notes",
        records,
        elsewhere: all && all - records!,
        untyped: around && around - records!,
        fields: found,
      };
    }),
  );
  return { types, canChangeTypes: level === "read" || limited || owner === false ? false : level === "admin" || null, seen };
}

// ── adding ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The smallest additions that would make the vault's types say what the app knows. Sends nothing. A type of the
 *  person's own is only ever added when missing; `describeFields` also offers the fields it doesn't list. */
export function plan(r: Report, d: Declaration, o?: { describeFields?: boolean }): Plan {
  check(d);
  const steps = wanted(d).flatMap(({ type, fields, description, optional, own }): Step[] => {
    const t = r.types.find((x) => x.type === type);
    if (t?.state === "missing") return optional ? [] : [{ kind: "define", type, description, fields }];
    const add = own || o?.describeFields ? (t?.fields.filter((f) => f.kind === "undeclared") ?? []) : [];
    return add.length ? [{ kind: "add-fields", type, fields: Object.fromEntries(add.map(({ field }) => [field, fields[field]!])) }] : [];
  });
  return { steps, seen: JSON.stringify(r.seen ?? {}) };
}

/** undefined: the vault couldn't be reached, so nobody knows whether it happened. */
const reached = <T>(p: Promise<T>): Promise<T | undefined> =>
  p.catch((e): undefined => {
    // Access has ended, or a bug: neither is the vault being away.
    if (!e.code || e.code === "ended") throw e;
  });

/** Do exactly this plan. Each type is looked at just before it is written, and again after. */
export async function apply(s: SchemaSession, p: Plan): Promise<Applied> {
  for (const step of p.steps) checkFields(step.type, step.fields);
  const seen = JSON.parse(p.seen);
  const out: Applied = { done: [], refused: [] };
  for (const step of p.steps) {
    const { type, fields } = step;
    let why: Applied["refused"][number]["why"] | undefined;
    let message = "";
    const before = await reached(look(s, type));
    if (before === undefined) why = "offline";
    else if (JSON.stringify(before) !== seen[type]) why = "changed";
    else {
      const r = await reached(s.api("PUT", typePath(type), step.kind === "define" ? { description: step.description, fields } : { fields }));
      const status = r?.status ?? 503;
      if (status === 403) {
        const { types, owner } = s.reach();
        why = "needs-admin";
        message = owner === false ? "Only the owner can add this." : Array.isArray(types) ? "Your key can't add this. Ask from Parachute, or sign in with the whole vault." : said(r!.body);
      } else if (status > 299 && !later(status)) {
        why = "refused";
        message = said(r!.body);
      } else {
        // Written, or the answer was lost: look, don't repeat.
        const now = await reached(look(s, type));
        if (!now || !Object.keys(fields).every((k) => now[k] && alike(now[k], fields[k]!))) why = now !== undefined && status < 300 ? "changed" : "offline";
      }
    }
    if (why) out.refused.push({ step, why, message: message || `${type}: ${why}. Look again.` });
    else out.done.push(step);
  }
  return out;
}

/**
 * Look, ask, add. `ask` gets the plan and the report, and nothing is sent unless it answers true. It isn't asked when
 * there is nothing to add, or when this sign-in is known not to be allowed to (the report says so). If another app
 * changes a type meanwhile, what is still missing of what was agreed is added, and nothing more. If the vault refuses
 * or can't be reached, it throws the reason.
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
    report = await inspect(s, d);
    const moved: Step[] = [];
    for (const { step, why, message } of refused) {
      if (why === "needs-admin") report.canChangeTypes = false;
      else if (why === "changed") moved.push(step);
      else throw new ConnectError(why, message);
    }
    // Another app got there first: what is left of the same steps, and nothing the person hasn't agreed to.
    next = plan(report, d, { describeFields: true });
    next.steps = next.steps.filter((n) => moved.some((a) => a.type === n.type && [n.kind, "define"].includes(a.kind) && Object.keys(n.fields).every((k) => a.fields[k])));
  }
  return report;
}
