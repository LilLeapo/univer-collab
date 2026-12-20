/**
 * Batch "adapters-capture", family json-key-roundtrip (R4T-F2@adapters): the adapters copy Univer's data only through
 * `plainJson`, a structural copy with the results and errors of `JSON.parse(JSON.stringify(x))` on an engine without
 * R4T-F2, and treat members under keys the model does not allow by the model's own predicate.
 *
 * This file is a worker of its own on purpose (the brief's rule on the engine defect of 02 REQ-M41, 10 LIM-43): its
 * first two properties run on an engine that has never seen an object in which a key with a backslash (K1) follows
 * other keys, and check at their start and end that it has not (`unseeded`); they generate keys that need escapes but
 * never a key with a backslash, and backslashes in values only. The third property then makes the engine misread on
 * purpose: it parses a text with K1 after generated keys, and checks that the engine now reads a key written with an
 * escape in that place (K2) as K1. From then on this file never reads data through a JSON text: Univer gets the K2
 * data by mutations (structural copies), and every comparison here is structural (`sameData`, `keysOf`) or of texts
 * written by `JSON.stringify` (which the defect does not touch).
 *
 * - J1 (04 REQ-AD74): `plainJson(x)` is what the round trip gives, on generated values: keys that need escaping, index
 *   keys and names like them, "__proto__" as an own key, holes, `toJSON` (called with its key), boxed values, non-finite
 *   numbers and -0, symbols and functions, objects without a prototype, non-enumerable members, values met twice (not a
 *   cycle); and the same errors (a cycle, a BigInt, nothing to serialise at the top). Compared by type, `Object.is`,
 *   prototype, own keys in order and property kind.
 * - J2 (04 REQ-AD74, 02 REQ-M40): a copy of an object whose index keys are far out (beyond the dense bound) holds no
 *   more heap than the object `JSON.parse` makes of its text (at most 1.5 times plus 64 bytes, after full collections).
 * - J3 (04 REQ-AD74, REQ-AD75, REQ-AD6, REQ-AD69, LIM-AD17; 02 REQ-M41): on an engine that misreads, with generated
 *   preceding keys and K1/K2 pairs (K1 = s + "\\", K2 = s + an escaped character), in a cell's custom data and rich
 *   text, a row's and a column's custom data: `readBook` reads K2 as K2; a local edit that writes K2 is captured with
 *   K2; a replica applies it without a mismatch and holds K2; an unnamed document mutation (an `exclusive`) with K2 in
 *   its parameters is sent and executed with K2, one with K1 is sent without that member (valid, the flush does not
 *   fail); members under K1 at generated places (alone, beside other keys, inside an array's element, below the top,
 *   in a style of the styles table, in the sheet's default style) are kept by Univer, absent from the model, and two
 *   loads of the model Univer holds execute no sheet mutation and replace no sheet.
 */
import type { Book, Json, JsonObject, Op } from '@univer-collab/ot';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { validateOps } from '@univer-collab/ot';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { book } from '../../../ot/test/helpers';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import type { Rng } from '../../../testkit/src/rng';
import { readBook } from '../../src/index';
import { plainJson } from '../../src/univer/plain';
import { attempt, keysOf, mutationsOf, sameData, sheet, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271511);

/** An escaped key after "a" comes back as itself: nothing in this process has seeded the defect yet. */
const unseeded = (): boolean => {
    const k = Object.keys(JSON.parse('{"a":0,"\\n":1}') as object);
    return k.length === 2 && k[1] === '\n';
};

// ---- J1: plainJson against the round trip, on a clean engine ---------------------------------------------------------

/** keys that need no escape, keys that do (never a backslash), index keys and names like them, Object.prototype's names */
const KEYS = ['', 'a', 'b', 'v', 's', 'custom', '0', '1', '7', '10', '1000', '4294967294', '4294967295', '01', '-1', '1e3', '__proto__', 'constructor', 'toString',
    '\n', '\t', '"', '\u0001', '\u007f', '/', '\ud800', 'é', '\u{1d11e}', 'a\nb', 'a"b', '\u2028', 'hasOwnProperty', 'length'];
const STRINGS = ['', 'x', 'C:\\dir', 'q"uote', 'line\nbreak', '\ud800', 'tab\there', '\u{1d11e}', '\\', '\\n'];
const NUMBERS = [0, -0, 1, 1.5, -3, 1e21, 5e-324, 2 ** 53 + 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1e-400];

function value(rng: Rng, depth: number, shared: object[]): unknown {
    const kind = rng.int(0, depth > 3 ? 13 : 19);
    switch (kind) {
        case 0: return null;
        case 1: return rng.int(0, 1) === 1;
        case 2: case 3: return NUMBERS[rng.int(0, NUMBERS.length - 1)];
        case 4: case 5: return STRINGS[rng.int(0, STRINGS.length - 1)];
        case 6: return undefined;
        case 7: return [() => 1, Symbol('s')][rng.int(0, 1)];
        case 8: return new Date(rng.int(0, 1) ? 0 : Number.NaN);
        // eslint-disable-next-line no-new-wrappers
        case 9: return [new Number(rng.int(-2, 2)), new String('s"'), new Boolean(false), new Number(Number.NaN), new Number(-0)][rng.int(0, 4)];
        case 10: return { toJSON: (k: string) => `k:${k}` };
        case 11: {
            const out = rng.int(0, 1) ? undefined : { n: -0, s: 'C:\\' };
            return { toJSON: (k: string) => (k === '' || k.length % 2 ? out : [k]) };
        }
        case 12: return STRINGS[rng.int(0, STRINGS.length - 1)];
        case 13: {
            // a value met again (not a cycle): the copy leaves an object when it is done with it
            if (shared.length && rng.int(0, 1)) return shared[rng.int(0, shared.length - 1)];
            const o = { s: 'x', n: rng.int(0, 3) };
            shared.push(o);
            return o;
        }
        case 14: case 15: {
            const n = rng.int(0, 4);
            const a: unknown[] = [];
            for (let i = 0; i < n; i++) if (rng.int(0, 4) !== 0) a[i] = value(rng, depth + 1, shared);
            a.length = n;
            return a;
        }
        default: {
            const o: Record<string, unknown> = rng.int(0, 5) === 0 ? Object.create(null) : {};
            const n = rng.int(0, 5);
            for (let i = 0; i < n; i++) {
                const k = KEYS[rng.int(0, KEYS.length - 1)]!;
                Object.defineProperty(o, k, { value: value(rng, depth + 1, shared), enumerable: rng.int(0, 7) !== 0, writable: true, configurable: true });
            }
            return o;
        }
    }
}

/** A value whose copy must throw: a cycle (near or deep), a BigInt, nothing to serialise at the top. */
function throwing(rng: Rng, shared: object[]): unknown {
    switch (rng.int(0, 6)) {
        case 0: {
            const c: Record<string, unknown> = { s: 'C:\\dir' };
            c.self = c;
            return c;
        }
        case 1: {
            const c: Record<string, unknown> = { s: 'x' };
            const deep = { a: [{ b: value(rng, 3, shared), c }] };
            c.back = deep;
            return deep;
        }
        case 2: return { s: '\\', n: 1n };
        case 3: return [Object(1n)];
        case 4: return [undefined, () => 1, Symbol('s')][rng.int(0, 2)];
        case 5: return { toJSON: () => undefined };
        default: {
            const a: unknown[] = [1];
            a.push(a);
            return a;
        }
    }
}

/** the first difference between `a` and `b`: type, value (Object.is), prototype, own keys in order, property kind */
function differs(a: unknown, b: unknown, path = '$'): string | null {
    if (typeof a !== typeof b) return `${path}: ${typeof a} against ${typeof b}`;
    if (a === null || b === null || typeof a !== 'object') return Object.is(a, b) ? null : `${path}: ${String(a)} against ${String(b)}`;
    if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array against object`;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${path}: prototype`;
    const ka = Reflect.ownKeys(a as object);
    const kb = Reflect.ownKeys(b as object);
    if (JSON.stringify(ka.map(String)) !== JSON.stringify(kb.map(String))) return `${path}: keys ${JSON.stringify(ka.map(String))} against ${JSON.stringify(kb.map(String))}`;
    for (const k of ka) {
        const da = Object.getOwnPropertyDescriptor(a, k)!;
        const db = Object.getOwnPropertyDescriptor(b, k)!;
        if (da.enumerable !== db.enumerable || da.writable !== db.writable || da.configurable !== db.configurable || ('get' in da) !== ('get' in db)) return `${path}.${String(k)}: property kind`;
        const d = differs(da.value, db.value, `${path}.${JSON.stringify(String(k))}`);
        if (d) return d;
    }
    return null;
}

function outcome(f: () => unknown): { value?: unknown; error?: string } {
    try {
        return { value: f() };
    } catch (e) {
        return { error: (e as Error).constructor.name };
    }
}

describe('adcap json-key-roundtrip: plainJson is the round trip of a correct engine [04 REQ-AD74; 02 REQ-M40]', () => {
    it('J1: on generated values plainJson gives what JSON.parse(JSON.stringify(x)) gives, and throws what it throws', () => {
        holds(unseeded(), 'generator', () => 'the engine misreads escaped keys before J1 (something seeded R4T-F2)');
        check(
            SEED,
            3000,
            fc.property(fc.gen(), fc.integer({ min: 0, max: 9 }), (g, mode) => {
                const rng = rngOf(g);
                const shared: object[] = [];
                const x = mode === 0 ? throwing(rng, shared) : value(rng, 0, shared);
                const want = outcome(() => JSON.parse(JSON.stringify(x)));
                const got = outcome(() => plainJson(x));
                holds(got.error === want.error, 'REQ-AD74', () => `plainJson ${got.error ? `threw ${got.error}` : 'returned'} where the round trip ${want.error ? `threw ${want.error}` : 'returned'}; value ${show(x, 400)}`);
                if (want.error) return;
                const d = differs(got.value, want.value);
                holds(d === null, 'REQ-AD74', () => `plainJson differs from the round trip at ${d}; value ${show(x, 400)}`);
            })
        );
        holds(unseeded(), 'generator', () => 'J1 seeded R4T-F2 (a generated key had a backslash)');
    });

    it('J2: a copy of an object with index keys far out holds no more heap than what JSON.parse makes of its text', () => {
        holds(unseeded(), 'generator', () => 'the engine misreads escaped keys before J2');
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        const heap = (): number => {
            gc();
            gc();
            return process.memoryUsage().heapUsed;
        };
        const N = 1500;
        check(
            SEED + 1,
            10,
            fc.property(fc.integer({ min: 40, max: 400_000 }), fc.integer({ min: 0, max: 2 }), fc.constantFrom('q"', 'C:\\x', 'v'), (far, near, text) => {
                const keys = [...Array.from({ length: near }, (_, i) => String(i)), String(far)];
                // the source object, built by assignment of its index keys (it is what Univer would hand over)
                const src: Record<string, unknown> = {};
                for (const k of keys) src[k] = { v: text };
                const json = JSON.stringify(src);
                const kept = (make: () => unknown): number => {
                    const h0 = heap();
                    const out = Array.from({ length: N }, make);
                    const bytes = (heap() - h0) / N;
                    holds(out.length === N, 'generator', () => 'kept');
                    return bytes;
                };
                const parsed = Math.min(kept(() => JSON.parse(json)), kept(() => JSON.parse(json)));
                const copied = Math.min(kept(() => plainJson(src)), kept(() => plainJson(src)));
                holds(copied < 1.5 * parsed + 64, 'REQ-AD74,REQ-M40', () => `a copy of ${json.slice(0, 80)} holds ${Math.round(copied)} B, what JSON.parse makes ${Math.round(parsed)} B`);
            })
        );
        holds(unseeded(), 'generator', () => 'J2 seeded R4T-F2');
    });
});

// ---- J3: an engine that misreads ------------------------------------------------------------------------------------

const PRE = ['a', 'b', 'v', 'custom', 'x1', 'Path', 'k'];
const ESCAPED = ['\n', '\t', '"', '\u0001', '\b', '\r', '\u001f'];

interface Pair {
    pre: string[];
    k1: string;
    k2: string;
}

const pairArb: fc.Arbitrary<Pair> = fc
    .record({ pre: fc.uniqueArray(fc.constantFrom(...PRE), { minLength: 1, maxLength: 3 }), s: fc.constantFrom('', 'C:', 'x', 'dir'), e: fc.constantFrom(...ESCAPED) })
    .map(({ pre, s, e }) => ({ pre, k1: `${s}\\`, k2: `${s}${e}` }));

/** `{ pre…: 0, [last]: v }` built by definition (no JSON text, no literal: this builds no transition the defect reads). */
function objOf(pre: readonly string[], last: string, v: Json, before: readonly [string, Json][] = []): JsonObject {
    const o: JsonObject = {};
    for (const [k, x] of before) Object.defineProperty(o, k, { value: x, enumerable: true, writable: true, configurable: true });
    for (const k of pre) Object.defineProperty(o, k, { value: 0, enumerable: true, writable: true, configurable: true });
    Object.defineProperty(o, last, { value: v, enumerable: true, writable: true, configurable: true });
    return o;
}

/** Where members under K1 are put in the raw workbook (REQ-AD75's places). */
type K1Place = 'cell-alone' | 'cell-beside' | 'cell-array' | 'cell-deep' | 'row-alone' | 'row-beside' | 'col-alone' | 'col-beside' | 'row-deep' | 'rich' | 'style' | 'default-style';
const K1_PLACES: readonly K1Place[] = ['cell-alone', 'cell-beside', 'cell-array', 'cell-deep', 'row-alone', 'row-beside', 'col-alone', 'col-beside', 'row-deep', 'rich', 'style', 'default-style'];

interface Placed {
    place: K1Place;
    r: number;
    c: number;
}

/** The raw workbook of J3: 12 x 6, members under K1 at the places drawn (no key written with an escape anywhere). */
function rawWith(pair: Pair, placed: readonly Placed[]): Record<string, unknown> {
    const cellData: Record<number, Record<number, unknown>> = {};
    const rowData: Record<number, unknown> = {};
    const columnData: Record<number, unknown> = {};
    const styles: Record<string, unknown> = {};
    let defaultStyle: unknown;
    const k1Only = (): JsonObject => objOf([], pair.k1, 1);
    const beside = (): JsonObject => objOf(pair.pre, pair.k1, 1);
    for (const p of placed) {
        const cell = (x: unknown) => ((cellData[p.r] ??= {})[p.c] = x);
        switch (p.place) {
            case 'cell-alone': cell({ v: 'k1', t: 1, custom: k1Only() }); break;
            case 'cell-beside': cell({ v: 'k1', t: 1, custom: beside() }); break;
            case 'cell-array': cell({ v: 'list', t: 1, custom: { list: [beside(), 2] } }); break;
            case 'cell-deep': cell({ v: 2, t: 2, custom: { up: { down: beside() } } }); break;
            case 'rich': cell({ p: { id: 'd', body: { dataStream: 'p\r\n', ...Object.fromEntries(pair.pre.map((k) => [k, 0])), [pair.k1]: 1 } } }); break;
            case 'row-alone': rowData[p.r] = { custom: k1Only() }; break;
            case 'row-beside': rowData[p.r] = { h: 30, custom: beside() }; break;
            case 'row-deep': rowData[p.r] = { custom: { up: [{ down: beside() }] } }; break;
            case 'col-alone': columnData[p.c] = { custom: k1Only() }; break;
            case 'col-beside': columnData[p.c] = { w: 90, custom: beside() }; break;
            case 'style':
                styles.k1 = { bl: 1, n: objOf(['pattern'], pair.k1, 1, []) };
                (styles.k1 as { n: JsonObject }).n.pattern = '0';
                cell({ v: 'r', t: 1, s: 'k1' });
                break;
            case 'default-style':
                defaultStyle = { it: 1, n: { pattern: '0', [pair.k1]: 2 } };
                break;
        }
    }
    return {
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles,
        sheets: { s1: { id: 's1', name: 'S1', rowCount: 12, columnCount: 6, cellData, rowData, columnData, ...(defaultStyle ? { defaultStyle } : {}) } },
    };
}

/** Whether a member under K1 is still where it was put (read structurally). */
function k1Kept(h: Parameters<typeof sheet>[0], pair: Pair, p: Placed): boolean {
    const ws = sheet(h, 's1')! as unknown as { getCellRaw(r: number, c: number): any; getRowManager(): any; getColumnManager(): any; getConfig(): any };
    const has = (o: unknown) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, pair.k1);
    switch (p.place) {
        case 'cell-alone':
        case 'cell-beside': return has(ws.getCellRaw(p.r, p.c)?.custom);
        case 'cell-array': return has(ws.getCellRaw(p.r, p.c)?.custom?.list?.[0]);
        case 'cell-deep': return has(ws.getCellRaw(p.r, p.c)?.custom?.up?.down);
        case 'rich': return has(ws.getCellRaw(p.r, p.c)?.p?.body);
        case 'row-alone':
        case 'row-beside': return has(ws.getRowManager().getRowData()[p.r]?.custom);
        case 'row-deep': return has(ws.getRowManager().getRowData()[p.r]?.custom?.up?.[0]?.down);
        case 'col-alone':
        case 'col-beside': return has(ws.getColumnManager().getColumnData()[p.c]?.custom);
        case 'style': return has((workbook(h).getStyles().get(ws.getCellRaw(p.r, p.c)?.s) as { n?: unknown } | undefined)?.n);
        case 'default-style': return has(ws.getConfig().defaultStyle?.n);
    }
}

const placedArb: fc.Arbitrary<Placed[]> = fc
    .uniqueArray(fc.record({ place: fc.constantFrom(...K1_PLACES), r: fc.integer({ min: 0, max: 3 }), c: fc.integer({ min: 0, max: 1 }) }), { minLength: 1, maxLength: 5, selector: (p) => (p.place.startsWith('row') ? `r${p.r}` : p.place.startsWith('col') ? `c${p.c}` : p.place === 'default-style' ? 'd' : `${p.r},${p.c}`) });

/** The cells, rows and columns the K2 data goes into (rows 4–9, columns 2–5: apart from the K1 places). */
const k2Arb = fc.record({ r: fc.integer({ min: 4, max: 7 }), c: fc.integer({ min: 2, max: 4 }), row: fc.integer({ min: 8, max: 9 }), col: fc.integer({ min: 4, max: 5 }), editR: fc.integer({ min: 10, max: 11 }), editC: fc.integer({ min: 0, max: 5 }) });

/** Every key with a backslash at any depth of `x` (read structurally). */
function backslashKeys(x: unknown, out: string[] = []): string[] {
    if (x === null || typeof x !== 'object') return out;
    for (const k of Object.keys(x)) {
        if (k.includes('\\')) out.push(k);
        backslashKeys((x as Record<string, unknown>)[k], out);
    }
    return out;
}

const range = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });

describe('adcap json-key-roundtrip: on an engine that misreads, keys arrive as written [04 REQ-AD74, REQ-AD75, REQ-AD6, REQ-AD69, LIM-AD17; 02 REQ-M41]', () => {
    it('J3: readBook, capture, apply, exclusive parameters and load read and write K2 as K2, and keep members under K1 out of the model', async () => {
        await checkAsync(
            SEED + 2,
            300,
            fc.asyncProperty(pairArb, placedArb, k2Arb, async (pair, placed, at) => {
                // seed the defect with this run's shape: a parsed object with K1 after the preceding keys
                JSON.parse(JSON.stringify(objOf(pair.pre, pair.k1, 1)));
                const probe = Object.keys(JSON.parse(JSON.stringify(objOf(pair.pre, pair.k2, 2))) as object);
                holds(probe[probe.length - 1] === pair.k1, 'generator', () => `the engine does not misread ${show(pair)}: ${show(probe)}`);
                await withWorld(async (w) => {
                    const a = w.univerOf(rawWith(pair, placed));
                    const b = w.univerOf(rawWith(pair, placed));
                    // K2 data into both, by mutations (structural copies)
                    const k2 = (v: Json) => objOf(pair.pre, pair.k2, v);
                    for (const h of [a, b]) {
                        holds(h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [at.r]: { [at.c]: { v: 'k2', t: 1, custom: k2(2) } } } }), 'generator', () => 'set-range-values refused');
                        holds(h.commands.syncExecuteCommand('sheet.mutation.set-row-data', { unitId: 'wb', subUnitId: 's1', rowData: { [at.row]: { custom: k2(3) } } }), 'generator', () => 'set-row-data refused');
                        holds(h.commands.syncExecuteCommand('sheet.mutation.set-col-data', { unitId: 'wb', subUnitId: 's1', columnData: { [at.col]: { custom: k2(4) } } }), 'generator', () => 'set-col-data refused');
                    }
                    const seenA: unknown[] = [];
                    const seenB: unknown[] = [];
                    for (const [h, seen] of [[a, seenA], [b, seenB]] as const) {
                        w.later(h.commands.registerCommand({ id: 'test.mutation.keys', type: 2, handler: (_: unknown, p: { data?: unknown }) => (seen.push(keysOf(p.data)), true) }).dispose);
                    }
                    const ea = w.editor(a);
                    const eb = w.editor(b);
                    // readBook reads K2 as K2 (REQ-AD74), and none of the K1 members (REQ-AD75)
                    const model = readBook(a);
                    const s = model.sheets.get('s1')!;
                    const x = s.cells.get(at.r)?.get(at.c)?.x;
                    holds(sameData(keysOf(x), [...pair.pre, pair.k2]), 'REQ-AD74', () => `readBook read the custom data ${show(keysOf(x))} where Univer holds ${show([...pair.pre, pair.k2])}`);
                    holds(sameData(keysOf(s.rows.get(at.row)?.custom), [...pair.pre, pair.k2]) && sameData(keysOf(s.cols.get(at.col)?.custom), [...pair.pre, pair.k2]), 'REQ-AD74', () => `readBook read a row's or column's custom data ${show([keysOf(s.rows.get(at.row)?.custom), keysOf(s.cols.get(at.col)?.custom)])}`);
                    const bad = [...s.cells.values()].flatMap((m) => [...m.values()]).concat([...s.rows.values(), ...s.cols.values()] as never[]).flatMap((x) => backslashKeys(x));
                    holds(bad.length === 0, 'REQ-AD75,REQ-M41', () => `the model holds keys with a backslash: ${show(bad)}`);
                    // a local edit that writes K2 (REQ-AD74: the capture's reading)
                    const done = await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(at.editR, at.editC), value: { v: 'x', custom: k2(5) } });
                    holds(done === true, 'generator', () => 'the edit was not executed');
                    const local = attempt(() => ea.flush());
                    holds(local.thrown === undefined, 'REQ-AD74', () => `the flush of an edit with K2 threw ${local.thrown}`);
                    const ops = local.value!;
                    const sent = ops.flatMap((o) => (o.t === 'cells.set' ? [(o.cells as Record<number, Record<number, { x?: Json }>>)[at.editR]?.[at.editC]?.x] : []));
                    holds(sent.length === 1 && sameData(keysOf(sent[0]), [...pair.pre, pair.k2]), 'REQ-AD74', () => `the edit's custom data went out as ${show(sent.map(keysOf))}`);
                    // a replica applies it, holds K2, without a mismatch (REQ-AD74: the values apply writes)
                    const applied = attempt(() => eb.apply(ops));
                    holds(applied.thrown === undefined, 'REQ-AD74', () => `the replica could not apply the edit with K2: ${applied.thrown}`);
                    const held = (sheet(b, 's1') as unknown as { getCellRaw(r: number, c: number): { custom?: unknown } | undefined }).getCellRaw(at.editR, at.editC)?.custom;
                    holds(sameData(keysOf(held), [...pair.pre, pair.k2]), 'REQ-AD74', () => `the replica holds ${show(keysOf(held))}`);
                    holds(eb.flush().length === 0, 'REQ-AD74', () => 'the replica has something of its own to send after applying');
                    // an exclusive with K2 is sent and executed with K2 (REQ-AD74, REQ-AD6); one with K1 without that member (REQ-AD75)
                    a.commands.syncExecuteCommand('test.mutation.keys', { unitId: 'wb', subUnitId: 's1', data: k2(1) });
                    a.commands.syncExecuteCommand('test.mutation.keys', { unitId: 'wb', subUnitId: 's1', data: objOf(pair.pre, pair.k1, 1, [['zz', 2]]) });
                    await new Promise((r) => setTimeout(r, 0));
                    const ex = attempt(() => ea.flush());
                    holds(ex.thrown === undefined, 'REQ-AD75,REQ-AD6', () => `the flush of exclusives with K2 and K1 threw ${ex.thrown}`);
                    const exOps = ex.value!;
                    holds(validateOps(exOps) === null, 'REQ-AD75,REQ-AD6', () => `the exclusives are not valid: ${validateOps(exOps)}`);
                    const datas = exOps.flatMap((o) => (o.t === 'exclusive' ? o.muts.map((m) => (m.params as { data?: Json }).data) : []));
                    holds(datas.length === 2 && sameData(keysOf(datas[0]), [...pair.pre, pair.k2]) && sameData(keysOf(datas[1]), ['zz', ...pair.pre]), 'REQ-AD74,REQ-AD75,REQ-AD6', () => `the exclusives' parameters went out as ${show(datas.map(keysOf))}`);
                    const exApplied = attempt(() => eb.apply(exOps));
                    holds(exApplied.thrown === undefined && sameData(seenB[0], [...pair.pre, pair.k2]), 'REQ-AD74,REQ-AD6', () => `the replica executed the exclusive with ${show(seenB)} (${exApplied.thrown ?? 'applied'})`);
                    // load: the model Univer holds, twice: nothing written, no sheet replaced, the K1 members kept (REQ-AD75, LIM-AD17)
                    const before = sheet(a, 's1');
                    for (let k = 0; k < 2; k++) {
                        const m = mutationsOf(a, () => attempt(() => ea.load(readBook(a))));
                        holds(m.result.thrown === undefined, 'REQ-AD75,REQ-AD69', () => `load ${k + 1} of the model Univer holds threw ${m.result.thrown}`);
                        holds(m.ids.length === 0, 'REQ-AD75,LIM-AD17', () => `load ${k + 1} of the model Univer holds wrote ${show(m.ids)}; K1 at ${show(placed)}`);
                        holds(sheet(a, 's1') === before, 'REQ-AD75,LIM-AD17', () => `load ${k + 1} replaced the sheet`);
                        for (const p of placed) holds(k1Kept(a, pair, p), 'REQ-AD75,LIM-AD17', () => `after load ${k + 1} the member under K1 at ${show(p)} is gone`);
                    }
                    // and the K2 members are still where they were, read as K2
                    const again = readBook(a).sheets.get('s1')!.cells.get(at.r)?.get(at.c)?.x;
                    holds(sameData(keysOf(again), [...pair.pre, pair.k2]), 'REQ-AD74', () => `after the loads the custom data reads ${show(keysOf(again))}`);
                });
            })
        );
    });
});

export type { Book, Op };
