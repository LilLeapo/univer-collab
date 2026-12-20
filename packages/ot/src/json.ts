/** JSON value helpers. Pure and deterministic (REQ-A1). */
import { arrayIndexOf, keyedObject } from './keyed';
import { MAX_JSON_DEPTH } from './types';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

export function isObject(x: unknown): x is JsonObject {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * A number that JSON text carries as it is (02 REQ-M43): finite, and not -0, which the text writes as "0"
 * (`JSON.stringify(-0)`, and `canon`). `validateOp` and the value rules refuse every other number; extraction reads
 * -0 as 0 (`unsignedZero`).
 */
export function isJsonNumber(x: number): boolean {
    return Number.isFinite(x) && !Object.is(x, -0);
}

/** `v` as its JSON text gives it back, at the top: -0 is 0 (02 REQ-M43); any other value as it is. */
export function unsignedZero<T extends Json | undefined>(v: T): T {
    return (v === 0 ? 0 : v) as T;
}

/**
 * Canonical serialisation: object keys sorted by UTF-16 code units (the default order of `Array.prototype.sort`,
 * as in RFC 8785), not by code point. Two Json values are equal iff their canon strings are equal.
 */
export function canon(x: Json | undefined): string {
    if (x === undefined) return 'null';
    if (x === null || typeof x !== 'object') return JSON.stringify(x);
    if (Array.isArray(x)) return `[${x.map((v) => canon(v)).join(',')}]`;
    const keys = Object.keys(x).sort();
    const parts: string[] = [];
    for (const k of keys) {
        const v = x[k];
        if (v === undefined) continue;
        parts.push(`${JSON.stringify(k)}:${canon(v)}`);
    }
    return `{${parts.join(',')}}`;
}

const enumerable = Object.prototype.propertyIsEnumerable;

/** what `canon` writes for a value that is not an array or an object, as a value to compare by `===` */
const scalarOf = (x: unknown): unknown => (x === undefined || (typeof x === 'number' && !Number.isFinite(x)) ? null : x);

/**
 * Whether `canon(a) === canon(b)`, found without writing either text and without sorting any keys (02 REQ-M53,
 * R10T-A2: the sorts of two `canon` texts of a `sheet.insert`'s raw were a third of its validation): the values are
 * walked side by side, each key of an object looked up in the other. As `canon` takes them: undefined, NaN and the
 * infinities are null, -0 is 0, an object member whose value is undefined is not there, an array element that is
 * undefined is null. For Json as the type allows it; not for what `canon` writes in a way of its own (a function, a
 * symbol, a BigInt, a hole in an array), which none of its callers can pass: values `validateOp` has accepted as
 * plain JSON, and what the model builds (`jsontext.test.ts` compares it with `canon` on both).
 */
export function canonEqual(a: Json | undefined, b: Json | undefined): boolean {
    if (a === b) return true;
    const ao = typeof a === 'object' && a !== null;
    const bo = typeof b === 'object' && b !== null;
    if (!ao || !bo) return !ao && !bo && scalarOf(a) === scalarOf(b);
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!canonEqual(a[i], b[i])) return false;
        return true;
    }
    if (Array.isArray(b)) return false;
    const x = a as JsonObject;
    const y = b as JsonObject;
    let n = 0;
    for (const k of Object.keys(x)) {
        const v = x[k];
        if (v === undefined) continue;
        n++;
        const w = enumerable.call(y, k) ? y[k] : undefined;
        if (w === undefined || !canonEqual(v, w)) return false;
    }
    // as many members in `b`: every one of `a`'s is one of them
    for (const k of Object.keys(y)) if (y[k] !== undefined) n--;
    return n === 0;
}

export function jsonEqual(a: Json | undefined, b: Json | undefined): boolean {
    if (a === b) return true;
    if (a === undefined || b === undefined) return false;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    return canon(a) === canon(b);
}

/** Own property `k` of `o`, never an inherited one such as `constructor` (REQ-M39). */
export function getOwn(o: JsonObject, k: string): Json | undefined {
    return Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
}

export function hasOwn(o: object, k: string): boolean {
    return Object.prototype.hasOwnProperty.call(o, k);
}

/**
 * Set own property `k` of `o`. Plain assignment of the key `"__proto__"` would replace the prototype instead of
 * creating a property (REQ-M39); every object keyed by data (sheet ids, chain keys, style keys) is written with this.
 */
export function setOwn(o: JsonObject, k: string, v: Json): void {
    if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
    else o[k] = v;
}

/**
 * Whether `k` may be the key of an object in replicated data (02 REQ-M41): not "__proto__" (REQ-M39), and without a
 * backslash. The `JSON.parse` of node 24.13 (V8 13.6) can return, for a key written with an escape, the key that an
 * earlier object (parsed, or written as a literal) has in the same place, but only when that earlier key contains a
 * backslash (R4T-F2); no key this system stores or sends has one. `validateOp` refuses an operation with any other
 * key, at any depth; extraction drops the members under them (`cleanJson`, `compact`), and sheet ids and opaque
 * families never contain a backslash (`isSheetId`).
 */
export function isAllowedKey(k: string): boolean {
    return k !== '__proto__' && !k.includes('\\');
}

/**
 * A deep copy of `x`, without the members whose value is undefined. For values in the model's form (what extraction
 * or a valid operation put there); what comes from outside goes through `cleanJson` or `compact`.
 */
export function cloneJson<T extends Json>(x: T): T {
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) return x.map((v) => cloneJson(v)) as T;
    const keys = Object.keys(x);
    // index keys come first: an object without them is built as before, one with them through keyedObject (REQ-M40)
    if (keys.length && arrayIndexOf(keys[0]!) >= 0) {
        const ks: string[] = [];
        const vs: Json[] = [];
        for (const k of keys) {
            const v = (x as JsonObject)[k];
            if (v === undefined) continue;
            ks.push(k);
            vs.push(cloneJson(v));
        }
        return keyedObject(ks, vs, true) as T;
    }
    const out: JsonObject = {};
    for (const k of keys) {
        const v = (x as JsonObject)[k];
        if (v !== undefined) setOwn(out, k, cloneJson(v));
    }
    return out as T;
}

/**
 * What extraction keeps of a value from outside (02 REQ-M42): plain JSON within `room` levels, under allowed keys
 * (REQ-M41), as a copy. A cell's content and custom data are read with it.
 *
 * - Plain JSON is null, booleans, finite numbers, strings, arrays, and objects whose prototype is `Object.prototype`
 *   or null (what `validateOp` accepts). Anything else (NaN, an infinity, undefined, a function, a symbol, a BigInt,
 *   a Date, a Map, a boxed value, an instance of a class) is not kept: an object member holding it is dropped, an
 *   array element (and a hole) becomes null, as in JSON text. -0 becomes 0, as in JSON text (02 REQ-M43).
 * - A member under a key no object may have (`isAllowedKey`) is dropped, at any depth.
 * - `room` is how many levels the value may have below it (a scalar or an empty array or object has none): an array
 *   or object at room 0 is kept empty, so what lies deeper than the room is dropped. The walk never goes deeper than
 *   `room` levels, whatever it is given (a cycle too), so it never overflows the stack (REQ-M23).
 *
 * Undefined when `x` itself is not plain JSON; a plain array or object stays one.
 */
export function cleanJson<T extends JsonObject | Json[]>(x: T, room?: number): T;
export function cleanJson(x: unknown, room?: number): Json | undefined;
export function cleanJson(x: unknown, room: number = MAX_JSON_DEPTH): Json | undefined {
    return admit(x, room, false);
}

/**
 * `cleanJson`, and recursively drop null members and objects left empty. Returns undefined when nothing is left.
 * Arrays are kept as `cleanJson` keeps them (null elements and empty objects in them too). Custom data of a row or
 * column and style values are read with it.
 */
export function compact(x: unknown, room: number = MAX_JSON_DEPTH): Json | undefined {
    return admit(x, room, true);
}

/** An object as `validateOp` takes it: made by a literal or `JSON.parse`, or without a prototype. */
function isPlainObject(x: object): boolean {
    const proto = Object.getPrototypeOf(x);
    return proto === Object.prototype || proto === null;
}

/**
 * Whether `cleanJson(x)` is not undefined, whatever the room: `x` is plain JSON at its top (what lies below it may still
 * be dropped). Looks at `x` only, not into it.
 */
export function admits(x: unknown): boolean {
    switch (typeof x) {
        case 'boolean':
        case 'string':
            return true;
        case 'number':
            return Number.isFinite(x);
        case 'object':
            return x === null || Array.isArray(x) || isPlainObject(x);
        default:
            return false;
    }
}

/** The walk of `cleanJson` (`compacted` false) and `compact` (true). */
function admit(x: unknown, room: number, compacted: boolean): Json | undefined {
    switch (typeof x) {
        case 'boolean':
        case 'string':
            return x;
        case 'number':
            // -0 as the text writes it (02 REQ-M43)
            return Number.isFinite(x) ? unsignedZero(x) : undefined;
        case 'object':
            break;
        default:
            return undefined;
    }
    if (x === null) return compacted ? undefined : null;
    if (Array.isArray(x)) {
        // what lies below the room is dropped: the array is kept empty
        if (room <= 0) return [];
        // of the length of `x` from the start, as `map` makes it (pushing would leave room for more)
        const out = new Array<Json>(x.length);
        for (let i = 0; i < x.length; i++) out[i] = admit(x[i], room - 1, false) ?? null;
        return out;
    }
    if (!isPlainObject(x)) return undefined;
    const keys = room > 0 ? Object.keys(x) : [];
    const ks: string[] = [];
    const vs: Json[] = [];
    for (const k of keys) {
        if (!isAllowedKey(k)) continue;
        const v = admit((x as Record<string, unknown>)[k], room - 1, compacted);
        if (v === undefined) continue;
        ks.push(k);
        vs.push(v);
    }
    if (compacted && ks.length === 0) return undefined;
    // index keys come first: an object with them is built through keyedObject (REQ-M40), any other as before
    if (ks.length && arrayIndexOf(ks[0]!) >= 0) return keyedObject(ks, vs, true);
    const out: JsonObject = {};
    for (let i = 0; i < ks.length; i++) setOwn(out, ks[i]!, vs[i]!);
    return out;
}

/** Deterministic 64-bit string hash (two FNV-1a style lanes), hex encoded. Not cryptographic. */
export function hashStr(s: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 0x01000193);
        h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
        h2 = (h2 << 13) | (h2 >>> 19);
    }
    const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
    return hex(h1) + hex(h2);
}

/**
 * Whether `x` has at most `room` levels below it (02 REQ-M42): none for a scalar or an empty array or object, else
 * one more than its deepest member. Looks no deeper than `room` levels.
 */
export function fitsIn(x: Json, room: number): boolean {
    if (x === null || typeof x !== 'object') return true;
    const vals = Array.isArray(x) ? x : Object.values(x);
    if (vals.length === 0) return true;
    if (room <= 0) return false;
    for (const v of vals) if (!fitsIn(v, room - 1)) return false;
    return true;
}
