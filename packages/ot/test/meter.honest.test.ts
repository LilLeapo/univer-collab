/**
 * M2 of the transform work meter (05 REQ-P35): for the shapes honest clients produce, the meter charges at most `F`
 * times what the work costs, in units of the yardstick measured in the same process (R5T-A2, R6 meter brief): a
 * paste or fill of up to MAX_OPS_PER_CHANGESET operations and MAX_CELLS_PER_CHANGESET cells against a few hundred
 * concurrent small edits, either way round; many small edits against one large structure operation; the shapes of
 * R6T-A6 (row heights or column widths of a whole sheet, a fill down one column, two pastes over one range, a style
 * over a range); the workloads of the simulation. CPU time is this thread's (`process.threadCpuUsage()`), the best of 3 runs after one to warm
 * up; the yardstick is that of ./yardstick.ts (801 600 units by definition, frozen since R6T-A5).
 */
import type { Op } from '../src/index';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SEQ_WORK, transformSeq, validateOp } from '../src/index';
import { genBook, genSeq, type GenOptions } from '../../testkit/src/gen';
import { seeded } from '../../testkit/src/rng';
import { cpuNs, yardstick } from './yardstick';

/**
 * M2: units charged, apart from the SEQ_WORK of the call, at most this many times the CPU time, in yardsticks. The
 * weights of an entry and of a cell are those of keys far apart (V8 dictionaries, M1); dense ones cost a tenth to a
 * thirtieth of that (LIM-63). Measured on the review machine at a low load: at most about 35 (100 to 10 000 column
 * widths or row heights against the same keys 27 to 35, R7T-A3; column widths of 16 384 columns against widths of the
 * same columns about 27; two pastes over one range 8 to 19, row heights of the same 100 000 rows about 18: R6T-A6).
 * Under load the first measurement of the same-key shapes rises past F (R8T-A1: reviewer A 38 to 42 at a load of 90 to
 * 117; the R8 fix up to 47.5 at 28 to 111, in 3 of 5 runs); measured again as AGAIN says, at most 35.2 (05 REQ-P35
 * point 2). F was 15 until round 6, from a measured "about 11" that left these shapes out; the rest is room for the
 * load of the machine. The
 * call's SEQ_WORK (500 units, kept for a conflict) is left out: with it the smallest transforms are charged 52 to 239
 * times what they cost (R7T-A3), and it is never summed into a budget (one call a submit, one a remote entry)
 */
const F = 40;
/** the budget of 05 §14 (LIMITS.MAX_TRANSFORM_WORK; the protocol package is not a dependency of this one) */
const BUDGET = 40_000_000;

const parse = (t: string): Op => JSON.parse(t) as Op;

/** yield to the event loop between long synchronous stretches (r5 OT record §5: vitest's RPC times out after 60 s) */
const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));

setFlagsFromString('--expose-gc');
/** a full collection, run only before what is timed when a shape is measured again */
const gc = runInNewContext('gc') as () => void;

/**
 * R8T-A1: a shape measured above AGAIN_FROM x F is measured again at once, up to AGAIN more times, each time after a
 * full collection and between two yardsticks measured just before and just after it, each after a full collection
 * too; the ratio is taken against the faster of those two, the yardstick of the same moment, and the shape keeps the
 * measurement with the lowest ratio (as meter.kinds.test.ts does for K). The shapes charged the most here are tight
 * loops over small objects that hardly allocate, the yardstick mostly allocates and walks its rectangles: when the
 * machine is loaded, and when the collector's helper threads fall behind and the yardstick pays for marking what
 * the shapes before it left, the yardstick slows more than the shape and the ratio rises (R8 reviewer A: 38 to 42 at
 * a load of 90 to 117, against 27 to 35 at 73 to 95 in the same session, with the method of the first measurement).
 */
const AGAIN = 6;
const AGAIN_FROM = 0.8;

interface Row { name: string; units: number; ns: number; ratio: number; again: number; was?: number }

/** measures `row` again while its ratio (`ratioOf` the CPU time and the yardstick) is above AGAIN_FROM x F */
async function again(row: Row, A: Op[], B: Op[], ratioOf: (ns: number, y: number) => number, cap?: number): Promise<void> {
    if (row.ratio > AGAIN_FROM * F) row.was = row.ratio;
    while (row.ratio > AGAIN_FROM * F && row.again < AGAIN) {
        await yieldLoop();
        gc();
        const before = yardstick();
        gc();
        const m = await measure(A, B, cap);
        gc();
        const after = yardstick();
        row.again++;
        const ratio = ratioOf(m.ns, Math.min(before, after));
        if (ratio < row.ratio) Object.assign(row, { ns: m.ns, ratio });
    }
}

/** units charged and CPU time of one transform of A (first) against B: the best of 3 after one to warm up */
async function measure(A: Op[], B: Op[], cap = 2000): Promise<{ units: number; ns: number }> {
    let t0 = cpuNs();
    const r = transformSeq(A, B, Number.MAX_SAFE_INTEGER);
    if (r.exceeded || r.conflict) throw new Error('an honest shape conflicts');
    const first = Math.max(1, cpuNs() - t0);
    // runs of about 20 ms, near the yardstick's 40 ms: a run much shorter than the yardstick's finds a quiet moment
    // of a loaded machine more often, and the shape looks cheaper than it is against a slowed yardstick
    const reps = Math.max(1, Math.min(cap, Math.ceil(2e7 / first)));
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
        await yieldLoop();
        t0 = cpuNs();
        for (let i = 0; i < reps; i++) transformSeq(A, B, Number.MAX_SAFE_INTEGER);
        best = Math.min(best, (cpuNs() - t0) / reps);
    }
    return { units: r.work, ns: best };
}

// ---- what honest clients send, as JSON text -------------------------------------------------------------------------

/** a cells.set of `rows` x `cols` numbers from (r0, 0), as a paste or a fill sends it */
const paste = (rows: number, cols: number, r0 = 0): Op =>
    parse(`{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: rows }, (_, r) => `"${r0 + r}":{${Array.from({ length: cols }, (_, c) => `"${c}":{"c":{"v":${(r0 + r) * cols + c},"t":2}}`).join(',')}}`).join(',')}}}`);
/** a fill sent as `n` operations, one row of `cols` cells each */
const fill = (n: number, cols: number): Op[] => Array.from({ length: n }, (_, r) => paste(1, cols, r));
/** a paste of 72 000 cells sent as 2 000 operations of 6 x 6 cells */
const blocks = (): Op[] =>
    Array.from({ length: 2000 }, (_, i) => {
        const r0 = 6 * Math.floor(i / 16);
        const c0 = 6 * (i % 16);
        return parse(`{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: 6 }, (_, r) => `"${r0 + r}":{${Array.from({ length: 6 }, (_, c) => `"${c0 + c}":{"c":{"v":${r},"t":2}}`).join(',')}}`).join(',')}}}`);
    });
/** `n` one-cell edits, one a row from `r0` on, in column `c` */
const edits = (n: number, c: number, r0 = 0): Op[] => Array.from({ length: n }, (_, i) => parse(`{"t":"cells.set","sheet":"s1","cells":{"${r0 + i}":{"${c}":{"c":{"v":"e${i}","t":1}}}}}`));
/** a rows.set (cols.set) of `n` keys from `from` on, each with `prop` */
const axis = (kind: 'rows' | 'cols', n: number, from = 0, prop = kind === 'rows' ? '"h":30' : '"w":120'): Op =>
    parse(`{"t":"${kind}.set","sheet":"s1","${kind}":{${Array.from({ length: n }, (_, i) => `"${from + i}":{${prop}}`).join(',')}}}`);
/** `n` single resizes `step` apart */
const singles = (kind: 'rows' | 'cols', n: number, step: number): Op[] => Array.from({ length: n }, (_, i) => axis(kind, 1, i * step, kind === 'rows' ? '"h":40' : '"w":60'));
/** a cells.set of `rows` x `cols` cells from (r0, c0), each given by `cell` */
const block = (rows: number, cols: number, r0: number, c0: number, cell: (r: number, c: number) => string): Op =>
    parse(`{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: rows }, (_, r) => `"${r0 + r}":{${Array.from({ length: cols }, (_, c) => `"${c0 + c}":${cell(r0 + r, c0 + c)}`).join(',')}}`).join(',')}}}`);
/** `n` one-entry style edits of single cells inside the first rows */
const styling = (n: number): Op[] => Array.from({ length: n }, (_, i) => parse(`{"t":"cells.set","sheet":"s1","cells":{"${i}":{"${i % 100}":{"s":{"bl":1}}}}}`));
const struct = (x: object): Op => parse(JSON.stringify({ sheet: 's1', ...x }));

interface Honest { name: string; A: Op[]; B: Op[] }

/** both ways round: on the server the first side is what was committed, in a session the remote entry */
const both = (name: string, X: () => Op[], Y: () => Op[]): (() => Honest)[] => [() => ({ name: `${name}, the large one first`, A: X(), B: Y() }), () => ({ name: `${name}, the large one second`, A: Y(), B: X() })];

const HONEST: (() => Honest)[] = [
    // R5T-A2, both ways round: the review's paste and 300 one-cell edits in its rows
    ...both('R5T-A2: a paste of 720 x 100 cells against 300 one-cell edits in its rows', () => [paste(720, 100)], () => edits(300, 150)),
    ...both('a paste of 720 x 100 cells against 300 one-cell edits in other rows', () => [paste(720, 100)], () => edits(300, 150, 800)),
    ...both('a paste of 720 x 100 cells against 100 one-entry style edits inside it', () => [paste(720, 100)], () => styling(100)),
    // MAX_OPS_PER_CHANGESET operations, MAX_CELLS_PER_CHANGESET cells
    ...both('a fill of 2 000 operations of one row of 100 cells (200 000 cells) against 300 one-cell edits in its rows', () => fill(2000, 100), () => edits(300, 50)),
    ...both('a paste of 72 000 cells as 2 000 operations of 6 x 6 against 300 one-cell edits in it', blocks, () => edits(300, 50)),
    // many small edits against one large structure operation
    ...both('2 000 one-cell edits against the removal of 500 rows among them', () => [struct({ t: 'rows.remove', at: 100, n: 500 })], () => edits(2000, 3)),
    ...both('2 000 one-cell edits against a column insert left of them', () => [struct({ t: 'cols.insert', at: 0, n: 5 })], () => edits(2000, 3)),
    ...both('300 one-cell edits against a move of 1 000 rows', () => [struct({ t: 'rows.move', from: 0, n: 1000, to: 1500 })], () => edits(300, 3)),
    ...both('300 one-cell edits against a move of 20 columns', () => [struct({ t: 'cols.move', from: 0, n: 20, to: 40 })], () => edits(300, 3)),
    // a paste against one structure operation: the column axis rebuilds every row with its cells (LIM-63)
    ...both('a paste of 720 x 100 cells against a row insert', () => [paste(720, 100)], () => [struct({ t: 'rows.insert', at: 0, n: 1 })]),
    ...both('a paste of 720 x 100 cells against a column insert', () => [paste(720, 100)], () => [struct({ t: 'cols.insert', at: 0, n: 1 })]),
    // R6T-A6: reviewer A's shapes, as its m2-honest.test.ts makes them. The first, the large one first, is charged
    // about 3e8 units and turned down by the budget: its cost is real, about 3 s (LIM-70)
    ...both('R6T-A6: row heights of 100 000 rows (select all, resize) against 300 single row resizes among them', () => [axis('rows', 100_000)], () => singles('rows', 300, 7)),
    ...both('R6T-A6: column widths of 16 384 columns (select all, resize) against 300 single column resizes among them', () => [axis('cols', 16_384)], () => singles('cols', 300, 7)),
    ...both('R6T-A6: row heights of 100 000 rows against a row insert', () => [axis('rows', 100_000)], () => [struct({ t: 'rows.insert', at: 0, n: 1 })]),
    ...both('R6T-A6: column widths of 16 384 columns against a column insert', () => [axis('cols', 16_384)], () => [struct({ t: 'cols.insert', at: 0, n: 1 })]),
    ...both('R6T-A6: a fill down one column, 72 000 rows, against 300 one-cell edits in another column', () => [paste(72_000, 1)], () => edits(300, 5)),
    ...both('R6T-A6: a fill down one column, 72 000 rows, against a row insert', () => [paste(72_000, 1)], () => [struct({ t: 'rows.insert', at: 0, n: 1 })]),
    ...both('R6T-A6: a paste of 720 x 100 against another paste of 720 x 100 over the same range', () => [paste(720, 100)], () => [block(720, 100, 0, 0, (r, c) => `{"c":{"v":"x${r}.${c}","t":1}}`)]),
    ...both('R6T-A6: bold over 720 x 100 cells (a style of one entry) against 300 one-cell edits in its rows', () => [block(720, 100, 0, 0, () => '{"s":{"bl":1}}')], () => edits(300, 50)),
    ...both('R6T-A6: a paste of 720 x 100 against another paste of 720 x 100 beside it, in the same rows', () => [paste(720, 100)], () => [block(720, 100, 0, 100, (r, c) => `{"c":{"v":${r * 100 + c},"t":2}}`)]),
    ...both('R6T-A6: a paste of 720 x 100 against a fill of the column beside it, in the same rows', () => [paste(720, 100)], () => [block(720, 1, 0, 100, (r, c) => `{"c":{"v":${r + c},"t":2}}`)]),
    ...both('R6T-A6: row heights of 100 000 rows against row heights of the same 100 000 rows', () => [axis('rows', 100_000)], () => [axis('rows', 100_000, 0, '"h":44')]),
    ...both('R6T-A6: column widths of 16 384 columns against column widths of the same columns', () => [axis('cols', 16_384)], () => [axis('cols', 16_384, 0, '"w":44')]),
    ...both('R6T-A6: row heights of 100 000 rows against hiding the same rows', () => [axis('rows', 100_000)], () => [axis('rows', 100_000, 0, '"hd":1')]),
];

/** the simulation's workloads: its default operations (07 sim), wide documents, and structure with content */
const SIM: [string, GenOptions][] = [
    ['the simulation\'s default', { weights: { opaque: 0, exclusive: 1 } }],
    ['wide documents', { wide: true, weights: { opaque: 0, exclusive: 1 } }],
    ['structure and content', { weights: { 'cells.set': 30, 'rows.set': 6, 'cols.set': 6, 'merges.add': 10, 'merges.remove': 6, 'rows.insert': 10, 'cols.insert': 10, 'rows.remove': 10, 'cols.remove': 10, 'rows.move': 3, 'cols.move': 3, 'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, opaque: 0, exclusive: 0 } }],
];

describe('the work meter is not absurd for honest work (REQ-P35, M2)', () => {
    it('R5T-A2 / REQ-P35: pastes and fills of a full changeset against hundreds of small edits, small edits against large structure operations, and the simulation\'s workloads are charged at most F = 40 times what they cost; R5T-A2 is admitted with room to spare; R6T-A6: the shapes of the round-6 review too', async () => {
        const rows: Row[] = [];
        for (const make of HONEST) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            const before = yardstick();
            const h = make();
            const m = await measure(h.A, h.B);
            // the faster of the yardsticks before and after: every time here is the best of its runs, and the load
            // of the machine only adds time (as meter.kinds.test.ts)
            const y = Math.min(before, yardstick());
            const row: Row = { name: h.name, units: m.units, ns: m.ns, ratio: (m.units * y) / m.ns, again: 0 };
            await again(row, h.A, h.B, (ns, yy) => (m.units * yy) / ns);
            rows.push(row);
        }
        // the simulation: many small transforms, summed
        const rng = seeded(20261207 + 35);
        for (const [name, gen] of SIM) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            const pairs: [Op[], Op[]][] = [];
            while (pairs.length < 400) {
                const S = genBook(rng, gen);
                const A = genSeq(rng, S, rng.int(1, 20), gen);
                const B = genSeq(rng, S, rng.int(1, 20), gen);
                if (!A.length || !B.length) continue;
                const r = transformSeq(A, B, Number.MAX_SAFE_INTEGER);
                // a conflict ends a transform early and reloads a session (REQ-C35): not a workload to be charged
                if (!r.conflict) pairs.push([A, B]);
            }
            const before = yardstick();
            let units = 0;
            let ns = Infinity;
            for (let k = 0; k < 4; k++) {
                units = 0;
                const t0 = cpuNs();
                for (const [A, B] of pairs) units += transformSeq(A, B, Number.MAX_SAFE_INTEGER).work;
                if (k > 0) ns = Math.min(ns, cpuNs() - t0);
            }
            const y = Math.min(before, yardstick());
            rows.push({ name: `the simulation: ${name}, 400 transforms of 1 to 20 operations a side`, units, ns, ratio: (units * y) / ns, again: 0 });
        }
        const table = rows.map((r) => `${r.ratio.toFixed(2).padStart(6)}${r.again ? ` (was ${r.was!.toFixed(2)}, again ${r.again})` : ''}  ${String(r.units).padStart(10)} units  ${(r.ns / 1000).toFixed(1).padStart(9)} us  ${r.units > BUDGET ? 'REFUSED ' : ''}${r.name}`).join('\n');
        console.log(`M2: units x yardstick / CPU, at most F = ${F}:\n${table}`);
        // so the default budget refuses no honest transform that costs less than 1/F of what it bounds
        expect(rows.filter((r) => r.ratio > F).map((r) => r.name), table).toEqual([]);
        // R5T-A2 both ways round, with room to spare: 16 times as large a paste first, 3 700 times as many
        // pairs second (the paste's size does not enter that charge at all)
        const r5 = rows.filter((r) => r.name.startsWith('R5T-A2'));
        expect(r5.map((r) => r.units)).toEqual([500 + 300 * (16 + 720 * 10 + 100 * 8), 500 + 300 * (16 + 10 + 8)]);
        expect(r5.every((r) => 16 * r.units <= BUDGET)).toBe(true);
    }, 600_000);
});

// ---- R7T-A3: the smallest honest transforms, one by one ------------------------------------------------------------

/** a one-cell edit at (r, c) of sheet s */
const cell = (r: number, c: number, v: number, s = 's1'): Op => parse(`{"t":"cells.set","sheet":"${s}","cells":{"${r}":{"${c}":{"c":{"v":${v},"t":2}}}}}`);

/**
 * reviewer A's m2-small shapes (R7T-A3): the commonest transforms of a live session, and the same-key shapes of T-C1 /
 * T-C2 at middle sizes, each way round
 */
const SMALL: [string, () => Op[], () => Op[]][] = [
    ['a one-cell edit against a one-cell edit elsewhere', () => [cell(3, 4, 1)], () => [cell(7, 2, 2)]],
    ['a one-cell edit against a one-cell edit of the same cell', () => [cell(3, 4, 1)], () => [cell(3, 4, 2)]],
    ['a one-cell edit against a row insert above it', () => [cell(3, 4, 1)], () => [struct({ t: 'rows.insert', at: 1, n: 1 })]],
    ['a one-cell edit against a one-cell edit on another sheet', () => [cell(3, 4, 1)], () => [cell(3, 4, 1, 's2')]],
    ['3 one-cell edits against 3 one-cell edits elsewhere', () => [cell(1, 1, 1), cell(2, 2, 2), cell(3, 3, 3)], () => [cell(4, 1, 1), cell(5, 2, 2), cell(6, 3, 3)]],
    ['a column width against the same column width', () => [axis('cols', 1, 0, '"w":80')], () => [axis('cols', 1, 0, '"w":90')]],
    ...[100, 1000, 3000].map((n): [string, () => Op[], () => Op[]] => [`column widths of ${n} columns against the same columns`, () => [axis('cols', n, 0, '"w":80')], () => [axis('cols', n, 0, '"w":90')]]),
    ...[1000, 10_000].map((n): [string, () => Op[], () => Op[]] => [`row heights of ${n} rows against the same rows`, () => [axis('rows', n, 0, '"h":20')], () => [axis('rows', n, 0, '"h":30')]]),
    ...[[10, 10], [100, 10], [100, 100]].map(([r, c]): [string, () => Op[], () => Op[]] => [`a paste of ${r} x ${c} against a paste over the same range`, () => [paste(r!, c!)], () => [block(r!, c!, 0, 0, (i, j) => `{"c":{"v":${i * c! + j + 1},"t":2}}`)]]),
];

describe('the smallest honest transforms (R7T-A3, REQ-P35 point 2)', () => {
    it('R7T-A3 / REQ-P35: one by one, a transform is charged at most F = 40 times what it costs apart from the SEQ_WORK of its call; the call\'s SEQ_WORK is most of the charge of the smallest', async () => {
        const rows: string[] = [];
        const over: string[] = [];
        let most = 0;
        for (const [name, mkA, mkB] of SMALL) {
            for (const [label, X, Y] of [['', mkA, mkB], [' (sides swapped)', mkB, mkA]] as const) {
                const A = X();
                const B = Y();
                for (const o of [...A, ...B]) expect(validateOp(o), name).toBeNull();
                // both ways round warmed up first: the order measured first is otherwise 2 to 3 times slower (the
                // path's first calls, R7T-A3)
                for (let i = 0; i < 2000; i++) {
                    transformSeq(A, B, Number.MAX_SAFE_INTEGER);
                    transformSeq(B, A, Number.MAX_SAFE_INTEGER);
                }
                await yieldLoop();
                const before = yardstick();
                const m = await measure(A, B, 200_000);
                const y = Math.min(before, yardstick());
                const whole = (m.units * y) / m.ns;
                const row: Row = { name: `${name}${label}`, units: m.units, ns: m.ns, ratio: ((m.units - SEQ_WORK) * y) / m.ns, again: 0 };
                await again(row, A, B, (ns, yy) => ((m.units - SEQ_WORK) * yy) / ns, 200_000);
                most = Math.max(most, whole);
                const line = `${row.ratio.toFixed(2).padStart(6)} ${whole.toFixed(2).padStart(7)}${row.again ? ` (was ${row.was!.toFixed(2)}, again ${row.again})` : ''}  ${String(m.units).padStart(8)} units  ${(row.ns / 1000).toFixed(2).padStart(8)} us  y ${y.toFixed(1)}  ${row.name}`;
                rows.push(line);
                if (row.ratio > F) over.push(line);
            }
        }
        const table = rows.join('\n');
        console.log(`R7T-A3: (units - SEQ_WORK) x yardstick / CPU, at most F = ${F}; then units x yardstick / CPU:\n${table}`);
        expect(over, table).toEqual([]);
        // what SEQ_WORK makes of the smallest: many times F, and the reason REQ-P35 point 2 leaves it out
        expect(most, table).toBeGreaterThan(F);
    }, 600_000);
});
