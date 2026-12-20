/**
 * Family "typed-value" (6 fixed bugs): a value reads as the text that carries it reads, and the index maps read as
 * the engine's maps.
 *
 * - typed cell values (02 REQ-M4): extraction types a value as the pseudo-code of `typeValue` and `booleanOf`
 *   (Univer's `extractBooleanValue`) does, an object value as its `canon`;
 * - -0 (REQ-M43): a state extracted from a snapshot holding -0 at its number places equals, value by value
 *   (`Object.is`), the state read back from its own JSON text, and `validateOp` refuses an operation carrying -0;
 * - members the text does not write (REQ-M43, R7T-B1): an operation holding an accessor, a member that is not
 *   enumerable (a hidden `toJSON` too), a symbol key, an array of another prototype or with a member besides its
 *   indexes, or an element that is not enumerable, at any place, is refused; frozen objects and objects without a
 *   prototype are taken as their text;
 * - IndexMap and IndexSet against Map and Set (REQ-M50): iterator helpers, the ES2025 set methods, keys that are not
 *   numbers (never read), the iterators' tags, own members and prototypes, and the shared method functions.
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Json, JsonObject, Op } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { genBook, genOp } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { differ, specNormContent } from './spec';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { bookFromJson, bookToJson, extractBook, extractSheet, IndexMap, indexKeySalt, IndexSet, seedIndexKeys, validateOp } from '../../src/index';

const SEED = propsSeed(20261225);
const FAMILIES = { families: new Set(['cf', 'dv']) };

// ---------------------------------------------------------------------------------------------------------------
// Typed cell values
// ---------------------------------------------------------------------------------------------------------------

const VALUES: Json[] = [
    '1', '0', ' 1 ', '1e0', '1.0', '01', '-1', '2', 'TRUE', 'true', 'True', 'FALSE', 'false', 'yes', '', 'x', '0x10', '9007199254740993', '1.5',
    0, 1, 2, -1, 0.5, 1e21, true, false, { b: 1, a: 2 }, { z: [3, 1], a: { y: 1, b: 0 } }, [2, 1], [], {},
];

describe(`typed-value: typed cell values (seed ${SEED})`, () => {
    it('REQ-M4: extraction types a cell value as typeValue and booleanOf (Univer\'s extractBooleanValue) do: t = 3 by the reading of the value, not its truthiness; an object value as its canon text', () => {
        check(
            SEED,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const raw: JsonObject = { v: pick(rng, VALUES) };
                if (chance(rng, 3, 4)) raw.t = pick<Json>(rng, [1, 2, 3, 3, 3, 4, 9, '3']);
                const sheet = total('REQ-M23', 'extractSheet', () => extractSheet({ name: 'S', rowCount: 2, columnCount: 2, cellData: { 0: { 0: raw } } }));
                const got = sheet.cells.get(0)?.get(0)?.c;
                const want = specNormContent(raw);
                const d = got === undefined || want === undefined ? (got === want ? null : 'one is absent') : differ(got, want, false);
                holds(d === null, 'REQ-M4', () => `${show(raw)} gave ${show(got)}, typeValue gives ${show(want)} (${d})`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// -0
// ---------------------------------------------------------------------------------------------------------------

const z = (rng: Rng, n: number): number => (n === 0 && chance(rng, 2, 3) ? -0 : n);

describe(`typed-value: -0 (seed ${SEED})`, () => {
    it('REQ-M43: a state extracted from a snapshot holding -0 at its number places (values, rich text, custom data, merge bounds, sizes, flags, freeze) is, value by value, the state extracted from the snapshot\'s JSON text and the state read back from its own JSON text', () => {
        check(
            SEED + 1,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const raw = {
                    name: 'S',
                    rowCount: 6,
                    columnCount: 6,
                    hidden: z(rng, 0),
                    freeze: { xSplit: z(rng, 0), ySplit: z(rng, rng.int(0, 1)), startRow: z(rng, 0), startColumn: z(rng, rng.int(-1, 1)) },
                    cellData: {
                        0: {
                            0: { v: z(rng, 0), t: pick(rng, [2, 1, 4, undefined]) },
                            1: { v: 'x', p: { a: [z(rng, 0), { b: z(rng, 0) }] }, custom: pick<unknown>(rng, [z(rng, 0), [z(rng, 0)], { k: z(rng, 0) }]) },
                            2: { v: pick(rng, ['-0', '0', '-0.0']), t: 2 },
                            3: { v: 1, s: { fs: z(rng, 0), bd: { t: { s: z(rng, 1), cl: { rgb: '#000' } } } } },
                        },
                    },
                    rowData: { 1: { h: z(rng, 0), hd: z(rng, 0), custom: { q: z(rng, 0) } } },
                    columnData: { 2: { w: z(rng, 0), hd: z(rng, rng.int(0, 1)) } },
                    mergeData: [{ startRow: z(rng, 0), endRow: 1, startColumn: z(rng, 0), endColumn: z(rng, rng.int(0, 1)) + 1 }],
                } as unknown as JsonObject;
                const book = total('REQ-M23', 'extractBook', () => extractBook({ sheets: { s1: raw } }));
                const json = bookToJson(book);
                // the snapshot as its JSON text writes it: -0 is 0 there
                const fromText = bookToJson(extractBook({ sheets: { s1: JSON.parse(JSON.stringify(raw)) as JsonObject } }));
                const d1 = differ(json, fromText, false);
                holds(d1 === null, 'REQ-M43', () => `the state of the snapshot and the state of its JSON text differ at ${d1}`);
                const back = bookToJson(bookFromJson(JSON.parse(JSON.stringify(json)) as JsonObject));
                const d2 = differ(json, back, false);
                holds(d2 === null, 'REQ-M43', () => `the state and the state read from its own text differ at ${d2}`);
            })
        );
    });

    it('REQ-M43 / REQ-M26: validateOp refuses an operation that carries -0 at any number place (an index, a size, a flag, a value, deep in a value)', () => {
        check(
            SEED + 2,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = genBook(rng);
                const op = genOp(rng, book);
                if (!op) return;
                const text = JSON.parse(JSON.stringify(op)) as Json;
                const zeros: [Record<string, Json> | Json[], string | number][] = [];
                const walk = (x: Json): void => {
                    if (Array.isArray(x)) x.forEach((v, i) => (v === 0 ? zeros.push([x, i]) : walk(v)));
                    else if (typeof x === 'object' && x !== null) for (const k of Object.keys(x)) x[k] === 0 ? zeros.push([x, k]) : walk(x[k]!);
                };
                walk(text);
                if (zeros.length === 0) return;
                holds(validateOp(text, FAMILIES) === null, 'generator', () => `a generated operation is refused: ${show(op)}`);
                const [where, k] = pick(rng, zeros);
                (where as Record<string | number, Json>)[k] = -0;
                holds(validateOp(text, FAMILIES) !== null, 'REQ-M43', () => `accepted with -0 at ${String(k)} of ${show(where)}: ${show(op)}`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Members the text does not write
// ---------------------------------------------------------------------------------------------------------------

class Sub<T> extends Array<T> {}

type Container = Record<string, unknown> | unknown[];

function containers(x: unknown, out: { node: Container; parent?: Container; key?: string | number }[] = [], parent?: Container, key?: string | number): typeof out {
    if (typeof x !== 'object' || x === null) return out;
    out.push({ node: x as Container, parent, key });
    if (Array.isArray(x)) x.forEach((v, i) => containers(v, out, x, i));
    else for (const k of Object.keys(x)) containers((x as Record<string, unknown>)[k], out, x as Container, k);
    return out;
}

/** One way of holding what the text does not write (REQ-M43 "数据成员"), at `c`; false when it does not apply there. */
function hide(rng: Rng, c: { node: Container; parent?: Container; key?: string | number }): string | false {
    const n = c.node;
    const keys = Object.keys(n);
    switch (rng.int(0, 6)) {
        case 0: {
            if (!keys.length) return false;
            const k = pick(rng, keys);
            const v = (n as Record<string, unknown>)[k];
            Object.defineProperty(n, k, { get: () => v, enumerable: true, configurable: true });
            return 'an accessor';
        }
        case 1:
            if (Array.isArray(n)) return false;
            Object.defineProperty(n, pick(rng, ['zz', 'toJSON']), { value: pick<unknown>(rng, [1, () => 0]), enumerable: false, configurable: true });
            return 'a member that is not enumerable';
        case 2:
            (n as unknown as Record<symbol, unknown>)[Symbol('s')] = 1;
            return 'a symbol key';
        case 3: {
            if (!Array.isArray(n) || c.parent === undefined) return false;
            const s = Sub.from(n);
            (c.parent as Record<string | number, unknown>)[c.key!] = s;
            return 'an array of another prototype';
        }
        case 4:
            if (!Array.isArray(n)) return false;
            (n as unknown as Record<string, unknown>)[pick(rng, ['extra', '-1', '1.5'])] = 1;
            return 'an array with a member besides its indexes';
        case 5: {
            if (!Array.isArray(n) || n.length === 0) return false;
            const i = rng.int(0, n.length - 1);
            Object.defineProperty(n, i, { value: n[i], enumerable: false, configurable: true, writable: true });
            return 'an element that is not enumerable';
        }
        default:
            if (Array.isArray(n)) return false;
            Object.defineProperty(n, 'toJSON', { value: () => ({}), enumerable: false, configurable: true });
            return 'a hidden toJSON';
    }
}

/** Operations with arrays and objects at several depths. */
function withArrays(rng: Rng): Op {
    return pick<() => Op>(rng, [
        () => ({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }, { r0: 3, r1: 3, c0: 0, c1: 2 }] }),
        () => ({ t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'm', params: { a: [1, { b: [2, 3] }], c: 'x' } }] }),
        () => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: 1, t: 2, p: { body: { runs: [{ st: 0, ed: 1 }] } } }, x: [{ k: [1, 2] }] } } } }),
        () => ({ t: 'rows.set', sheet: 's1', rows: { 2: { h: 20, custom: { list: [1, [2, { q: 3 }]] } } } }),
        () => ({ t: 'exclusive', muts: [{ id: 'e', params: [1, 2] }] }),
    ])();
}

describe(`typed-value: members the text does not write (seed ${SEED})`, () => {
    it('REQ-M43 / REQ-M26: an operation holding, at any place, an accessor, a member that is not enumerable (a hidden toJSON), a symbol key, an array of another prototype or with another member, or an element that is not enumerable, is refused; frozen objects and objects without a prototype are taken as their text', () => {
        const kinds = new Map<string, number>();
        check(
            SEED + 3,
            2500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const base = chance(rng, 1, 2) ? withArrays(rng) : (genOp(rng, genBook(rng)) ?? withArrays(rng));
                const op = JSON.parse(JSON.stringify(base)) as Op;
                const clean = validateOp(op, FAMILIES);
                holds(clean === null, 'generator', () => `a generated operation is refused: ${show(op)}: ${clean}`);
                const all = containers(op);
                const at = pick(rng, all);
                if (chance(rng, 1, 6)) {
                    // the same text in a form REQ-M43 accepts
                    if (!Array.isArray(at.node) && at.parent !== undefined && chance(rng, 1, 2)) (at.parent as Record<string | number, unknown>)[at.key!] = Object.assign(Object.create(null) as object, at.node);
                    else Object.freeze(at.node);
                    holds(validateOp(op, FAMILIES) === null, 'REQ-M43', () => `a frozen or prototype-less object refused: ${show(op)}: ${validateOp(op, FAMILIES)}`);
                    return;
                }
                const how = hide(rng, at);
                if (how === false) return;
                kinds.set(how, (kinds.get(how) ?? 0) + 1);
                const why = total('REQ-M52', 'validateOp', () => validateOp(op, FAMILIES));
                holds(why !== null, 'REQ-M43', () => `accepted with ${how} in ${show(base)}`);
            })
        );
        holds(kinds.size >= 7, 'generator', () => `kinds drawn: ${show([...kinds])}`);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// IndexMap and IndexSet against Map and Set
// ---------------------------------------------------------------------------------------------------------------

const SMALL = 2 ** 30;
const indexes = (rng: Rng, n: number): number[] => Array.from({ length: n }, () => pick(rng, [rng.int(0, 40), rng.int(0, 2 ** 24), SMALL - 1, SMALL + rng.int(0, 2)]));

function withSalt<T>(rng: Rng, f: () => T): T {
    const original = indexKeySalt();
    seedIndexKeys(rng.int(1, SMALL - 1));
    try {
        return f();
    } finally {
        seedIndexKeys(original);
    }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

describe(`typed-value: IndexMap and IndexSet against Map and Set (seed ${SEED})`, () => {
    it('REQ-M50: iterator helpers (map, filter, take, drop, toArray, reduce) on the iterators of an IndexMap or IndexSet give what they give on a Map or Set of the same entries', () => {
        check(
            SEED + 4,
            500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                withSalt(rng, () => {
                    const ks = indexes(rng, rng.int(0, 12));
                    const m = new IndexMap(ks.map((k, i) => [k, i] as [number, number]));
                    const ref = new Map(ks.map((k, i) => [k, i] as [number, number]));
                    const s = new IndexSet(ks);
                    const sref = new Set(ks);
                    const d = rng.int(0, 3);
                    const chain = (it: Iterator<unknown>): unknown => {
                        const h = it as unknown as { map: (f: (x: unknown) => unknown) => unknown };
                        const x = h.map((v) => JSON.stringify(v)) as { filter: (f: (x: string) => boolean) => { drop: (n: number) => { take: (n: number) => { toArray: () => string[] } } } };
                        return x.filter((t) => t.length % 2 === 0 || d > 1).drop(d).take(5).toArray();
                    };
                    const cases: [string, () => unknown, () => unknown][] = [
                        ['IndexMap.keys', () => chain(m.keys()), () => chain(ref.keys())],
                        ['IndexMap.values', () => chain(m.values()), () => chain(ref.values())],
                        ['IndexMap.entries', () => chain(m.entries()), () => chain(ref.entries())],
                        ['IndexSet.values', () => chain(s.values()), () => chain(sref.values())],
                        ['IndexSet.entries', () => chain(s.entries()), () => chain(sref.entries())],
                        ['IndexMap.reduce', () => (m.keys() as unknown as { reduce: (f: (a: number, b: number) => number, i: number) => number }).reduce((a, b) => a + b, 0), () => (ref.keys() as unknown as { reduce: (f: (a: number, b: number) => number, i: number) => number }).reduce((a, b) => a + b, 0)],
                    ];
                    for (const [what, got, want] of cases) {
                        const a = total('REQ-M50', `${what} with iterator helpers`, got);
                        holds(same(a, want()), 'REQ-M50', () => `${what}: ${show(a)} against ${show(want())}`);
                    }
                });
            })
        );
    });

    it('REQ-M50: the ES2025 set methods of an IndexSet give what they give on a Set of the same indexes, against Sets, IndexSets and Maps', () => {
        const METHODS = ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom'] as const;
        check(
            SEED + 5,
            800,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                withSalt(rng, () => {
                    const a = indexes(rng, rng.int(0, 8));
                    const b = chance(rng, 1, 3) ? a.filter(() => chance(rng, 1, 2)) : indexes(rng, rng.int(0, 8));
                    const s = new IndexSet(a);
                    const ref = new Set(a);
                    const others: [string, () => Set<number> | Map<number, number>][] = [
                        ['Set', () => new Set(b)],
                        ['IndexSet', () => new IndexSet(b)],
                        ['Map', () => new Map(b.map((k) => [k, 0] as [number, number]))],
                        ['itself', () => s],
                    ];
                    const m = pick(rng, METHODS);
                    const [kind, other] = pick(rng, others);
                    const call = (x: Set<number>, o: unknown): unknown => {
                        const r = (x as unknown as Record<string, (o: unknown) => unknown>)[m]!.call(x, o);
                        return r instanceof Set ? [...r] : r;
                    };
                    const got = total('REQ-M50', `IndexSet.${m}`, () => call(s, other()));
                    const want = call(ref, kind === 'itself' ? new Set(a) : kind === 'IndexSet' ? new Set(b) : other());
                    holds(same(got, want), 'REQ-M50', () => `IndexSet${show(a)}.${m}(${kind}${show(b)}): ${show(got)} against ${show(want)}`);
                });
            })
        );
    });

    it('REQ-M50: an IndexMap or IndexSet stores and gives back keys that are not numbers as a Map or Set does, never reading them (no valueOf, no throw on a bigint or a symbol)', () => {
        check(
            SEED + 6,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                withSalt(rng, () => {
                    let read = 0;
                    const spy = { valueOf: () => (read++, 7), toString: () => (read++, '7') };
                    const pool: unknown[] = [10n, 2n ** 40n, Symbol('k'), spy, '7', 'x', null, undefined, true, 1.5, -3, 7];
                    const keys = Array.from({ length: rng.int(1, 6) }, () => pick(rng, pool));
                    const m = new IndexMap<number>();
                    const ref = new Map<unknown, number>();
                    const s = new IndexSet();
                    const sref = new Set<unknown>();
                    total('REQ-M50', 'IndexMap and IndexSet with keys that are not numbers', () => {
                        keys.forEach((k, i) => {
                            m.set(k as number, i);
                            ref.set(k, i);
                            s.add(k as number);
                            sref.add(k);
                        });
                        const victim = pick(rng, keys);
                        holds(m.delete(victim as number) === ref.delete(victim) && s.delete(victim as number) === sref.delete(victim), 'REQ-M50', () => 'delete answered otherwise');
                        for (const k of pool) holds(m.get(k as number) === ref.get(k) && m.has(k as number) === ref.has(k) && s.has(k as number) === sref.has(k), 'REQ-M50', () => `get/has of ${String(k)} answered otherwise`);
                        holds([...m.keys()].every((k, i) => Object.is(k, [...ref.keys()][i])) && [...s].every((k, i) => Object.is(k, [...sref][i])), 'REQ-M50', () => 'the keys came back otherwise');
                    });
                    holds(read === 0, 'REQ-M50', () => `an object key was read ${read} times`);
                });
            })
        );
    });

    it('REQ-M50: the iterators of an IndexMap or IndexSet look as a Map\'s or Set\'s do (no own member, the tag, a prototype under %IteratorPrototype%, the same JSON text), and the methods that are one function in a Map or Set are one function here, none enumerable', () => {
        const ITERATOR = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object;
        const protoChain = (x: object): boolean => {
            for (let p = Object.getPrototypeOf(x) as object | null; p !== null; p = Object.getPrototypeOf(p) as object | null) if (p === ITERATOR) return true;
            return false;
        };
        check(
            SEED + 7,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                withSalt(rng, () => {
                    const ks = indexes(rng, rng.int(0, 5));
                    const m = new IndexMap(ks.map((k) => [k, 1] as [number, number]));
                    const ref = new Map(ks.map((k) => [k, 1] as [number, number]));
                    const s = new IndexSet(ks);
                    const sref = new Set(ks);
                    const its: [string, () => object, () => object][] = [
                        ['IndexMap.keys()', () => m.keys(), () => ref.keys()],
                        ['IndexMap.values()', () => m.values(), () => ref.values()],
                        ['IndexMap.entries()', () => m.entries(), () => ref.entries()],
                        ['IndexMap[Symbol.iterator]()', () => m[Symbol.iterator](), () => ref[Symbol.iterator]()],
                        ['IndexSet.values()', () => s.values(), () => sref.values()],
                        ['IndexSet.keys()', () => s.keys(), () => sref.keys()],
                        ['IndexSet.entries()', () => s.entries(), () => sref.entries()],
                    ];
                    for (const [what, a, b] of its) {
                        const x = a();
                        const y = b();
                        holds(Reflect.ownKeys(x).length === Reflect.ownKeys(y).length, 'REQ-M50', () => `${what} has own members ${show(Reflect.ownKeys(x).map(String))}`);
                        holds(Object.prototype.toString.call(x) === Object.prototype.toString.call(y), 'REQ-M50', () => `${what} is ${Object.prototype.toString.call(x)}, a ${Object.prototype.toString.call(y)} on the engine's`);
                        holds(protoChain(x) === protoChain(y), 'REQ-M50', () => `${what}: %IteratorPrototype% is not on its prototype chain`);
                        holds(JSON.stringify(x) === JSON.stringify(y), 'REQ-M50', () => `${what} writes ${JSON.stringify(x)}, the engine's ${JSON.stringify(y)}`);
                    }
                    holds((m[Symbol.iterator] === m.entries) === (ref[Symbol.iterator] === ref.entries), 'REQ-M50', () => 'IndexMap: [Symbol.iterator] is not entries');
                    holds((s.keys === s.values) === (sref.keys === sref.values) && (s[Symbol.iterator] === s.values) === (sref[Symbol.iterator] === sref.values), 'REQ-M50', () => 'IndexSet: keys or [Symbol.iterator] is not values');
                    const enumerable = (x: object): string[] => {
                        const out: string[] = [];
                        // eslint-disable-next-line no-restricted-syntax, guard-for-in
                        for (const k in x) out.push(k);
                        return out;
                    };
                    holds(same(enumerable(m), enumerable(ref)) && same(enumerable(s), enumerable(sref)), 'REQ-M50', () => `enumerable members: IndexMap ${show(enumerable(m))}, IndexSet ${show(enumerable(s))}`);
                });
            })
        );
    });
});
