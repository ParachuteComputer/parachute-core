// @openparachute/connect/schema: look at a vault's types, say what fits, and add only what the person agrees to.
// It reads with GET, and its one write is PUT /api/types/<name> holding only fields the type lacks, and the parent the
// person chose for a type that wasn't there. It never changes, removes, renames or moves anything, and never touches a
// record.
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
  /** A type this one could go under, offered once: when the vault lacks this one and has that one. A hint, never a
   *  need: the person chooses, and the app works the same either way. */
  suggested_parent?: string;
  fields: Record<string, FieldSpec>;
}

/** Where a new type goes: under its suggested parent, whose fields and rules it then has, or on its own. */
export type Setup = "inherit" | "standalone";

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
  /** No two records may hold the same value: the vault refuses the second (409). */
  unique?: true;
  /** What the vault fills in when a new record leaves it out. */
  default?: unknown;
  /** Another type that has this name for something else. The vault would refuse the whole type over it, so plan() leaves
   *  the field out. It works anyway. */
  clash?: { type: string; vault: string };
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
  /** Of a missing type: only the fields with a `clash`. */
  fields: FieldFinding[];
  /** The suggested parent, when the type is missing and the vault has it: how the app's fields sit with the parent's,
   *  and the setup to offer first. `standalone` when a rule of the parent's would refuse what the app writes, or
   *  when only admin may put a type under it (its name has a domain). */
  parent?: { type: string; records: number; fields: FieldFinding[]; setup: Setup };
}

export interface Report {
  types: TypeReport[];
  /** May this sign-in add types and fields? null: can't tell until it is tried. */
  canChangeTypes: boolean | null;
  /** What inspect read of each type. plan() passes it on, and apply() compares. */
  seen?: Record<string, string>;
}

export type Step =
  | { kind: "define"; type: string; description: string; parent_names?: string[]; fields: Record<string, FieldSpec> }
  | { kind: "add-fields"; type: string; fields: Record<string, FieldSpec> };

export interface Plan {
  steps: Step[];
  /** What the steps leave out, in words for the screen: a field whose name another type has for something else, or, with
   *  no `field`, a type the app brings, which only an admin sign-in may add or change. The app works anyway. */
  left_out: { type: string; field?: string; message: string }[];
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
  unique?: boolean;
  default?: unknown;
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
  suggested_parent?: string;
  /** The app's own: its new fields are offered without being asked for. */
  own?: boolean;
}

const wanted = (d: Declaration): Wanted[] => [
  ...d.uses.map((u) => ({ ...u, description: u.label })),
  ...d.types.map((t) => ({ ...t, type: t.id, description: t.description ?? t.label, own: true })),
];

/** Has the name a domain: a dot before its first slash? */
const dotted = (type: string) => /^[^/]*\./.test(type);
/** `<authority>/<name>`: a domain reversed, then a name (the vault's core/src/type-names.ts). */
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const OWN = new RegExp(`^(?=[a-z].{0,127}$)${LABEL}(\\.${LABEL})+(/[a-z0-9][a-z0-9_-]*)+$`);

/** The vault reads `#contact` as `contact` in one call and not in the next. */
const NAME = /^[^#\s]/;

function check(d: Declaration): void {
  const rows = d.access?.map((a) => a.type);
  for (const { type, fields, optional, own, suggested_parent: up } of wanted(d)) {
    need(NAME.test(type), `${type}: not a type's name`);
    need(own ? OWN.test(type) : !dotted(type), `${type} has ${own ? "no domain, as dev.example.app/name has" : "a domain"}`);
    need(up === undefined || (typeof up === "string" && up !== type && NAME.test(up) && !/^parachute\//.test(up)), `${type}: suggested_parent is another type's name, and none of Parachute's`);
    need(d.uses.every((u) => u.type !== type || [undefined, up ?? u.suggested_parent].includes(u.suggested_parent)), `${type}: suggested_parent differs between its uses`);
    need(own || optional || !rows || rows.includes(type), `${type}: access and uses differ`);
    checkFields(type, fields);
  }
  for (const type of rows ?? []) need(!type || dotted(type) || /^parachute\//.test(type) || d.uses.some((u) => u.type === type), `${type}: access and uses differ`);
}

// ── comparing one field ─────────────────────────────────────────────────────────────────────────────────────

/** What an object has under a name of its own. Names come from the app and the vault, and one may be `constructor`: look
 *  each up with this, and gather them by spreading, or in an object without a prototype, so `__proto__` is kept too. */
const its = <T>(of: Record<string, T> | null | undefined, k: string): T | undefined => (of && Object.hasOwn(of, k) ? of[k] : undefined);

const isMany = (f: VaultField) => f.cardinality === "many" || f.type === "array";

/** Would the vault find the app's value the right kind of thing? */
function kindFits(v: VaultField, a: VaultField): boolean {
  // Without a type anything goes, but one value or many still counts where the vault says which.
  const any = !v.type || v.type === "json";
  if (any && !v.cardinality) return true;
  // A list takes any list, a number a whole one, and text a date or a link.
  return isMany(v) === isMany(a) && (any || v.type === a.type || v.type === "array" || (v.type === "number" ? a.type === "integer" : v.type === "string" && /date|ref/.test(a.type!)));
}

/** Would the vault take whatever the app writes there, were it strict? In doubt, no: a refused write loses the whole
 *  record. So it is no for a link to a type the field doesn't name (the vault also takes one whose parent it names), and
 *  for a list where the values are closed (which the vault, today, lets pass). */
function takes(v: VaultField, a: VaultField): boolean {
  const known = a.fields ?? {};
  const to = v.type === "reference" && v.target_types;
  return (
    kindFits(v, a) &&
    !v.enum?.length &&
    (!to || !!a.target_types?.every((t) => to.includes(t))) &&
    (v.open !== false || Object.keys(known).every((k) => its(v.fields, k))) &&
    Object.entries(v.fields ?? {}).every(([k, f]) => (its(known, k) ? takes(f, known[k]!) : !f.required))
  );
}

const alike = (v: VaultField, a: VaultField) => takes(v, a) && (!v.type || v.type === a.type);

/** For a person; a kind not here is its own word. */
const WORDS: Record<string, string> = { string: "text", integer: "whole number", boolean: "yes or no", reference: "link", array: "anything", json: "anything" };

const words = (f: VaultField): string =>
  (isMany(f) ? "list of " : "") + (WORDS[f.type ?? "json"] ?? f.type) + (f.enum?.length ? `, one of: ${f.enum.join(", ")}` : "") + (f.strict ? ", strict" : "") + (f.unique ? ", unique" : "") + (f.default != null ? `, default ${typeof f.default === "string" ? f.default : JSON.stringify(f.default)}` : "");

function compare(fields: Fields, vault: Record<string, VaultField>, records: { fields?: Record<string, unknown> }[]): FieldFinding[] {
  const out: FieldFinding[] = [];
  for (const field in { ...fields, ...vault }) {
    const a = its(fields, field);
    const v = its(vault, field)!;
    let kind: FieldFinding["kind"] = "needed";
    let odd = 0;
    if (a) {
      const used = records.map((r) => its(r.fields, field)).filter((x) => x != null);
      // One value where the app expects a list, or the reverse.
      if (a.type !== "json") odd = used.filter((x) => Array.isArray(x) !== isMany(a)).length;
      if (v) kind = alike(v, a) ? "same" : (v.strict ? !takes(v, a) : v.indexed && !kindFits(v, a)) ? "refuses" : "differs";
      // Nobody declared it, but most records hold another shape: describing it the app's way would be untrue.
      else kind = odd * 2 > used.length ? "differs" : "undeclared";
    } else if (!v!.strict || !v!.required) continue; // A default doesn't help: the vault fills it in after it refuses.
    out.push({ field, kind, vault: (v ? words(v) : "not described") + (odd ? `; ${odd} differ` : ""), app: a && words(a), ...(v?.unique && { unique: true }), ...(v?.default != null && { default: v.default }) });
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

/** One type: its fields as the vault holds records to them, with those its parents give it, and its parents. null: no
 *  such type. */
const look = async (s: SchemaSession, type: string): Promise<{ fields: Record<string, VaultField>; parents: string[] } | null> => {
  const own = await call(s, "GET", typePath(type));
  const all = own && (await call(s, "GET", typePath(type) + "/effective"))?.effective_fields;
  // A vault up to 0.9.1 leaves a default out of /effective, and fills in only the type's own.
  for (const k in all) if (its<VaultField>(own.fields, k)?.default !== undefined) all[k].default = own.fields[k].default;
  return all ? { fields: all, parents: own.parent_names ?? [] } : null;
};

/** Nothing to say of it to the person: as the app expects or undeclared, and not held to one record or filled in. */
const plain = (f: FieldFinding): boolean => f.kind > "s" && !f.unique && f.default === undefined;

const list = (s: SchemaSession, query: Record<string, string>) => call(s, "GET", `/api/records?${new URLSearchParams(query)}`);
const count = async (s: SchemaSession, query: Record<string, string>): Promise<number> => (await list(s, { ...query, "aggregate[op]": "count" }))[0].value;

/** Look, with GET only: what the vault has of each declared type, and how it differs from what the app expects. */
export async function inspect(s: SchemaSession, d: Declaration): Promise<Report> {
  check(d);
  const { level, types: held, owner } = s.reach();
  const canChangeTypes = level === "read" || Array.isArray(held) || owner === false ? false : level === "admin" || null;
  const seen: Record<string, string> = Object.create(null);
  let all: Promise<{ name: string; origin?: string; fields?: Record<string, VaultField> | null }[]>;
  /** Say which of these undescribed fields the vault would refuse to have described: one name is one kind of value across
   *  its types, indexed in all or in none (its collectCrossTagFieldViolations). */
  const clashing = async (type: string, fields: Fields, found: FieldFinding[]): Promise<FieldFinding[]> => {
    if (canChangeTypes !== false && found.length)
      for (const o of await (all ??= call(s, "GET", "/api/types?include_schema=true&include_hidden=true")))
        for (const f of found) {
          const v = its(o.fields, f.field);
          if (v && !f.clash && o.name !== type && o.origin !== "builtin" && (v.type !== fields[f.field]!.type || v.indexed)) f.clash = { type: o.name, vault: words(v) + (v.indexed ? ", indexed" : "") };
        }
    return found.filter((f) => f.clash);
  };
  // Each type is looked at once, whoever names it: what is said of it and what `seen` holds are then one state.
  const looks: Record<string, ReturnType<typeof look>> = Object.create(null);
  const once = (type: string) => (looks[type] ??= look(s, type).then((now) => ((seen[type] = JSON.stringify(now)), now)));
  const declared = wanted(d);
  const types = await Promise.all(
    declared.map(async ({ type, folder, fields }): Promise<TypeReport> => {
      const vault = (await once(type))?.fields;
      const at: Record<string, string> = folder ? { path_prefix: folder } : {};
      // Only a whole-vault sign-in sees the records in the folder that aren't of the type.
      const around = folder ? (held === "all" ? await count(s, at) : null) : 0;
      // A key held to types is told "no such type" of one it can't see, so that isn't said to be missing. Nor is a name
      // under one of its types (`recipe/diary`): the vault hides that one when a parent of it is out of the key's reach.
      const hidden = !vault && held !== "all" && !(Array.isArray(held) && held.includes(type));
      let total = hidden ? null : 0;
      let records = total;
      let found: FieldFinding[] = [];
      if (vault) {
        let page;
        [total, records, page] = await Promise.all([count(s, { type }), count(s, { type, ...at }), list(s, { type, ...at, limit: "50", include_body: "false" })]);
        found = compare(fields, vault, page);
        await clashing(type, fields, found.filter((f) => f.kind === "undeclared"));
      }
      let parent: TypeReport["parent"];
      if (!vault && !hidden) {
        found = await clashing(type, fields, compare(fields, {}, []));
        // A suggestion that is a plain tag here (422) is no type to go under.
        // The type is one, however many folders it is used in: one parent, and one setup, that suits each use.
        const uses = declared.filter((w) => w.type === type);
        const name = uses.find((w) => w.suggested_parent)?.suggested_parent;
        const up = name && (await once(name).catch((e) => { if (e.status !== 422) throw e; }));
        if (up) {
          const refuses = uses.some((w) => compare(w.fields, up.fields, []).some((f) => /^[rn]/.test(f.kind)));
          parent = { type: name, records: await count(s, { type: name }), fields: compare(fields, up.fields, []), setup: (dotted(name) && !canChangeTypes) || refuses ? "standalone" : "inherit" };
        }
      }
      return {
        type,
        state: !vault && !hidden ? "missing" : hidden || level === "read" ? "cannot-write" : found.every(plain) ? "fits" : "notes",
        records,
        elsewhere: total && total - records!,
        untyped: around && around - records!,
        fields: found,
        ...(parent && { parent }),
      };
    }),
  );
  return { types, canChangeTypes, seen };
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
 *  the fields it doesn't list. `setup` is the person's choice for a missing type with a suggested parent, by its name;
 *  without one, the report's own. Under the parent, the fields the parent has, or gets by this plan, are left to it. */
export function plan(r: Report, d: Declaration, o?: { describeFields?: boolean; setup?: Record<string, Setup> }): Plan {
  const left_out: Plan["left_out"] = [];
  /** What the steps so far say each field is: the vault has none of it yet, and would refuse the later type whole. */
  const told: Record<string, { type: string; as: FieldSpec }[]> = Object.create(null);
  const steps: Step[] = [];
  const declared = wanted(d);
  const rows = declared.map((w, i) => {
    const t = r.types[i];
    const missing = t?.state === "missing";
    return { ...w, t, missing, up: missing && (its(o?.setup, w.type) ?? t.parent?.setup) === "inherit" ? t.parent : undefined };
  });
  // Parents first: a type made under one then has what the plan adds there.
  const isUp = (type: string) => +rows.some((w) => w.up?.type === type);
  rows.sort((a, b) => isUp(b.type) - isUp(a.type)).forEach(({ type, fields, description, own, t, missing, up }) => {
    if (missing ? declared.every((w) => w.type !== type || w.optional) : !own && !o?.describeFields) return;
    const undeclared = (of: { fields: FieldFinding[] } | undefined, k: string) => of?.fields.find((f) => f.field === k && f.kind === "undeclared");
    const step: Step = missing ? { kind: "define", type, description: declared.find((w) => w.type === type && !w.optional)!.description, ...(up && { parent_names: [up.type] }), fields } : { kind: "add-fields", type, fields };
    const lacks = (k: string) => (missing ? !up || undeclared(up, k) : undeclared(t, k));
    if (own && !r.canChangeTypes) {
      if (missing || Object.keys(fields).some(lacks)) left_out.push({ type, message: `Only an admin sign-in can ${missing ? "add" : "change"} ${type}. It works anyway.` });
      return;
    }
    const [next] = part(step, (k) => {
      if (!lacks(k)) return false;
      const as = fields[k]!;
      const said = (told[k] ??= []);
      // Said already of the type itself, or of the parent whose fields it gets.
      const had = said.find((x) => x.type === type || x.type === up?.type);
      const mine = had?.type === type;
      // The type's first use to name a field has the say, and here that left it out.
      if (!mine && left_out.some((x) => x.type === type && x.field === k)) return false;
      const other = had ? !alike(had.as, as) && had : said.find((x) => x.as.type !== as.type);
      const clash = (!had && undeclared(t, k)?.clash) || (other && { type: other.type, vault: words(other.as) });
      if (clash) left_out.push({ type, field: k, message: `${mine ? `${type} lists ${k} as ${clash.vault}, and ${description} has it as` : `${type} won't list ${k}: ${clash.type} has it as ${clash.vault}, and here it is`} ${words(as)}. It works anyway.` });
      else if (!had) said.push({ type, as });
      return !clash && !had;
    });
    // A type is made once: another use of it, in another folder, only adds its fields.
    const made = missing && steps.find((x) => x.type === type);
    if (made) made.fields = { ...made.fields, ...next!.fields };
    else if (next) steps.push(next);
  });
  return { steps, left_out, seen: JSON.stringify(r.seen ?? {}) };
}

/** Do exactly this plan. Each type is looked at just before it is written, and again after. A type that is there is only
 *  ever given fields it lacks, whatever else its step holds. A vault after 0.9.1 keeps a type or a field that someone else
 *  makes in between (`if_exists`, `if_field_exists`). It throws when access has ended or the vault won't be read, unless
 *  something may have been written by then: that is in what it returns. */
export async function apply(s: SchemaSession, p: Pick<Plan, "steps" | "seen">): Promise<Applied> {
  for (const { type, fields } of p.steps) checkFields(type, fields);
  const seen = JSON.parse(p.seen);
  const out: Applied = { done: [], refused: [] };
  const moved = new ConnectError("changed", "Look again.");
  // Access has ended, or the vault answered and said no: neither is the vault being away.
  const final = (e: any) => /^(ended|refused)$/.test(e.code);
  let sent = false;
  for (const step of p.steps) {
    const { type, fields } = step;
    const define = step.kind === "define";
    const { description, parent_names } = define ? step : ({} as { description?: string; parent_names?: string[] });
    const clash = (now: Awaited<ReturnType<typeof look>>, lacking: boolean) => Object.keys(fields).some((k) => (its(now?.fields, k) ? !alike(now!.fields[k]!, fields[k]!) : lacking));
    try {
      // The plan left to the parent what it was to add there.
      if (out.refused.some((x) => parent_names?.includes(x.step.type))) throw moved;
      const before = await look(s, type);
      const parents = await Promise.all((parent_names ?? []).map((p) => look(s, p)));
      if (JSON.stringify(before) !== seen[type] || (define && before) || clash(before, false) || parents.some((p, i) => !p || JSON.stringify(p) !== seen[parent_names![i]!])) throw moved;
      // What the type has already isn't sent: that would replace how the person describes it.
      const lacks = Object.fromEntries(Object.entries(fields).filter(([k]) => !its(before?.fields, k)));
      if (!define && !Object.keys(lacks).length) {
        out.done.push(step);
        continue;
      }
      sent = true;
      // Only a new type gets a description and a parent; undefined isn't sent.
      const lost = await call(s, "PUT", typePath(type) + `?if_${define ? "" : "field_"}exists=error`, { description, parent_names, fields: lacks }).then((told) => told && moved, (e) => e);
      // null: the type is gone, so nothing was written, whatever someone makes by that name next.
      if (!lost || /^(type|field)_exists$/.test(lost.body?.error_type)) throw moved;
      if (final(lost)) throw lost;
      // Written, or the answer was lost: look, don't repeat. A type someone else made meanwhile may have the fields and
      // not the parent.
      const now = await look(s, type);
      if (!now || clash(now, true) || (define && `${now.parents}` !== `${parent_names ?? []}`)) throw lost;
      // What someone else changed at the same moment is still news to a later step.
      const had: Record<string, VaultField> = Object.assign(Object.create(null), ...parents.map((p) => p!.fields), before?.fields);
      const ours = (k: string, v = its(now.fields, k)) => JSON.stringify(v) === JSON.stringify(its(had, k)) || (!its(had, k) && its(fields, k) && !(v!.strict || v!.required || v!.unique || v!.indexed || v!.default !== undefined));
      if ((define || `${now.parents}` === `${before!.parents}`) && Object.keys({ ...had, ...now.fields }).every((k) => ours(k))) seen[type] = JSON.stringify(now);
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
 * Look, ask, add. `ask` gets the plan and the report, and nothing is sent unless it answers true, or with the person's
 * `setup` for a missing type whose suggested parent is there (`{ contact: "standalone" }`). It isn't asked when
 * there is nothing to add, or when this sign-in is known not to be allowed to (the report says so). If another app
 * changes a type meanwhile, what is still missing of what was agreed is added, and nothing more; `ask` is called again
 * only when the parent agreed to is gone, or has come to differ from what the app writes, or to refuse or fill in a
 * value. It asks five times at most, and tries five times after each yes; then the report says what is still
 * missing. If the vault refuses or can't be reached, it throws the reason: `code` is the `why` of apply().
 */
export async function ensure(
  s: SchemaSession,
  d: Declaration,
  ask: (p: Plan, r: Report) => Promise<boolean | Record<string, Setup>>,
  o?: { describeFields?: boolean },
): Promise<Report> {
  let report = await inspect(s, d);
  let next = plan(report, d, o);
  /** Ask about `next`, and make it what was answered. false: not now. */
  const agreed = async (build: (setup: Record<string, Setup>) => Plan): Promise<boolean> => {
    const yes = await ask(next, report);
    if (yes && yes !== true) next = build(yes);
    return !!yes;
  };
  if (!next.steps.length || report.canChangeTypes === false || !(await agreed((setup) => plan(report, d, { ...o, setup })))) return report;
  /** What the person was told of the parent of a missing type. */
  const told = (r: Report, type: string) => r.types.flatMap((t) => (t.type === type && t.parent?.fields.filter((f) => !plain(f)).map((f) => JSON.stringify(f))) || []);
  let shown = report;
  let asks = 5;
  for (let tries = 5; next.steps.length && tries--; ) {
    const { refused } = await apply(s, next);
    // If access has ended, or the vault is away, looking again says so.
    report = await inspect(s, d);
    const no = refused.find((x) => x.why !== "changed");
    if (no) throw new ConnectError(no.why, no.message);
    // Another app got there first: what is left of the same steps, and nothing the person hasn't agreed to.
    const under = (x: Step) => (x.kind === "define" && x.parent_names?.[0]) || "";
    // Under a parent that has since become another thing to agree to, or is gone, there is no yes yet.
    const gone = (type: string) => report.types.some((t) => t.type === type && t.state === "missing" && !t.parent);
    const news = refused.map((x) => x.step).filter((x) => under(x) && (gone(x.type) || told(report, x.type).some((f) => !told(shown, x.type).includes(f)))).map((x) => x.type);
    // A parent that never stops changing isn't asked about for ever: what is under it is left, and the rest goes on.
    const asking = news.length > 0 && --asks > 0;
    // Asked again, they are shown each type to make in full, and that is what is written.
    // Only the refused types are planned again, so one that wasn't offered can't take a field name from one that was.
    const again = (type: string) => refused.some((x) => x.step.type === type) && (asking || !news.includes(type));
    const build = (setup: Record<string, Setup>): Plan => {
      const left = plan({ ...report, types: report.types.filter((t) => again(t.type)) }, { uses: d.uses.filter((u) => again(u.type)), types: d.types.filter((t) => again(t.id)) }, { describeFields: true, setup: { ...Object.fromEntries(refused.filter(({ step }) => !news.includes(step.type)).map(({ step }) => [step.type, under(step) ? "inherit" : "standalone"] as const)), ...setup } });
      left.steps = left.steps.flatMap((n) => (asking && n.kind === "define" && refused.some(({ step }) => step.type === n.type && step.kind === "define") ? [n] : refused.flatMap(({ step }) => (n.type === step.type && (n.kind !== "define" || (n.kind === step.kind && under(n) === under(step))) ? part(n, (k) => its(step.fields, k)) : []))));
      return left;
    };
    next = build({});
    if (asking) {
      if (!(await agreed(build))) return report;
      shown = report;
      tries = 5; // each yes gets its own
    }
  }
  return report;
}
