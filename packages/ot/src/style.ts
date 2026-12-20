/**
 * Cell styles (spec 02 §2.3).
 *
 * `normStyle` is what Univer keeps of a style object when it stores one: the same key and value white lists, the
 * same coupling of the text colour into the decorations. Everything the model holds or an operation carries is
 * in that form, so that Univer stores exactly what the model says (REQ-M35).
 *
 * A Univer style object becomes a flat map so that concurrent edits of different style aspects merge:
 *   - every top-level key is one entry, except
 *   - `bd` is split per side into `bd.t`, `bd.r`, ...
 *   - `cl`, `ul`, `ol`, `st` are kept together under one entry (TEXT_GROUP_KEY), because Univer couples them:
 *     when a text colour is present, the decorations take that colour.
 */
import type { Json, JsonObject } from './json';
import type { Props } from './types';
import { admits, canonEqual, cloneJson, compact, hasOwn, isObject, setOwn, unsignedZero } from './json';
import { STYLE_FIELD_ROOM } from './types';

export const TEXT_GROUP_KEY = '$tx';
export const TEXT_GROUP_MEMBERS = ['cl', 'ul', 'ol', 'st'] as const;
const TEXT_DECORATION_KEYS = ['ul', 'ol', 'st'] as const;
const BORDER_PREFIX = 'bd.';

/*
 * Univer 1.6.3, Apache-2.0. Key lists: `STYLE_KEYS`, `TEXT_DECORATION_KEYS`, `COLOR_STYLE_KEYS`, `BORDER_STYLE_KEYS`,
 * `BORDER_KEYS`, `TEXT_ROTATION_KEYS`, `PADDING_KEYS` in `@univerjs/core` (lib/es/index.js). Sanitisers:
 * `sanitizeStyleValue`, `sanitizeFixedShapeObject`, `sanitizeMappedObject`, `sanitizeNumberFormat`, `mergeStyle`
 * and `handleStyle` in `@univerjs/sheets` (lib/es/plugin-CdmeemCx.js).
 */
export const STYLE_KEYS = [
    'ff', 'eastAsiaFontFamily', 'fs', 'it', 'bl', 'ul', 'bbl', 'st', 'ol', 'bg', 'bd', 'cl', 'va', 'n', 'stf', 'tr', 'td', 'ht', 'vt', 'tb', 'pd',
] as const;
const DECORATION_FIELDS = ['s', 'c', 'cl', 't'] as const;
const COLOR_FIELDS = ['rgb', 'th'] as const;
const BORDER_STYLE_FIELDS = ['s', 'cl'] as const;
export const BORDER_SIDES = ['t', 'r', 'b', 'l', 'tl_br', 'tl_bc', 'tl_mr', 'bl_tr', 'ml_tr', 'bc_tr'] as const;
const ROTATION_FIELDS = ['a', 'v'] as const;
const PADDING_FIELDS = ['t', 'r', 'b', 'l'] as const;

/**
 * What `compact` keeps of `fixedShape(v, fields, nested)` (Univer's `sanitizeFixedShapeObject`, 02 §2.3), made in one
 * walk. A field is read as extraction reads values from outside: plain JSON within the room of a style field, the same
 * wherever the style is (`cleanJson`, 02 REQ-M42); a field that is not plain JSON is no field. Compacting what
 * `cleanJson` keeps within a room is compacting the field within that room, so each field is compacted where it is
 * read, once. With `colour`, the field `cl` takes the shape of a colour when it has one (the nested sanitiser of
 * `fixedShape`): in the place of the field when the field is plain JSON, else after the other fields, where
 * `fixedShape` puts it. Undefined when nothing is left (for null too, which `compact` drops).
 *
 * R11T-A1 (round 11 reviewer A): the pipeline as 02 §2.3 writes it, run as written (sanitise into copies, copy the text
 * colour into each decoration, compact the four copies, `normTextGroup`'s `canon` texts), walked a colour of many keys
 * some eight times and sorted its keys in up to eleven `canon` texts; a refused text group of one colour took 4.46
 * times REQ-M53's statement through a room. The value, the order of its keys included, is the same.
 */
function shape(v: Json, fields: readonly string[], colour: boolean): JsonObject | undefined {
    if (!isObject(v)) return undefined;
    const out: JsonObject = {};
    let has = false;
    let after: JsonObject | undefined;
    for (const k of fields) {
        if (!hasOwn(v, k)) continue;
        const x = v[k]!;
        let c: Json | undefined;
        if (colour && k === 'cl' && colourGiven(x)) {
            if (!admits(x)) {
                after = colourOf(x);
                continue;
            }
            c = colourOf(x);
        } else if (admits(x)) {
            c = compact(x, STYLE_FIELD_ROOM);
        }
        if (c !== undefined) {
            out[k] = c;
            has = true;
        }
    }
    if (after !== undefined) {
        out.cl = after;
        has = true;
    }
    return has ? out : undefined;
}

/** Whether Univer's `sanitizeFixedShapeObject` gives a colour anything (null too): `fixedShape(x, [rgb, th])` is not undefined. */
function colourGiven(x: Json): boolean {
    if (x === null) return true;
    if (!isObject(x)) return false;
    return (hasOwn(x, 'rgb') && admits(x.rgb)) || (hasOwn(x, 'th') && admits(x.th));
}

/** a colour as `compact` leaves it */
const colourOf = (x: Json): JsonObject | undefined => shape(x, COLOR_FIELDS, false);

/**
 * A decoration (`ul`, `ol`, `st`) as `compact` leaves `{ ...decoration(v), cl: colour }`, where `colour` is the text
 * colour as `compact` leaves it (`mergeStyle`, 02 §2.3: the text colour goes into every decoration that is set, a null
 * colour takes theirs away). The decoration's own colour is not read: the text colour takes its place. The colour
 * object itself goes in, so the group's colour and its decorations' are one object (nothing writes into a value of the
 * model, 02 §9); the old copy of it in each decoration was walked and compacted once more each.
 */
function decorationWith(v: Json, colour: JsonObject | undefined): JsonObject | undefined {
    if (!isObject(v)) return undefined;
    const out: JsonObject = {};
    // whether `decoration(v)` is an object: some field is there
    let set = false;
    for (const k of DECORATION_FIELDS) {
        if (!hasOwn(v, k)) continue;
        const x = v[k]!;
        if (k === 'cl') {
            // in the place of the field when it is plain JSON, else after the others (assigning it again below keeps the place)
            if (admits(x)) {
                set = true;
                if (colour !== undefined) out.cl = colour;
            } else if (colourGiven(x)) {
                set = true;
            }
            continue;
        }
        if (!admits(x)) continue;
        set = true;
        const c = compact(x, STYLE_FIELD_ROOM);
        if (c !== undefined) out[k] = c;
    }
    if (!set) return undefined;
    if (colour !== undefined) out.cl = colour;
    return Object.keys(out).length ? out : undefined;
}

/** `sanitizeMappedObject` over the border sides, as `compact` leaves it. */
function borderOf(v: Json): JsonObject | undefined {
    if (!isObject(v)) return undefined;
    const out: JsonObject = {};
    let has = false;
    for (const side of BORDER_SIDES) {
        if (!hasOwn(v, side)) continue;
        const s = shape(v[side]!, BORDER_STYLE_FIELDS, true);
        if (s !== undefined) {
            out[side] = s;
            has = true;
        }
    }
    return has ? out : undefined;
}

/** `sanitizeNumberFormat`: only `{pattern: string}`. */
const numberFormatOf = (v: Json): JsonObject | undefined => (isObject(v) && hasOwn(v, 'pattern') && typeof v.pattern === 'string' ? { pattern: v.pattern } : undefined);

/** `sanitizeStyleValue` of any other key, as `compact` leaves it: a string, a boolean or a number JSON can hold (02 REQ-M42, -0 is 0) */
const scalarOf = (v: Json): Json | undefined =>
    typeof v === 'string' || typeof v === 'boolean' ? v : typeof v === 'number' && Number.isFinite(v) ? unsignedZero(v) : undefined;

/**
 * The normal form of a Univer style object (REQ-M35): what `mergeStyle` + `handleStyle` store when the style is
 * written to an unstyled cell, then `compact` (no null members, no empty objects). Returns undefined for no style.
 * Idempotent; does not depend on the order of the keys. Made as 02 §2.3 writes it, each value read and compacted once
 * (`shape`): the text colour, when sanitising gives it anything, goes into every decoration that is set
 * (`decorationWith`).
 */
export function normStyle(style: Json | undefined): JsonObject | undefined {
    if (!isObject(style)) return undefined;
    // mergeStyle: when sanitising gives the text colour anything (null too), it goes into every decoration that is set
    const merged = hasOwn(style, 'cl') && colourGiven(style.cl!);
    const colour = merged ? colourOf(style.cl!) : undefined;
    const out: JsonObject = {};
    let has = false;
    for (const k of STYLE_KEYS) {
        if (!hasOwn(style, k)) continue;
        const v = style[k]!;
        let c: Json | undefined;
        switch (k) {
            case 'ul':
            case 'st':
            case 'ol':
                c = merged ? decorationWith(v, colour) : shape(v, DECORATION_FIELDS, true);
                break;
            case 'bbl':
                c = shape(v, DECORATION_FIELDS, true);
                break;
            case 'cl':
                c = colour;
                break;
            case 'bg':
                c = colourOf(v);
                break;
            case 'bd':
                c = borderOf(v);
                break;
            case 'tr':
                c = shape(v, ROTATION_FIELDS, false);
                break;
            case 'pd':
                c = shape(v, PADDING_FIELDS, false);
                break;
            case 'n':
                c = numberFormatOf(v);
                break;
            default:
                // a number JSON cannot hold (NaN, an infinity) is dropped, as the `compact` that ends 02's `normStyle` drops it (REQ-M42)
                c = scalarOf(v);
        }
        if (c !== undefined) {
            out[k] = c;
            has = true;
        }
    }
    return has ? out : undefined;
}

/**
 * Normalise the coupled text colour group: decorations follow the text colour when one is set. Compares the colours
 * with `canonEqual`, which neither writes nor sorts (R11T-A1: two `canon` texts of the colour for each decoration).
 */
export function normTextGroup(v: Json): Json {
    if (!isObject(v)) return v;
    const cl = v.cl;
    if (cl === undefined || cl === null) return v;
    let out: JsonObject | undefined;
    for (const k of TEXT_DECORATION_KEYS) {
        const d = v[k];
        if (isObject(d) && !canonEqual(d.cl, cl)) {
            out ??= { ...v };
            out[k] = { ...d, cl: cloneJson(cl) };
        }
    }
    return out ?? v;
}

/** Univer style object -> flat map, through `normStyle`. Returns undefined for an empty style. */
export function flattenStyle(style: Json | undefined): Props | undefined {
    const st = normStyle(style);
    if (!st) return undefined;
    const out: Props = {};
    let group: JsonObject | undefined;
    for (const k of Object.keys(st)) {
        const v = st[k]!;
        if (k === 'bd') {
            if (isObject(v)) for (const side of Object.keys(v)) setOwn(out, BORDER_PREFIX + side, v[side]!);
        } else if ((TEXT_GROUP_MEMBERS as readonly string[]).includes(k)) {
            (group ??= {})[k] = v;
        } else {
            setOwn(out, k, v);
        }
    }
    if (group) out[TEXT_GROUP_KEY] = normTextGroup(group);
    return Object.keys(out).length ? out : undefined;
}

/**
 * Flat map -> Univer style object. Independent of the order of the keys: border sides are merged over a plain
 * `bd`, and the members of the text group are written last, over plain `cl`/`ul`/`ol`/`st` keys (R2T-7). With `copy`
 * false the result shares the values of `flat` (a raw form that is only read).
 */
export function unflattenStyle(flat: Props | undefined, copy = true): JsonObject | undefined {
    if (!flat) return undefined;
    const take = copy ? cloneJson : <T extends Json>(x: T): T => x;
    const out: JsonObject = {};
    let bd: JsonObject | undefined;
    let group: JsonObject | undefined;
    for (const k of Object.keys(flat)) {
        const v = flat[k]!;
        if (k === TEXT_GROUP_KEY) {
            if (isObject(v)) group = v;
        } else if (k.startsWith(BORDER_PREFIX)) {
            setOwn((bd ??= {}), k.slice(BORDER_PREFIX.length), take(v));
        } else {
            setOwn(out, k, take(v));
        }
    }
    if (bd) out.bd = isObject(out.bd) ? { ...out.bd, ...bd } : bd;
    if (group) for (const m of Object.keys(group)) setOwn(out, m, take(group[m]!));
    return Object.keys(out).length ? out : undefined;
}

/** Whether `key` can be an entry of a flat style: a style key other than the grouped ones, a border side, the text group. */
export function isFlatStyleKey(key: string): boolean {
    if (key === TEXT_GROUP_KEY) return true;
    if (key.startsWith(BORDER_PREFIX)) return (BORDER_SIDES as readonly string[]).includes(key.slice(BORDER_PREFIX.length));
    return key !== 'bd' && !(TEXT_GROUP_MEMBERS as readonly string[]).includes(key) && (STYLE_KEYS as readonly string[]).includes(key);
}

/**
 * Whether one entry of a flat style is in normal form (REQ-M35): flattening what it unflattens to gives it back.
 * Entries do not interact (border sides are sanitised one by one, the coupled keys are one entry), so a flat style
 * whose entries are all normal is normal. The entry is unflattened without a copy (`normStyle` only reads it) and
 * compared with `canonEqual` (R11T-A1: a copy, and two `canon` texts that sorted every key of the entry).
 */
export function isFlatStyleEntryNormal(key: string, value: Json): boolean {
    if (!isFlatStyleKey(key)) return false;
    const one: Props = {};
    setOwn(one, key, value);
    return canonEqual(flattenStyle(unflattenStyle(one, false)) ?? null, one);
}
