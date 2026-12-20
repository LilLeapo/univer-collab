/**
 * The work meter of the sequence transform (05 REQ-P25, REQ-P34, REQ-P35): what a pair is charged, that it is
 * charged before its rule runs and for its operations as they are when they meet, what a unit costs, and that
 * metering does not change the result. The property over every ordered pair of kinds is meter.kinds.test.ts, the
 * honest shapes (M2) meter.honest.test.ts.
 */
import type { Op, OpKind, PairTransform } from '../src/index';
import { describe, expect, it } from 'vitest';
import { ALL_KINDS } from '../../testkit/src/fuzz';
import { genBook, genOp, genSeq, type GenOptions } from '../../testkit/src/gen';
import { seeded } from '../../testkit/src/rng';
import { cpuNs, yardstick } from './yardstick';
import { CELL_WORK, createTransformSeq, ENTRY_WORK, flattenStyle, NAME_WORK, PAIR_WORK, pairWork, RECT_PAIR_WORK, RECT_WORK, SEQ_WORK, STYLE_WORK, transform, transformSeq } from '../src/index';

const RUNS = Math.ceil(Number(process.env.FUZZ_RUNS ?? 40000) / 400);

const W = (w: Partial<Record<OpKind, number>>): Record<OpKind, number> => ({ ...(Object.fromEntries(ALL_KINDS.map((k) => [k, 0])) as Record<OpKind, number>), ...w });
/** profiles that make operations which carry much meet one another and the structure operations */
const CARRYING: [string, GenOptions][] = [
    ['default (all kinds)', {}],
    ['structure and content', { weights: W({ 'cells.set': 30, 'rows.set': 6, 'cols.set': 6, 'merges.add': 10, 'merges.remove': 6, 'rows.insert': 10, 'cols.insert': 10, 'rows.remove': 10, 'cols.remove': 10, 'rows.move': 3, 'cols.move': 3 }) }],
    ['wide structure and content', { wide: true, weights: W({ 'cells.set': 30, 'rows.set': 6, 'cols.set': 6, 'merges.add': 10, 'merges.remove': 6, 'rows.insert': 10, 'cols.insert': 10, 'rows.remove': 10, 'cols.remove': 10, 'book.set': 1 }) }],
];

/**
 * The charges of 05 REQ-P25 / REQ-P34 written out once more, apart from the code: the grid of 03 T-4, SEQ_WORK for
 * the call, `pairWork` of every pair before it is transformed, one unit for every operation passed through.
 */
function referenceWork(A: readonly Op[], B: readonly Op[]): number {
    let w = SEQ_WORK;
    class Stop extends Error {}
    const pair = (a: Op, b: Op): [Op[], Op[]] => {
        w += pairWork(a, b);
        const r = transform(a, b);
        if (r.conflict) throw new Stop();
        return [r.a1, r.b1];
    };
    const oneVsSeq = (a: Op, bs: readonly Op[]): [Op[], Op[]] => {
        let as: Op[] = [a];
        const out: Op[] = [];
        for (const [k, b] of bs.entries()) {
            if (!as.length) {
                w += bs.length - k;
                out.push(...bs.slice(k));
                break;
            }
            const [an, bn] = as.length === 1 ? pair(as[0]!, b) : seqVsOne(as, b);
            as = an;
            out.push(...bn);
        }
        return [as, out];
    };
    const seqVsOne = (as: readonly Op[], b: Op): [Op[], Op[]] => {
        let bs: Op[] = [b];
        const out: Op[] = [];
        for (const [k, a] of as.entries()) {
            if (!bs.length) {
                w += as.length - k;
                out.push(...as.slice(k));
                break;
            }
            const [an, bn] = bs.length === 1 ? pair(a, bs[0]!) : oneVsSeq(a, bs);
            out.push(...an);
            bs = bn;
        }
        return [out, bs];
    };
    try {
        let Bcur: Op[] = [...B];
        for (const [i, a] of A.entries()) {
            if (!Bcur.length) {
                w += A.length - i;
                break;
            }
            Bcur = oneVsSeq(a, Bcur)[1];
        }
    } catch (e) {
        if (!(e instanceof Stop)) throw e;
    }
    return w;
}

describe('what a pair is charged (REQ-P34, R4P-A1, R5T-A1, R5T-A2)', () => {
    it('REQ-P34: pairWork per pair kind is PAIR_WORK and what the pair\'s rule walks of its two operations (the table of 05 §14)', () => {
        const op = (x: object): Op => JSON.parse(JSON.stringify(x)) as Op;
        expect({ SEQ_WORK, PAIR_WORK, ENTRY_WORK, CELL_WORK, STYLE_WORK, RECT_WORK, RECT_PAIR_WORK }).toEqual({ SEQ_WORK: 500, PAIR_WORK: 16, ENTRY_WORK: 10, CELL_WORK: 8, STYLE_WORK: 2, RECT_WORK: 3, RECT_PAIR_WORK: 10 });
        const cell = { c: { v: 1, t: 2 } };
        const full = { c: { v: 1 }, s: { bl: 1, it: 1, fs: 12, ff: 'Arial' } };
        const one = op({ t: 'cells.set', sheet: 's1', cells: { 3: { 1000: cell } } });
        const block = op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: cell, 5: cell, 9: cell }, 7: { 1: cell } } });
        const styled = op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: full, 5: full }, 3: { 1000: full } } });
        const rowsSet = op({ t: 'rows.set', sheet: 's1', rows: { 1: { hd: 1 }, 64: { hd: 1 }, 128: { h: 3 } } });
        const colsSet = op({ t: 'cols.set', sheet: 's1', cols: { 1: { hd: 1 }, 64: { hd: 1 } } });
        const add = op({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }, { r0: 5, r1: 5, c0: 0, c1: 3 }] });
        const remove = op({ t: 'merges.remove', sheet: 's1', rects: [{ r0: 9, r1: 9, c0: 0, c1: 1 }] });
        const rowsIns = op({ t: 'rows.insert', sheet: 's1', at: 0, n: 1000 });
        const colsMove = op({ t: 'cols.move', sheet: 's1', from: 3, n: 2, to: 0 });
        // structure and content, either order: on the row axis 10 a row (or key), on the column axis 10 a row and
        // 8 a cell of a cells.set; 3 a rectangle on both
        expect([pairWork(rowsIns, block), pairWork(block, rowsIns)]).toEqual([16 + 2 * 10, 16 + 2 * 10]);
        expect([pairWork(colsMove, block), pairWork(block, colsMove)]).toEqual([16 + 2 * 10 + 4 * 8, 16 + 2 * 10 + 4 * 8]);
        expect([pairWork(rowsIns, rowsSet), pairWork(colsSet, colsMove), pairWork(rowsSet, colsMove), pairWork(rowsIns, colsSet)]).toEqual([16 + 30, 16 + 20, 16, 16]);
        expect([pairWork(add, rowsIns), pairWork(colsMove, remove)]).toEqual([16 + 2 * 3, 16 + 3]);
        // T-C1: every row of the first side, every cell of its rows the second writes too, every style entry of its
        // cells the second writes too; the second side is only looked up
        expect(pairWork(styled, block)).toBe(16 + 2 * 10 + 2 * 8 + 2 * 4 * 2);
        expect(pairWork(block, styled)).toBe(16 + 2 * 10 + 3 * 8);
        expect(pairWork(styled, one)).toBe(16 + 2 * 10 + 1 * 8 + 4 * 2);
        expect(pairWork(one, styled)).toBe(16 + 10 + 8);
        // T-C2: every key of the first side, once more for one both set; two merges.* of one kind: 10 a rectangle
        expect(pairWork(rowsSet, op({ t: 'rows.set', sheet: 's1', rows: { 64: { hd: 0 } } }))).toBe(16 + 3 * 10 + 10);
        expect(pairWork(add, add)).toBe(16 + 10 * 4);
        expect(pairWork(remove, op({ ...remove, rects: [{ r0: 0, r1: 0, c0: 0, c1: 1 }, { r0: 1, r1: 1, c0: 0, c1: 1 }] }))).toBe(16 + 10 * 3);
        // nothing walked: other kinds, other sheets
        expect([pairWork(add, remove), pairWork(rowsSet, block), pairWork(colsMove, rowsIns), pairWork(op({ ...block, sheet: 's2' }), colsMove)]).toEqual([16, 16, 16, 16]);
    });

    it('REQ-P37 / R6T-A1: two operations that both name a sheet are charged NAME_WORK a code unit of the two names, which T-P3 lowercases', () => {
        const op = (x: object): Op => JSON.parse(JSON.stringify(x)) as Op;
        const rename = (sheet: string, name: string): Op => op({ t: 'sheet.set', sheet, props: { name } });
        const insert = (sheet: string, name: string): Op => op({ t: 'sheet.insert', sheet, index: 0, raw: { id: sheet, name } });
        const long = '\u0130'.repeat(250);
        expect(NAME_WORK).toBe(1);
        expect([pairWork(rename('s1', long), rename('s2', 'ab')), pairWork(rename('s1', 'ab'), rename('s1', long))]).toEqual([16 + 252, 16 + 252]);
        expect([pairWork(insert('s7', long), rename('s2', 'abc')), pairWork(rename('s2', 'abc'), insert('s7', long)), pairWork(insert('s7', long), insert('s8', long))]).toEqual([16 + 253, 16 + 253, 16 + 500]);
        // one name only, or none: nothing to compare
        const hidden = op({ t: 'sheet.set', sheet: 's1', props: { hd: 1 } });
        expect([pairWork(rename('s1', long), hidden), pairWork(hidden, insert('s7', long)), pairWork(rename('s1', long), op({ t: 'sheet.remove', sheet: 's2', index: 1 }))]).toEqual([16, 16, 16]);
    });

    it('R4P-A1 / R5T-A2 / REQ-P25 / REQ-P34: a metered transform is charged SEQ_WORK, then pairWork of every pair for its operations as they are when they meet (also one a pair produced), and one unit for every operation passed through; a conflict ends it after its pair', () => {
        const rng = seeded(20261207 + 34);
        for (const [name, gen] of CARRYING) {
            let checked = 0;
            for (let i = 0; i < RUNS * 4; i++) {
                const S = genBook(rng, gen);
                const A = genSeq(rng, S, rng.int(1, 12), gen);
                const B = genSeq(rng, S, rng.int(1, 12), gen);
                const r = transformSeq(A, B, 1e15);
                expect(r.work, `${name}\nA=${JSON.stringify(A)}\nB=${JSON.stringify(B)}`).toBe(referenceWork(A, B));
                checked++;
            }
            expect(checked, name).toBeGreaterThan(RUNS);
        }
    });

    it('REQ-P34: what a pair is charged is known before its rule runs: with a budget one unit short of it the pair function is never called', () => {
        const rng = seeded(20261207 + 35);
        let calls = 0;
        const counted: PairTransform = (a, b) => {
            calls++;
            return transform(a, b);
        };
        const seq = createTransformSeq(counted);
        let checked = 0;
        for (const [, gen] of CARRYING) {
            for (let i = 0; i < RUNS * 4; i++) {
                const S = genBook(rng, gen);
                const a = genOp(rng, S, gen);
                const b = genOp(rng, S, gen);
                if (!a || !b) continue;
                const what = `a=${JSON.stringify(a)}\nb=${JSON.stringify(b)}`;
                calls = 0;
                expect(seq([a], [b], SEQ_WORK + pairWork(a, b) - 1), what).toMatchObject({ exceeded: true });
                expect(calls, what).toBe(0);
                const r = seq([a], [b], SEQ_WORK + pairWork(a, b));
                expect(r.exceeded, what).toBeUndefined();
                expect([calls, r.work], what).toEqual([1, SEQ_WORK + pairWork(a, b)]);
                checked++;
            }
        }
        expect(checked).toBeGreaterThan(RUNS);
    });
});

describe('what a unit of the meter costs (REQ-P25, R4T-A1)', () => {
    const cpuMs = (): number => {
        const u = process.threadCpuUsage();
        return (u.user + u.system) / 1000;
    };
    /** CPU time of this thread per unit metered, in ns: the best of three runs after one to warm up */
    const nsPerUnit = (A: Op[], B: Op[]): { ns: number; work: number } => {
        let ms = Infinity;
        let work = 0;
        for (let i = 0; i < 4; i++) {
            const t0 = cpuMs();
            const r = transformSeq(A, B, 1e15);
            const t = cpuMs() - t0;
            if (r.conflict || r.exceeded) throw new Error('the shape conflicts');
            work = r.work;
            if (i > 0) ms = Math.min(ms, t);
        }
        return { ns: (ms * 1e6) / work, work };
    };
    // operations are read from JSON text, as the server receives them
    const ops = (x: unknown): Op[] => JSON.parse(JSON.stringify(x)) as Op[];
    const text = (t: string): Op => JSON.parse(t) as Op;
    const CELL = '{"c":{"v":1,"t":2}}';
    /** a cells.set of `rows` rows from `r0` on, every `rowStep`-th, each with `k` cells from column `c0` on, every `step`-th */
    const block = (rows: number, k: number, c0: number, step = 1, rowStep = 1, r0 = 0): Op => {
        const parts: string[] = [];
        for (let i = 0; i < rows; i++) parts.push(`"${r0 + i * rowStep}":{${Array.from({ length: k }, (_, j) => `"${c0 + j * step}":${CELL}`).join(',')}}`);
        return text(`{"t":"cells.set","sheet":"s1","cells":{${parts.join(',')}}}`);
    };
    const SIDE = { s: 1, cl: { rgb: '#000' } };
    /** a style with every entry: 27 once flat (R5T-A1) */
    const FULL = flattenStyle({
        ff: 'Arial', eastAsiaFontFamily: 'SimSun', fs: 12, it: 1, bl: 1, ul: { s: 1 }, bbl: { s: 1 }, st: { s: 1 }, ol: { s: 1 }, bg: { rgb: '#f00' },
        bd: { t: SIDE, r: SIDE, b: SIDE, l: SIDE, tl_br: SIDE, tl_bc: SIDE, tl_mr: SIDE, bl_tr: SIDE, ml_tr: SIDE, bc_tr: SIDE },
        cl: { rgb: '#00f' }, va: 1, n: { pattern: '0.00' }, stf: 1, tr: { a: 45 }, td: 1, ht: 2, vt: 2, tb: 3, pd: { t: 1, r: 1, b: 1, l: 1 },
    })!;
    const FULL_KEYS = Object.keys(FULL);
    const FULL_TEXT = JSON.stringify({ c: { v: 1, t: 2 }, s: FULL });
    const ONE_ENTRY = JSON.stringify({ s: { [FULL_KEYS[0]!]: FULL[FULL_KEYS[0]!] } });
    /** a cells.set of `rows` rows of `k` cells from (0, 0), every cell the text `cell` */
    const styled = (rows: number, k: number, cell: string): Op =>
        text(`{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: rows }, (_, i) => `"${i}":{${Array.from({ length: k }, (_, j) => `"${j}":${cell}`).join(',')}}`).join(',')}}}`);
    const props = (axis: 'rows' | 'cols', keys: number[]): Op => text(`{"t":"${axis}.set","sheet":"s1","${axis}":{${keys.map((i) => `"${i}":{"hd":1}`).join(',')}}}`);
    const insRem = (axis: 'rows' | 'cols', K: number): Op[] => ops(Array.from({ length: K }, (_, i) => ({ t: `${axis}.${i % 2 ? 'remove' : 'insert'}`, sheet: 's1', at: 0, n: 1 })));
    const at = (t: string, K: number, x: object): Op[] => ops(Array.from({ length: K }, () => ({ t, sheet: 's1', ...x })));
    // the yardstick of 05 §14 (REQ-P35): interleaved merges.add against merges.add, 4 x 4 operations of 5 000
    // rectangles each, 801 600 units, as round 6 transformed them (frozen in ./yardstick.ts since R6T-A5)
    /** REQ-P35 (M1): no shape costs more than K times the yardstick a unit charged */
    const K = 1.5;

    it('R4T-A1 / R5T-A1 / REQ-P35 / REQ-M40: no shape of operations keyed by row or column, moved or cut by a transform, costs more than K = 1.5 times the yardstick per unit charged, measured at the same time', async () => {
        const shapes: [string, Op[], Op[]][] = [
            // the reviewer's S1: one cell a row at column 1 000, moved by column inserts and removals
            ['S1: 1 000 rows x one cell at column 1 000, against 200 column inserts/removes at 0', insRem('cols', 200), [block(1000, 1, 1000)]],
            ['10 cells a row from column 1 000, against 60 column removes past them', at('cols.remove', 60, { at: 1011, n: 1 }), [block(200, 10, 1000)]],
            ['100 cells a row from column 5 000 (a dictionary in V8), against 12 column inserts past them', at('cols.insert', 12, { at: 5101, n: 1 }), [block(200, 100, 5000)]],
            ['1 000 cells every 16th column from 10 000, 10 rows, against 10 column inserts/removes at 0', insRem('cols', 10), [block(10, 1000, 10000, 16)]],
            // the reviewer's S2: T-C1 takes from each cells.set what the other one overwrites
            ['S2 (T-C1): 20 x 1 000 rows x column 1 001, against the same rows x column 1 000', Array.from({ length: 20 }, () => block(1000, 1, 1001)), [block(1000, 1, 1000)]],
            ['T-C1, rows 64 apart: 20 x 1 000 rows, against 1 000 other rows', Array.from({ length: 20 }, () => block(1000, 1, 1, 1, 64)), [block(1000, 1, 1, 1, 64, 1)]],
            // rows.set / cols.set and the rows of a cells.set, keys 64 apart, moved by inserts on their axis
            ['rows.set of 1 000 rows 64 apart, against 100 row inserts/removes at 0', insRem('rows', 100), [props('rows', Array.from({ length: 1000 }, (_, i) => 64 * i))]],
            ['cols.set of 1 000 columns 64 apart, against 100 column inserts/removes at 0', insRem('cols', 100), [props('cols', Array.from({ length: 1000 }, (_, i) => 64 * i))]],
            ['cells.set of 1 000 rows 64 apart, against 100 row inserts/removes at 0', insRem('rows', 100), [block(1000, 1, 1, 1, 64)]],
            // R5T-A1: T-C1 takes what the second side writes out of the style of every cell of the first, entry by entry
            ['R5T-A1 (T-C1): 20 x 100 x 100 cells of 27 style entries, against one style entry of the same cells', Array.from({ length: 20 }, () => styled(100, 100, FULL_TEXT)), [styled(100, 100, ONE_ENTRY)]],
            ['R5T-A1 (T-C1): 20 x 1 000 rows x 1 cell of 27 style entries, against one style entry of the same cells', Array.from({ length: 20 }, () => styled(1000, 1, FULL_TEXT)), [styled(1000, 1, ONE_ENTRY)]],
        ];
        const before = yardstick();
        const measured: { name: string; ns: number; work: number }[] = [];
        for (const [name, A, B] of shapes) {
            // a shape at a time: vitest's RPC times out after 60 s of a synchronous stretch (r5 OT record §5)
            await new Promise((resolve) => setTimeout(resolve, 0));
            measured.push({ name, ...nsPerUnit(A, B) });
        }
        // the faster of the two: every time here is the best of its runs, and the load of the machine only adds time
        const yard = Math.min(before, yardstick());
        // before (R4T-A1): S1 took 4 847 ns a unit against 54.5 for the calibration; before (R5T-A1): 20 x 100 x 100
        // cells of 27 style entries 4.0 times the yardstick
        const all = measured.map((m) => `${m.name}: ${m.ns.toFixed(1)} ns a unit of ${m.work} (${(m.ns / yard).toFixed(2)} yardsticks)`).join('\n');
        expect(measured.filter((m) => m.ns > K * yard).map((m) => m.name), `yardstick ${yard.toFixed(1)} ns\n${all}`).toEqual([]);
    });
});

describe('the metered grid (REQ-P25, R4T-A6)', () => {
    // the profiles of the long-sequence probe of the r4 OT review (r4ta-tp1-long): [name, shortest, longest, options]
    const PROFILES: [string, number, number, GenOptions][] = [
        ['default, few conflict-prone kinds', 8, 24, { weights: { 'rows.move': 0, 'cols.move': 0, 'sheet.move': 0, opaque: 1, exclusive: 0 } }],
        ['wide, few conflict-prone kinds', 8, 24, { wide: true, weights: { 'rows.move': 0, 'cols.move': 0, 'sheet.move': 0, opaque: 1, exclusive: 0 } }],
        ['default (all kinds)', 1, 10, {}],
        ['structure and content, no moves', 10, 40, { weights: W({ 'cells.set': 30, 'rows.set': 6, 'cols.set': 6, 'merges.add': 10, 'merges.remove': 6, 'rows.insert': 10, 'cols.insert': 10, 'rows.remove': 10, 'cols.remove': 10, 'sheet.set': 2 }) }],
        ['wide structure and content', 10, 40, { wide: true, weights: W({ 'cells.set': 30, 'rows.set': 6, 'cols.set': 6, 'merges.add': 10, 'merges.remove': 6, 'rows.insert': 10, 'cols.insert': 10, 'rows.remove': 10, 'cols.remove': 10, 'book.set': 1 }) }],
        ['sheet list and names', 5, 16, { wide: true, maxSheets: 7, weights: W({ 'sheet.insert': 8, 'sheet.remove': 3, 'sheet.set': 12, 'book.set': 2, 'cells.set': 6, 'rows.insert': 2, 'merges.add': 2 }) }],
        ['moves against content', 8, 24, { weights: W({ 'cells.set': 30, 'rows.set': 8, 'cols.set': 8, 'merges.add': 12, 'merges.remove': 8, 'rows.move': 3, 'cols.move': 3, 'sheet.move': 1, opaque: 1 }) }],
    ];
    const runs = Math.max(50, Math.ceil(Number(process.env.FUZZ_RUNS ?? 40000) / 100));

    for (const [name, lo, hi, gen] of PROFILES) {
        it(`REQ-P25 / R4T-A6: given a budget it does not exceed, the sequence transform gives what it gives without one, conflicts included (${name})`, () => {
            const rng = seeded(20261207 + 26 + lo * 7 + hi);
            let done = 0;
            let conflicts = 0;
            for (let i = 0; i < runs; i++) {
                const S = genBook(rng, gen);
                const A = genSeq(rng, S, rng.int(lo, hi), gen);
                const B = genSeq(rng, S, rng.int(lo, hi), gen);
                if (!A.length || !B.length) continue;
                const plain = transformSeq(A, B);
                const metered = transformSeq(A, B, 1e15);
                const what = `A=${JSON.stringify(A)}\nB=${JSON.stringify(B)}`;
                expect(metered.exceeded, what).toBeUndefined();
                expect(metered.work, what).toBeGreaterThan(0);
                const { work: _, ...rest } = metered;
                expect(rest, what).toEqual(plain);
                if (plain.conflict) conflicts++;
                else done++;
            }
            expect(done).toBeGreaterThan(runs / 10);
            expect(done + conflicts).toBeGreaterThan(runs / 2);
        });
    }
});

describe('what a conflict costs (REQ-P35 point 1; R7 reviewers, QA2 and QB5)', () => {
    it('QA2 / QB5 / REQ-P35: a conflict captures no stack: 2 000 frames deep, with Error.stackTraceLimit = Infinity, a transform that ends in a conflict costs about what one without a conflict costs', () => {
        // a conflict used to be thrown as an Error, twice: V8 captures the stack of an Error when it is made, which in
        // the meter's own test process cost 20 to 60 us a conflict (more than the SEQ_WORK that pays for it). Here a
        // deep stack and no limit make that capture cost far more than the transform, whatever the machine's load.
        const muts = [{ id: 'm', params: { a: 1 } }];
        const conflicting: [Op[], Op[]] = [[{ t: 'rows.remove', sheet: 's1', at: 0, n: 1 }], [{ t: 'opaque', family: 'f', sheet: 's1', muts } as Op]];
        const plain: [Op[], Op[]] = [[{ t: 'rows.remove', sheet: 's1', at: 0, n: 1 }], [{ t: 'rows.insert', sheet: 's1', at: 10, n: 1 }]];
        expect(transformSeq(...conflicting, 1e9).conflict?.rule).toBe('T-O2');
        expect(transformSeq(...plain, 1e9).conflict).toBeUndefined();
        const best = ([A, B]: [Op[], Op[]]): number => {
            let ns = Infinity;
            for (let k = 0; k < 7; k++) {
                const t0 = cpuNs();
                for (let i = 0; i < 200; i++) transformSeq(A, B, 1e9);
                ns = Math.min(ns, (cpuNs() - t0) / 200);
            }
            return ns;
        };
        let conflict = 0;
        let without = 0;
        const below = (depth: number): number => {
            if (depth > 0) return below(depth - 1) + 1;
            best(conflicting);
            best(plain);
            conflict = best(conflicting);
            without = best(plain);
            return 0;
        };
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = Number.POSITIVE_INFINITY;
        try {
            expect(below(2000)).toBe(2000);
        } finally {
            Error.stackTraceLimit = limit;
        }
        expect(conflict, `${(conflict / 1e3).toFixed(2)} us a transform that ends in a conflict, ${(without / 1e3).toFixed(2)} us one that does not`).toBeLessThan(Math.max(10 * without, 10_000));
    });

    it('R8T-B5 / REQ-P35: going over the budget captures no stack either: 2 000 frames deep, with Error.stackTraceLimit = Infinity, a transform that stops over its budget costs about what one within it costs', () => {
        // the meter stops a transform by throwing `OverBudget` from its innermost loop; made an Error, it captured the
        // stack (121 us against 0.28 us a transform in R8 reviewer B's probe), which nothing charges: SEQ_WORK pays
        // for a conflict, and a submit over its budget is refused with TOO_OLD (05 REQ-P34) after paying for it
        const A: Op[] = [{ t: 'rows.remove', sheet: 's1', at: 0, n: 1 }];
        const B: Op[] = [{ t: 'rows.insert', sheet: 's1', at: 10, n: 1 }];
        expect(transformSeq(A, B, 1)).toMatchObject({ exceeded: true });
        expect(transformSeq(A, B, 1e9).conflict).toBeUndefined();
        expect('exceeded' in transformSeq(A, B, 1e9)).toBe(false);
        const best = (budget: number): number => {
            let ns = Infinity;
            for (let k = 0; k < 7; k++) {
                const t0 = cpuNs();
                for (let i = 0; i < 200; i++) transformSeq(A, B, budget);
                ns = Math.min(ns, (cpuNs() - t0) / 200);
            }
            return ns;
        };
        let over = 0;
        let within = 0;
        const below = (depth: number): number => {
            if (depth > 0) return below(depth - 1) + 1;
            best(1);
            best(1e9);
            over = best(1);
            within = best(1e9);
            return 0;
        };
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = Number.POSITIVE_INFINITY;
        try {
            expect(below(2000)).toBe(2000);
        } finally {
            Error.stackTraceLimit = limit;
        }
        expect(over, `${(over / 1e3).toFixed(2)} us a transform that stops over its budget, ${(within / 1e3).toFixed(2)} us one within it`).toBeLessThan(Math.max(10 * within, 10_000));
    });
});
