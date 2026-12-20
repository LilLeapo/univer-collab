/**
 * References written from the text of 02 for the property files: what extraction keeps of a value from outside
 * (REQ-M42), the content normal form (REQ-M4), the replicated row and column flags and sizes (REQ-M36), the reserved
 * sheet ids (§1.4, REQ-M39). Each follows the spec's pseudo-code step by step; none calls the function it is the
 * reference of. `canon` (REQ-M4 writes an object value as its `canon`) is the one product function used, as the spec
 * names it.
 *
 * It lives beside the property files, not under `packages/testkit/src/props/`, because it reads prototypes and names
 * `__proto__`: LIM-130's scan of `packages/<pkg>/src` (packages/ot/test/indexed.test.ts) lists every such site of the
 * sources, and a test-side reference is not one of them.
 */
import type { Json } from '../../src/index';
import { canon } from '../../src/index';

/** 02 REQ-M42: the room of each place of the state (the table "各位置的余量"). */
export const ROOM = { content: 59, cellCustom: 59, axisCustom: 60, styleField: 55 } as const;

/** 02 §1.4: the reserved sheet ids, the property names of `Object.prototype`. */
export const RESERVED_IDS = [
    '__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'valueOf', 'toLocaleString',
    '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
] as const;

/** 02 REQ-M41: a key an object of replicated data may have. */
export const specAllowedKey = (k: string): boolean => k !== '__proto__' && !k.includes('\\');

/** 02 REQ-M39: a sheet id an operation may name. */
export const specIsSheetId = (x: unknown): boolean =>
    typeof x === 'string' && x.length >= 1 && x.length <= 128 && specAllowedKey(x) && !(RESERVED_IDS as readonly string[]).includes(x);

const plainObject = (x: object): boolean => {
    const p = Object.getPrototypeOf(x) as unknown;
    return p === Object.prototype || p === null;
};

const own = (o: object, k: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(o, k);

const put = (o: Record<string, unknown>, k: string, v: unknown): void => {
    Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
};

/**
 * 02 REQ-M42 "遍历", `cleanJson(x, room)` (`compacted` false) and `compact(x, room)` (true), bullet by bullet: scalars
 * kept when plain JSON (-0 as 0), arrays and objects not plain JSON not admitted; members under a key not allowed or
 * whose value is not admitted dropped, array elements not admitted (holes included) null; an array or object at room
 * 0 kept empty; compact also drops null members and objects left empty, array elements as cleanJson. Undefined is
 * "无" (nothing). Walks at most `room` levels, so it is total on any value (cycles too).
 */
export function specAdmit(x: unknown, room: number, compacted: boolean): unknown {
    if (typeof x === 'boolean' || typeof x === 'string') return x;
    if (typeof x === 'number') return Number.isFinite(x) ? (x === 0 ? 0 : x) : undefined;
    if (x === null) return compacted ? undefined : null;
    if (typeof x !== 'object') return undefined;
    if (Array.isArray(x)) {
        if (room <= 0) return [];
        const out: unknown[] = [];
        for (let i = 0; i < x.length; i++) {
            const e = own(x, i) ? specAdmit((x as unknown[])[i], room - 1, false) : undefined;
            out.push(e === undefined ? null : e);
        }
        return out;
    }
    if (!plainObject(x)) return undefined;
    const out: Record<string, unknown> = {};
    if (room > 0) {
        for (const k of Object.keys(x)) {
            if (!specAllowedKey(k)) continue;
            const v = specAdmit((x as Record<string, unknown>)[k], room - 1, compacted);
            if (v !== undefined) put(out, k, v);
        }
    }
    if (compacted && Object.keys(out).length === 0) return undefined;
    return out;
}

/** 02 REQ-M42 "层数": levels below a value (0 for a scalar, an empty array or object), counted without recursion; `cap` stops a cycle. */
export function layers(x: unknown, cap = 1_000_000): number {
    let max = 0;
    const stack: [unknown, number][] = [[x, 0]];
    while (stack.length) {
        const [v, d] = stack.pop()!;
        if (d > max) max = d;
        if (d >= cap || typeof v !== 'object' || v === null) continue;
        for (const k of Object.keys(v)) stack.push([(v as Record<string, unknown>)[k], d + 1]);
    }
    return max;
}

/**
 * Two values the same, `Object.is` on scalars, arrays against arrays, plain objects with the same prototype and the
 * same own keys; with `ordered`, the keys in the same order. A description of the first difference, or null.
 */
export function differ(a: unknown, b: unknown, ordered: boolean, path = '$'): string | null {
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
        return Object.is(a, b) ? null : `${path}: ${describe(a)} against ${describe(b)}`;
    }
    if (Array.isArray(a) !== Array.isArray(b)) return `${path}: ${Array.isArray(a) ? 'an array' : 'an object'} against ${Array.isArray(b) ? 'an array' : 'an object'}`;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${path}: another prototype`;
    const ka = Reflect.ownKeys(a);
    const kb = Reflect.ownKeys(b);
    const sa = ordered ? ka : [...ka].sort();
    const sb = ordered ? kb : [...kb].sort();
    if (sa.length !== sb.length || sa.some((k, i) => k !== sb[i])) {
        const list = (ks: PropertyKey[]): string => ks.slice(0, 12).map(String).join(',') + (ks.length > 12 ? `,…(${ks.length})` : '');
        return `${path}: keys [${list(ka)}] against [${list(kb)}]`;
    }
    for (const k of ka) {
        if (Array.isArray(a) && k === 'length') continue;
        const d = differ((a as Record<PropertyKey, unknown>)[k], (b as Record<PropertyKey, unknown>)[k], ordered, `${path}.${String(k)}`);
        if (d) return d;
    }
    return null;
}

function describe(x: unknown): string {
    if (typeof x === 'object' && x !== null) return Array.isArray(x) ? `array(${x.length})` : `object(${Object.keys(x).length} keys)`;
    if (typeof x === 'string') return JSON.stringify(x.length > 40 ? `${x.slice(0, 40)}…` : x);
    if (typeof x === 'symbol') return x.toString();
    if (typeof x === 'bigint') return `${x}n`;
    if (Object.is(x, -0)) return '-0';
    return String(x);
}

/** 02 REQ-M4: the content keys. */
export const CONTENT_KEYS = ['v', 't', 'f', 'si', 'p', 'ref', 'xf', 'ft', 'fd'] as const;

const nonEmptyString = (x: unknown): boolean => typeof x === 'string' && x.length > 0;

/** 02 REQ-M4 `isSafeNumeric` (@univerjs/core). */
const isSafeNumeric = (s: string): boolean => /^-?\d+(\.\d+)?$/.test(s) && Number(s) <= Number.MAX_SAFE_INTEGER;

/** 02 REQ-M4 `booleanOf` (Univer's `extractBooleanValue`). */
export function specBooleanOf(v: unknown): boolean | null {
    if (typeof v === 'string') {
        const up = v.toUpperCase();
        if (up === 'TRUE') return true;
        if (up === 'FALSE') return false;
        if (isSafeNumeric(v)) {
            if (Number(v) === 0) return false;
            if (Number(v) === 1) return true;
        }
        return null;
    }
    if (typeof v === 'number') return v === 0 ? false : v === 1 ? true : null;
    if (typeof v === 'boolean') return v;
    return null;
}

/** 02 REQ-M4 `typeValue`, on `out` in place. */
export function specTypeValue(out: Record<string, unknown>): void {
    if (!own(out, 'v')) {
        delete out.t;
        return;
    }
    const v = out.v;
    const isComposite = typeof v === 'object' && v !== null;
    let t = out.t === 1 || out.t === 2 || out.t === 3 || out.t === 4 ? out.t : typeof v === 'number' ? 2 : typeof v === 'boolean' ? 3 : 1;
    if (t === 2) {
        const n = isComposite ? Number.NaN : Number(v);
        // -0 as its JSON text (REQ-M43: "也包括定型为数的字符串 "-0"")
        if (Number.isFinite(n)) out.v = n === 0 ? 0 : n;
        else t = 1;
    }
    if (t === 3) out.v = specBooleanOf(v) === true ? 1 : 0;
    if (t === 1 || t === 4) out.v = typeof v === 'string' ? v : isComposite ? canon(v as Json) : String(v);
    out.t = t;
}

/** 02 REQ-M4 `normContent(raw)`, line by line. */
export function specNormContent(raw: Record<string, unknown>): Record<string, unknown> | undefined {
    const out: Record<string, unknown> = {};
    for (const k of CONTENT_KEYS) {
        if (!own(raw, k)) continue;
        const v = raw[k];
        if (v === null || v === undefined) continue;
        const c = specAdmit(v, ROOM.content, false);
        if (c !== undefined) out[k] = c;
    }
    if ((out.f === undefined || out.f === '') && !nonEmptyString(out.si)) {
        delete out.ft;
        delete out.fd;
    }
    if (nonEmptyString(out.f) || nonEmptyString(out.si)) {
        delete out.v;
        delete out.t;
    } else {
        specTypeValue(out);
    }
    return Object.keys(out).length ? out : undefined;
}

/** 02 §2.4 `isSize`: a finite number >= 0, not -0. */
const isSize = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0) && v >= 0;

/**
 * 02 REQ-M36 `normAxisProps(raw, axis)` for the keys whose rules are values (h, w, hd, ia, custom); `s` is left out
 * (a raw given here has none). -0 read as 0 first (REQ-M43).
 */
export function specAxisProps(raw: unknown, axis: 'row' | 'col'): Record<string, unknown> | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !plainObject(raw)) return undefined;
    const out: Record<string, unknown> = {};
    for (const k of axis === 'row' ? ['h', 'hd', 'ia', 'custom'] : ['w', 'hd', 'custom']) {
        if (!own(raw, k)) continue;
        let v = (raw as Record<string, unknown>)[k];
        if (v === undefined) continue;
        if (Object.is(v, -0)) v = 0;
        if (k === 'h' || k === 'w') v = isSize(v) ? v : 0;
        else if (v === null) continue;
        else if (k === 'custom') v = specAdmit(v, ROOM.axisCustom, true);
        if (v === undefined) continue;
        const ok = k === 'h' || k === 'w' ? isSize(v) : k === 'custom' ? true : v === 0 || v === 1;
        if (ok) out[k] = v;
    }
    return Object.keys(out).length ? out : undefined;
}
