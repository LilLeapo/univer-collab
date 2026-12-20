/**
 * Objects keyed by data (02 REQ-M40): `keyedObject` builds them, and every site of `packages/ot/src` that builds one
 * goes through it. Review round 4, OT reviewer A: R4T-A1 (transform), R4T-A2 (what the transform hands the room),
 * R4T-A3 (the JSON form of the state, its digest, the raw form, the diff); R4T-F1 (values with index keys, found
 * while fixing them).
 *
 * Heap is measured after a full collection, as retained by the result; CPU as the time of this thread. Both are
 * compared with the same work on an object without the far key, measured in the same process. The effect these
 * tests catch is 25 to 60 times; they allow 3.
 */
import type { Book, Cell, Json, Op, Sheet } from '../src/index';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { seeded } from '../../testkit/src/rng';
import {
    applyOp,
    arrayIndexOf,
    bookToJson,
    cleanJson,
    cloneJson,
    compact,
    DENSE_PER_KEY,
    DENSE_SLACK,
    diffBook,
    digestBook,
    emptyBook,
    extractSheet,
    keyedObject,
    sheetToRaw,
    transformSeq,
} from '../src/index';
import { own } from './helpers';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const heap = (): number => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
};
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};
/** the heap `make()` leaves behind in what it returns, and the CPU it took */
function retained(make: () => unknown): { bytes: number; ms: number } {
    const h0 = heap();
    const t0 = cpuMs();
    const kept = make();
    const ms = cpuMs() - t0;
    const bytes = heap() - h0;
    // read it after the measurement, so that it is not collected before
    expect(kept).toBeDefined();
    return { bytes, ms };
}
const MB = 2 ** 20;

/** a turn of the event loop between parts of a long test, so that the worker answers the test runner (D4 of round 5) */
function turn(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/** what the code built before REQ-M40: assignment in order, `setOwn` where it was used */
function direct<T>(keys: readonly string[], values: readonly T[], own: boolean): { [k: string]: T } {
    const o: { [k: string]: T } = {};
    keys.forEach((k, i) => {
        if (own && k === '__proto__') Object.defineProperty(o, k, { value: values[i], enumerable: true, writable: true, configurable: true });
        else o[k] = values[i]!;
    });
    return o;
}

/** prototype, own keys in order, and every property exactly as `b` has it */
function expectSame(a: object, b: object, what: string): void {
    expect(Object.getPrototypeOf(a), what).toBe(Object.getPrototypeOf(b));
    expect(Reflect.ownKeys(a), what).toEqual(Reflect.ownKeys(b));
    for (const k of Reflect.ownKeys(b)) {
        const x = Object.getOwnPropertyDescriptor(a, k)!;
        const y = Object.getOwnPropertyDescriptor(b, k)!;
        expect(Object.is(x.value, y.value), `${what}: value of ${String(k)}`).toBe(true);
        expect([x.enumerable, x.writable, x.configurable], `${what}: ${String(k)}`).toEqual([y.enumerable, y.writable, y.configurable]);
    }
    // (an assigned "__proto__" may have given both a prototype without toString, which toEqual cannot print)
    if (Object.getPrototypeOf(b) === Object.prototype) expect(a, what).toEqual(b);
}

const ODD_KEYS = ['01', '00', '-1', '-0', '1.5', '1e3', ' 1', '+1', '0x10', '', '4294967295', '4294967296', '99999999999', 'a', 'b', 'constructor', 'toString', 'hasOwnProperty', '__proto__', 'length', '"', '\\', ' ', 'é'];

describe('keyedObject (REQ-M40)', () => {
    it('REQ-M40: builds what assignment (or setOwn) of the same keys builds: same prototype, own keys, order and values, for any keys', async () => {
        const rng = seeded(20261207 + 40);
        let template = 0;
        let n = 0;
        for (let i = 0; i < 20_000; i++) {
            if (i % 2000 === 1999) await turn();
            const mode = rng.int(0, 5);
            const count = rng.int(0, mode === 0 ? 40 : 12);
            const keys: string[] = [];
            for (let j = 0; j < count; j++) {
                const kind = mode === 5 ? rng.int(0, 4) : mode;
                if (kind === 0) keys.push(String(rng.int(0, 60)));
                else if (kind === 1) keys.push(String(rng.int(900, 1100)));
                else if (kind === 2) keys.push(String(rng.int(0, 2 ** 24)));
                else if (kind === 3) keys.push(ODD_KEYS[rng.int(0, ODD_KEYS.length - 1)]!);
                else keys.push(String([4294967294, 4294967293, 1023, 1024, 0][rng.int(0, 4)]!));
            }
            if (count > 0 && rng.int(0, 4) === 0) keys.push(keys[rng.int(0, keys.length - 1)]!);
            const values = keys.map((_, j) => [{ j }, null, 0, 'x', [j], undefined, { __proto__: null }][rng.int(0, 6)]);
            for (const own of [false, true]) {
                const what = `keys ${JSON.stringify(keys)}, own ${own}`;
                expectSame(keyedObject(keys, values, own), direct(keys, values, own), what);
                n++;
            }
            const idx = keys.map(arrayIndexOf).filter((x) => x >= 0);
            if (idx.length && Math.max(...idx) > DENSE_PER_KEY * idx.length + DENSE_SLACK && !keys.includes('__proto__')) template++;
        }
        // a good part of the cases took the JSON.parse path
        expect(template).toBeGreaterThan(3000);
        expect(n).toBe(40_000);
    });

    it('REQ-M40: arrayIndexOf accepts the canonical array indexes only', () => {
        for (const [k, v] of [['0', 0], ['7', 7], ['1000', 1000], ['16777216', 16777216], ['4294967294', 4294967294]] as const) expect(arrayIndexOf(k)).toBe(v);
        for (const k of ['', '01', '00', '-1', '-0', '1.5', '1e3', ' 1', '1 ', '+1', '0x10', '4294967295', '42949672940', 'a', '١']) expect(arrayIndexOf(k), k).toBe(-1);
        // the engine agrees: a canonical index is an element, enumerated before the names
        for (const k of ['0', '1000', '4294967294', '4294967295', '01']) {
            const o = JSON.parse(`{"z":0,"${k}":0}`) as object;
            expect(Object.keys(o)[0] === k, k).toBe(arrayIndexOf(k) >= 0);
        }
    });

    it('R4T-A1 / REQ-M40: an object with one key near 1 000 costs what JSON.parse makes of it, not 12 KB', () => {
        const N = 20_000;
        const cell = { v: 1 };
        const rows: Record<string, number> = {};
        for (const keys of [['1000'], ['500', '1500', '2500'], [...Array.from({ length: 10 }, (_, i) => String(i)), '1000'], Array.from({ length: 100 }, (_, i) => String(i))]) {
            const text = `{${keys.map((k) => `"${k}":0`).join(',')}}`;
            const parsed = retained(() => Array.from({ length: N }, () => JSON.parse(text) as object)).bytes / N;
            const built = retained(() => Array.from({ length: N }, () => keyedObject(keys, keys.map(() => cell)))).bytes / N;
            const assigned = retained(() => Array.from({ length: N }, () => direct(keys, keys.map(() => cell), false))).bytes / N;
            rows[keys.length > 3 ? `${keys[0]}..${keys.at(-1)} (${keys.length})` : keys.join(',')] = Math.round(built);
            console.log(`REQ-M40 ${JSON.stringify(keys.length > 3 ? [keys[0], '…', keys.at(-1)] : keys)}: ${Math.round(parsed)} B from JSON.parse, ${Math.round(built)} B from keyedObject, ${Math.round(assigned)} B by assignment`);
            expect(built, text.slice(0, 40)).toBeLessThan(1.5 * parsed + 64);
        }
        expect(Object.keys(rows)).toHaveLength(4);
    });

    it('LIM-42 / REQ-M40: in this engine an object built by assigning one index near 1 000 holds more than 10 times what JSON.parse makes of it: what Univer\'s cell matrix pays for every such row', () => {
        const N = 20_000;
        const parsed = retained(() => Array.from({ length: N }, () => JSON.parse('{"1000":0}') as object)).bytes / N;
        const assigned = retained(() => Array.from({ length: N }, () => direct(['1000'], [0], false))).bytes / N;
        // node 24.13: about 12 000 B against 250 B. When this fails, the engine no longer does it: LIM-42 and the
        // thresholds of keyedObject are to be measured again
        expect(assigned, `${Math.round(assigned)} B by assignment, ${Math.round(parsed)} B from JSON.parse`).toBeGreaterThan(10 * parsed);
    });

    it('R4T-F1 / R5T-A4 / REQ-M40: cloneJson, cleanJson and compact keep a value with index keys as small as JSON.parse makes it, also when its first key is 0', () => {
        const N = 20_000;
        for (const text of ['{"1000":0}', '{"500":{"1500":[1]},"x":{"2500":0}}', '{"0":0,"1000":0}', '[{"0":1,"1000":2},[3]]']) {
            const src = JSON.parse(text) as Json;
            const parsed = retained(() => Array.from({ length: N }, () => JSON.parse(text) as Json)).bytes / N;
            const cloned = retained(() => Array.from({ length: N }, () => cloneJson(src))).bytes / N;
            const cleaned = retained(() => Array.from({ length: N }, () => cleanJson(src))).bytes / N;
            const compacted = retained(() => Array.from({ length: N }, () => compact(src))).bytes / N;
            console.log(`R4T-F1 ${text}: ${Math.round(parsed)} B parsed, ${Math.round(cloned)} B cloned, ${Math.round(cleaned)} B cleaned, ${Math.round(compacted)} B compacted`);
            expect(cloneJson(src)).toEqual(src);
            expect(cleanJson(src)).toEqual(src);
            expect(compact(src)).toEqual(src);
            expect(cloned, text).toBeLessThan(1.5 * parsed + 64);
            expect(cleaned, text).toBeLessThan(1.5 * parsed + 64);
            expect(compacted, text).toBeLessThan(1.5 * parsed + 64);
        }
    });

    it('R5T-A4 / REQ-M40: the dense bound is DENSE_PER_KEY x count + DENSE_SLACK = 4 x count + 16: assignment up to it, JSON.parse past it', () => {
        const parse = vi.spyOn(JSON, 'parse');
        try {
            const seen: string[] = [];
            for (const [count, max, parses] of [[1, 16, 0], [1, 20, 0], [1, 21, 1], [5, 36, 0], [5, 37, 1], [10, 56, 0], [10, 57, 1], [40, 176, 0], [40, 177, 1]] as const) {
                const keys = [...Array.from({ length: count - 1 }, (_, i) => String(i)), String(max), 'name'];
                parse.mockClear();
                expectSame(keyedObject(keys, keys.map(() => 0)), direct(keys, keys.map(() => 0), false), keys.join());
                seen.push(`${count} keys up to ${max}: ${parse.mock.calls.length}`);
                expect(parse.mock.calls.length, `${count} index keys up to ${max}`).toBe(parses);
            }
            expect(seen).toHaveLength(9);
        } finally {
            parse.mockRestore();
        }
    });

    it('R5T-A4 / REQ-M40: what the bound is for: on either side of it, an object keyedObject builds holds at most about twice what JSON.parse makes of it (assignment past the bound: up to 59 times)', () => {
        const N = 20_000;
        const lines: string[] = [];
        const shapes: string[][] = [
            ...[16, 20, 21, 32, 64, 300, 404, 1000].map((m) => [String(m)]),
            ...[36, 37, 60, 204].map((m) => ['0', '1', '2', '3', String(m)]),
            ['200', '201', '202', '203', '204'],
            ...[56, 57].map((m) => [...Array.from({ length: 9 }, (_, i) => String(i)), String(m)]),
        ];
        for (const keys of shapes) {
            const text = `{${keys.map((k) => `"${k}":0`).join(',')}}`;
            const parsed = retained(() => Array.from({ length: N }, () => JSON.parse(text) as object)).bytes / N;
            const built = retained(() => Array.from({ length: N }, () => keyedObject(keys, keys.map(() => 0)))).bytes / N;
            lines.push(`${keys.length} keys up to ${keys.at(-1)}: ${Math.round(built)} B against ${Math.round(parsed)} B parsed (${(built / parsed).toFixed(2)})`);
            // measured on node 24.13: at most 1.9 times, at the bound itself (one key at 16 to 20)
            expect(built, lines.at(-1)).toBeLessThan(2.25 * parsed + 64);
        }
        console.log(`R5T-A4 the dense bound:\n${lines.join('\n')}`);
    });

    it('R5T-A4 / REQ-M40: cloneJson copies an own "__proto__" of an object with index keys as an own property (own), dense or not', () => {
        for (const first of ['0', '1000']) {
            const c = cloneJson(own([[first, 1], ['__proto__', { y: 2 }]])) as object;
            expect(Object.getPrototypeOf(c), first).toBe(Object.prototype);
            expect(Object.keys(c), first).toEqual([first, '__proto__']);
            expect(Object.getOwnPropertyDescriptor(c, '__proto__')?.value, first).toEqual({ y: 2 });
        }
    });

    it('R7T-B3 / REQ-M40: an object with an own "__proto__" and one far index key is copied as small as JSON.parse makes it, not by assignment (B124)', () => {
        // the shape: what JSON.parse gives for {"__proto__":0,"999":i}; assignment of "999" alone holds about 12 KB
        const N = 5000;
        const input = Array.from({ length: N }, (_, i) => JSON.parse(`{"__proto__":0,"999":${i}}`) as Json);
        const parsed = retained(() => Array.from({ length: N }, (_, i) => JSON.parse(`{"__proto__":0,"999":${i}}`) as unknown));
        const copied = retained(() => cloneJson(input as Json));
        const out = cloneJson(input as Json) as object[];
        expect(Object.keys(out[N - 1]!)).toEqual(['999', '__proto__']);
        expect(Object.getPrototypeOf(out[N - 1]!)).toBe(Object.prototype);
        expect(copied.bytes / N, `bytes an object: copied ${(copied.bytes / N).toFixed(0)}, parsed ${(parsed.bytes / N).toFixed(0)}`).toBeLessThan(2 * (parsed.bytes / N) + 200);
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// The sites
// ---------------------------------------------------------------------------------------------------------------------

/** a book of one sheet whose rows 0..N-1 each hold one cell, in column `col` */
function rowsAt(N: number, col: number): Book {
    const b = emptyBook();
    const s: Sheet = extractSheet({ name: 'S', rowCount: N + 10, columnCount: col + 10 });
    for (let r = 0; r < N; r++) s.cells.set(r, new Map<number, Cell>([[col, { c: { v: r, t: 2 } }]]));
    b.sheets.set('s1', s);
    b.order.push('s1');
    return b;
}
/** a cells.set of rows 0..N-1, one cell each in column `col`, read from JSON as the server reads it */
const cellsAt = (N: number, col: number, cell = '{"c":{"v":1,"t":2}}'): Op =>
    JSON.parse(`{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: N }, (_, r) => `"${r}":{"${col}":${cell}}`).join(',')}}}`) as Op;

/** heap and CPU of `f` at column 1 000 against column 1, best of two each, alternating */
function farAgainstNear(f: (col: number) => () => unknown): { far: { bytes: number; ms: number }; near: { bytes: number; ms: number } } {
    const best = (a: { bytes: number; ms: number }, b: { bytes: number; ms: number }) => ({ bytes: Math.min(a.bytes, b.bytes), ms: Math.min(a.ms, b.ms) });
    let near = retained(f(1));
    let far = retained(f(1000));
    near = best(near, retained(f(1)));
    far = best(far, retained(f(1000)));
    return { far, near };
}

describe('the style patch T-C1 keeps (R6T-A3)', () => {
    it('R6T-A3 / REQ-P35: what dropKeys keeps of a style patch is a dictionary, so that the orders of its keys do not each make a shape of their own', () => {
        setFlagsFromString('--allow-natives-syntax');
        const fast = runInNewContext('(o) => %HasFastProperties(o)') as (o: object) => boolean;
        const styled = (s: object): Op => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { s } } } }) as unknown as Op;
        const cut = (a: Op, b: Op): object[] => {
            const r = transformSeq([a], [b], Number.MAX_SAFE_INTEGER);
            return [...r.A1!, ...r.B1!].map((o) => (o as unknown as { cells: Record<string, Record<string, { s?: object }>> }).cells[0]?.[0]?.s).filter((x): x is object => !!x);
        };
        for (const order of [['it', 'bl', 'fs'], ['fs', 'it', 'bl'], ['bl', 'fs', 'it']]) {
            const mine = styled(Object.fromEntries(order.map((k) => [k, k === 'fs' ? 12 : 1])));
            const kept = cut(mine, styled({ bl: 1 })).filter((x) => !('bl' in x));
            expect(kept.length, order.join()).toBe(1);
            expect(Object.keys(kept[0]!).sort()).toEqual(['fs', 'it']);
            expect(fast(kept[0]!), order.join()).toBe(false);
        }
    });
});

describe('the sites of REQ-M40', () => {
    const N = 20_000;

    it('R4T-A3 / REQ-M40: the JSON form, the digest, the raw form and the diff of a state cost about the same for one cell per row near column 1 000 as near column 1', () => {
        const books = new Map([1, 1000].map((col) => [col, rowsAt(N, col)]));
        const base = new Map([1, 1000].map((col) => [col, rowsAt(0, col)]));
        const shapes: [string, (col: number) => () => unknown][] = [
            ['bookToJson', (col) => () => bookToJson(books.get(col)!)],
            ['digestBook', (col) => () => digestBook(books.get(col)!)],
            ['sheetToRaw', (col) => () => sheetToRaw(books.get(col)!.sheets.get('s1')!, 's1')],
            ['diffBook', (col) => () => diffBook(base.get(col)!, books.get(col)!)],
        ];
        for (const [name, f] of shapes) {
            const { far, near } = farAgainstNear(f);
            console.log(`R4T-A3 ${name}, ${N} rows: column 1 000 ${(far.bytes / MB).toFixed(1)} MB ${Math.round(far.ms)} ms, column 1 ${(near.bytes / MB).toFixed(1)} MB ${Math.round(near.ms)} ms`);
            expect.soft(far.bytes, `${name}: heap, column 1 000 against column 1`).toBeLessThan(3 * near.bytes + 2 * MB);
            expect.soft(far.ms, `${name}: CPU, column 1 000 against column 1`).toBeLessThan(3 * near.ms + 20);
        }
    });

    it('R4T-A1 / R4T-A2 / REQ-M40: a cells.set rebuilt by a column insert, or by T-C1, holds about the heap of the one that was received', () => {
        for (const [name, other] of [
            ['column insert (T-S1)', JSON.parse('[{"t":"cols.insert","sheet":"s1","at":0,"n":1}]') as Op[]],
            ['T-C1 against the next column', [cellsAt(N, 1001)]],
        ] as const) {
            const { far, near } = farAgainstNear((col) => () => {
                const r = transformSeq(other, [cellsAt(N, col)]);
                const t = transformSeq([cellsAt(N, col)], other);
                return [r.B1, t.A1];
            });
            // the same two operations, received and kept as they are
            const received = retained(() => [cellsAt(N, 1000), cellsAt(N, 1000)]).bytes;
            console.log(`R4T-A1 ${name}, ${N} rows: transformed at column 1 000 ${(far.bytes / MB).toFixed(1)} MB, at column 1 ${(near.bytes / MB).toFixed(1)} MB; received ${(received / MB).toFixed(1)} MB`);
            expect.soft(far.bytes, `${name}: transformed against received`).toBeLessThan(3 * received);
            expect.soft(far.ms, `${name}: CPU, column 1 000 against column 1`).toBeLessThan(3 * near.ms + 20);
        }
    });

    it('R4T-F1 / REQ-M40: a cells.set whose cells hold a value with an index key costs the state what the same value without one costs', () => {
        const sizes: Record<string, number> = {};
        for (const value of ['{"a":0}', '{"1000":0}', '{"500":0,"1500":0,"2500":0}', '{"a":0}']) {
            const b = rowsAt(0, 1);
            const op = cellsAt(N, 1, `{"x":${value}}`);
            sizes[value] = Math.min(sizes[value] ?? Infinity, retained(() => (applyOp(b, op), b)).bytes);
        }
        console.log(`R4T-F1: the state after ${N} cells, by value: ${JSON.stringify(Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, `${(v / MB).toFixed(1)} MB`])))}`);
        expect.soft(sizes['{"1000":0}'], 'a value {"1000": 0} against {"a": 0}').toBeLessThan(3 * sizes['{"a":0}']!);
        expect.soft(sizes['{"500":0,"1500":0,"2500":0}'], 'a value with three keys 1 000 apart against {"a": 0}').toBeLessThan(3 * sizes['{"a":0}']!);
    });

    it('R5T-A4 / REQ-M40: a rows.set or cols.set rebuilt by T-L without the keys of a concurrent one (dropIndexed) holds what the received one holds', () => {
        const K = 4000;
        for (const [t, field] of [['rows.set', 'rows'], ['cols.set', 'cols']] as const) {
            // K operations, each of one line near 1 000 with two properties; the other side writes one of them
            const mine = (): Op[] => Array.from({ length: K }, (_, i) => JSON.parse(`{"t":"${t}","sheet":"s1","${field}":{"${1000 + (i % 20)}":{"hd":1,"s":{"bl":1}}}}`) as Op);
            const theirs = JSON.parse(`[{"t":"${t}","sheet":"s1","${field}":{${Array.from({ length: 20 }, (_, i) => `"${1000 + i}":{"hd":0}`).join(',')}}}]`) as Op[];
            const received = Math.min(retained(mine).bytes, retained(mine).bytes);
            const ops = mine();
            const rebuilt = Math.min(retained(() => transformSeq(ops, theirs).A1).bytes, retained(() => transformSeq(ops, theirs).A1).bytes);
            console.log(`R5T-A4 dropIndexed, ${t}: ${Math.round(rebuilt / K)} B an operation rebuilt, ${Math.round(received / K)} B received`);
            expect(rebuilt, t).toBeLessThan(3 * received);
        }
    });

    it('R5T-A4 / REQ-M40: the JSON form of row and column properties near row 1 000 (mapToObj) holds what JSON.parse of its text holds', () => {
        const S = 2000;
        const b: Book = emptyBook();
        for (let i = 0; i < S; i++) {
            const s: Sheet = extractSheet({ name: `S${i}`, rowCount: 2000, columnCount: 2000 });
            s.rows.set(1000, { h: 30 });
            s.cols.set(1000 + (i % 3), { w: 30 });
            b.sheets.set(`s${i}`, s);
            b.order.push(`s${i}`);
        }
        const text = JSON.stringify(bookToJson(b));
        const parsed = Math.min(retained(() => JSON.parse(text) as object).bytes, retained(() => JSON.parse(text) as object).bytes);
        const built = Math.min(retained(() => bookToJson(b)).bytes, retained(() => bookToJson(b)).bytes);
        console.log(`R5T-A4 mapToObj: ${Math.round(built / S)} B a sheet built, ${Math.round(parsed / S)} B parsed`);
        expect(built).toBeLessThan(3 * parsed);
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// No other site
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Every place in `packages/ot/src` outside `keyed.ts` that gives an object a property by a key computed at run time,
 * with the reason it does not need `keyedObject`: its keys are names from a fixed list in the code (style keys,
 * content keys, replicated property keys), never an index or a sheet id. What the scan finds (with the type checker,
 * 02 REQ-M40 "检查"):
 * - an element access `x[k]` (where `x` is not an array) that is written: the target of an assignment of any kind
 *   (`=`, `+=`, `??=`, ...), of `++` / `--`, of a destructuring assignment (`[x[k]] = ...`, `({ a: x[k] } = ...)`,
 *   at any depth of the pattern), or of a `for…of` / `for…in`;
 * - a spread of a value whose type has an index signature, an object rest of such a type (`const { a, ...rest } = x`,
 *   in a declaration, a parameter or an assignment), also when an assertion gives the value another type (QB5 of round
 *   12: `{ ...(x as { a?: 1 }) }`), and a computed key in an object literal;
 * - a call of `setOwn`, `Object.assign`, `Object.defineProperty`, `Object.defineProperties`, `Object.fromEntries`,
 *   `Object.groupBy`, `Object.create`, `Object.setPrototypeOf`, `Reflect.set`, `Reflect.defineProperty`,
 *   `structuredClone`, whatever the callee is called at the call (an alias, `Reflect['set']`, a destructured method):
 *   the callee is resolved by the type checker to the declaration of the function it calls;
 * - a call of a callee whose type is `any` or `Function` (the checker cannot say what it calls) (R6T-B3), also in a union
 *   (an optional callee) or as the constraint of a type parameter (R12T-B3);
 * - one of those functions, or `Reflect` or `Object` themselves, written as a value where it is not called: an alias
 *   under any type (a written function type, an interface with a call signature), an argument, a member of an object,
 *   the receiver of `call`, `apply` or `bind`, an argument of `Reflect.apply`; and one taken by destructuring
 *   (`const { assign } = Object as { assign: ... }`) (R12T-B3: the call under the other name resolves to a signature
 *   with no name).
 * Element writes are exempt only on arrays, tuples and the typed arrays of the standard library, by their types, not
 * by a name (R6T-B3: an interface called `RowArray` was exempt).
 * It does not see such a function reached by names made at run time from another object than `Reflect` and `Object`
 * (`globalThis['Ref' + 'lect']['se' + 't']`), or handed in by a caller outside packages/ot/src (a parameter with a
 * written function type, called): 10 LIM-72, UNSEEN below. Sites are named by file,
 * enclosing function and text, and a second site of the same text in the same function by ` #2` after it, and so on
 * (R6T-B3: the list names one site, not a text); a new one fails until it is listed here or built through `keyedObject`.
 */
const NAMES = 'keys are names from a fixed list (02 §2.2–§2.4), never an index or an id';
const ITERATOR = 'a well-known symbol or a method name of Map and Set on a prototype of the module, which is no data key';
const ALLOWED: Record<string, string> = {
    'json.ts setOwn: call Object.defineProperty(o, k)': 'the own-property primitive itself',
    'json.ts setOwn: assign o[k]': 'the own-property primitive itself',
    'json.ts cloneJson: call setOwn(out, k)': 'only for an object without index keys (the others go through keyedObject)',
    'json.ts admit: call setOwn(out, ks[i]!)': 'only for an object without index keys (the others go through keyedObject)',
    // R11T-A1: the sanitisers of 02 §2.3 and the merge of the text colour, made in one walk (`shape`, `decorationWith`, `borderOf`)
    'style.ts shape: assign out[k]': 'the fields of a fixed-shape style value (a colour, a decoration, a border side, a rotation, a padding): names (02 §2.3)',
    'style.ts decorationWith: assign out[k]': 'the fields of a decoration: names (02 §2.3)',
    'style.ts borderOf: assign out[side]': 'the border sides: names (02 §2.3)',
    'style.ts normStyle: assign out[k]': NAMES,
    'style.ts normTextGroup: spread ...v': NAMES,
    'style.ts normTextGroup: assign out[k]': NAMES,
    'style.ts normTextGroup: spread ...d': NAMES,
    'style.ts flattenStyle: call setOwn(out, BORDER_PREFIX + side)': NAMES,
    'style.ts flattenStyle: assign (group ??= {})[k]': NAMES,
    'style.ts flattenStyle: call setOwn(out, k)': NAMES,
    'style.ts flattenStyle: assign out[TEXT_GROUP_KEY]': NAMES,
    'style.ts unflattenStyle: call setOwn((bd ??= {}), k.slice(BORDER_PREFIX.length))': NAMES,
    'style.ts unflattenStyle: call setOwn(out, k)': NAMES,
    'style.ts unflattenStyle: spread ...out.bd': NAMES,
    'style.ts unflattenStyle: spread ...bd': NAMES,
    'style.ts unflattenStyle: call setOwn(out, m)': NAMES,
    'style.ts isFlatStyleEntryNormal: call setOwn(one, key)': NAMES,
    'extract.ts normContent: assign out[k]': NAMES,
    'extract.ts cellToRaw: call Object.assign(out, take(cell.c))': NAMES,
    'extract.ts normAxisProps: assign out[k]': NAMES,
    'extract.ts sheetProps: assign props[k]': NAMES,
    'extract.ts sheetToRaw: spread ...take(sheet.props)': NAMES,
    'extract.ts normalizeBook: spread ...book.props': 'the top level of a workbook snapshot: names',
    'extract.ts bookToRaw: spread ...cloneJson(base)': 'the top level of a workbook snapshot: names',
    'extract.ts bookToRaw: spread ...cloneJson(book.props)': NAMES,
    'model.ts patchProps: spread ...target': NAMES,
    'model.ts patchProps: call setOwn(out, k)': NAMES,
    'model.ts patchCell: spread ...out.s': NAMES,
    'model.ts patchCell: call setOwn(s, k)': NAMES,
    'transform.ts dropKeys: assign out[k]': NAMES,
    'transform.ts withName: spread ...op.props': NAMES,
    'transform.ts withName: spread ...(op.raw as JsonObject)': 'the top level of a worksheet snapshot: names',
    'diff.ts diffProps: call setOwn((out ??= {}), k)': NAMES,
    'diff.ts diffProps: call setOwn((out ??= {}), k) #2': NAMES,
    'diff.ts diffBook: spread ...a.props': NAMES,
    // R12T-B2: the tag of the iterator classes of the index maps and sets, and their methods that are one function in a
    // Map and a Set ([Symbol.iterator] is entries, keys is values), set once on the prototypes of the module
    'indexed.ts <top>: call Object.defineProperty(c.prototype, Symbol.toStringTag)': ITERATOR,
    'indexed.ts <top>: call Object.defineProperty(IndexMap.prototype, Symbol.iterator)': ITERATOR,
    'indexed.ts <top>: call Object.defineProperty(IndexSet.prototype, k)': ITERATOR,
    // QA6 (R8 review): the iterator classes of the index maps and sets inherit the engine's iterator prototype
    'indexed.ts <top>: call Object.setPrototypeOf(c.prototype, ITERATOR_PROTOTYPE)': 'the prototype of the four iterator classes of the module, set once: the engine\'s %IteratorPrototype%, no data key',
};

/** The functions a call of which the scan reports, by the name the type checker gives their declaration. */
const SETTERS = new Set([
    'setOwn', 'ObjectConstructor.assign', 'ObjectConstructor.defineProperty', 'ObjectConstructor.defineProperties', 'ObjectConstructor.fromEntries',
    'ObjectConstructor.groupBy', 'ObjectConstructor.create', 'ObjectConstructor.setPrototypeOf', 'Reflect.set', 'Reflect.defineProperty', 'structuredClone',
]);
/**
 * Methods of every object that write a member under the key they are given, called by name whatever the type says
 * of the receiver (the standard library's types do not declare them; R7 reviewer B, QB1)
 */
const LEGACY_SETTERS = new Set(['__defineGetter__', '__defineSetter__']);
/** The name of the method a call calls, when it is `x.name(...)` or `x['name'](...)`. */
function methodName(c: ts.CallExpression): string | undefined {
    const e = c.expression;
    if (ts.isPropertyAccessExpression(e)) return e.name.text;
    if (ts.isElementAccessExpression(e) && ts.isStringLiteral(e.argumentExpression)) return e.argumentExpression.text;
    return undefined;
}
/** The typed arrays of the standard library: indexed by position, like arrays (the trees of struct.ts) */
const TYPED_ARRAYS = new Set(['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']);

/** Whether the element access `e` is written (see above), looking through parentheses, assertions and patterns. */
function isWritten(e: ts.Expression): boolean {
    let n: ts.Node = e;
    for (let p = n.parent; p; n = p, p = p.parent) {
        if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p)) continue;
        if (ts.isBinaryExpression(p)) return p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
        if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === n;
        // a member of an array or object literal is written only when the literal is (a destructuring pattern)
        if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isShorthandPropertyAssignment(p)) continue;
        if (ts.isPropertyAssignment(p) && p.initializer === n) continue;
        return false;
    }
    return false;
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src');

/**
 * The mutant of UC_MUTANT (spec 09 §2, `scripts/mutants.ts`) when it is in a source file of this package: the scan
 * reads that file as the plugin of `vitest.config.ts` serves it to every other test, so that a mutant which adds a
 * site is seen (the scan reads the files itself, past the plugin).
 */
function mutantSource(): { file: string; text: string } | undefined {
    const m = process.env.UC_MUTANT ? (JSON.parse(process.env.UC_MUTANT) as { file: string; find: string; replace: string }) : undefined;
    if (!m || !m.file.startsWith('packages/ot/src/')) return undefined;
    const file = join(SRC, m.file.slice('packages/ot/src/'.length));
    const text = readFileSync(file, 'utf8');
    return text.includes(m.find) ? { file, text: text.replace(m.find, m.replace) } : undefined;
}

/** The text of a source file as the tests see it (with the mutant of UC_MUTANT, if it is in that file). */
function sourceText(file: string): string {
    const m = mutantSource();
    return m && m.file === file ? m.text : readFileSync(file, 'utf8');
}

/**
 * The sites, as "<file> <function>: <what>". `override` replaces the text of one source file (the scan's own tests);
 * `old` is a program to reuse the unchanged files of.
 */
function scan(override?: { file: string; text: string }, old?: ts.Program, root = SRC): { sites: string[]; program: ts.Program } {
    // every TypeScript source under the root, at any depth (R7T-B2)
    // and of any case of the extension: a .TS file is in tsc's build on a file system that ignores case (R9T-B2)
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.[cm]?tsx?$/i.test(f)).map((f) => join(root, f)).sort();
    const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true, noEmit: true, skipLibCheck: true, types: [] };
    const host = ts.createCompilerHost(options);
    const texts = new Map<string, string>();
    for (const o of [mutantSource(), override]) if (o) texts.set(o.file, o.text);
    if (texts.size) {
        const read = host.readFile.bind(host);
        host.readFile = (f) => texts.get(f) ?? read(f);
        const get = host.getSourceFile.bind(host);
        host.getSourceFile = (f, lang, onError, fresh) => {
            const text = texts.get(f);
            return text === undefined ? get(f, lang, onError, fresh) : ts.createSourceFile(f, text, lang, true);
        };
    }
    const program = ts.createProgram(files, options, host, old);
    const checker = program.getTypeChecker();
    const keyedType = (t: ts.Type): boolean => {
        if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
        if (t.isUnion()) return t.types.some(keyedType);
        return !!checker.getIndexInfoOfType(t, ts.IndexKind.String) || !!checker.getIndexInfoOfType(t, ts.IndexKind.Number);
    };
    /** a type declared by the standard library under one of `names` */
    const libType = (t: ts.Type, names: Set<string>): boolean => {
        const sym = t.getSymbol();
        return !!sym && names.has(sym.getName()) && !!sym.declarations?.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()));
    };
    /** arrays, tuples and typed arrays, which are indexed by position, not keyed (every member of a union) */
    const positional = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(positional) : checker.isArrayType(t) || checker.isTupleType(t) || libType(t, TYPED_ARRAYS));
    const FUNCTION = new Set(['Function']);
    /**
     * a callee the checker cannot say anything of: typed `any` (an unresolved name too) or `Function`, also as a member
     * of a union (`Function | undefined`, an optional callee) or as the constraint of a type parameter (R12T-B3)
     */
    const untyped = (e: ts.Expression): boolean => {
        const t = checker.getTypeAtLocation(e);
        return (t.isUnion() ? t.types : [t]).some((x) => {
            const a = checker.getApparentType(x);
            return !!(x.flags & ts.TypeFlags.Any) || !!(a.flags & ts.TypeFlags.Any) || libType(x, FUNCTION) || libType(a, FUNCTION) || (a.isUnion() && a.types.some((y) => libType(y, FUNCTION)));
        });
    };
    /** the declared name of a signature's function: "Reflect.set", "ObjectConstructor.assign", "setOwn" */
    const declaredName = (sig: ts.Signature | undefined): string | undefined => {
        const decl = sig?.getDeclaration() as ts.SignatureDeclaration | undefined;
        const name = decl && 'name' in decl && decl.name ? checker.getSymbolAtLocation(decl.name) : undefined;
        if (!name) return undefined;
        const full = checker.getFullyQualifiedName(name);
        // a function of this package: by its own name
        return full.startsWith('"') ? name.getName() : full;
    };
    /** the declared name of the function a call calls */
    const callee = (c: ts.CallExpression): string | undefined => declaredName(checker.getResolvedSignature(c));
    /**
     * R10T-B5: the expressions a callee may be, when it is chosen as it is called: both branches of a condition, both
     * sides of ||, ?? and &&, the last of a comma; through parentheses, as, satisfies, ! and a type assertion. A call
     * whose callee has branches of different signatures resolves to none of them (reviewer B's p4d)
     */
    const branches = (e: ts.Expression): ts.Expression[] => {
        while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
        if (ts.isConditionalExpression(e)) return [...branches(e.whenTrue), ...branches(e.whenFalse)];
        if (ts.isBinaryExpression(e)) {
            const k = e.operatorToken.kind;
            if (k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.AmpersandAmpersandToken) return [...branches(e.left), ...branches(e.right)];
            if (k === ts.SyntaxKind.CommaToken) return branches(e.right);
        }
        return [e];
    };
    /** a branch of a callee that is a setter by its type (any of its signatures), by its member name, or untyped */
    const setterBranch = (b: ts.Expression): boolean =>
        untyped(b) ||
        (ts.isPropertyAccessExpression(b) && LEGACY_SETTERS.has(b.name.text)) ||
        checker.getTypeAtLocation(b).getCallSignatures().some((s) => SETTERS.has(declaredName(s) ?? ''));
    const strip = (e: ts.Expression): ts.Expression => {
        while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
        return e;
    };
    /** R12T-B3: the declared name of the function an expression names, by its symbol (an import, a member read by a dot or a literal key), else by its text */
    const valueName = (e: ts.Expression): string | undefined => {
        if (ts.isElementAccessExpression(e) && !ts.isStringLiteralLike(e.argumentExpression)) return undefined;
        const at = ts.isPropertyAccessExpression(e) ? e.name : ts.isElementAccessExpression(e) ? e.argumentExpression : e;
        let sym = checker.getSymbolAtLocation(at);
        if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
        const decl = sym?.declarations?.find((d) => ts.isFunctionLike(d));
        if (decl) return declaredName(checker.getSignatureFromDeclaration(decl as ts.SignatureDeclaration));
        return ts.isPropertyAccessExpression(e) ? `${strip(e.expression).getText()}.${e.name.text}`.replace(/^Object\./, 'ObjectConstructor.') : undefined;
    };
    /** the standard library's `Reflect` or `Object`, which hold setters */
    const holder = (e: ts.Expression): boolean => {
        const at = ts.isPropertyAccessExpression(e) ? e.name : e;
        if (!ts.isIdentifier(at)) return false;
        const sym = checker.getSymbolAtLocation(at);
        return !!sym && (sym.getName() === 'Reflect' || sym.getName() === 'Object') && !!sym.declarations?.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()));
    };
    /** a member of a value that is a setter: `assign` of `Object` (taken by destructuring) */
    const setterMember = (from: ts.Type, key: string): boolean => {
        const d = checker.getPropertyOfType(from, key)?.declarations?.find((x) => ts.isFunctionLike(x));
        return !!d && SETTERS.has(declaredName(checker.getSignatureFromDeclaration(d as ts.SignatureDeclaration)) ?? '');
    };
    /** whether `e` is (a branch of) the callee of a call: the call's own rules see it there */
    const calleePart = (e: ts.Node): boolean => {
        let n = e;
        for (;;) {
            const p = n.parent;
            if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) n = p;
            else if (ts.isConditionalExpression(p) && p.condition !== n) n = p;
            else if (ts.isBinaryExpression(p) && (([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken] as ts.SyntaxKind[]).includes(p.operatorToken.kind) || (p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === n))) n = p;
            else return ts.isCallExpression(p) && p.expression === n;
        }
    };
    /** an identifier that is a reference to a value, not a declared name, a member's name or a name in a type */
    const reference = (id: ts.Identifier): boolean => {
        const p = id.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
        if (ts.isTypeQueryNode(p) || ts.isQualifiedName(p) || ts.isTypeReferenceNode(p)) return false;
        if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return false;
        if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isBindingElement(p) || ts.isEnumMember(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && (p.name === id || (ts.isBindingElement(p) && p.propertyName === id))) return false;
        return !(ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p));
    };
    const sites: string[] = [];
    const seen = new Map<string, number>();
    for (const sf of program.getSourceFiles()) {
        if (!files.includes(sf.fileName) || relative(root, sf.fileName) === 'keyed.ts') continue;
        const fn = (n: ts.Node): string => {
            for (let p = n.parent; p; p = p.parent) {
                if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText(sf);
                if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))) return p.name.text;
            }
            return '<top>';
        };
        const visit = (n: ts.Node): void => {
            let what: string | undefined;
            if (ts.isElementAccessExpression(n) && isWritten(n)) {
                // arrays and typed arrays (the trees of struct.ts) are indexed by position, not keyed
                if (!positional(checker.getTypeAtLocation(n.expression))) what = `assign ${n.getText(sf)}`;
            }
            if (ts.isCallExpression(n)) {
                const args = n.arguments.slice(0, 2).map((a) => a.getText(sf)).join(', ');
                // a callee the checker cannot resolve (not imported, say) is taken by its text
                if (SETTERS.has(callee(n) ?? n.expression.getText(sf).replace(/^Object\./, 'ObjectConstructor.'))) what = `call ${n.expression.getText(sf)}(${args})`;
                else if (LEGACY_SETTERS.has(methodName(n) ?? '')) what = `call ${n.expression.getText(sf)}(${args})`;
                else if (untyped(n.expression)) what = `call untyped ${n.expression.getText(sf)}(${args})`;
                else {
                    const alt = branches(n.expression);
                    if (alt.length > 1 && alt.some(setterBranch)) what = `call ${n.expression.getText(sf)}(${args})`;
                }
            }
            // QB5 (round 12): the type of the value, not only the type it is asserted to be (an assertion can say less)
            if (ts.isSpreadAssignment(n) && (keyedType(checker.getTypeAtLocation(n.expression)) || keyedType(checker.getTypeAtLocation(strip(n.expression))))) what = `spread ...${n.expression.getText(sf)}`;
            // an object rest copies every other own key of the value, as a spread does (R6T-B3); QB5: of the value under an assertion too
            if (ts.isBindingElement(n) && n.dotDotDotToken && ts.isObjectBindingPattern(n.parent)) {
                const d = n.parent.parent;
                const init = (ts.isVariableDeclaration(d) || ts.isParameter(d)) && d.initializer ? d.initializer : undefined;
                if (keyedType(checker.getTypeAtLocation(n.name)) || (init !== undefined && keyedType(checker.getTypeAtLocation(strip(init))))) what = `rest ...${n.name.getText(sf)}`;
            }
            // R12T-B3: a setter (or Reflect, Object, which hold them) as a value, not called where it is written: an
            // alias, an argument, a member of an object, under any type, then called under another name; through
            // call, apply, bind, Reflect.apply; and a setter taken by destructuring
            if ((ts.isIdentifier(n) && reference(n)) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
                const e = n as ts.Expression;
                const member = !!n.parent && (ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent)) && n.parent.expression === n;
                if (SETTERS.has(valueName(e) ?? '') && !calleePart(e)) what = `value ${e.getText(sf)}`;
                else if (!member && holder(e) && !calleePart(e)) what = `value ${e.getText(sf)}`;
            }
            if (ts.isBindingElement(n) && !n.dotDotDotToken && ts.isObjectBindingPattern(n.parent)) {
                const key = n.propertyName ?? n.name;
                const d = n.parent.parent;
                const from = (ts.isVariableDeclaration(d) || ts.isParameter(d)) && d.initializer ? checker.getTypeAtLocation(strip(d.initializer)) : checker.getTypeAtLocation(n.parent);
                if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && setterMember(from, key.text)) what = `value ${key.text} (destructured)`;
            }
            if (ts.isObjectLiteralExpression(n) && ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.parent.left === n) {
                const from = checker.getTypeAtLocation(strip(n.parent.right));
                for (const p of n.properties) if ((ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)) && ts.isIdentifier(p.name) && setterMember(from, p.name.text)) what = `value ${p.name.text} (destructured)`;
            }
            if (ts.isComputedPropertyName(n)) what = `computed [${n.expression.getText(sf)}]`;
            if (what) {
                const site = `${relative(root, sf.fileName)} ${fn(n)}: ${what}`;
                const nth = (seen.get(site) ?? 0) + 1;
                seen.set(site, nth);
                sites.push(nth === 1 ? site : `${site} #${nth}`);
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
    }
    return { sites, program };
}

const keyedSites = (): string[] => scan().sites;

/** dropIndexed's return, and the forms that build the same object by a computed key (R5T-A3; the reviewer's first eight) */
const SITE = 'return keys.length ? keyedObject(keys, kept) : undefined;';
const build = (loop: string): string => `if (!keys.length) return undefined; const o: IndexedPatch = {}; ${loop} return o;`;
const SEEN: [string, string][] = [
    ['o[k] = v', build('for (let j = 0; j < keys.length; j++) o[keys[j]!] = kept[j]!;')],
    ['Reflect.set(o, k, v)', build('for (let j = 0; j < keys.length; j++) Reflect.set(o, keys[j]!, kept[j]!);')],
    ['array destructuring [o[k]] = [v]', build('for (let j = 0; j < keys.length; j++) [o[keys[j]!]] = [kept[j]!];')],
    ['object destructuring ({ v: o[k] } = { v })', build('for (let j = 0; j < keys.length; j++) ({ v: o[keys[j]!] } = { v: kept[j]! });')],
    ['nested destructuring [{ v: [o[k]] }] = ...', build('for (let j = 0; j < keys.length; j++) [{ v: [o[keys[j]!]] }] = [{ v: [kept[j]!] }];')],
    ['destructuring with a rest element [...o[k]] = ...', build('for (let j = 0; j < keys.length; j++) [...(o as unknown as Record<string, Json[]>)[keys[j]!]!] = [kept[j]!];')],
    ['for-of target for (o[k] of values)', build('let j = 0; for (o[keys[j++]!] of kept);')],
    ['for-in target for (o[k] in x)', build('let j = 0; for ((o as Record<string, unknown>)[keys[j++]!] in kept);')],
    ['compound o[k] ??= v', build('for (let j = 0; j < keys.length; j++) o[keys[j]!] ??= kept[j]!;')],
    ['increment o[k]++', build('for (let j = 0; j < keys.length; j++) (o as unknown as Record<string, number>)[keys[j]!]++;')],
    ['Reflect.set by another name', build('const put = Reflect.set; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);')],
    ["Reflect['set'] (element access)", build("for (let j = 0; j < keys.length; j++) Reflect['set'](o, keys[j]!, kept[j]!);")],
    ['Object.assign destructured from Object', build('const { assign } = Object; for (let j = 0; j < keys.length; j++) assign(o, { [keys[j]!]: kept[j]! });')],
    ['Object.defineProperties', build('for (let j = 0; j < keys.length; j++) Object.defineProperties(o, kept[j]! as PropertyDescriptorMap);')],
    ['Object.fromEntries', 'return keys.length ? Object.fromEntries(keys.map((k, j) => [k, kept[j]!])) : undefined;'],
    ['setOwn', build('for (let j = 0; j < keys.length; j++) setOwn(o as JsonObject, keys[j]!, kept[j]! as Json);')],
    // R6T-B3: reviewer B's forms the scan did not report
    ['object rest const { ...copy } = theirs', 'const { ...copy } = theirs; return copy;'],
    ['object rest with a name const { zz, ...copy } = mine', 'const { zz, ...copy } = mine as IndexedPatch & { zz?: unknown }; void zz; return copy as IndexedPatch;'],
    ['object rest in an assignment ({ ...o } = theirs)', build('({ ...o } = theirs);')],
    ['Object.groupBy', 'return Object.groupBy(keys, (k) => k) as unknown as IndexedPatch;'],
    ['a callee typed any (Object as any).assign', build('for (let j = 0; j < keys.length; j++) (Object as any).assign(o, JSON.parse(`{"${keys[j]}":0}`));')],
    ['an alias typed any const put: any = Object.assign', build('const put: any = Object.assign; for (let j = 0; j < keys.length; j++) put(o, JSON.parse(`{"${keys[j]}":0}`));')],
    ['an alias typed Function const put: Function = Reflect.set', build('const put: Function = Reflect.set; for (let j = 0; j < keys.length; j++) put(o, keys[j], kept[j]);')],
    // R7 reviewer B (QB1): the legacy accessor definers, by name
    ['__defineGetter__', build('for (let j = 0; j < keys.length; j++) (o as unknown as { __defineGetter__(k: string, f: () => unknown): void }).__defineGetter__(keys[j]!, () => kept[j]);')],
    ["__defineSetter__ (element access)", build("for (let j = 0; j < keys.length; j++) (o as unknown as { __defineSetter__(k: string, f: (v: unknown) => void): void })['__defineSetter__'](keys[j]!, () => kept[j]);")],
    ['a write through an index-signature interface whose name ends in Array', 'interface RowArray { [k: string]: PropsPatch } const o: RowArray = {}; for (let j = 0; j < keys.length; j++) o[keys[j]!] = kept[j]!; return o as IndexedPatch;'],
    // R10T-B5 (reviewer B's p4d): a callee chosen by a condition, || or ??: either branch may be the one called (the
    // call resolves to neither when the branches' signatures differ, as here)
    ['a conditional callee, Object.assign first', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) (j >= 0 ? Object.assign : noop)(o, kept[j] as object);')],
    ['a conditional callee, Object.assign second', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) (j < 0 ? noop : Object.assign)(o, kept[j] as object);')],
    ['a || callee', build('const maybe = undefined as ((t: object, ...s: object[]) => object) | undefined; for (let j = 0; j < keys.length; j++) (maybe || Object.assign)(o, kept[j] as object);')],
    ['a ?? callee', build('const maybe = undefined as ((t: object, ...s: object[]) => object) | undefined; for (let j = 0; j < keys.length; j++) (maybe ?? Object.assign)(o, kept[j] as object);')],
    ['a nested conditional callee in parentheses, as', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) ((j > 1 ? noop : (j > 0 ? (Object.assign as typeof noop) : noop)))(o, kept[j] as object);')],
    // R11T-B6 (reviewer B's p6: scan mutants K02, K03, K04, K09, K12, K15 left every fixture as it was): a branch
    // through satisfies, !, a type assertion; both sides of &&; the last of a comma; a legacy definer by its member name
    ['a conditional callee through satisfies', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) (j > 0 ? ((j > 1 ? Object.assign : noop) satisfies Function) : noop)(o, kept[j] as object);')],
    ['a conditional callee through !', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) (j > 0 ? ((j > 1 ? Object.assign : noop)!) : noop)(o, kept[j] as object);')],
    ['a conditional callee through a type assertion <T>x', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) (j > 0 ? (<(t: object, ...s: object[]) => object>(j > 1 ? Object.assign : noop)) : noop)(o, kept[j] as object);')],
    ['a && callee', build('for (let j = 0; j < keys.length; j++) ((j >= 0) && Object.assign)(o, kept[j] as object);')],
    ['the last of a comma, a conditional callee', build('const noop = (t: object, ...s: object[]): object => (void s, t); for (let j = 0; j < keys.length; j++) (noop, j >= 0 ? Object.assign : noop)(o, kept[j] as object);')],
    ['a conditional callee, __defineGetter__ by its member name', build('const noop3 = (k: string, f: () => unknown): void => void [k, f]; for (let j = 0; j < keys.length; j++) (j >= 0 ? (o as unknown as { __defineGetter__(k: string, f: () => unknown): void }).__defineGetter__ : noop3)(keys[j]!, () => kept[j]);')],
    // R12T-B3: what REQ-M40 listed as not seen until round 12: the setter is a value there (the receiver of call,
    // apply, bind, an argument of Reflect.apply or forEach, the branch of a condition kept in a local)
    ['Reflect.set through call', build('for (let j = 0; j < keys.length; j++) Reflect.set.call(null, o, keys[j]!, kept[j]!);')],
    ['Reflect.set handed to forEach', build('keys.forEach(Reflect.set.bind(null, o) as (k: string) => void);')],
    ['Reflect.set through apply', build('for (let j = 0; j < keys.length; j++) Reflect.set.apply(Reflect, [o, keys[j]!, kept[j]!]);')],
    ['Reflect.set bound, then called', build('for (let j = 0; j < keys.length; j++) Reflect.set.bind(Reflect, o)(keys[j]!, kept[j]!);')],
    ['Reflect.apply(Reflect.set, ...)', build('for (let j = 0; j < keys.length; j++) Reflect.apply(Reflect.set, null, [o, keys[j]!, kept[j]!]);')],
    ['a conditional callee kept in a local first', build('const noop = (t: object, ...s: object[]): object => (void s, t); const put = keys.length > 0 ? Object.assign : noop; for (let j = 0; j < keys.length; j++) put(o, kept[j] as object);')],
    // R12T-B3 (round 12 reviewer B's p4b-keyed F1-F13): a callee with a written function type
    ['F1: an alias with a written function type', build('const put: (t: object, k: PropertyKey, v: unknown) => boolean = Reflect.set; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);')],
    ['F1b: an alias typed by a type alias of a function type', `type Put = (t: object, k: string, v: unknown) => boolean; ${build('const put: Put = Reflect.set; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);')}`],
    ['F1c: Object.defineProperty under a written function type', build('const def: (t: object, k: PropertyKey, d: PropertyDescriptor) => object = Object.defineProperty; for (let j = 0; j < keys.length; j++) def(o, keys[j]!, { value: kept[j], enumerable: true, writable: true, configurable: true });')],
    ['F3: Function | undefined, an optional call', build('const put = Reflect.set as Function | undefined; for (let j = 0; j < keys.length; j++) put?.(o, keys[j], kept[j]);')],
    ['F3b: a parameter put?: Function', build('const w = (put?: Function): void => { for (let j = 0; j < keys.length; j++) put?.(o, keys[j], kept[j]); }; w(Reflect.set);')],
    ['F4: a type parameter F extends Function', build('const w = <F extends Function>(f: F): void => { for (let j = 0; j < keys.length; j++) f(o, keys[j], kept[j]); }; w(Reflect.set);')],
    ['F4b: a type parameter F extends a written function type', build('const w = <F extends (t: object, k: string, v: unknown) => unknown>(f: F): void => { for (let j = 0; j < keys.length; j++) f(o, keys[j]!, kept[j]!); }; w(Reflect.set);')],
    ['F6: a member of an object whose type is written out', build('const tools: { put: (t: object, k: string, v: unknown) => boolean } = { put: Reflect.set }; for (let j = 0; j < keys.length; j++) tools.put(o, keys[j]!, kept[j]!);')],
    ['F10: destructured from Object asserted to a written type', build('const { assign } = Object as { assign: (t: object, ...s: object[]) => object }; for (let j = 0; j < keys.length; j++) assign(o, kept[j] as object);')],
    ['F12: a union of two function types', build('const put = (keys.length > 5 ? Reflect.set : (t: object, k: string, v: unknown): boolean => (void t, void k, void v, true)) as ((t: object, k: PropertyKey, v: unknown) => boolean) | ((t: object, k: string, v: unknown) => boolean); for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);')],
    ['F13: an interface with a call signature', `interface Put { (t: object, k: string, v: unknown): boolean } ${build('const put: Put = Reflect.set; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);')}`],
    // and Reflect itself under a written type, a setter destructured in an assignment
    ['Reflect kept under a written type', build('const R: { set: (t: object, k: string, v: unknown) => boolean } = Reflect; for (let j = 0; j < keys.length; j++) R.set(o, keys[j]!, kept[j]!);')],
    // Reflect as a value: a member by a name made at run time, its descriptor
    ['a member of Reflect by a name made at run time', build("const put = (Reflect as unknown as Record<string, (t: object, k: string, v: unknown) => boolean>)['se' + 't']!; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);")],
    ['a setter read off its descriptor', build("const put = Object.getOwnPropertyDescriptor(Reflect, 'set')!.value as (t: object, k: string, v: unknown) => boolean; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);")],
    ['a setter destructured in an assignment', build('let assign: (t: object, ...s: object[]) => object; ({ assign } = Object); for (let j = 0; j < keys.length; j++) assign(o, kept[j] as object);')],
    // what only one rule sees: a callee typed Function in a union or a constraint, with no setter in sight; a setter
    // destructured from another value of Object's type, asserted to a written type, in a declaration and an assignment
    ['an optional parameter of type Function, called', build('const w = (put?: Function): void => { for (let j = 0; j < keys.length; j++) put?.(o, keys[j], kept[j]); }; void w;')],
    ['a parameter of a type parameter F extends Function, called', build('const w = <F extends Function>(f: F): void => { for (let j = 0; j < keys.length; j++) f(o, keys[j], kept[j]); }; void w;')],
    ['a setter destructured from a parameter of type ObjectConstructor', build('const w = (O: ObjectConstructor): void => { const { assign } = O as { assign: (t: object, ...s: object[]) => object }; for (let j = 0; j < keys.length; j++) assign(o, kept[j] as object); }; void w;')],
    ['a setter destructured in an assignment from a parameter of type ObjectConstructor', build('const w = (O: ObjectConstructor): void => { let assign: (t: object, ...s: object[]) => object; ({ assign } = O); for (let j = 0; j < keys.length; j++) assign(o, kept[j] as object); }; void w;')],
    // QB5 (B's F20, F21): a spread and a rest of a value asserted to a fixed shape: the keys are the value's own
    ['F20: a spread of a value asserted to a fixed shape', 'return { ...(kept as unknown as { zz?: PropsPatch }) } as IndexedPatch;'],
    ['F21: an object rest of a value asserted to a fixed shape', 'const { zz, ...rest } = kept as unknown as { zz?: PropsPatch; yy?: PropsPatch }; void zz; return rest as unknown as IndexedPatch;'],
];
/**
 * forms the scan does not see, as REQ-M40 and LIM-72 say (R12T-B3): a setter reached by names made at run time (from
 * `globalThis`, not from `Reflect` or `Object`, which are seen as values), and one handed in by a caller outside
 * packages/ot/src (here: by nobody), called under a written function type; the test fails when one is reported, so that
 * the list is kept true
 */
const UNSEEN: [string, string][] = [
    ['a setter by names made at run time', build("const put = (globalThis as unknown as Record<string, Record<string, (t: object, k: string, v: unknown) => boolean>>)['Ref' + 'lect']!['se' + 't']!; for (let j = 0; j < keys.length; j++) put(o, keys[j]!, kept[j]!);")],
    ['a parameter with a written function type, called (its setter comes from outside the package)', build('const w = (f: (t: object, k: string, v: unknown) => unknown): void => { for (let j = 0; j < keys.length; j++) f(o, keys[j]!, kept[j]!); }; void w;')],
];
/** reads, which are not sites */
const READS: [string, string][] = [
    ['a read inside an array literal', `const r = [kept[0]![keys[0]!]]; void r; ${SITE}`],
    ['a read inside an object literal', `const r = { v: (kept as unknown as IndexedPatch)[keys[0]!] }; void r; ${SITE}`],
];

describe('no index-keyed object outside keyedObject (REQ-M40)', () => {
    it('R6T-B3 / REQ-M40: the allow-list names one site: a second site of the same text in the same function is a new site', () => {
        const file = join(SRC, 'style.ts');
        const text = sourceText(file);
        // R11T-A1: normStyle is one walk now; the site is its own assignment of a key's value
        const needle = '            out[k] = c;\n            has = true;\n        }\n    }\n    return has ? out : undefined;\n}';
        expect(text.split(needle).length - 1, 'the place to add a site').toBe(1);
        const changed = text.replace(needle, "            out[k] = c;\n            has = true;\n        }\n    }\n    for (const k of ['1000', '2000']) out[k] = 1 as never;\n    return has ? out : undefined;\n}");
        const found = scan({ file, text: changed }).sites;
        expect(found.filter((s) => !(s in ALLOWED)), 'the second site of "assign out[k]" in normStyle').not.toEqual([]);
    });

    it('REQ-M40: every other site that sets a property by a computed key is listed, with why its keys are names', () => {
        const found = keyedSites();
        expect(found.filter((s) => !(s in ALLOWED)), 'sites not listed: build them through keyedObject, or list them with a reason').toEqual([]);
        expect(Object.keys(ALLOWED).filter((s) => !found.includes(s)), 'listed sites that are gone').toEqual([]);
    });

    it('R7T-B2 / R9T-B2 / REQ-M40: the scan reads every source file under packages/ot/src, at any depth and of every TypeScript extension, in any case', () => {
        // a copy of the sources in a directory of this test's own, with the same write in a new file at the top, in
        // a sub-directory and in a .mts file, each re-exported from index.ts as a new module would be
        const root = mkdtempSync(join(tmpdir(), 'uc-r7t-b2-'));
        try {
            const src = join(root, 'src');
            cpSync(SRC, src, { recursive: true });
            const body = (name: string): string => `export function ${name}(keys: string[]): Record<string, number> { const o: Record<string, number> = {}; for (const k of keys) o[k] = 1; return o; }\n`;
            mkdirSync(join(src, 'sub', 'deeper'), { recursive: true });
            writeFileSync(join(src, 'topctl.ts'), body('topctl'));
            writeFileSync(join(src, 'sub', 'deep.ts'), body('deep'));
            writeFileSync(join(src, 'sub', 'deeper', 'deepest.ts'), body('deepest'));
            writeFileSync(join(src, 'sub', 'module.mts'), body('moduleTs'));
            // R9T-B2: extensions in upper or mixed case (reviewer B's k_u1..k_u6)
            const upper = ['k_u1.TS', 'k_u2.Mts', 'k_u3.CTS', 'k_u4.TSX', 'k_u5.Ts', 'k_u6.MTS'];
            for (const [i, f] of upper.entries()) writeFileSync(join(src, 'sub', f), body(`upper${i + 1}`));
            writeFileSync(join(src, 'index.ts'), `${readFileSync(join(SRC, 'index.ts'), 'utf8')}export * from './topctl';\nexport * from './sub/deep';\nexport * from './sub/deeper/deepest';\n`);
            const known = new Set(scan().sites);
            const found = scan(undefined, undefined, src).sites.filter((x) => !known.has(x)).sort();
            expect(found, 'the new sites of the copy').toEqual([
                'sub/deep.ts deep: assign o[k]', 'sub/deeper/deepest.ts deepest: assign o[k]',
                ...upper.map((f, i) => `sub/${f} upper${i + 1}: assign o[k]`),
                'sub/module.mts moduleTs: assign o[k]', 'topctl.ts topctl: assign o[k]',
            ].sort());
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('R5T-A3 / R12T-B3 / QB5 / REQ-M40 / LIM-72: the scan itself, run over the sources with one site rewritten in each form, reports a new site for each form it claims to see, none for reads, and none for the forms REQ-M40 says it does not see', async () => {
        const file = join(SRC, 'transform.ts');
        const text = sourceText(file);
        expect(text.split(SITE).length - 1, 'the site to rewrite').toBe(1);
        const base = scan();
        const known = new Set(base.sites);
        const found = (code: string): string[] => scan({ file, text: text.replace(SITE, code) }, base.program).sites.filter((x) => !known.has(x));
        const lines: string[] = [];
        const missed: string[] = [];
        for (const [name, code] of SEEN) {
            await turn();
            const f = found(code);
            lines.push(`${name}: ${f.join('; ') || 'NOT SEEN'}`);
            if (!f.length) missed.push(name);
        }
        expect(missed, 'forms the scan claims to see and does not report').toEqual([]);
        for (const [name, code] of [...UNSEEN, ...READS]) {
            await turn();
            const f = found(code);
            lines.push(`${name}: ${f.join('; ') || 'not seen'}`);
            expect(f, `${name} is not a site the scan reports`).toEqual([]);
        }
        console.log(`R5T-A3 / R6T-B3 the scan, by form:\n${lines.join('\n')}`);
        // and the sites of the review build nothing by a computed key any more (the spreads of property bags in
        // sheetToRaw and bookToRaw are names)
        for (const fn of ['remapKeys', 'remapContent', 'dropCells', 'dropIndexed', 'mapToObj', 'sheetToJson', 'bookToJson', 'sheetToRaw', 'bookToRaw', 'diffSheet', 'diffIndexed']) {
            expect(base.sites.filter((s) => s.includes(` ${fn}: assign`) || s.includes(` ${fn}: call`) || s.includes(` ${fn}: computed`)), fn).toEqual([]);
        }
    });
});
