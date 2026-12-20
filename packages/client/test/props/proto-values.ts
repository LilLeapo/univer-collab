/**
 * Values a host hands the protocol module (a presence state, what it throws, a value it returns), generated for the
 * protocol batch's properties, and the spec's own reading of them, written from 05's text and not from the code:
 *
 * - `specCount` is 05 REQ-P63's count of the values `JSON.stringify` writes (each at least one character): a member
 *   written as nothing (`undefined`, a function, a symbol) counts nothing, an element of an array one (written `null`, a
 *   hole too); an object with a `toJSON` function one (what it gives is not looked at), but a typed array whose `toJSON`
 *   is Node's `Buffer.prototype.toJSON` and a typed array with none count one and an element each (REQ-P65 (1), R21P-B4);
 *   a String object one (REQ-P65 (2)); a Number or a Boolean object one, its own members in no text (REQ-P69); a raw JSON
 *   value as many as its text has characters (REQ-P63, round 22), where a raw JSON value is the shape `specRaw` reads
 *   (REQ-P63: no prototype, one own key `rawJSON`, an enumerable data member holding a string of one character or more;
 *   no array, typed array or String object; REQ-P72: no Number or Boolean object).
 * - `textDepth` is the nesting of a JSON text (REQ-P30, REQ-P65's last paragraph: the depth that counts is the text's).
 *
 * The generated values carry a `Probe`: every read of a getter member and of an element of a Proxy array counts while the
 * probe is on, so that a property bounds what a check reads (REQ-P63: at most `most + 1` values looked at; R15P-B5).
 *
 * Test side only (10 LIM-130: the reflection below stays out of `packages/*\/src`).
 */
import type { Rng } from '../../../testkit/src/rng';

/** what a check read of a generated value */
export interface Probe {
    on: boolean;
    reads: number;
}
export const newProbe = (): Probe => ({ on: false, reads: 0 });

// ---- the intrinsics, taken when this module loads ----------------------------------------------------------------------

const typedProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedTag = Object.getOwnPropertyDescriptor(typedProto, Symbol.toStringTag)!.get!;
const typedLength = Object.getOwnPropertyDescriptor(typedProto, 'length')!.get!;
const stringValueOf = String.prototype.valueOf;
const numberValueOf = Number.prototype.valueOf;
const booleanValueOf = Boolean.prototype.valueOf;
const bufferToJSON: unknown = (globalThis as { Buffer?: { prototype?: { toJSON?: unknown } } }).Buffer?.prototype?.toJSON;
const ownKeys = Reflect.ownKeys;
const descriptor = Object.getOwnPropertyDescriptor;
const protoOf = Object.getPrototypeOf;

const brand = (f: (this: unknown) => unknown, v: unknown): boolean => {
    try {
        f.call(v);
        return true;
    } catch {
        return false;
    }
};

/** REQ-P65 (1): the elements of a typed array (a Buffer is one), by the intrinsic getters; -1 for anything else */
export function typedLen(v: object): number {
    try {
        return typeof typedTag.call(v) === 'string' ? (typedLength.call(v) as number) : -1;
    } catch {
        return -1;
    }
}
/** REQ-P65 (2): a String object, by the intrinsic brand check */
export const isStringObject = (v: object): boolean => brand(stringValueOf as never, v);
/** REQ-P69: a Number or a Boolean object, by the intrinsic brand checks */
export const isBoxed = (v: object): boolean => brand(numberValueOf as never, v) || brand(booleanValueOf as never, v);

/** REQ-P63, REQ-P72: the text of what is shaped as a raw JSON value, or null */
export function specRaw(v: unknown): string | null {
    if (v === null || typeof v !== 'object') return null;
    try {
        if (Array.isArray(v) || typedLen(v) >= 0 || isStringObject(v) || isBoxed(v)) return null;
        if (protoOf(v) !== null) return null;
        const keys = ownKeys(v);
        if (keys.length !== 1 || keys[0] !== 'rawJSON') return null;
        const d = descriptor(v, 'rawJSON')!;
        return d.enumerable === true && typeof d.value === 'string' && d.value.length > 0 ? d.value : null;
    } catch {
        return null;
    }
}

/** written as nothing as a member of an object (REQ-P63) */
const omitted = (m: unknown): boolean => m === undefined || typeof m === 'function' || typeof m === 'symbol';

/**
 * 05 REQ-P63 / REQ-P65 / REQ-P69 / REQ-P72: how many values `JSON.stringify` writes of `v`, as the spec counts them (see the
 * header); Infinity for a value that holds itself. Counting stops past `cap` (the answer is then just above it).
 */
export function specCount(v: unknown, cap = Infinity): number {
    const memo = new Map<object, number>();
    const onPath = new Set<object>();
    const count = (x: unknown): number => {
        if (x === null || typeof x !== 'object') return 1;
        const known = memo.get(x);
        if (known !== undefined) return known;
        if (onPath.has(x)) return Infinity;
        const raw = specRaw(x);
        if (raw !== null) return raw.length;
        const toJSON: unknown = (x as { toJSON?: unknown }).toJSON;
        const n = typedLen(x);
        if (n >= 0) return typeof toJSON !== 'function' || toJSON === bufferToJSON ? 1 + n : 1;
        if (isStringObject(x) || typeof toJSON === 'function' || isBoxed(x)) return 1;
        onPath.add(x);
        let total = 1;
        if (Array.isArray(x)) {
            for (let i = 0; i < x.length && total <= cap; i++) total += count(x[i]);
        } else {
            for (const k of Object.keys(x)) {
                const m: unknown = (x as Record<string, unknown>)[k];
                if (!omitted(m)) total += count(m);
                if (total > cap) break;
            }
        }
        onPath.delete(x);
        if (total <= cap) memo.set(x, total);
        return total;
    };
    return count(v);
}

/** the nesting of a JSON text: the most `{` and `[` open at once outside its strings */
export function textDepth(text: string): number {
    let depth = 0;
    let most = 0;
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (inString) {
            if (c === 0x5c) i++;
            else if (c === 0x22) inString = false;
        } else if (c === 0x22) inString = true;
        else if (c === 0x7b || c === 0x5b) most = Math.max(most, ++depth);
        else if (c === 0x7d || c === 0x5d) depth--;
    }
    return most;
}

/** `JSON.stringify(v)`, or what it threw */
export function stringified(v: unknown): { text: string | undefined } | { threw: unknown } {
    try {
        return { text: JSON.stringify(v) };
    } catch (e) {
        return { threw: e };
    }
}

// ---- the generator ------------------------------------------------------------------------------------------------------

/** the kinds of host values the generator may make, besides plain objects, arrays and primitives */
export const KINDS = [
    'typed', 'bigtyped', 'buffer', 'typedToJSON', 'strobj', 'box', 'raw', 'shaped', 'shapedBox', 'toJSONPrim', 'toJSONUndef', 'toJSONDeep',
    'diamond', 'cycle', 'share', 'longKey', 'holes', 'omitted', 'bigint', 'inherited', 'emptyish', 'getters', 'proxyArray', 'deep',
] as const;
export type Kind = (typeof KINDS)[number];

export interface HostOpts {
    /** levels the generator may nest below the top */
    depth: number;
    /** members of an object, elements of an array, at most */
    width: number;
    kinds: ReadonlySet<Kind>;
    /** the widest typed array, String object, raw text, key, hole run */
    wide: number;
    /** the deepest diamond (levels of shared sub-objects: 2^depth paths) */
    diamond: number;
}

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const rawJSON = (JSON as unknown as { rawJSON(t: string): object }).rawJSON;
const TYPED = [Uint8Array, Int16Array, Float64Array, Uint32Array] as const;
const RAW_TEXTS = ['1', '-0', '1e5', '1E2', '0.0000001', '1.0', '"x"', 'true', 'null', '123456789012345678901234567890', '"\\u0041"'] as const;
class HexBytes extends Uint8Array {
    toJSON(): string {
        return 'hex';
    }
}

/** a short string, sometimes with what JSON escapes */
export function shortString(r: Rng, most = 6): string {
    const chars = ['a', 'b', 'z', ' ', '"', '\\', '\n', 'é', ' ', '0'];
    let s = '';
    for (let i = r.int(0, most); i > 0; i--) s += pick(r, chars);
    return s;
}

function primitive(r: Rng): unknown {
    switch (r.int(0, 5)) {
        case 0:
            return r.int(0, 9);
        case 1:
            return pick(r, [-1, 0.5, 1e21, 123456, -0, 1e-7]);
        case 2:
            return shortString(r);
        case 3:
            return r.int(0, 1) === 1;
        case 4:
            return null;
        default:
            return 'v'.repeat(r.int(0, 3));
    }
}

/** an object whose members are getters (counted on `p`) or plain members */
function objectOf(entries: [string, unknown][], p: Probe, getters: boolean): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    for (const [k, v] of entries) {
        if (getters) {
            Object.defineProperty(o, k, {
                get: () => {
                    if (p.on) p.reads++;
                    return v;
                },
                enumerable: true,
                configurable: true,
            });
        } else Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    return o;
}

/** an array whose element reads are counted on `p` */
export function countedArray(items: unknown[], p: Probe): unknown[] {
    return new Proxy(items, {
        get(t, k, rec) {
            if (p.on && typeof k === 'string' && /^\d+$/.test(k)) p.reads++;
            return Reflect.get(t, k, rec) as unknown;
        },
    });
}

/** a diamond `levels` deep: each level an object whose two members are the same next level (2^levels paths) */
export function diamond(levels: number, p: Probe, getters: boolean, keyLen = 1, leaf: unknown = 1): unknown {
    let x: unknown = leaf;
    const a = 'a'.repeat(keyLen);
    const b = 'b'.repeat(keyLen);
    for (let i = 0; i < levels; i++) x = objectOf([[a, x], [b, x]], p, getters);
    return x;
}

/**
 * A host value: plain objects and arrays of primitives, `depth` levels at most, with the kinds of `o` mixed in. `p` counts
 * the reads of getter members and of the elements of Proxy arrays. The values it makes are fresh every call.
 */
export function hostValue(r: Rng, o: HostOpts, p: Probe, depth = 0, ancestors: object[] = [], made: object[] = []): unknown {
    const has = (k: Kind) => o.kinds.has(k);
    if (depth >= o.depth || r.int(0, 3) === 0) {
        if (o.kinds.size === 0 || r.int(0, 2) > 0) return primitive(r);
        return special(r, o, p, depth, ancestors, made);
    }
    if (r.int(0, 4) === 0 && o.kinds.size > 0) return special(r, o, p, depth, ancestors, made);
    if (r.int(0, 2) === 0) {
        const n = r.int(0, o.width);
        const items: unknown[] = [];
        // the array first (a Proxy of it, whose element reads count), so that a cycle below can refer to it
        const out = has('proxyArray') && r.int(0, 2) === 0 ? countedArray(items, p) : items;
        for (let i = 0; i < n; i++) items.push(hostValue(r, o, p, depth + 1, [...ancestors, out], made));
        if (has('holes') && r.int(0, 3) === 0) items.length += r.int(1, o.wide);
        made.push(out);
        return out;
    }
    const n = r.int(0, o.width);
    const entries: [string, unknown][] = [];
    const getters = has('getters') && r.int(0, 1) === 0;
    // the object first, so that a cycle below can refer to it
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
        const key = has('longKey') && r.int(0, 4) === 0 ? 'k'.repeat(r.int(1, o.wide)) : pick(r, ['a', 'b', 'c', 'length', 'toJSON2', 'rawJSON', `k${i}`, '']);
        if (entries.some(([k]) => k === key)) continue;
        entries.push([key, hostValue(r, o, p, depth + 1, [...ancestors, obj], made)]);
    }
    if (has('omitted') && r.int(0, 3) === 0) entries.push(['gone', pick(r, [undefined, () => 1, Symbol('s')])]);
    const filled = objectOf(entries, p, getters);
    for (const k of Object.keys(filled)) Object.defineProperty(obj, k, Object.getOwnPropertyDescriptor(filled, k)!);
    if (has('inherited') && r.int(0, 3) === 0) {
        // an enumerable member of its prototype, deep: JSON.stringify writes own members only
        Object.setPrototypeOf(obj, { inheritedDeep: nest(r.int(1, 200)) });
    }
    made.push(obj);
    return obj;
}

/** an object nested `levels` deep: {d: {d: ... 1}} */
export function nest(levels: number, leaf: unknown = 1): unknown {
    let x = leaf;
    for (let i = 0; i < levels; i++) x = { d: x };
    return x;
}

function special(r: Rng, o: HostOpts, p: Probe, depth: number, ancestors: object[], made: object[]): unknown {
    const kinds = [...o.kinds].filter((k) => k !== 'getters' && k !== 'proxyArray' && k !== 'holes' && k !== 'omitted' && k !== 'longKey' && k !== 'inherited');
    if (kinds.length === 0) return primitive(r);
    const k = pick(r, kinds);
    switch (k) {
        case 'typed': {
            const T = pick(r, TYPED);
            return new T(r.int(0, o.wide));
        }
        case 'bigtyped':
            return new BigInt64Array(r.int(0, o.wide));
        case 'buffer':
            return (globalThis as unknown as { Buffer: { alloc(n: number): object } }).Buffer.alloc(r.int(0, o.wide));
        case 'typedToJSON': {
            if (r.int(0, 1) === 0) return new HexBytes(r.int(0, o.wide));
            const t = new Uint16Array(r.int(0, o.wide)) as unknown as { toJSON: () => unknown };
            t.toJSON = () => 'own';
            return t;
        }
        case 'strobj':
            return new String('s'.repeat(r.int(0, o.wide)));
        case 'box': {
            const b = r.int(0, 1) === 0 ? new Number(r.int(0, 9)) : new Boolean(r.int(0, 1) === 1);
            for (let i = r.int(0, o.width * 4); i > 0; i--) (b as unknown as Record<string, unknown>)[`m${i}`] = r.int(0, 1) === 0 ? i : { deep: nest(r.int(1, 140)) };
            if (r.int(0, 3) === 0) Object.setPrototypeOf(b, r.int(0, 1) === 0 ? null : { valueOf: () => 7 });
            return b;
        }
        case 'raw':
            return r.int(0, 2) === 0 ? rawJSON('7'.repeat(r.int(1, o.wide))) : rawJSON(pick(r, RAW_TEXTS));
        case 'shaped': {
            // shaped as a raw JSON value, but none: the engine writes it as an object; or with another member, no raw shape
            const x = Object.create(null) as Record<string, unknown>;
            x.rawJSON = '9'.repeat(r.int(1, o.wide));
            if (r.int(0, 2) === 0) x.other = 1;
            if (r.int(0, 3) === 0) Object.freeze(x);
            return x;
        }
        case 'shapedBox': {
            // a Number or a Boolean object shaped as a raw JSON value (REQ-P72): written by its slot
            const b = r.int(0, 3) > 0 ? new Boolean(r.int(0, 1) === 1) : new Number(3);
            Object.setPrototypeOf(b, null);
            Object.defineProperty(b, 'rawJSON', { value: '5'.repeat(r.int(1, o.wide)), enumerable: true, writable: true, configurable: true });
            return b;
        }
        case 'toJSONPrim': {
            const gives = primitive(r);
            const own = r.int(0, 2) === 0 ? { toJSON: () => gives, deep: nest(r.int(1, 200)) } : { toJSON: () => gives };
            return own;
        }
        case 'toJSONUndef':
            return { toJSON: () => undefined };
        case 'toJSONDeep': {
            const inner = hostValue(r, { ...o, kinds: new Set([...o.kinds].filter((x) => x !== 'toJSONDeep' && x !== 'cycle')) }, p, depth + 1, [], made);
            return { toJSON: () => inner };
        }
        case 'diamond':
            return diamond(r.int(1, o.diamond), p, o.kinds.has('getters') && r.int(0, 1) === 0, o.kinds.has('longKey') && r.int(0, 2) === 0 ? r.int(1, o.wide) : 1);
        case 'cycle':
            return ancestors.length ? ancestors[r.int(0, ancestors.length - 1)] : primitive(r);
        case 'share':
            return made.length ? made[r.int(0, made.length - 1)] : primitive(r);
        case 'bigint':
            return BigInt(r.int(0, 9));
        case 'emptyish':
            return pick(r, [new DataView(new ArrayBuffer(4)), new ArrayBuffer(r.int(0, 8)), new Map([[1, 2]]), new Set([1]), new Date(0)]);
        case 'deep':
            return nest(r.int(1, 140));
        default:
            return primitive(r);
    }
}

/** the kinds of `ks` as the set a generator takes */
export const kinds = (...ks: Kind[]): ReadonlySet<Kind> => new Set(ks);
