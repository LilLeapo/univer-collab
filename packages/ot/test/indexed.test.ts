/**
 * 02 REQ-M50 (R7T-A1): the maps and sets keyed by indexes read and iterate as `Map` and `Set` do, and store every index
 * mixed with the salt they were made with; the state's maps are such maps wherever they are built. The cost side
 * (colliding rows cost what random rows cost) is in apply.cost.test.ts.
 */
import type { Book, Op } from '../src/index';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyOp, bookFromJson, bookToJson, cloneBook, copyIndexed, diffBook, extractBook, IndexMap, indexKeySalt, IndexSet, seedIndexKeys, tryApplyOps } from '../src/index';
import { after, book, setCell, v } from './helpers';

/** the keys as V8's table holds them: Map.prototype / Set.prototype read without the overridden methods */
const stored = (m: Map<number, unknown> | Set<number>): number[] => (m instanceof Map ? [...Map.prototype.keys.call(m)] : [...Set.prototype.values.call(m)]);

const A = 0x2a5a5a5;
const B = 0x1234567;

let saved = 0;
beforeEach(() => {
    saved = indexKeySalt();
});
afterEach(() => seedIndexKeys(saved));

describe('IndexMap and IndexSet (02 REQ-M50, R7T-A1)', () => {
    it('REQ-M50: an index is stored mixed with the salt and read back as itself; order, size, get, has, delete, forEach, entries, keys, values and iteration are those of a Map', () => {
        seedIndexKeys(A);
        const m = new IndexMap<string>([[5, 'a'], [1, 'b'], [1_000_000, 'c']]);
        expect(stored(m)).toEqual([5 ^ A, 1 ^ A, 1_000_000 ^ A]);
        expect([...m.keys()]).toEqual([5, 1, 1_000_000]);
        expect([...m.values()]).toEqual(['a', 'b', 'c']);
        expect([...m]).toEqual([[5, 'a'], [1, 'b'], [1_000_000, 'c']]);
        expect([...m.entries()]).toEqual([[5, 'a'], [1, 'b'], [1_000_000, 'c']]);
        expect(Object.fromEntries(m)).toEqual({ 1: 'b', 5: 'a', 1000000: 'c' });
        expect([m.get(5), m.get(1), m.get(1_000_000), m.get(5 ^ A), m.has(1), m.has(2), m.size]).toEqual(['a', 'b', 'c', undefined, true, false, 3]);
        const seen: [number, string][] = [];
        m.forEach(function (this: unknown, v, k, self) {
            seen.push([k, v]);
            expect(self).toBe(m);
            expect(this).toBe(seen);
        }, seen);
        expect(seen).toEqual([[5, 'a'], [1, 'b'], [1_000_000, 'c']]);
        expect(m.delete(1)).toBe(true);
        expect(m.delete(1)).toBe(false);
        expect(stored(m)).toEqual([5 ^ A, 1_000_000 ^ A]);
        m.set(5, 'z');
        expect([...m]).toEqual([[5, 'z'], [1_000_000, 'c']]);
        // what is not an index in [0, 2^30) is stored as it is (and so never meets a mixed index)
        const odd = new IndexMap<number>([[-1, 1], [2 ** 30, 2], [1.5, 3]]);
        expect(stored(odd)).toEqual([-1, 2 ** 30, 1.5]);
        expect([odd.get(-1), odd.get(2 ** 30), odd.get(1.5)]).toEqual([1, 2, 3]);
    });

    it('QA6 (R8 review) / REQ-M50: the iterators of an index map and set are iterators as those of a Map and a Set are: the same prototype chain, and what the engine gives an iterator works on them', () => {
        seedIndexKeys(A);
        const m = new IndexMap<string>([[5, 'a'], [1, 'b']]);
        const s = new IndexSet([7, 3]);
        const proto = Object.getPrototypeOf(Object.getPrototypeOf(new Map().keys()));
        for (const it of [m.keys(), m.entries(), m[Symbol.iterator](), s.values(), s.keys(), s.entries()]) expect(Object.getPrototypeOf(Object.getPrototypeOf(it))).toBe(proto);
        // the iterator helpers of the engine (Node 22 and later), where there are any
        const helpers = proto as { toArray?: unknown };
        if (typeof helpers.toArray === 'function') {
            type Helped<T> = Iterator<T> & { toArray: () => T[]; map: <U>(f: (x: T) => U) => Helped<U> };
            expect((m.keys() as unknown as Helped<number>).toArray()).toEqual([5, 1]);
            expect((m.entries() as unknown as Helped<[number, string]>).map(([k, v]) => `${k}${v}`).toArray()).toEqual(['5a', '1b']);
            expect((s.values() as unknown as Helped<number>).toArray()).toEqual([7, 3]);
            expect((s.entries() as unknown as Helped<[number, number]>).toArray()).toEqual([[7, 7], [3, 3]]);
        }
    });

    it('R12T-B2 / REQ-M50: an iterator of an index map or set has no own member and says what it is, as one of a Map or a Set: JSON.stringify, Object.keys, Reflect.ownKeys and util.inspect of it show nothing of the stored keys or the salt; Object.prototype.toString gives the tag of the engine\'s', async () => {
        // reviewer B's p2-salt: the iterators held the stored keys' iterator and the salt as own enumerable members
        // (JSON.stringify(m.keys()) was {"it":{},"s":<the salt>}), and Object.prototype.toString said [object Iterator]
        const { inspect } = await import('node:util');
        seedIndexKeys(A);
        const m = new IndexMap<string>([[5, 'a']]);
        const s = new IndexSet([5]);
        const tag = (x: unknown): string => Object.prototype.toString.call(x);
        const pairs = [['map keys', m.keys(), new Map([[5, 'a']]).keys()], ['map entries', m.entries(), new Map([[5, 'a']]).entries()], ['map iterator', m[Symbol.iterator](), new Map([[5, 'a']])[Symbol.iterator]()], ['set values', s.values(), new Set([5]).values()], ['set keys', s.keys(), new Set([5]).keys()], ['set entries', s.entries(), new Set([5]).entries()], ['set iterator', s[Symbol.iterator](), new Set([5])[Symbol.iterator]()]] as const;
        for (const [name, it, ref] of pairs) {
            expect([JSON.stringify(it), Object.keys(it), Reflect.ownKeys(it), tag(it)], name).toEqual([JSON.stringify(ref), Object.keys(ref), Reflect.ownKeys(ref), tag(ref)]);
            expect(inspect(it, { showHidden: true, depth: 5 }), name).not.toContain(String(A));
            expect(inspect(it, { showHidden: true, depth: 5 }), name).not.toContain(String(5 ^ A));
        }
        // and they still iterate as a Map's and a Set's do
        expect([[...m.keys()], [...m.entries()], [...m], [...s.values()], [...s.keys()], [...s.entries()], [...s]]).toEqual([[5], [[5, 'a']], [[5, 'a']], [5], [5], [[5, 5]], [5]]);
    });

    it('R12T-B2 / REQ-M50: the methods that are one function in a Map and a Set are one function in an index map and set: [Symbol.iterator] is entries, keys and [Symbol.iterator] are values, with the attributes of a method', () => {
        // reviewer B's p2-salt: each was a method of its own that called the other
        const m = new IndexMap<string>();
        const s = new IndexSet();
        const same = (o: object, a: PropertyKey, b: PropertyKey): boolean => (o as Record<PropertyKey, unknown>)[a] === (o as Record<PropertyKey, unknown>)[b];
        expect([same(new Map(), Symbol.iterator, 'entries'), same(new Set(), Symbol.iterator, 'values'), same(new Set(), 'keys', 'values')]).toEqual([true, true, true]);
        expect([same(m, Symbol.iterator, 'entries'), same(s, Symbol.iterator, 'values'), same(s, 'keys', 'values')]).toEqual([true, true, true]);
        const attrs = (o: object, k: PropertyKey): unknown => {
            const d = Object.getOwnPropertyDescriptor(o, k)!;
            return [d.writable, d.enumerable, d.configurable, typeof d.value];
        };
        for (const [o, k] of [[IndexMap.prototype, Symbol.iterator], [IndexSet.prototype, Symbol.iterator], [IndexSet.prototype, 'keys']] as const) expect(attrs(o, k), String(k)).toEqual(attrs(o === IndexMap.prototype ? Map.prototype : Set.prototype, k));
    });

    it('R12T-B2 / REQ-M50: a key that is not a number is stored and read as a Map stores and reads it: never read (an object key\'s valueOf is never called), a bigint or a symbol is kept as it is, and none of them meets an index', () => {
        // reviewer B's p2-salt: mix ran k >>> 0 on every key, which called an object key's valueOf and threw a
        // TypeError on a bigint or a symbol (B's I02, Number.isInteger(k), was the one-line fix)
        seedIndexKeys(A);
        let calls = 0;
        const o = { valueOf: (): number => (calls++, 5) };
        const sym = Symbol('k');
        const keys: unknown[] = [o, 5n, sym, '5', null, undefined, true, 5, 5 ^ A];
        const m = new IndexMap<number>() as unknown as Map<unknown, number>;
        const s = new IndexSet() as unknown as Set<unknown>;
        const rm = new Map<unknown, number>();
        const rs = new Set<unknown>();
        keys.forEach((k, i) => {
            m.set(k, i);
            s.add(k);
            rm.set(k, i);
            rs.add(k);
        });
        expect([...m], 'entries').toEqual([...rm]);
        expect([...s], 'values').toEqual([...rs]);
        expect(keys.map((k) => [m.get(k), m.has(k), s.has(k)]), 'reads').toEqual(keys.map((k) => [rm.get(k), true, true]));
        // stored as they are, except the two numbers (an index and the number its salted value is)
        expect(stored(m as never), 'stored').toEqual([o, 5n, sym, '5', null, undefined, true, 5 ^ A, 5]);
        expect([m.delete(5n), m.delete(sym), m.delete(o), s.delete(5n), s.delete(sym), s.delete(o), m.size, s.size]).toEqual([true, true, true, true, true, true, 6, 6]);
        expect(calls, 'calls of the object key\'s valueOf').toBe(0);
    });

    it('QB1 (R8 review) / REQ-M50: diffBook gathers the rows and columns it walks in index sets: every index it puts in a set reaches the hash table mixed with the salt, none as it is', () => {
        seedIndexKeys(A);
        const from = book(1, 1000, 100);
        const to = after(
            from,
            setCell(3, 2, { c: v(1) }),
            setCell(70, 40, { c: v(2) }),
            setCell(900, 2, { c: v(3) }),
            { t: 'rows.set', sheet: 's1', rows: { 4: { h: 30 }, 80: { h: 40 } } },
            { t: 'cols.set', sheet: 's1', cols: { 5: { w: 50 } } }
        );
        const indexes = new Set([3, 70, 900, 2, 40, 4, 80, 5]);
        // what reaches a Set's table: IndexSet.add calls Set.prototype.add with the mixed key, a plain Set with the key
        const added: unknown[] = [];
        const add = Set.prototype.add;
        Set.prototype.add = function (this: Set<unknown>, x: unknown) {
            added.push(x);
            return add.call(this, x);
        };
        let ops;
        try {
            ops = diffBook(from, to);
        } finally {
            Set.prototype.add = add;
        }
        expect(ops.length).toBeGreaterThan(0);
        // A has bits above 2^25, every index here is below 1 000: a mixed index is never one of them
        expect(added.filter((x) => typeof x === 'number' && indexes.has(x))).toEqual([]);
        for (const k of [3, 70, 900, 2, 40, 4, 80, 5]) expect(added, String(k)).toContain(k ^ A);
    });

    it('REQ-M50: a map keeps the salt it was made with: after a new salt it still reads its keys; a copy, a remap and replaceEach keep the stored keys and the salt; a new map takes the new salt', () => {
        seedIndexKeys(A);
        const m = new IndexMap<string>([[7, 'x'], [3, 'y']]);
        seedIndexKeys(B);
        expect([m.get(7), m.get(3), m.has(7)]).toEqual(['x', 'y', true]);
        const c = copyIndexed(m);
        expect(c).toBeInstanceOf(IndexMap);
        expect(stored(c)).toEqual([7 ^ A, 3 ^ A]);
        expect([...c]).toEqual([[7, 'x'], [3, 'y']]);
        const r = IndexMap.remap(m, (k) => (k === 3 ? null : k + 1));
        expect(stored(r)).toEqual([8 ^ A]);
        expect([...r]).toEqual([[8, 'x']]);
        IndexMap.replaceEach(c, (v, k) => (k === 7 ? undefined : `${v}${k}`));
        expect(stored(c)).toEqual([3 ^ A]);
        expect([...c]).toEqual([[3, 'y3']]);
        expect(stored(m)).toEqual([7 ^ A, 3 ^ A]);
        const n = new IndexMap<string>([[7, 'x']]);
        expect(stored(n)).toEqual([7 ^ B]);
        // a plain Map copied: the salt of the time
        expect(stored(copyIndexed(new Map([[4, 1]])))).toEqual([4 ^ B]);
    });

    it('REQ-M50: an IndexSet stores its indexes mixed with the salt and reads as a Set; a copy keeps the salt', () => {
        seedIndexKeys(A);
        const s = new IndexSet([9, 2, 9, 600_000]);
        expect(stored(s)).toEqual([9 ^ A, 2 ^ A, 600_000 ^ A]);
        expect([...s]).toEqual([9, 2, 600_000]);
        expect([...s.values()]).toEqual([9, 2, 600_000]);
        expect([...s.keys()]).toEqual([9, 2, 600_000]);
        expect([...s.entries()]).toEqual([[9, 9], [2, 2], [600_000, 600_000]]);
        const seen: number[] = [];
        s.forEach((v, k) => seen.push(v, k));
        expect(seen).toEqual([9, 9, 2, 2, 600_000, 600_000]);
        expect([s.has(2), s.has(2 ^ A), s.size, s.delete(2), s.has(2), s.size]).toEqual([true, false, 3, true, false, 2]);
        seedIndexKeys(B);
        const c = s.copy();
        expect(stored(c)).toEqual([9 ^ A, 600_000 ^ A]);
        expect([...c]).toEqual([9, 600_000]);
        expect(c.add(1).has(1)).toBe(true);
    });

    it('R10T-B7 / REQ-M50: a map or set made under one salt and used after another is set reads, writes, iterates and copies by the salt it was made with: every method, against a Map and a Set of the same entries', () => {
        // reviewer B's p9b: each method that read "the salt now" instead of its own (I11, I31..I44 of B's) gave
        // other keys, or missed one, only when the salt had changed since the map was made
        const keys = [5, 1, 600_000, 17, 0, 1_073_741_823, 255];
        const pairs = (each: (f: (v: unknown, k: unknown) => void) => void): unknown[] => {
            const out: unknown[] = [];
            each((v, k) => out.push([k, v]));
            return out;
        };
        for (const [a, b] of [[A, B], [A, 0], [0, A], [1, 2], [0x3fffffff, B]] as const) {
            seedIndexKeys(a);
            const m = new IndexMap<string>(keys.map((k) => [k, `v${k}`] as [number, string]));
            const s = new IndexSet(keys);
            const rm = new Map<number, string>(keys.map((k) => [k, `v${k}`]));
            const rs = new Set<number>(keys);
            seedIndexKeys(b);
            const at = `made under ${a.toString(16)}, used under ${b.toString(16)}`;
            // reads
            expect(keys.map((k) => [m.get(k), m.has(k), s.has(k)]), at).toEqual(keys.map((k) => [rm.get(k), true, true]));
            expect([m.has(2), s.has(2)], at).toEqual([false, false]);
            expect([[...m], [...m.keys()], [...m.values()], [...m.entries()], pairs((f) => m.forEach(f))], at).toEqual([[...rm], [...rm.keys()], [...rm.values()], [...rm.entries()], [...rm]]);
            expect([[...s], [...s.keys()], [...s.values()], [...s.entries()], pairs((f) => s.forEach(f))], at).toEqual([[...rs], [...rs], [...rs], [...rs.entries()], [...rs].map((k) => [k, k])]);
            // remap and replaceEach keep the salt of the map they are given
            expect([...IndexMap.remap(m, (k) => (k === 17 ? null : k + 1))], at).toEqual([...rm].filter(([k]) => k !== 17).map(([k, v]) => [k + 1, v]));
            const re = m.copy();
            IndexMap.replaceEach(re, (v, k) => (k === 5 ? undefined : `${v}!${k}`));
            expect([...re], at).toEqual([...rm].filter(([k]) => k !== 5).map(([k, v]) => [k, `${v}!${k}`]));
            // writes: on copies (which keep the salt) and on the map and the set themselves
            for (const w of [m.copy(), copyIndexed(m), m]) {
                const r = new Map(rm);
                w.set(99, 'x').set(5, 'y');
                r.set(99, 'x').set(5, 'y');
                expect([w.delete(1), w.delete(2), r.delete(1)], at).toEqual([true, false, true]);
                expect([[...w], w.size, w.get(99), w.get(5), w.has(1)], at).toEqual([[...r], r.size, 'x', 'y', false]);
            }
            for (const w of [s.copy(), s]) {
                const r = new Set(rs);
                w.add(99).add(5);
                r.add(99).add(5);
                expect([w.delete(1), w.delete(2), r.delete(1)], at).toEqual([true, false, true]);
                expect([[...w], w.size, w.has(99), w.has(1)], at).toEqual([[...r], r.size, true, false]);
            }
        }
    });

    it('REQ-M50: seedIndexKeys keeps the low 30 bits of an integer and takes anything else for 0; with 0 the keys are stored as they are', () => {
        seedIndexKeys(2 ** 30 + 5);
        expect(indexKeySalt()).toBe(5);
        seedIndexKeys(-1);
        expect(indexKeySalt()).toBe(2 ** 30 - 1);
        seedIndexKeys(0.5);
        expect(indexKeySalt()).toBe(0);
        seedIndexKeys(Number.NaN);
        expect(indexKeySalt()).toBe(0);
        expect(stored(new IndexMap([[12, 0]]))).toEqual([12]);
    });

    it('R9T-B5 / REQ-M50: seedIndexKeys takes a number that is not an integer for 0 whatever its integer part, and anything that is not a number too; of an integer, the low 30 bits of the mathematical integer', () => {
        // reviewer B's p3d-seed: 0.5 and NaN give 0 also when the integer part is kept (truncation); 1.5 does not
        const notIntegers: unknown[] = [1.5, 2.5, 7.9, -0.5, -1.5, 1e-9, 2 ** 30 + 0.5, Number.NaN, Infinity, -Infinity, '5', '1.5', 5n, null, undefined, true, {}, [], [5]];
        for (const seed of notIntegers) {
            seedIndexKeys(A);
            seedIndexKeys(seed as never);
            expect(indexKeySalt(), String(seed)).toBe(0);
        }
        const integers = [0, 1, 5, 2 ** 30 - 1, 2 ** 30, 2 ** 30 + 5, 2 ** 31 + 9, 2 ** 32 + 7, 2 ** 32 - 1, -1, -5, -(2 ** 31), 2 ** 53, 2 ** 53 - 1, 1e21];
        for (const seed of integers) {
            seedIndexKeys(seed);
            expect(indexKeySalt(), String(seed)).toBe(Number(BigInt(seed) & BigInt(2 ** 30 - 1)));
        }
        seedIndexKeys(1.5);
        expect(stored(new IndexMap([[12, 0]]))).toEqual([12]);
    });

    it('REQ-M50: the maps of a state are index maps with the salt, as extraction, bookFromJson, cloneBook, applyOp and tryApplyOps build them', () => {
        seedIndexKeys(A);
        const S = extractBook({ sheetOrder: ['s1'], sheets: { s1: { id: 's1', name: 'S', rowCount: 100, columnCount: 10, cellData: { 40: { 3: { v: 1 } } }, rowData: { 40: { h: 30 } }, columnData: { 3: { w: 80 } } } } });
        const maps = (b: Book): (Map<number, unknown> | undefined)[] => {
            const s = b.sheets.get('s1')!;
            return [s.cells, s.cells.get(40) ?? s.cells.get(41), s.rows, s.cols];
        };
        const check = (b: Book, what: string): void => {
            for (const m of maps(b)) {
                expect(m, what).toBeInstanceOf(IndexMap);
                for (const k of stored(m!)) expect([k ^ A].some((i) => m!.has(i)), what).toBe(true);
            }
            expect(stored(b.sheets.get('s1')!.rows), what).not.toEqual([...b.sheets.get('s1')!.rows.keys()]);
        };
        check(S, 'extractBook');
        check(bookFromJson(bookToJson(S)), 'bookFromJson');
        check(cloneBook(S), 'cloneBook');
        const ops: Op[] = [{ t: 'rows.insert', sheet: 's1', at: 0, n: 1 }, { t: 'cells.set', sheet: 's1', cells: { 41: { 4: { c: { v: 2, t: 2 } } } } }];
        const r = tryApplyOps(S, ops);
        expect(r.ok).toBe(true);
        if (r.ok) check(r.book, 'tryApplyOps');
        const inPlace = cloneBook(S);
        for (const op of ops) applyOp(inPlace, op);
        check(inPlace, 'applyOp');
    });
});

/** the members of a prototype, names and symbols */
const members = (o: object): (string | symbol)[] => [...Object.getOwnPropertyNames(o), ...Object.getOwnPropertySymbols(o)];
/** members of Map.prototype and Set.prototype that neither take nor give a key */
const KEYLESS_MAP = new Set<string | symbol>(['constructor', 'size', 'clear', 'values', Symbol.toStringTag]);
const KEYLESS_SET = new Set<string | symbol>(['constructor', 'size', 'clear', Symbol.toStringTag]);
/** the static members of Map and Set; groupBy builds a Map of what an iterator gives */
const STATICS = { Map: ['length', 'name', 'prototype', 'groupBy'], Set: ['length', 'name', 'prototype'] };
/** the set methods of ES2025 */
const SET_METHODS = ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom'] as const;

type TS = typeof import('typescript');
type Node = import('typescript').Node;
type Expression = import('typescript').Expression;

/**
 * LIM-130's scan (R9T-A4; R12T-B4): the readers of the engine's table that bypass the methods, by name wherever the
 * name is written (not only as the callee of a call: an alias, an import alias, a key in brackets, a callback, an
 * argument of Reflect.apply), the modules that serialize with V8's serializer, `process` (its IPC channel), the
 * prototypes of Map, Set and WeakMap however the constructor is reached, what else uses the constructors as values (an
 * alias, a class that extends them, whose super calls are the raw methods), and a key-reading method called on another
 * receiver. What it does not see is 10 LIM-130's list (UNSEEN below).
 */
const RAW_NAMES = new Set(['structuredClone', 'postMessage', 'serialize', 'deserialize', 'Serializer', 'Deserializer', 'DefaultSerializer', 'DefaultDeserializer', 'inspect', 'getPrototypeOf', '__proto__', 'pushState', 'replaceState', 'indexedDB']);
const RAW_MODULES = new Set(['v8', 'util', 'worker_threads', 'child_process', 'cluster'].flatMap((m) => [m, `node:${m}`]));
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap']);
const KEY_METHODS = new Set<string>(['get', 'set', 'has', 'delete', 'add', 'forEach', 'keys', 'values', 'entries', '[Symbol.iterator]', ...SET_METHODS]);

function rawSites(ts: TS, name: string, text: string): string[] {
    const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const sites: string[] = [];
    const add = (n: Node): void => {
        const t = n.getText(sf).replace(/\s+/g, ' ');
        sites.push(`${name}: ${t.length > 120 ? `${t.slice(0, 120)}…` : t}`);
    };
    const bare = (e: Expression): Expression => (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e) ? bare(e.expression) : e);
    /** the name a member access or a name reads: x.Map, x['Map'], Map; x[Symbol.iterator] */
    const nameOf = (e: Expression): string | undefined => {
        const b = bare(e);
        if (ts.isIdentifier(b)) return b.text;
        if (ts.isPropertyAccessExpression(b)) return b.name.text;
        if (ts.isElementAccessExpression(b)) return ts.isStringLiteralLike(b.argumentExpression) ? b.argumentExpression.text : b.argumentExpression.getText(sf) === 'Symbol.iterator' ? '[Symbol.iterator]' : undefined;
        return undefined;
    };
    /** a name as the expression it is used in: its member access, past parentheses and assertions */
    const member = (n: Node): Node => {
        let e = n;
        if ((ts.isPropertyAccessExpression(e.parent) && e.parent.name === e) || (ts.isElementAccessExpression(e.parent) && e.parent.argumentExpression === e)) e = e.parent;
        while (ts.isParenthesizedExpression(e.parent) || ts.isNonNullExpression(e.parent) || ts.isAsExpression(e.parent) || ts.isSatisfiesExpression(e.parent) || ts.isTypeAssertionExpression(e.parent)) e = e.parent;
        return e;
    };
    /** what to show of a use: the call it is the callee of, else the member access, else the node around a name (a string: itself) */
    const use = (n: Node): Node => {
        const e = member(n);
        if ((ts.isCallExpression(e.parent) || ts.isNewExpression(e.parent)) && e.parent.expression === e) return e.parent;
        if (e !== n) return e;
        return ts.isStringLiteralLike(n) ? n : ts.isExpressionWithTypeArguments(n.parent) ? n.parent.parent : n.parent;
    };
    const inType = (n: Node): boolean => {
        const p = n.parent;
        if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p)) return true;
        return ts.isExpressionWithTypeArguments(p) && ts.isHeritageClause(p.parent) && (p.parent.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(p.parent.parent));
    };
    const isPrototype = (n: Node): n is import('typescript').PropertyAccessExpression | import('typescript').ElementAccessExpression =>
        (ts.isPropertyAccessExpression(n) && n.name.text === 'prototype') || (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'prototype');
    const compared = (n: Node): boolean => ts.isBinaryExpression(n.parent) && ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken] as import('typescript').SyntaxKind[]).includes(n.parent.operatorToken.kind);
    /** a use of Map, Set or WeakMap that only makes a new one or asks whether a value is one; its prototype is the next rule's */
    const harmless = (n: Node): boolean => {
        const e = member(n);
        const p = e.parent;
        return (ts.isNewExpression(p) && p.expression === e) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === e) || (isPrototype(p) && p.expression === e);
    };
    const visit = (n: Node): void => {
        if (ts.isIdentifier(n) && !inType(n)) {
            if (RAW_NAMES.has(n.text)) add(use(n));
            else if (COLLECTIONS.has(n.text) && !harmless(n)) add(use(n));
            else if (n.text === 'process' && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n && n.parent.name.text === 'env')) add(n.parent);
        }
        if (ts.isStringLiteralLike(n)) {
            if (RAW_MODULES.has(n.text)) add(n.parent);
            else if (RAW_NAMES.has(n.text) && !compared(n)) add(use(n));
            else if (COLLECTIONS.has(n.text) && ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n && !harmless(n)) add(use(n));
        }
        // Map.prototype, Map['prototype'], globalThis.Map.prototype, (Map).prototype
        if (isPrototype(n) && COLLECTIONS.has(nameOf(n.expression) ?? '')) add(n.parent);
        // a key-reading method called on another receiver: new Map().get.call(m, 1), Reflect.apply(s.has, m, [1])
        if (ts.isCallExpression(n)) {
            const callee = bare(n.expression);
            if (ts.isPropertyAccessExpression(callee) && ['call', 'apply', 'bind'].includes(callee.name.text)) {
                const of = bare(callee.expression);
                if ((ts.isPropertyAccessExpression(of) || ts.isElementAccessExpression(of)) && KEY_METHODS.has(nameOf(of) ?? '')) add(n);
            }
            if (['call', 'apply', 'bind'].includes(nameOf(n.expression) ?? '') && n.arguments.some((a) => (ts.isPropertyAccessExpression(bare(a)) || ts.isElementAccessExpression(bare(a))) && KEY_METHODS.has(nameOf(a) ?? ''))) add(n);
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return sites;
}

/**
 * The sites of every source file under packages/<package>/src, as "<package>/src/<file>: <text>", each file read as the
 * tests see it: with the mutants of `mutant` (UC_MUTANT's form, one or a list) in it, as the plugin of vitest.config.ts
 * serves them (R12T-B4: the scan read the disk, past the plugin, so that a mutant adding structuredClone(0) passed).
 */
async function treeSites(mutant = process.env.UC_MUTANT): Promise<string[]> {
    const ts = (await import('typescript')).default;
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join, relative } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const packages = fileURLToPath(new URL('../..', import.meta.url));
    const root = join(packages, '..');
    type Spec = { file: string; find: string; replace: string };
    const parsed = mutant ? (JSON.parse(mutant) as Spec | Spec[]) : [];
    const specs = Array.isArray(parsed) ? parsed : [parsed];
    const sites: string[] = [];
    for (const pkg of readdirSync(packages)) {
        const src = join(packages, pkg, 'src');
        let files: string[];
        try {
            files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => /\.[cm]?tsx?$/i.test(f));
        } catch {
            continue;
        }
        for (const f of files) {
            const file = join(src, f);
            let text = readFileSync(file, 'utf8');
            for (const m of specs) if (file === join(root, m.file) && text.includes(m.find)) text = text.replace(m.find, m.replace);
            sites.push(...rawSites(ts, relative(packages, file), text));
        }
    }
    return sites.sort();
}

/** B's p4c-lim130 (R12T-B4): each hands an index map to a raw reader in a way the scan of round 9 did not see */
const RAW_FORMS: [string, string][] = [
    ['alias', 'const sc = structuredClone;\nexport const c = (m: Map<number, number>) => sc(m);'],
    ['import alias', "import { serialize as ser } from 'node:v8';\nexport const c = (m: Map<number, number>) => ser(m);"],
    ['element access', "import * as v8 from 'node:v8';\nexport const c = (m: Map<number, number>) => (v8 as unknown as Record<string, (x: unknown) => unknown>)['serialize']!(m);"],
    ['globalThis.Map.prototype', 'export const c = (m: Map<number, number>) => globalThis.Map.prototype.get.call(m, 1);'],
    ["Map['prototype']", "export const c = (m: Map<number, number>) => Map['prototype'].get.call(m, 1);"],
    ['getPrototypeOf of a new Map', 'export const c = (m: Map<number, number>) => (Object.getPrototypeOf(new Map()) as Map<number, number>).get.call(m, 1);'],
    ['an alias of Map', 'const M = Map;\nexport const c = (m: Map<number, number>) => M.prototype.get.call(m, 1);'],
    ['parenthesised callee', 'export const c = (m: Map<number, number>) => (structuredClone)(m);'],
    ['Reflect.apply', 'export const c = (m: Map<number, number>) => Reflect.apply(structuredClone, undefined, [m]);'],
    ['callback', 'export const c = (ms: Map<number, number>[]) => ms.map(structuredClone);'],
    ['getPrototypeOf of IndexMap.prototype', "import { IndexMap } from './indexed';\nexport const c = (m: IndexMap<number>) => (Object.getPrototypeOf(IndexMap.prototype) as Map<number, number>).get.call(m, 1);"],
    ['process.send', 'export const c = (m: Map<number, number>) => (process as unknown as { send(x: unknown): void }).send(m);'],
    // and more of the same kinds
    ['a method of a plain Map called on the map', 'export const c = (m: Map<number, number>) => new Map<number, number>().get.call(m, 1);'],
    ['Reflect.apply of a method of a plain Set', 'export const c = (s: Set<number>) => Reflect.apply(new Set<number>().has, s, [1]);'],
    ['the iterator of a plain Map', 'export const c = (m: Map<number, number>) => [...new Map<number, number>()[Symbol.iterator].call(m)];'],
    ['a class that extends Map (its super calls are the raw methods)', 'export class Raw extends Map<number, number> { raw(k: number) { return super.get(k); } }'],
    ['__proto__', 'export const c = (m: Map<number, number>) => (m as unknown as { __proto__: { __proto__: Map<number, number> } }).__proto__.__proto__.get.call(m, 1);'],
    ['a name held in a constant', "const k = 'structuredClone';\nexport const c = (m: Map<number, number>) => (globalThis as unknown as Record<string, (x: unknown) => unknown>)[k]!(m);"],
    ["globalThis['Map']", "export const c = (m: Map<number, number>) => (globalThis as unknown as Record<string, MapConstructor>)['Map']!.prototype.get.call(m, 1);"],
    ['a worker', "import { Worker } from 'node:worker_threads';\nexport const c = (m: Map<number, number>) => new Worker('./w.js', { workerData: m });"],
    ['require of node:v8', "export const c = (m: Map<number, number>) => (require('node:v8') as { serialize(x: unknown): unknown }).serialize(m);"],
    ['an alias of process', 'const p = process as unknown as { send(x: unknown): void };\nexport const c = (m: Map<number, number>) => p.send(m);'],
    ['the state of the history', 'export const c = (m: Map<number, number>) => history.pushState(m, "");'],
];

/** what hands no map to a raw reader and is not reported */
const RAW_CONTROLS: [string, string][] = [
    ['a new Map, instanceof, the types', 'export const c = (x: unknown): ReadonlyMap<number, number> | Set<number> => (x instanceof Map ? new Map(x) : new Set<number>());\nexport type T = typeof Map;'],
    ['a key compared with __proto__', "export const c = (k: string) => k === '__proto__';"],
    ['process.env', 'export const c = () => process.env.X;'],
    ['an interface that extends Map', 'export interface Big extends Map<number, number> { x: 1 }'],
    ['a method of a plain Map called on itself', 'export const c = (m: Map<number, number>) => m.get(1);'],
    ['Object.prototype.hasOwnProperty.call', 'export const c = (o: object) => Object.prototype.hasOwnProperty.call(o, "k");'],
];

/** 10 LIM-130's "not seen": the test fails when one of these is reported, so that the list is kept true */
const RAW_UNSEEN: [string, string][] = [
    ['a name made at run time', "export const c = (m: Map<number, number>) => (globalThis as unknown as Record<string, (x: unknown) => unknown>)['structured' + 'Clone']!(m);"],
    ['a name in a template with a substitution', 'const clone = "Clone";\nexport const c = (m: Map<number, number>) => (globalThis as unknown as Record<string, (x: unknown) => unknown>)[`structured${clone}`]!(m);'],
    ['a reader handed in under another name', 'export const c = (copy: (x: unknown) => unknown, m: Map<number, number>) => copy(m);'],
    ['a method of a plain Map taken off it first', 'const { get } = new Map<number, number>();\nexport const c = (m: Map<number, number>) => get.call(m, 1);'],
];

describe('IndexMap and IndexSet read as Map and Set by every method of the engine (02 REQ-M50, R9T-A4)', () => {
    it('R9T-A4 / REQ-M50: every member of Map.prototype and Set.prototype in this engine is overridden or reads no key, and Map and Set have no other static member: a method a newer engine adds fails here', () => {
        const uncovered: string[] = [];
        for (const [base, sub, keyless] of [[Map.prototype, IndexMap.prototype, KEYLESS_MAP], [Set.prototype, IndexSet.prototype, KEYLESS_SET]] as const) {
            for (const k of members(base)) if (!keyless.has(k) && !Object.hasOwn(sub, k)) uncovered.push(`${base === Map.prototype ? 'Map' : 'Set'}.prototype.${String(k)}`);
        }
        expect(uncovered, 'members of the engine that read the stored keys of an IndexMap or IndexSet').toEqual([]);
        expect(Object.getOwnPropertyNames(Map).sort()).toEqual([...STATICS.Map].sort());
        expect(Object.getOwnPropertyNames(Set).sort()).toEqual([...STATICS.Set].sort());
        // what the engine of this test has: Node 22 and later (package.json's engines)
        for (const m of SET_METHODS) expect(typeof (Set.prototype as unknown as Record<string, unknown>)[m], m).toBe('function');
    });

    it('R9T-A4 / REQ-M50: the set methods of ES2025 give on an IndexSet what they give on a Set of its indexes: receiver and argument, the same salt, another salt, a plain Set, a Map, and the errors of a bad argument', () => {
        seedIndexKeys(A);
        const a = new IndexSet([1, 5, 9, 1_000_000, 2 ** 30 - 1]);
        const b = new IndexSet([5, 7, 1_000_000]);
        const sub = new IndexSet([5, 9]);
        seedIndexKeys(B);
        const other = new IndexSet([9, 3, 1]);
        const plain = new Set([9, 7, 3]);
        const map = new IndexMap<string>([[5, 'x'], [2, 'y']]);
        const plainOf = (x: Set<number> | Map<number, unknown>): Set<number> | Map<number, unknown> => (x instanceof Map ? new Map([...x]) : new Set([...x]));
        const all: Set<number>[] = [a, b, sub, other, plain];
        const call = (m: string, x: Set<number>, y: unknown): unknown => {
            const r = (x as unknown as Record<string, (o: unknown) => unknown>)[m]!.call(x, y);
            return r instanceof Set ? [...r] : r;
        };
        for (const m of SET_METHODS) {
            for (const x of all) {
                for (const y of [...all, map]) {
                    const want = call(m, plainOf(x) as Set<number>, plainOf(y));
                    expect(call(m, x, y), `${m}: ${JSON.stringify([...x])} with ${JSON.stringify([...y])}`).toEqual(want);
                }
            }
            // a result is a plain Set (as the engine's method gives on a Set subclass), of the indexes
            const r = (a as unknown as Record<string, (o: unknown) => unknown>)[m]!.call(a, b);
            if (r instanceof Set) expect(Object.getPrototypeOf(r)).toBe(Set.prototype);
            // an argument that is not set-like: the engine's errors
            for (const bad of [null, 5, {}, { size: Number.NaN, has: () => true, keys: () => [][Symbol.iterator]() }, { size: -1, has: () => true, keys: () => [][Symbol.iterator]() }, { size: 1, has: 1, keys: () => [][Symbol.iterator]() }]) {
                let want: string | undefined;
                let got: string | undefined;
                try {
                    ((new Set([1]) as unknown as Record<string, (o: unknown) => unknown>)[m]!)(bad);
                } catch (e) {
                    want = (e as Error).constructor.name;
                }
                try {
                    ((new IndexSet([1]) as unknown as Record<string, (o: unknown) => unknown>)[m]!)(bad);
                } catch (e) {
                    got = (e as Error).constructor.name;
                }
                expect(got, `${m}(${JSON.stringify(bad)})`).toBe(want);
            }
        }
        expect(a.isSubsetOf(a) && a.isSupersetOf(a) && sub.isSubsetOf(a) && !a.isDisjointFrom(other)).toBe(true);
        expect([...a.union(other)]).toEqual([1, 5, 9, 1_000_000, 2 ** 30 - 1, 3]);
        expect([...a.intersection(b)]).toEqual([5, 1_000_000]);
    });

    it('R9T-A4 / REQ-M50: what the engine builds from an index map or set by iterating it holds the indexes: new Map, new Set, Array.from, spread, Object.fromEntries, Map.groupBy', () => {
        seedIndexKeys(A);
        const m = new IndexMap<string>([[5, 'a'], [600_000, 'b']]);
        const s = new IndexSet([9, 2]);
        expect([...new Map(m)]).toEqual([[5, 'a'], [600_000, 'b']]);
        expect([...new Set(s)]).toEqual([9, 2]);
        expect([...new Set(m.keys())]).toEqual([5, 600_000]);
        expect(Array.from(m)).toEqual([[5, 'a'], [600_000, 'b']]);
        expect(Array.from(s)).toEqual([9, 2]);
        expect(Object.fromEntries(m)).toEqual({ 5: 'a', 600000: 'b' });
        // Map.groupBy is ES2024, after the lib the build names
        const groupBy = (Map as unknown as { groupBy: (items: Iterable<number>, f: (k: number) => number) => Map<number, number[]> }).groupBy;
        expect([...groupBy.call(Map, s, (k) => k % 2)]).toEqual([[1, [9]], [0, [2]]]);
    });

    it('R9T-A4 / LIM-130: what reads the engine\'s table without the methods sees the stored keys: structuredClone, the serializer of node:v8, a method of Map.prototype or Set.prototype called on them (util.inspect iterates, and shows the indexes)', async () => {
        const { deserialize, serialize } = await import('node:v8');
        const { inspect } = await import('node:util');
        seedIndexKeys(A);
        const m = new IndexMap<string>([[5, 'a']]);
        const s = new IndexSet([9]);
        expect([...structuredClone(m).keys()]).toEqual([5 ^ A]);
        expect([...structuredClone(s)]).toEqual([9 ^ A]);
        expect([...(deserialize(serialize(m)) as Map<number, string>).keys()]).toEqual([5 ^ A]);
        expect([inspect(m), inspect(s)]).toEqual(["IndexMap(1) { 5 => 'a' }", 'IndexSet(1) { 9 }']);
        expect([Map.prototype.get.call(m, 5), Map.prototype.get.call(m, 5 ^ A), Set.prototype.has.call(s, 9)]).toEqual([undefined, 'a', false]);
    });

    it('R9T-A4 / R12T-B4 / LIM-130: no source file hands a map to them: every site the scan reports in packages/*/src (each file as the tests see it, with the mutant of UC_MUTANT) is one of these (a new one is to be checked and added)', async () => {
        // checked: indexed.ts takes the raw methods to read and write the stored keys (and the iterator prototype);
        // the other getPrototypeOf read the prototype of an error, of a JSON value, of a typed array, of the ws server;
        // rules.ts lists '__proto__' among the reserved names; engine-user.ts clones the parameters of an engine command
        expect(await treeSites()).toEqual([
            'client/src/session.ts: Object.getPrototypeOf',
            'ot/src/indexed.ts: Map.prototype.delete',
            'ot/src/indexed.ts: Map.prototype.forEach',
            'ot/src/indexed.ts: Map.prototype.set',
            'ot/src/indexed.ts: Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))',
            'ot/src/indexed.ts: Object.getPrototypeOf([][Symbol.iterator]())',
            'ot/src/indexed.ts: Set.prototype as unknown',
            'ot/src/indexed.ts: Set.prototype.add',
            'ot/src/indexed.ts: extends Map<number, V>',
            'ot/src/indexed.ts: extends Set<number>',
            'ot/src/json.ts: Object.getPrototypeOf(x)',
            "ot/src/rules.ts: '__proto__'",
            'ot/src/validate.ts: Object.getPrototypeOf(x)',
            'ot/src/validate.ts: Object.getPrototypeOf(x)',
            'protocol/src/index.ts: Object.getPrototypeOf',
            'protocol/src/index.ts: Object.getPrototypeOf(Uint8Array.prototype)',
            'protocol/src/index.ts: Object.getPrototypeOf(v)',
            'server/src/ws.ts: Object.getPrototypeOf(o)',
            'server/src/ws.ts: process.nextTick',
            'testkit/src/engine-user.ts: structuredClone(s.params)',
        ]);
    });

    it('R12T-B4 / LIM-130: the scan sees a raw reader however it is reached by name (reviewer B\'s p4c-lim130: an alias, an import alias, a key in brackets, globalThis., getPrototypeOf, a parenthesised callee, Reflect.apply, a callback, process.send, and more), sees no site in code that hands no map, and does not see what LIM-130 lists', async () => {
        const ts = (await import('typescript')).default;
        const seen = (text: string): string[] => rawSites(ts, 'x.ts', text);
        expect(RAW_FORMS.filter(([, text]) => seen(text).length === 0).map(([name]) => name), 'forms not reported').toEqual([]);
        expect(RAW_CONTROLS.filter(([, text]) => seen(text).length > 0).map(([name, text]) => `${name}: ${seen(text).join(' | ')}`), 'controls reported').toEqual([]);
        expect(RAW_UNSEEN.filter(([, text]) => seen(text).length > 0).map(([name]) => name), 'reported, though LIM-130 lists it as not seen: take it off the list').toEqual([]);
    });

    it('R12T-B4 / LIM-130: the scan reads a source file as the tests see it: a mutant of UC_MUTANT\'s form that adds a call of structuredClone or of a method of Map.prototype to model.ts is a new site (reviewer B\'s mutants passed when the scan read the disk)', async () => {
        const find = 'const s: Props = out.s ? { ...out.s } : {};';
        const before = await treeSites('');
        for (const [add, site] of [['structuredClone(0);', 'ot/src/model.ts: structuredClone(0)'], ['Map.prototype.get.call(new Map(), 1);', 'ot/src/model.ts: Map.prototype.get']] as const) {
            const one = await treeSites(JSON.stringify({ file: 'packages/ot/src/model.ts', find, replace: `${find} ${add}` }));
            expect(one.filter((s) => !before.includes(s)), add).toContain(site);
            // a list of mutants, as some configs take
            const list = await treeSites(JSON.stringify([{ file: 'packages/ot/src/model.ts', find, replace: `${find} ${add}` }]));
            expect(list, add).toEqual(one);
        }
    });
});
