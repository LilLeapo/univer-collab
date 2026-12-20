/**
 * Family resource-limit (16 bugs: RWP-B2, RWP-B3, R11P-B3, R11P-QB1, R12P-B3, R12P-B5, R13P-A4, R14P-QB3, R15P-B5, R16P-B3,
 * R20P-B3, R21P-A1, R21P-B4, R22P-B1, R27P-B1, R27P-B2): what the protocol module and the session do with a value of the
 * host's (a presence state, what was thrown, what a flush returned) is bounded by the spec's budgets, and the budgets count
 * what is written, no more and no less.
 *
 * - RL1, 05 REQ-P63 / REQ-P65 / REQ-P69 / REQ-P72: `valuesMoreThan(v, most)` is exactly "the spec's count of the values
 *   `JSON.stringify` writes is more than `most`" (`specCount`, proto-values.ts), and it reads at most 3 (most + 1) members (each a value it looks at, one it leaves on its stack, or one written as nothing).
 * - RL2, REQ-P65: none of a typed array, a Buffer, a String object (nor, in `valuesMoreThan`, a Number or Boolean object) is
 *   listed by `Object.keys` in either check: the keys listed are those of the plain objects (and, in `nestsDeeperThan`, of
 *   the boxes) of the value, whatever the width of the rest.
 * - RL3, REQ-P67 (rounds 20 to 23): `writtenWithin(v, most)` is `JSON.stringify(v)` or gives up: a text it gives is the
 *   engine's, and at most 25 most characters; a text of at most `most` characters is given; TOO_LONG only for what is not
 *   such a text; NOT_JSON only for what the engine refuses (a cycle, a BigInt); what it throws only what the engine throws
 *   for another reason; a typed array longer than `most` gives up at once (a BigInt64Array too); it reads at most
 *   2 (most + 2) members; the engine's own "Invalid string length" is TOO_LONG. A value whose count, from below
 *   (`specLower`: REQ-P67's count with typed arrays' keys and their bound left out), is more than `most` gives no text.
 * - RL4, REQ-P63 (round 15, R15P-B5) / R14P-QB3: `nestsDeeperThan(v, max, most)` reads at most `most` members however wide
 *   the value; a value no deeper than `max` is never called deeper, whatever `most`; a deeper one within `most` is.
 * - RL5, REQ-P56 / REQ-P61 / REQ-P65 / REQ-P53: `reasonOf` gives at most REASON_CHARS characters (and a mark), and an
 *   array or a typed array as `shownValue` names it; `shownValue` names a typed array by its kind and length, a String
 *   object by its string, and plain data as the beginning of its text with strings cut to 80 characters, or by its kind
 *   when it would visit more than SHOWN_VISITS values, list more than SHOWN_VISITS members or write more than SHOWN_CHARS
 *   characters of keys and cut strings; it holds no more than SHOWN_VISITS members of what it lists.
 * - RL6, REQ-P54: `arrayFrom(x, most)` reads the length once and gives null, reading no element, unless it is a number of
 *   at most `most`; otherwise each element once.
 * - RL7, REQ-P71 / REQ-P70: the parsers make no brand check that throws for any frame; while `boxedValue`'s brand checks run
 *   `Error.stackTraceLimit` is 0 when it is a writable data member, and afterwards what it was; an accessor is never called
 *   and a frozen one never written (counted by the intrinsics wrapped before this file loads the module: deterministic).
 * - RL8, 07 REQ-C80 / 05 REQ-P63: `setPresence` reads at most 4 (MAX_PRESENCE_CHARS + 2) members of a state before it is
 *   refused or taken; a state with more members than MAX_PRESENCE_CHARS whose `toJSON` give `undefined` is too large.
 * - RL9, 07 REQ-C69 / 05 REQ-P54: a flush that returns an array longer than MAX_FLUSH_OPS has no element read.
 *
 * Generators (proto-values.ts): host values up to 4 levels and 6 members wide with typed arrays, BigInt64Arrays, Buffers,
 * typed arrays with a `toJSON` of their own or their class's, String objects, Number and Boolean objects with members and
 * changed prototypes, raw JSON values (also the canonical-form-changing texts), objects only shaped as raw values, boxes so
 * shaped, `toJSON`s giving primitives / undefined / values, diamonds (getters, long keys), cycles, shared sub-objects,
 * holes, members written as nothing, inherited enumerable members, DataView / ArrayBuffer / Map / Set / Date, getter members
 * and Proxy arrays whose reads count; budgets at, around and far from the value's size.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { countedArray, diamond, hostValue, isStringObject, type Kind, kinds, nest, newProbe, type Probe, specCount, stringified, textDepth, typedLen } from './proto-values';

// ---- the intrinsics, wrapped before the module takes them (REQ-P70, REQ-P71) ----------------------------------------------

type Brand = 'String' | 'Number' | 'Boolean';
const brandCalls: Record<Brand, number> = { String: 0, Number: 0, Boolean: 0 };
const brandThrows: Record<Brand, number> = { String: 0, Number: 0, Boolean: 0 };
/** Error.stackTraceLimit (its data value, read by descriptor: no getter runs) at each Number or Boolean brand check */
const limitsSeen: unknown[] = [];
let counting = false;
const realValueOf = { String: String.prototype.valueOf, Number: Number.prototype.valueOf, Boolean: Boolean.prototype.valueOf } as const;
for (const b of ['String', 'Number', 'Boolean'] as const) {
    const intrinsic = realValueOf[b] as (this: unknown) => unknown;
    (globalThis[b].prototype as { valueOf: unknown }).valueOf = function (this: unknown): unknown {
        if (!counting) return intrinsic.call(this);
        brandCalls[b]++;
        if (b !== 'String') {
            const d = Reflect.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
            limitsSeen.push(d === undefined ? 'absent' : 'value' in d ? d.value : 'accessor');
        }
        try {
            return intrinsic.call(this);
        } catch (e) {
            brandThrows[b]++;
            throw e;
        }
    };
}
// the module takes the intrinsics when it loads (the wrapped ones): nothing of this file loaded it before
const P = await import('@univer-collab/protocol');
const { Peer } = await import('./proto-peer');
const { MAX_FLUSH_OPS, ModelEditor } = await import('../../src/index');
const { emptyBook } = await import('@univer-collab/ot');
String.prototype.valueOf = realValueOf.String;
Number.prototype.valueOf = realValueOf.Number;
Boolean.prototype.valueOf = realValueOf.Boolean;

/** `f()` with the brand checks counted */
function branded<T>(f: () => T): { result: T; calls: Record<Brand, number>; throws: Record<Brand, number>; limits: unknown[] } {
    for (const b of ['String', 'Number', 'Boolean'] as const) brandCalls[b] = brandThrows[b] = 0;
    limitsSeen.length = 0;
    counting = true;
    try {
        const result = f();
        return { result, calls: { ...brandCalls }, throws: { ...brandThrows }, limits: [...limitsSeen] };
    } finally {
        counting = false;
    }
}

/** `f()` with the keys `Object.keys` listed counted (REQ-P65: what is listed before a budget counts) */
function listing<T>(f: () => T): { result: T; keys: number } {
    const keys = Object.keys;
    let n = 0;
    Object.keys = ((o: object) => {
        const out = keys(o);
        n += out.length;
        return out;
    }) as typeof Object.keys;
    try {
        return { result: f(), keys: n };
    } finally {
        Object.keys = keys;
    }
}

/** `f()` with the reads of `p` counted */
function reading<T>(p: Probe, f: () => T): T {
    p.reads = 0;
    p.on = true;
    try {
        return f();
    } finally {
        p.on = false;
    }
}

const SEED = propsSeed(20271301);
const ALL: Kind[] = ['typed', 'bigtyped', 'buffer', 'typedToJSON', 'strobj', 'box', 'raw', 'shaped', 'shapedBox', 'toJSONPrim', 'toJSONUndef', 'toJSONDeep', 'diamond', 'cycle', 'share', 'longKey', 'holes', 'omitted', 'getters', 'proxyArray', 'emptyish', 'inherited'];

/** a budget around the value's own size `n` (when finite), or anywhere from 0 to 300 */
const budget = (g: fc.GeneratorValue, n: number): number => {
    const r = rngOf(g);
    const near = Number.isFinite(n) ? [n - 1, n, n + 1, Math.floor(n / 2)] : [];
    return Math.max(0, r.int(0, 2) === 0 && near.length ? near[r.int(0, near.length - 1)]! : r.int(0, r.int(0, 1) ? 30 : 300));
};

const isRawJSON = (JSON as unknown as { isRawJSON(x: unknown): boolean }).isRawJSON;
const written = (m: unknown): boolean => !(m === undefined || typeof m === 'function' || typeof m === 'symbol');

/**
 * 05 REQ-P67's count of what `JSON.stringify` writes of `v`, from below (null: the engine refuses it): each value written at
 * least one character, a string and a String object one more for each of theirs, a member of an object its key's length
 * and 3, an element of an array written as nothing one, a raw JSON value its text; the keys of a typed array's members
 * (counted by the spec) and its bound (more than `most` elements: given up at once) are left out, so it is never more
 * than the spec's count.
 */
function specLower(v: unknown): number | null {
    let n = 0;
    let first = true;
    try {
        JSON.stringify(v, function (this: unknown, key: string, x: unknown) {
            const holder = this as object;
            const inArray = Array.isArray(holder);
            if (first) first = false;
            else if (!inArray && typedLen(holder) < 0 && written(x)) n += key.length + 3;
            if (!written(x)) {
                if (inArray) n += 1;
            } else if (typeof x === 'string') n += 1 + x.length;
            else if (typeof x === 'object' && x !== null) {
                if (isRawJSON(x)) n += (x as { rawJSON: string }).rawJSON.length;
                else if (isStringObject(x)) n += 1 + (realValueOf.String.call(x) as string).length;
                else n += 1;
            } else n += 1;
            return x;
        });
    } catch {
        return null;
    }
    return n;
}

describe('resource-limit: the budgets count what is written, and bound what is read', () => {
    it('RL1, REQ-P63 / REQ-P65 / REQ-P69 / REQ-P72: valuesMoreThan is the spec count over the budget, reading at most 3 (most + 1) members', () => {
        check(SEED, 1500, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const p = newProbe();
            const v = hostValue(r, { depth: r.int(0, 4), width: r.int(0, 6), kinds: kinds(...ALL), wide: r.int(0, 1) ? 40 : 3000, diamond: 14 }, p);
            const n = specCount(v, 100_000);
            const most = budget(g, n);
            const want = specCount(v, most + 1) > most;
            const got = reading(p, () => total('REQ-P63', 'valuesMoreThan', () => P.valuesMoreThan(v, most)));
            holds(got === want, 'REQ-P63,REQ-P65,REQ-P69,REQ-P72', () => `valuesMoreThan(${P.shownValue(v)}, ${most}) is ${got}; the spec counts ${n} values written`);
            holds(p.reads <= 3 * (most + 1), 'REQ-P63', () => `valuesMoreThan(…, ${most}) read ${p.reads} members of ${P.shownValue(v)}`);
        }));
    });

    it('RL2, REQ-P65 / REQ-P69: no typed array, Buffer, String object or box is listed by Object.keys, whatever its width', () => {
        check(SEED + 1, 400, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            // plain containers (small) holding wide objects of the kinds that are never listed
            let plainKeys = 0;
            let boxKeys = 0;
            const wide = (): unknown => {
                const n = r.int(0, 1) ? r.int(50, 300) : r.int(1000, 20_000);
                switch (r.int(0, 4)) {
                    case 0:
                        return new (r.int(0, 1) ? Uint8Array : Float64Array)(n);
                    case 1:
                        return (globalThis as unknown as { Buffer: { alloc(n: number): object } }).Buffer.alloc(n);
                    case 2:
                        return new String('s'.repeat(n));
                    default: {
                        const b = r.int(0, 1) ? new Number(1) : new Boolean(false);
                        const m = Math.min(n, 2000);
                        for (let i = 0; i < m; i++) (b as unknown as Record<string, number>)[`m${i}`] = i;
                        boxKeys += m;
                        return b;
                    }
                }
            };
            const container = (depth: number): unknown => {
                if (depth >= 3 || r.int(0, 2) === 0) return wide();
                if (r.int(0, 1)) return Array.from({ length: r.int(1, 3) }, () => container(depth + 1));
                const o: Record<string, unknown> = {};
                for (let i = r.int(1, 3); i > 0; i--) o[`k${i}`] = container(depth + 1);
                plainKeys += Object.keys(o).length;
                return o;
            };
            const v = container(0);
            const a = listing(() => P.valuesMoreThan(v, 1e9));
            holds(a.keys <= plainKeys, 'REQ-P65,REQ-P69', () => `valuesMoreThan listed ${a.keys} keys; the plain objects of ${P.shownValue(v)} have ${plainKeys}`);
            const b = listing(() => P.nestsDeeperThan(v, P.LIMITS.MAX_FRAME_DEPTH, Infinity, true));
            holds(b.keys <= plainKeys + boxKeys, 'REQ-P65', () => `nestsDeeperThan (written) listed ${b.keys} keys; the plain objects and boxes of ${P.shownValue(v)} have ${plainKeys + boxKeys}`);
            const c = listing(() => P.nestsDeeperThan(v, P.LIMITS.MAX_FRAME_DEPTH));
            holds(c.keys <= plainKeys + boxKeys, 'REQ-P65', () => `nestsDeeperThan listed ${c.keys} keys; the plain objects and boxes of ${P.shownValue(v)} have ${plainKeys + boxKeys}`);
        }));
    });

    it('RL3, REQ-P67: writtenWithin is JSON.stringify within the budget, or gives up as the spec says', () => {
        check(SEED + 2, 1500, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const p = newProbe();
            const v = hostValue(r, { depth: r.int(0, 4), width: r.int(0, 6), kinds: kinds(...ALL, 'bigint'), wide: r.int(0, 1) ? 40 : 600, diamond: 10 }, p);
            const truth = stringified(v);
            const len = 'text' in truth && truth.text !== undefined ? truth.text.length : Infinity;
            const most = Math.max(1, budget(g, len));
            let got: unknown;
            let threw: unknown = null;
            reading(p, () => {
                try {
                    got = P.writtenWithin(v, most);
                } catch (e) {
                    threw = e ?? 'undefined';
                }
            });
            const name = () => `writtenWithin(${P.shownValue(v)}, ${most}) gave ${typeof got === 'string' ? `a text of ${got.length}` : String(got)}${threw ? ` threw ${String(threw)}` : ''}; JSON.stringify ${'text' in truth ? (truth.text === undefined ? 'gives undefined' : `writes ${truth.text.length} characters`) : `throws ${String(truth.threw)}`}`;
            if (threw !== null) {
                // what a toJSON, a getter or a conversion throws is thrown (no cycle, no BigInt: those are NOT_JSON)
                holds('threw' in truth && !/circular|BigInt/i.test(String(truth.threw)), 'REQ-P67', name);
                return;
            }
            if (typeof got === 'string') {
                holds('text' in truth && got === truth.text, 'REQ-P67', name);
                holds(got.length <= 25 * most, 'REQ-P67', () => `${name()}: longer than 25 x the budget`);
            } else if (got === undefined) holds('text' in truth && truth.text === undefined, 'REQ-P67', name);
            else if (got === P.TOO_LONG) holds(!('text' in truth && truth.text !== undefined && truth.text.length <= most), 'REQ-P67', name);
            else if (got === P.NOT_JSON) holds('threw' in truth && truth.threw instanceof TypeError, 'REQ-P67', name);
            if ('text' in truth && truth.text !== undefined && truth.text.length <= most) holds(got === truth.text, 'REQ-P67', name);
            const lower = specLower(v);
            if (lower !== null && lower > most) holds(typeof got !== 'string', 'REQ-P67', () => `${name()}: the spec counts at least ${lower}`);
            holds(p.reads <= 2 * (most + 2), 'REQ-P67', () => `${name()}: read ${p.reads} members`);
        }));
    });

    it('RL3b, REQ-P67: a typed array longer than the budget gives up at once, a BigInt64Array too; the engine\'s own "Invalid string length" is TOO_LONG', () => {
        check(SEED + 3, 300, fc.property(fc.integer({ min: 1, max: 400 }), fc.integer({ min: 1, max: 3000 }), fc.constantFrom('Uint8Array', 'BigInt64Array', 'Float32Array'), fc.constantFrom('top', 'member', 'element'), (most, extra, kind, where) => {
            const n = most + extra;
            const t = new (globalThis as unknown as Record<string, new (n: number) => object>)[kind]!(n);
            const v = where === 'top' ? t : where === 'member' ? { a: t } : [t];
            const got = total('REQ-P67', 'writtenWithin', () => P.writtenWithin(v, most));
            holds(got === P.TOO_LONG, 'REQ-P67', () => `a ${kind} of ${n} elements (${where}) under a budget of ${most} gave ${typeof got === 'string' ? `a text of ${got.length}` : String(got)}`);
        }));
        check(SEED + 4, 200, fc.property(fc.integer({ min: 1, max: 4096 }), fc.constantFrom('top', 'member', 'element'), fc.constantFrom('Invalid string length', 'Invalid string length: 536870888'), (most, where, msg) => {
            const thrower = { toJSON: () => {
                throw new RangeError(msg);
            } };
            const v = where === 'top' ? thrower : where === 'member' ? { a: thrower } : [thrower];
            const got = total('REQ-P67', 'writtenWithin', () => P.writtenWithin(v, most));
            holds(got === P.TOO_LONG, 'REQ-P67', () => `a toJSON that throws the engine's RangeError("${msg}") (${where}) gave ${String(got)}`);
        }));
        // a number is counted as one character and may be written as one: its text is given at a budget of its length
        check(SEED + 12, 100, fc.property(fc.integer({ min: 0, max: 9 }), (d) => {
            const got = P.writtenWithin(d, 1);
            holds(got === String(d), 'REQ-P67', () => `writtenWithin(${d}, 1) gave ${String(got)}`);
        }));
    });

    it('RL4, REQ-P63 / R15P-B5: nestsDeeperThan reads at most most members, never calls a shallow value deeper, and finds a deep one within its budget', () => {
        check(SEED + 5, 800, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const p = newProbe();
            const max = r.int(1, 12);
            const width = r.int(0, 1) ? r.int(0, 30) : r.int(200, 3000);
            const shape = r.int(0, 3);
            // wide (a Proxy array or an object of getters), a diamond of getters, or a nest of wide levels
            const leafDepth = r.int(0, max + 3);
            const leaf = nest(leafDepth);
            const v: unknown =
                shape === 0
                    ? countedArray(Array.from({ length: width }, (_, i) => (i === width - 1 ? leaf : i)), p)
                    : shape === 1
                      ? Object.defineProperties({}, Object.fromEntries(Array.from({ length: width }, (_, i) => [`k${i}`, { get: () => (p.on && p.reads++, i === 0 ? leaf : i), enumerable: true }])))
                      : shape === 2
                        ? diamond(r.int(1, 12), p, true, 1, leaf)
                        : nest(r.int(0, 3), countedArray(Array.from({ length: width }, () => leaf), p));
            const text = JSON.stringify(v);
            const depth = textDepth(text);
            const size = specCount(v, 1e6);
            const most = r.int(0, 2) === 0 ? r.int(0, 50) : r.int(0, 1) ? size + r.int(0, 5) : r.int(0, 3000);
            for (const written of [false, true]) {
                const got = reading(p, () => total('REQ-P63', 'nestsDeeperThan', () => P.nestsDeeperThan(v, max, most, written)));
                holds(p.reads <= most + 1, 'REQ-P63', () => `nestsDeeperThan(…, ${max}, ${most}${written ? ', written' : ''}) read ${p.reads} members of ${P.shownValue(v)}`);
                if (depth <= max) holds(!got, 'REQ-P63', () => `nestsDeeperThan(…, ${max}, ${most}${written ? ', written' : ''}) called ${P.shownValue(v)} (text ${depth} deep) deeper`);
                if (depth > max && most >= size) holds(got, 'REQ-P63', () => `nestsDeeperThan(…, ${max}, ${most}${written ? ', written' : ''}) missed the depth ${depth} of ${P.shownValue(v)} (${size} values)`);
            }
        }));
    });

    it('RL5, REQ-P56 / REQ-P61 / REQ-P65: reasonOf and shownValue are bounded and name what they cannot write', () => {
        // the spec's naming of plain data (REQ-P56): the copy with strings cut to SHOWN_STRING, and its three bounds
        const specShown = (x: unknown): string => {
            if (typeof x === 'string') return x.length > 40 ? `a string of ${x.length} characters` : JSON.stringify(x);
            if (typeof x !== 'object' || x === null) return String(x);
            let visits = 0;
            let chars = 0;
            let listed = 0;
            const copies = new Map<object, unknown>();
            const copy = (v: unknown): unknown => {
                if (typeof v === 'string') return v.length > 80 ? `${v.slice(0, 80)}…` : v;
                if (typeof v !== 'object' || v === null) return v;
                const known = copies.get(v);
                if (known !== undefined) return known;
                let out: unknown;
                if (Array.isArray(v)) {
                    listed += v.length;
                    out = v.map(copy);
                } else {
                    const ks = Object.keys(v);
                    listed += ks.length;
                    out = Object.fromEntries(ks.map((k) => [k, copy((v as Record<string, unknown>)[k])]));
                }
                copies.set(v, out);
                return out;
            };
            const cut = copy(x);
            const walk = (key: string, v: unknown): void => {
                visits++;
                chars += key.length;
                if (typeof v === 'string') chars += v.length;
                if (typeof v === 'object' && v !== null) {
                    if (Array.isArray(v)) v.forEach((e, i) => walk(String(i), e));
                    else for (const [k, m] of Object.entries(v)) walk(k, m);
                }
            };
            walk('', cut);
            if (visits > P.SHOWN_VISITS || listed > P.SHOWN_VISITS || chars > P.SHOWN_CHARS) return Array.isArray(x) ? 'an array' : 'an object';
            const text = JSON.stringify(cut);
            return text.length > 80 ? `${text.slice(0, 80)}…` : text;
        };
        check(SEED + 6, 600, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const kind = r.int(0, 6);
            if (kind === 0) {
                // plain data around the three bounds: shared references, long strings, wide arrays, random trees
                const x: unknown = (() => {
                    switch (r.int(0, 3)) {
                        case 0: {
                            const o = r.int(0, 1) ? { a: 0 } : { a: '' };
                            return Array.from({ length: r.int(300, 999) }, () => o);
                        }
                        case 1:
                            return Array.from({ length: r.int(20, 70) }, () => 'x'.repeat(r.int(60, 2000)));
                        case 2:
                            return { a: 'y'.repeat(r.int(10, 9000)), b: [r.int(0, 9)] };
                        default:
                            return hostValue(r, { depth: 3, width: 6, kinds: kinds('share'), wide: 5, diamond: 1 }, newProbe());
                    }
                })();
                const got = total('REQ-P53', 'shownValue', () => P.shownValue(x));
                const want = specShown(x);
                holds(got === want, 'REQ-P56', () => `shownValue gave ${show(got)}, the spec's naming ${show(want)}`);
            } else if (kind === 1) {
                const n = r.int(0, 1) ? r.int(0, 100) : r.int(1000, 100_000);
                const T = [Uint8Array, Int32Array, Float64Array, BigInt64Array][r.int(0, 3)]!;
                const x = r.int(0, 4) === 0 ? new DataView(new ArrayBuffer(n)) : new T(n);
                const want = x instanceof DataView ? 'a DataView' : `a ${T.name} of ${n} elements`;
                holds(P.shownValue(x) === want, 'REQ-P61', () => `shownValue of ${want} gave ${show(P.shownValue(x))}`);
                holds(P.reasonOf(x) === want, 'REQ-P56,REQ-P61', () => `reasonOf of ${want} gave ${show(P.reasonOf(x).slice(0, 120))}`);
            } else if (kind === 2) {
                const s = 's'.repeat(r.int(0, 1) ? r.int(0, 60) : r.int(1000, 100_000));
                const want = s.length > 40 ? `a String object of ${s.length} characters` : `a String object (${JSON.stringify(s)})`;
                holds(P.shownValue(new String(s)) === want, 'REQ-P65', () => `shownValue of a String object of ${s.length} gave ${show(P.shownValue(new String(s)))}`);
            } else if (kind === 3) {
                // an array as shownValue names it, also in reasonOf (R12P-B5: String joined every element)
                const x = r.int(0, 1) ? Array.from({ length: r.int(0, 40) }, () => r.int(0, 9)) : Array.from({ length: r.int(1, 999) }, () => 'z'.repeat(r.int(0, 3000)));
                holds(P.reasonOf(x) === P.shownValue(x), 'REQ-P56', () => `reasonOf of an array gave ${show(P.reasonOf(x).slice(0, 120))}, shownValue ${show(P.shownValue(x))}`);
            } else if (kind === 4) {
                // what is thrown, of any length: at most REASON_CHARS characters and the mark
                const n = r.int(0, 1) ? r.int(0, 3000) : r.int(3000, 200_000);
                const text = 'm'.repeat(n);
                const x = [text, new Error(text), { toString: () => text }, new RangeError(text)][r.int(0, 3)];
                const got = P.reasonOf(x);
                holds(got.length <= P.REASON_CHARS + 32, 'REQ-P56', () => `reasonOf of a value of ${n} characters gave ${got.length}`);
            } else if (kind === 5) {
                // what shownValue lists is held no further when it is more than SHOWN_VISITS members (R13P-A4)
                const n = r.int(P.SHOWN_VISITS + 1, 3000);
                let held = 0;
                const target = Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
                const x = new Proxy(target, {
                    getOwnPropertyDescriptor(t, k) {
                        held++;
                        return Reflect.getOwnPropertyDescriptor(t, k);
                    },
                });
                const got = P.shownValue(x);
                holds(held <= n + P.SHOWN_VISITS, 'REQ-P56,REQ-P61', () => `shownValue of an object of ${n} members read ${held} of their descriptors (${got})`);
            } else {
                const x = r.int(0, 1) ? 'q'.repeat(r.int(41, 5000)) : Array.from({ length: r.int(1, 50) }, (_, i) => i);
                holds(P.reasonOf(x) === (typeof x === 'string' ? (x.length > P.REASON_CHARS ? `${x.slice(0, P.REASON_CHARS)}… (${x.length} characters)` : x) : P.shownValue(x)), 'REQ-P46,REQ-P56', () => `reasonOf gave ${show(P.reasonOf(x).slice(0, 100))}`);
            }
        }));
    });

    it('RL6, REQ-P54: arrayFrom reads the length once, and no element unless it is a number of at most the limit', () => {
        check(SEED + 7, 1500, fc.property(fc.integer({ min: 0, max: 20 }), fc.gen(), (most, g) => {
            const r = rngOf(g);
            const choices: unknown[] = [most - 1, most, most + 1, most + 2, 0, r.int(0, 25), Number.NaN, Infinity, -1, 2 ** 32 - 1, String(r.int(0, most)), { valueOf: () => r.int(0, most) }, null, undefined, 1.5];
            const len = choices[r.int(0, choices.length - 1)];
            const isArray = r.int(0, 9) > 0;
            let lengthReads = 0;
            let elementReads = 0;
            const STOP = most + 5;
            const base = isArray ? [] : {};
            const x = new Proxy(base, {
                get(_t, k) {
                    if (k === 'length') {
                        lengthReads++;
                        return len;
                    }
                    if (typeof k === 'string' && /^\d+$/.test(k)) {
                        // a runaway read ends here: the property counts it and stops the loop
                        if (++elementReads > STOP) throw new Error('read past the bound (the property)');
                        return `e${k}`;
                    }
                    return undefined;
                },
            });
            const got = total('REQ-P54', 'arrayFrom', () => P.arrayFrom(x, most));
            const takes = isArray && typeof len === 'number' && len <= most;
            const name = `arrayFrom(${isArray ? 'an array' : 'an object'} whose length is ${show(len)}, ${most})`;
            if (!takes) {
                holds(got === null, 'REQ-P54', () => `${name} gave ${show(got)}`);
                holds(elementReads === 0, 'REQ-P54', () => `${name} read ${elementReads} elements`);
            } else {
                // each element below the length once: the indices 0, 1, ... less than it
                const n = Math.max(0, Math.ceil(len as number));
                holds(got !== null && got.length === n && got.every((e, i) => e === `e${i}`), 'REQ-P54', () => `${name} gave ${show(got)}`);
                holds(elementReads === n, 'REQ-P54', () => `${name} read ${elementReads} elements`);
            }
            if (isArray) holds(lengthReads <= 1, 'REQ-P54', () => `${name} read the length ${lengthReads} times`);
        }));
    });

    it('RL7, REQ-P71 / REQ-P70: no brand check throws for a frame; around the box brand checks Error.stackTraceLimit is 0 and given back, an accessor never called', () => {
        // frames whose objects carry the key `length` in every shape (B's p5, p6), parsed by both ends
        check(SEED + 8, 300, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const member = (d: number): unknown => {
                const k = r.int(0, 5);
                if (d > 4 || k === 0) return r.int(0, 1) ? r.int(0, 9) : 'x';
                if (k === 1) return Array.from({ length: r.int(0, 3) }, () => member(d + 1));
                const o: Record<string, unknown> = { length: member(d + 1) };
                if (r.int(0, 1)) o.a = member(d + 1);
                if (r.int(0, 2) === 0) o.rawJSON = '1';
                return o;
            };
            const many = Array.from({ length: r.int(1, 40) }, () => member(0));
            const frames = [
                JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: many }),
                JSON.stringify({ type: 'presence', state: { length: many[0], list: many } }),
                JSON.stringify({ type: 'ping', t: 1, length: many }),
            ];
            const server = [
                JSON.stringify({ type: 'op', rev: 1, client: 'c', seq: 1, user: 'u', ops: many, h: 'h' }),
                JSON.stringify({ type: 'presence', client: 'c', user: 'u', state: { length: many } }),
            ];
            const b = branded(() => {
                for (const f of frames) P.parseClientMessage(f);
                for (const f of server) P.parseServerMessage(f);
            });
            const thrown = b.throws.String + b.throws.Number + b.throws.Boolean;
            holds(thrown === 0, 'REQ-P71', () => `parsing ${frames.length + server.length} frames made ${thrown} brand checks that threw (${show(b.throws)}); a member: ${show(many[0])}`);
        }));
        const limitDescriptor = Reflect.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
        check(SEED + 9, 400, fc.property(fc.gen(), fc.constantFrom('10', '100', 'Infinity', '0', 'absent', 'accessor', 'frozen'), (g, setting) => {
            const r = rngOf(g);
            const v = hostValue(r, { depth: 4, width: 5, kinds: kinds('box', 'shapedBox', 'raw', 'shaped'), wide: 20, diamond: 1 }, newProbe());
            const deep = { a: nest(r.int(0, 12), v) };
            let setterCalls = 0;
            let getterCalls = 0;
            const before = (): void => {
                if (setting === 'absent') delete (Error as { stackTraceLimit?: unknown }).stackTraceLimit;
                else if (setting === 'accessor') Object.defineProperty(Error, 'stackTraceLimit', { get: () => (getterCalls++, 10), set: () => void setterCalls++, configurable: true });
                else if (setting === 'frozen') Object.defineProperty(Error, 'stackTraceLimit', { value: 7, writable: false, configurable: true });
                else Object.defineProperty(Error, 'stackTraceLimit', { value: Number(setting), writable: true, configurable: true, enumerable: true });
            };
            let after: PropertyDescriptor | undefined;
            let seen: unknown[] = [];
            let threw: unknown = null;
            try {
                before();
                const want = Reflect.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
                const b = branded(() => {
                    try {
                        P.valuesMoreThan(deep, 1e6);
                        P.nestsDeeperThan(deep, r.int(1, 10), 1e6, true);
                        P.writtenWithin(deep, 1e6);
                    } catch (e) {
                        threw = e;
                    }
                });
                seen = b.limits;
                after = Reflect.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
                holds(threw === null || !(threw instanceof TypeError && /read.only|stackTraceLimit/i.test(String(threw))), 'REQ-P70', () => `with Error.stackTraceLimit ${setting} the checks threw ${String(threw)}`);
                holds(setterCalls === 0 && getterCalls === 0, 'REQ-P70', () => `the accessor Error.stackTraceLimit was called (set ${setterCalls}, get ${getterCalls})`);
                holds(show(after) === show(want), 'REQ-P70', () => `Error.stackTraceLimit ${setting} is ${show(after)} after the checks`);
                if (setting !== 'absent' && setting !== 'accessor' && setting !== 'frozen') holds(seen.every((l) => l === 0), 'REQ-P70', () => `with Error.stackTraceLimit ${setting} the box brand checks ran at ${show([...new Set(seen)])}`);
            } finally {
                if (limitDescriptor) Object.defineProperty(Error, 'stackTraceLimit', limitDescriptor);
                else delete (Error as { stackTraceLimit?: unknown }).stackTraceLimit;
            }
        }));
    });

    it('RL8, REQ-C80 / REQ-P63: setPresence reads a bounded part of any state, and counts a member whose toJSON gives undefined', () => {
        check(SEED + 10, 300, fc.property(fc.constantFrom(16, 64, 256), fc.gen(), (most, g) => {
            const r = rngOf(g);
            const peer = new Peer({ limits: { MAX_PRESENCE_CHARS: most } });
            try {
                const p = newProbe();
                const levels = r.int(8, 13);
                const shape = r.int(0, 4);
                const d = diamond(levels, p, true, r.int(0, 1) ? 1 : r.int(2, 30));
                const state: unknown =
                    shape === 0
                        ? d
                        : shape === 1
                          ? { toJSON: () => d }
                          : shape === 2
                            ? { a: d, b: 1 }
                            : shape === 3
                              ? Object.fromEntries(Array.from({ length: most + r.int(1, 200) }, (_, i) => [`k${i}`, { toJSON: () => undefined }]))
                              : { list: countedArray(Array.from({ length: r.int(most + 1, 5000) }, (_, i) => i), p) };
                let err: unknown = null;
                reading(p, () => {
                    try {
                        peer.session.setPresence(state as never);
                    } catch (e) {
                        err = e;
                    }
                });
                holds(p.reads <= 4 * (most + 2), 'REQ-C80,REQ-P63', () => `setPresence (MAX_PRESENCE_CHARS ${most}) read ${p.reads} members of a state of shape ${shape} (${levels} levels)`);
                holds(err instanceof Error && err.message === 'presence state is too large', 'REQ-C80,REQ-P63', () => `setPresence (MAX_PRESENCE_CHARS ${most}) of a state of shape ${shape} ended with ${String(err)}`);
            } finally {
                peer.end();
            }
        }));
    });

    it('RL9, REQ-C69 / REQ-P54: a flush that returns an array longer than MAX_FLUSH_OPS has none of its elements read', () => {
        check(SEED + 11, 12, fc.property(fc.constantFrom(1, 2, 1000, 2 ** 32 - 1 - MAX_FLUSH_OPS), fc.boolean(), (extra, final) => {
            let reads = 0;
            const len = MAX_FLUSH_OPS + extra;
            const huge = new Proxy([], {
                get(_t, k) {
                    if (k === 'length') return len;
                    if (typeof k === 'string' && /^\d+$/.test(k)) {
                        if (++reads > 10) throw new Error('read past the bound (the property)');
                        return undefined;
                    }
                    return undefined;
                },
            });
            class Huge extends ModelEditor {
                hand = false;
                override flush(f?: boolean): never {
                    void super.flush(f);
                    return (this.hand ? huge : []) as never;
                }
            }
            const editor = new Huge(emptyBook());
            const peer = new Peer({ editor });
            try {
                peer.live();
                editor.hand = true;
                if (final) peer.session.close();
                else {
                    peer.session.pump();
                    peer.runTasks();
                }
                holds(reads === 0, 'REQ-C69,REQ-P54', () => `a flush (${final ? 'final' : 'a pump\'s'}) that returned an array of ${len} elements had ${reads} of them read`);
            } finally {
                editor.hand = false;
                peer.end();
            }
        }));
    });
});
