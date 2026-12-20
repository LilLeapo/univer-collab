/**
 * M1 of the transform work meter (05 REQ-P25): the CPU time of a metered transform is at most `K` times what it was
 * charged, in units of the yardstick measured in the same process (R5T-A1, R6 meter brief). For every ordered pair of
 * operation kinds the test builds shapes that make that pair expensive, from a seeded generator: many style entries
 * a cell, many rows, sparse rows and columns (objects V8 keeps as dictionaries), long lists of rectangles, far
 * coordinates, splits, renames, conflicts; each one as a long grid, as many one-pair calls, and as large operations
 * of either kind against a few of the other. Every operation passes `validateOp` (the largest, 53 MB, in a sample of the same form). CPU time is this thread's
 * (`process.threadCpuUsage()`), the best of several batches after one run to warm up, each batch about half a
 * millisecond, and (REQ-P38, R6T-A3) the first run of inputs built anew from their text, as a server meets an input:
 * once; a shape near K is measured again at once (R7, the meter tests' noise; see `measure`). The reviews' shapes are among them (R6T-A1..A3):
 * names of 250 code units that V8 lowercases through ICU, rectangles in random order at random columns or at far
 * coordinates, style entries in a different order in every cell (drawn anew for every fresh input).
 */
import type { Op, OpKind } from '../src/index';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { extractSheet, flattenStyle, sheetToRaw, transformSeq, validateOp } from '../src/index';
import { ALL_KINDS } from '../../testkit/src/fuzz';
import { type Rng, seeded } from '../../testkit/src/rng';
import { cpuNs, yardstick } from './yardstick';

/** M1: CPU time per unit charged, at most this many times the yardstick */
const K = 1.5;
const SEED = Number(process.env.METER_SEED ?? 20261207);

const parse = (t: string): Op => JSON.parse(t) as Op;

// The yardstick: 4 x 4 interleaved merges.add of 5 000 rectangles each, transformed without a budget. By definition it
// is 801 600 units, what it was charged from R4P-A1 until round 6 (16 pairs of 100 + 5 x 10 000): the unit does not
// move when the meter does. It costs 45 to 55 ns a unit on the review machine. Since R6T-A5 it is the transform as
// round 6 ran it, frozen in ./yardstick.ts: this fix made the live one up to 9 times as fast.

// ---- operations, as JSON text (read as the server reads them) ------------------------------------------------------

const SIDE = { s: 1, cl: { rgb: '#000' } };
/** a style with every entry there is: 27 entries once flat */
const FULL = flattenStyle({
    ff: 'Arial', eastAsiaFontFamily: 'SimSun', fs: 12, it: 1, bl: 1, ul: { s: 1 }, bbl: { s: 1 }, st: { s: 1 }, ol: { s: 1 }, bg: { rgb: '#f00' },
    bd: { t: SIDE, r: SIDE, b: SIDE, l: SIDE, tl_br: SIDE, tl_bc: SIDE, tl_mr: SIDE, bl_tr: SIDE, ml_tr: SIDE, bc_tr: SIDE },
    cl: { rgb: '#00f' }, va: 1, n: { pattern: '0.00' }, stf: 1, tr: { a: 45 }, td: 1, ht: 2, vt: 2, tb: 3, pd: { t: 1, r: 1, b: 1, l: 1 },
})! as Record<string, unknown>;
const STYLE_KEYS = Object.keys(FULL);
const styleOf = (n: number): Record<string, unknown> => Object.fromEntries(STYLE_KEYS.slice(0, n).map((k) => [k, FULL[k]]));

interface Block { rows: number; per: number; r0: number; rowStep: number; c0: number; colStep: number; style: number; content: boolean }
function cellsText(b: Block, sheet = 's1'): string {
    const cell = JSON.stringify({ ...(b.content ? { c: { v: 1, t: 2 } } : {}), ...(b.style ? { s: styleOf(b.style) } : {}) });
    const parts: string[] = [];
    for (let i = 0; i < b.rows; i++) {
        const cols: string[] = [];
        for (let j = 0; j < b.per; j++) cols.push(`"${b.c0 + j * b.colStep}":${cell}`);
        parts.push(`"${b.r0 + i * b.rowStep}":{${cols.join(',')}}`);
    }
    return `{"t":"cells.set","sheet":"${sheet}","cells":{${parts.join(',')}}}`;
}
/** the same cells, each given one style entry: T-C1 then takes that entry out of every cell of the first side */
const overwriting = (b: Block): Block => ({ ...b, style: 1, content: false });
const axisText = (axis: 'rows' | 'cols', n: number, k0: number, step: number, props: number): string => {
    const all = axis === 'rows' ? ['"h":20', '"hd":1', '"ia":1'] : ['"w":90', '"hd":1'];
    const p = `{${all.slice(0, Math.max(1, Math.min(props, all.length))).join(',')}}`;
    return `{"t":"${axis}.set","sheet":"s1","${axis}":{${Array.from({ length: n }, (_, i) => `"${k0 + i * step}":${p}`).join(',')}}}`;
};
const mergesText = (t: string, q: number, r0: number, c0: number, step = 2): string =>
    JSON.stringify({ t, sheet: 's1', rects: Array.from({ length: q }, (_, i) => ({ r0: r0 + step * i, r1: r0 + step * i, c0, c1: c0 + 1 })) });
const struct = (t: string, x: object): string => JSON.stringify({ t, sheet: 's1', ...x });
const MUTS = [{ id: 'm', params: { a: 1 } }];
const sheetInsert = (id: string, name: string, index = 0): string => JSON.stringify({ t: 'sheet.insert', sheet: id, index, raw: sheetToRaw(extractSheet({ name }), id) });

/** characters V8 lowercases through ICU (R6T-A1: up to about 20 ns a code unit), and a control */
const NAME_CHARS: [string, string][] = [['İ', 'U+0130'], ['Σ', 'U+03A3'], ['İΣ', 'U+0130 and U+03A3'], ['N', 'ASCII']];
/** a name of 255 code units, different for every side and copy: 250 of `ch`, the side, four digits */
const nameOf = (ch: string, side: string, i: number): string => ch.repeat(250 / ch.length) + side + String(i).padStart(4, '0');

/** deterministic pseudo-random numbers in [0, 1) (mulberry32) */
function mulberry(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function shuffle<T>(xs: T[], r: () => number): T[] {
    for (let i = xs.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        [xs[i], xs[j]] = [xs[j]!, xs[i]!];
    }
    return xs;
}
/**
 * `q` one-row rectangles of copy `i` of a side, as reviewer A drew them (R6T-A2: every other shape and the yardstick
 * list them sorted, and copy `i` on a block of rows of its own): the rows of four copies of a side shuffled together,
 * so that every copy of one side interleaves with every copy of the other in the same block of four; at random
 * columns, or at far rows and columns, every one distinct
 */
function rectsText(t: string, q: number, side: 'A' | 'B', i: number, how: 'random columns' | 'far'): string {
    const odd = side === 'A' ? 0 : 1;
    const block = Math.floor(i / 4);
    const all = shuffle(Array.from({ length: 4 * q }, (_, k) => 2 * (4 * q * block + k) + odd), mulberry(q + odd + 2 * block));
    const rows = all.slice(q * (i % 4), q * ((i % 4) + 1));
    const r = mulberry(2 * i + odd + 1);
    return JSON.stringify({
        t,
        sheet: 's1',
        rects: rows.map((row) => {
            if (how === 'far') {
                const c0 = 1_000_000 + Math.floor(r() * 15_000_000);
                return { r0: 16_000_000 + 7 * row, r1: 16_000_000 + 7 * row, c0, c1: c0 + 1 };
            }
            const c0 = Math.floor(r() * 16000);
            return { r0: row, r1: row, c0, c1: c0 + 1 };
        }),
    });
}

type Side = 'A' | 'B';
/** One small operation of each kind, per side and copy; the two sides do not cancel each other out */
const SMALL: Record<OpKind, (side: Side, i: number) => string> = {
    'cells.set': (side) => cellsText(side === 'A' ? { rows: 1, per: 1, r0: 1000, rowStep: 1, c0: 1000, colStep: 1, style: 27, content: true } : { rows: 1, per: 1, r0: 1000, rowStep: 1, c0: 1000, colStep: 1, style: 1, content: false }),
    'rows.set': (side) => (side === 'A' ? axisText('rows', 1, 1000, 1, 3) : axisText('rows', 1, 1000, 1, 1)),
    'cols.set': (side) => (side === 'A' ? axisText('cols', 1, 1000, 1, 2) : axisText('cols', 1, 1000, 1, 1)),
    'merges.add': (side, i) => mergesText('merges.add', 1, 2 * i + (side === 'A' ? 0 : 1), 0),
    'merges.remove': (side, i) => mergesText('merges.remove', 1, 2 * i + (side === 'A' ? 0 : 1), 0),
    'rows.insert': () => struct('rows.insert', { at: 0, n: 1 }),
    'cols.insert': () => struct('cols.insert', { at: 0, n: 1 }),
    'rows.remove': (side) => struct('rows.remove', { at: side === 'A' ? 0 : 10, n: 1 }),
    'cols.remove': (side) => struct('cols.remove', { at: side === 'A' ? 0 : 10, n: 1 }),
    'rows.move': () => struct('rows.move', { from: 0, n: 1, to: 100 }),
    'cols.move': () => struct('cols.move', { from: 0, n: 1, to: 100 }),
    'sheet.insert': (side, i) => sheetInsert(`${side.toLowerCase()}${i}`, `${side}${i}`),
    'sheet.remove': () => JSON.stringify({ t: 'sheet.remove', sheet: 's1', index: 0 }),
    'sheet.move': () => JSON.stringify({ t: 'sheet.move', sheet: 's1', to: 1 }),
    'sheet.set': (side) => JSON.stringify({ t: 'sheet.set', sheet: 's1', props: side === 'A' ? { tabColor: '#f00', showGridlines: 1, defaultRowHeight: 20 } : { tabColor: '#0f0' } }),
    'book.set': (side, i) => JSON.stringify({ t: 'book.set', props: { name: `${side}${i}` } }),
    opaque: () => JSON.stringify({ t: 'opaque', family: 'f', sheet: 's1', muts: MUTS }),
    exclusive: () => JSON.stringify({ t: 'exclusive', sheet: 's9', muts: MUTS }),
};

interface Variant {
    name: string;
    /** the operation of copy i on this side */
    text: (side: Side, i: number) => string;
}
/** Large or otherwise expensive forms of each kind, drawn from the generator */
function bigs(kind: OpKind, rng: Rng): Variant[] {
    const pick = <T>(xs: readonly T[]): T => xs[rng.int(0, xs.length - 1)]!;
    const block = (name: string, b: Block): Variant => ({ name: `${name} (${b.rows} rows x ${b.per} from ${b.r0}/${b.c0}, steps ${b.rowStep}/${b.colStep}, ${b.style} style entries)`, text: (side) => cellsText(side === 'A' ? b : overwriting(b)) });
    switch (kind) {
        case 'cells.set': {
            const styled = pick([8, 16, 20, 24, 27]);
            return [
                block('dense block', { rows: 100, per: 100, r0: pick([0, 100]), rowStep: 1, c0: 0, colStep: 1, style: 0, content: true }),
                block('one cell a row at a far column', { rows: 1000, per: 1, r0: 0, rowStep: 1, c0: pick([1000, 5000, 16000]), colStep: 1, style: 0, content: true }),
                block('sparse rows', { rows: 400, per: pick([1, 2]), r0: 0, rowStep: pick([64, 500]), c0: 0, colStep: 1, style: 0, content: true }),
                block('sparse columns', { rows: 20, per: 100, r0: 0, rowStep: 1, c0: pick([5000, 10000]), colStep: pick([16, 64]), style: 0, content: true }),
                block('styled', { rows: 20, per: 50, r0: 0, rowStep: 1, c0: 0, colStep: 1, style: styled, content: true }),
                block('styled, sparse', { rows: 20, per: 25, r0: 0, rowStep: 64, c0: 1000, colStep: 64, style: 27, content: false }),
                block('one long row', { rows: 1, per: 5000, r0: 0, rowStep: 1, c0: 0, colStep: pick([1, 3]), style: 0, content: true }),
                block('many short rows', { rows: 5000, per: 1, r0: 0, rowStep: 1, c0: 0, colStep: 1, style: 0, content: true }),
            ];
        }
        case 'rows.set':
        case 'cols.set': {
            const axis = kind === 'rows.set' ? 'rows' : 'cols';
            return [
                { name: 'dense 2 000 keys', text: (side) => axisText(axis, 2000, 0, 1, side === 'A' ? 3 : 1) },
                { name: 'sparse 2 000 keys', text: (side) => axisText(axis, 2000, 0, pick([64, 500]), side === 'A' ? 3 : 1) },
            ];
        }
        case 'merges.add':
        case 'merges.remove':
            return [
                { name: '5 000 interleaved rectangles', text: (side) => mergesText(kind, 5000, side === 'A' ? 0 : 1, 0) },
                { name: '5 000 rectangles at far coordinates', text: (side) => mergesText(kind, 5000, 16_000_000 + (side === 'A' ? 0 : 1), 16_000_000) },
                { name: '5 000 rectangles, both sides the same', text: () => mergesText(kind, 5000, 0, 0) },
                { name: '5 000 rectangles in random order at random columns (R6T-A2)', text: (side, i) => rectsText(kind, 5000, side, i, 'random columns') },
                { name: '5 000 rectangles in random order at far rows and columns, all distinct (R6T-A2)', text: (side, i) => rectsText(kind, 5000, side, i, 'far') },
            ];
        case 'rows.remove':
        case 'cols.remove':
            return [{ name: 'a removal split by every insert in it', text: (side) => struct(kind, side === 'A' ? { at: 0, n: 1_000_000 } : { at: 0, n: 1_000_000 }) }];
        case 'rows.insert':
        case 'cols.insert':
            return [{ name: 'inserts inside a removal', text: (_side, i) => struct(kind, { at: 2 * i + 1, n: 1 }) }];
        case 'sheet.insert':
            return [
                { name: 'the same long name on both sides', text: (side, i) => sheetInsert(`${side.toLowerCase()}${i}`, 'N'.repeat(250)) },
                ...NAME_CHARS.map(([ch, label]): Variant => ({ name: `names of 255 code units, ${label} (R6T-A1)`, text: (side, i) => sheetInsert(`${side.toLowerCase()}${i}`, nameOf(ch, side, i)) })),
            ];
        case 'sheet.set':
            return [
                { name: 'the same name on another sheet', text: (side) => JSON.stringify({ t: 'sheet.set', sheet: side === 'A' ? 's1' : 's2', props: { name: 'N'.repeat(250) } }) },
                ...NAME_CHARS.map(([ch, label]): Variant => ({ name: `names of 255 code units, ${label} (R6T-A1)`, text: (side, i) => JSON.stringify({ t: 'sheet.set', sheet: side === 'A' ? 's1' : 's2', props: { name: nameOf(ch, side, i) } }) })),
            ];
        case 'exclusive':
            return [{ name: 'on the same sheet', text: () => JSON.stringify({ t: 'exclusive', sheet: 's1', muts: MUTS }) }];
        case 'opaque':
            return [{ name: 'the same family on the whole book', text: () => JSON.stringify({ t: 'opaque', family: 'f'.repeat(64), muts: MUTS }) }];
        default:
            return [];
    }
}

// ---- shapes ---------------------------------------------------------------------------------------------------------

interface Shape {
    pair: string;
    name: string;
    /** builds the inputs anew from their text, and gives what runs the metered transform(s) once on them and returns the units charged */
    make: () => Promise<() => number>;
}
const BUDGET = 1e15;
/** the operations of one side of a shape, read anew from their text at every call */
type Src = () => Op[] | Promise<Op[]>;
const both = (...srcs: Src[]): Src => async () => (await Promise.all(srcs.map((f) => f()))).flat();
const ops = (text: (i: number) => string, n: number): Src => {
    const out: string[] = [];
    const seen = new Map<string, string>();
    // a text that does not depend on i is built once (R5T-A1's is 5 MB: built 20 times it took seconds)
    const fixed = text.length === 0 ? text(0) : undefined;
    for (let i = 0; i < n; i++) {
        const t = fixed ?? text(i);
        if (!seen.has(t)) {
            const bad = validateOp(JSON.parse(t));
            if (bad) throw new Error(`invalid operation (${bad}): ${t.slice(0, 200)}`);
            seen.set(t, t);
        }
        out.push(t);
    }
    return () => out.map(parse);
};
const grid = (pair: string, name: string, a: Src, b: Src): Shape => ({
    pair,
    name,
    make: async () => {
        const A = await a();
        const B = await b();
        return () => transformSeq(A, B, BUDGET).work;
    },
});
const calls = (pair: string, name: string, a: Src, b: Src): Shape => ({
    pair,
    name,
    make: async () => {
        const A = await a();
        const B = await b();
        return () => {
            let units = 0;
            for (let i = 0; i < A.length; i++) units += transformSeq([A[i]!], [B[i]!], BUDGET).work;
            return units;
        };
    },
});

function shapesOf(x: OpKind, y: OpKind, rng: Rng): Shape[] {
    const pair = `${x} x ${y}`;
    const out: Shape[] = [
        grid(pair, 'grid of 30 x 30 small', ops((i) => SMALL[x]('A', i), 30), ops((i) => SMALL[y]('B', i), 30)),
        calls(pair, '100 one-pair calls', ops((i) => SMALL[x]('A', i), 100), ops((i) => SMALL[y]('B', i), 100)),
    ];
    for (const v of bigs(x, rng)) out.push(grid(pair, `3 x ${v.name} first, 3 small second`, ops((i) => v.text('A', i), 3), ops((i) => (y === x ? v.text('B', i + 3) : SMALL[y]('B', i)), 3)));
    for (const v of bigs(y, rng)) out.push(grid(pair, `3 small first, 3 x ${v.name} second`, ops((i) => (y === x ? v.text('A', i + 3) : SMALL[x]('A', i)), 3), ops((i) => v.text('B', i), 3)));
    return out;
}

/**
 * `n` copies of the operation `text`, read one at a time with a return to the event loop in between (`ops` otherwise).
 * `sample` is what `validateOp` checks: an operation of the same form where `text` is too large for it to check in one
 * stretch (it takes about 75 ns a character of styled cells: 4 s for the 53 MB of 72 000 cells of 27 entries)
 */
function opsSlowly(text: string, n: number, sample = text): Src {
    const bad = validateOp(JSON.parse(sample));
    if (bad) throw new Error(`invalid operation (${bad}): ${sample.slice(0, 200)}`);
    return async () => {
        const out: Op[] = [];
        while (out.length < n) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            out.push(parse(text));
        }
        return out;
    };
}

/**
 * Shapes the reviews measured, and the splits and T-M2 chains that the pairs alone do not build. Made one at a time
 * (a generator; R5T-A1's 20 operations of 5 MB read one at a time): built all at once they took about 10 s of CPU
 * without a return to the event loop
 */
async function* special(): AsyncGenerator<Shape> {
    const block = (b: Partial<Block>): Block => ({ rows: 1, per: 1, r0: 0, rowStep: 1, c0: 0, colStep: 1, style: 0, content: true, ...b });
    const styledA = { rows: 100, per: 100, r0: 0, c0: 0, style: 27 };
    yield grid('cells.set x cells.set', 'R5T-A1: 20 x 100 x 100 cells of 27 style entries first, one style entry of the same cells second', opsSlowly(cellsText(block(styledA)), 20), ops(() => cellsText(overwriting(block(styledA))), 1));
    for (const n of [12, 16, 18, 20, 24]) {
        const b = { rows: 40, per: 50, style: n };
        yield grid('cells.set x cells.set', `T-C1: 10 x 40 x 50 cells of ${n} style entries first, one entry of the same cells second`, ops(() => cellsText(block(b)), 10), ops(() => cellsText(overwriting(block(b))), 1));
        yield grid('cells.set x cells.set', `T-C1: 10 x 40 x 50 cells of ${n} style entries first, content of the same cells second`, ops(() => cellsText(block(b)), 10), ops(() => cellsText(block({ ...b, style: 0 })), 1));
    }
    yield grid('cells.set x cells.set', 'R5T-A2: 138 one-cell commits in the rows of a paste, then the paste of 720 x 100', ops((i) => cellsText(block({ r0: i, c0: 3 })), 138), ops(() => cellsText(block({ rows: 720, per: 100 })), 1));
    yield grid('cells.set x cells.set', 'R5T-A2, the other way: a paste of 720 x 100, then 300 one-cell edits in its rows', ops(() => cellsText(block({ rows: 720, per: 100 })), 1), ops((i) => cellsText(block({ r0: i, c0: 3 })), 300));
    yield grid('cells.set x cells.set', 'T-C1: a paste of 720 x 100 cells of 27 entries, then 100 one-cell style edits in it', opsSlowly(cellsText(block({ rows: 720, per: 100, style: 27 })), 1, cellsText(block({ rows: 2, per: 100, style: 27 }))), ops((i) => cellsText(block({ r0: i, c0: i % 100, style: 1, content: false })), 100));
    for (const axis of ['rows', 'cols'] as const) {
        yield grid(`${axis}.remove x ${axis}.insert`, 'a removal split by 300 inserts inside it', ops(() => struct(`${axis}.remove`, { at: 0, n: 1_000_000 }), 1), ops((i) => struct(`${axis}.insert`, { at: 2 * i + 1, n: 1 }), 300));
        yield grid(`${axis}.insert x ${axis}.remove`, '300 inserts, then a removal around them', ops((i) => struct(`${axis}.insert`, { at: 2 * i + 1, n: 1 }), 300), ops(() => struct(`${axis}.remove`, { at: 0, n: 1_000_000 }), 1));
    }
    // T-M2 puts the 5 000 displaced rectangles into a merges.remove of the second side; 40 inserts then move it
    yield grid('rows.insert x merges.remove', 'T-M2: merges.add of 5 000, then 40 row inserts, against one merge over all of them', both(ops(() => mergesText('merges.add', 5000, 0, 0, 1), 1), ops(() => struct('rows.insert', { at: 0, n: 1 }), 40)), ops(() => JSON.stringify({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 5000, c0: 0, c1: 2 }] }), 1));
    yield grid('rows.set x rows.insert', 'R6 reviewer A: rows.set of 2 000 rows 64 apart, against 40 row inserts', ops(() => axisText('rows', 2000, 0, 64, 1), 1), ops(() => struct('rows.insert', { at: 0, n: 1 }), 40));
    yield grid('cells.set x cols.insert', 'R4T-A1 S1: 1 000 rows x one cell at column 1 000, against 200 column inserts', ops(() => cellsText(block({ rows: 1000, c0: 1000 })), 1), ops((i) => struct(i % 2 ? 'cols.remove' : 'cols.insert', { at: 0, n: 1 }), 200));
    // R6T-A1: 30 x 30 pairs that compare names of 255 code units, the reviewer's grids
    for (const [ch, label] of NAME_CHARS) {
        const set = (sheet: string, side: Side): Src => ops((i) => JSON.stringify({ t: 'sheet.set', sheet, props: { name: nameOf(ch, side, i) } }), 30);
        const ins = (side: Side): Src => ops((i) => sheetInsert(`${side.toLowerCase()}${i}`, nameOf(ch, side, i)), 30);
        yield grid('sheet.set x sheet.set', `R6T-A1: 30 x 30 renames of s1 and s2, names of 255 code units, ${label}`, set('s1', 'A'), set('s2', 'B'));
        yield grid('sheet.insert x sheet.insert', `R6T-A1: 30 x 30 inserts, names of 255 code units, ${label}`, ins('A'), ins('B'));
        yield grid('sheet.insert x sheet.set', `R6T-A1: 30 inserts x 30 renames of s2, names of 255 code units, ${label}`, ins('A'), set('s2', 'B'));
        yield grid('sheet.set x sheet.insert', `R6T-A1: 30 renames of s1 x 30 inserts, names of 255 code units, ${label}`, set('s1', 'A'), ins('B'));
    }
    // R6T-A2: T-M2 and T-M3 over the yardstick's 4 x 4 grid, the rectangles in random order
    for (const t of ['merges.add', 'merges.remove'] as const) {
        for (const how of ['random columns', 'far'] as const) {
            yield grid(`${t} x ${t}`, `R6T-A2: 4 x 4 of 10 000 one-row rectangles in random order, ${how}`, ops((i) => rectsText(t, 10_000, 'A', i, how), 4), ops((i) => rectsText(t, 10_000, 'B', i, how), 4));
        }
    }
    // R7T-B3 (B34): T-M2 of two merges.add of 2 900 one-row rectangles a side in random order at random rows and
    // columns, as reviewer B drew them: below SMALL_SORT the rectangles are sorted by insertion, which on 2 900 of them
    // costs 1.6 to 2 yardsticks a unit (02 REQ-M44: the sorts are radix sorts)
    const scattered = (n: number, side: number): string => {
        const r = mulberry(n + side);
        const rects = Array.from({ length: n }, () => {
            const r0 = Math.floor(r() * 1_000_000);
            const c0 = 2 * Math.floor(r() * 8000) + side;
            return { r0, r1: r0, c0, c1: c0 + 1 };
        });
        return JSON.stringify({ t: 'merges.add', sheet: 's1', rects });
    };
    for (const n of [2000, 2900]) yield grid('merges.add x merges.add', `R7T-B3 (B34): one merges.add of ${n} one-row rectangles a side, in random order at random rows and columns`, ops(() => scattered(n, 0), 1), ops(() => scattered(n, 1), 1));
    // R6T-A3: T-C1 over cells whose style entries come in a different order in every cell, drawn anew for every fresh
    // input; the second side writes one entry, or three, of every cell
    const orders = mulberry(20261208);
    const ALL = Object.keys(FULL).filter((k) => k !== 'bl' && k !== 'it' && k !== 'fs');
    const randomStyled = (entries: number): string => {
        const rows: string[] = [];
        for (let r = 0; r < 40; r++) {
            const cols: string[] = [];
            for (let c = 0; c < 50; c++) {
                const ks = ['bl', 'it', 'fs', ...shuffle([...ALL], orders).slice(0, entries - 3)];
                shuffle(ks, orders);
                cols.push(`"${c}":{"s":{${ks.map((k) => `${JSON.stringify(k)}:${JSON.stringify(FULL[k])}`).join(',')}}}`);
            }
            rows.push(`"${r}":{${cols.join(',')}}`);
        }
        return `{"t":"cells.set","sheet":"s1","cells":{${rows.join(',')}}}`;
    };
    const drawn = (entries: number, n: number): Src => {
        const bad = validateOp(JSON.parse(randomStyled(entries)));
        if (bad) throw new Error(`invalid operation (${bad})`);
        return () => Array.from({ length: n }, () => parse(randomStyled(entries)));
    };
    const writes = (keys: string[]): Src => ops(() => `{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: 40 }, (_, r) => `"${r}":{${Array.from({ length: 50 }, (_, c) => `"${c}":{"s":{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(FULL[k])}`).join(',')}}}`).join(',')}}`).join(',')}}}`, 1);
    for (const entries of [8, 16, 24]) {
        yield grid('cells.set x cells.set', `R6T-A3: 10 x 40 x 50 cells of ${entries} style entries in a new order in every cell, one entry of the same cells second`, drawn(entries, 10), writes(['bl']));
        yield grid('cells.set x cells.set', `R6T-A3: 10 x 40 x 50 cells of ${entries} style entries in a new order in every cell, three of those entries of the same cells second`, drawn(entries, 10), writes(['bl', 'it', 'fs']));
    }
    // R6 reviewer A: keys far apart, written in descending order (a dictionary whose keys Object.keys must sort)
    const desc = (kind: 'cells' | 'rows'): string => {
        const ks = Array.from({ length: 2000 }, (_, i) => (1999 - i) * 64);
        return kind === 'rows' ? `{"t":"rows.set","sheet":"s1","rows":{${ks.map((k) => `"${k}":{"h":20}`).join(',')}}}` : `{"t":"cells.set","sheet":"s1","cells":{${ks.map((k) => `"${k}":{"3":{"c":{"v":1,"t":2}}}`).join(',')}}}`;
    };
    yield grid('cells.set x rows.insert', 'R6 reviewer A: cells.set of 2 000 rows 64 apart in descending order, against 40 row inserts', ops(() => desc('cells'), 1), ops(() => struct('rows.insert', { at: 0, n: 1 }), 40));
    yield grid('rows.insert x rows.set', 'R6 reviewer A: 40 row inserts, against a rows.set of 2 000 rows 64 apart in descending order', ops(() => struct('rows.insert', { at: 0, n: 1 }), 40), ops(() => desc('rows'), 1));
}

// ---- measurement ----------------------------------------------------------------------------------------------------

interface Measured {
    pair: string;
    name: string;
    units: number;
    ns: number;
    ratio: number;
    fresh: number;
    freshRatio: number;
    again: number;
    /** measured again: the yardstick of the moment of the measurement kept, and the ratio of the first measurement */
    yard?: number;
    was?: number;
}

const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));

setFlagsFromString('--expose-gc');
/** a full collection, run only between timed batches when a shape is measured again */
const gc = runInNewContext('gc') as () => void;

/** a shape is small when its first run takes less than this (ns): it gets more and shorter batches */
const SMALL_NS = 5e6;

/**
 * CPU ns of one run of the shape: the best of several batches after a warm-up, each repeated so that it takes about
 * half a millisecond; and (`fresh`) of the first run of inputs built anew from their text (REQ-P38: V8 makes what is
 * new to it, hidden classes for keys in a new order, the first time; a second run over the same objects finds it
 * made, R6T-A3), the JIT warmed by the runs before: as many fresh inputs as make about half a millisecond, each run
 * once, the best of several batches. A small shape gets 8 and 6 batches, a large one 3 and 2: a batch the scheduler
 * runs on an efficiency core, or on a core it shares with the machine's load, takes two to three times as long, and
 * the shortest of many batches is the one that did not. (The shapes that crossed K under load in round 7, QA2 and
 * QB5, were conflicts: a conflict was thrown as two Errors, whose stacks V8 captured, 20 to 60 us in this process;
 * it is no Error now, 3 to 4 us, see meter.test.ts "QA2 / QB5")
 */
async function measure(s: Shape, clean = false): Promise<{ units: number; ns: number; fresh: number }> {
    const run = await s.make();
    let t0 = cpuNs();
    const units = run();
    const first = Math.max(1, cpuNs() - t0);
    const small = first < SMALL_NS;
    const reps = Math.max(1, Math.min(500, Math.ceil(5e5 / first)));
    let best = Infinity;
    if (clean) gc();
    for (let k = 0, n = small ? 8 : 3; k < n; k++) {
        if (first > 1e8) await yieldLoop();
        t0 = cpuNs();
        for (let i = 0; i < reps; i++) run();
        best = Math.min(best, (cpuNs() - t0) / reps);
    }
    const freshReps = Math.max(1, Math.min(40, Math.ceil(5e5 / first)));
    let fresh = Infinity;
    for (let k = 0, n = small ? 6 : 2; k < n; k++) {
        const runs: (() => number)[] = [];
        for (let i = 0; i < freshReps; i++) runs.push(await s.make());
        await yieldLoop();
        if (clean) gc();
        t0 = cpuNs();
        for (const r of runs) r();
        fresh = Math.min(fresh, (cpuNs() - t0) / freshReps);
    }
    return { units, ns: best, fresh };
}

/**
 * Every ratio is first taken against the fastest yardstick of the run (so far while the run goes, of the whole run at
 * the end): a yardstick slowed by the load cannot let a shape pass. A shape measured above AGAIN_FROM x K that way is
 * measured again at once, up to AGAIN more times (and while that has taken less than AGAIN_NS of CPU), each time anew
 * (fresh inputs, its batches) and between two yardsticks measured just before and just after it: such a measurement
 * is compared with the faster of those two, the yardstick of the same moment, and the shape keeps the measurement
 * with the lowest ratio; it fails only if that is over K. Two things slow a shape and not the yardsticks of other
 * moments on a loaded machine, and these take them out:
 * - the scheduler runs this thread for seconds on an efficiency core, or on a core it shares, two to three times as
 *   slow (the yardsticks of the same moment are slowed as much);
 * - (as it seems; not told apart from the first) V8's helper threads fall behind and this thread does their marking,
 *   in steps paid by whatever allocates next: a full collection comes before the batches (round 7: the first runs of
 *   the sparse shapes went from 0.6 to 1.4 at a load of 30 to 65; at a low load they are 0.6 with or without one).
 * Nothing is kept from one shape to the next (shapes kept for a second pass made the heap, and every later
 * measurement, grow), so AGAIN_FROM leaves room for the fastest yardstick to get faster after a shape is measured.
 */
const AGAIN = 8;
const AGAIN_FROM = 0.8;
const AGAIN_NS = 6e9;

describe('the work meter is sound: CPU time at most K times the units charged (REQ-P35, M1)', () => {
    it('R5T-A1 / REQ-P25 / REQ-P34 / REQ-P35: for every ordered pair of operation kinds, generated expensive shapes cost at most K = 1.5 times the yardstick a unit charged', async () => {
        const rng = seeded(SEED);
        // shapes are built a pair of kinds at a time and dropped once measured (all of them at once take gigabytes)
        const makers: (() => Iterable<Shape> | AsyncIterable<Shape>)[] = [];
        for (const x of ALL_KINDS) for (const y of ALL_KINDS) makers.push(() => shapesOf(x, y, rng));
        makers.push(special);
        const measured: Measured[] = [];
        const yards = [yardstick(), yardstick()];
        const floor = (): number => Math.min(...yards);
        const ratios = (m: Measured): void => {
            const y = m.yard ?? floor();
            m.ratio = m.ns / (m.units * y);
            m.freshRatio = m.fresh / (m.units * y);
        };
        const worse = (m: Measured): number => Math.max(m.ratio, m.freshRatio);
        let since = 0;
        for (const make of makers) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            for await (const s of make()) {
                const r = await measure(s);
                const m: Measured = { pair: s.pair, name: s.name, units: r.units, ns: r.ns, ratio: 0, fresh: r.fresh, freshRatio: 0, again: 0 };
                ratios(m);
                let spent = 0;
                if (worse(m) > AGAIN_FROM * K) m.was = worse(m);
                while (worse(m) > AGAIN_FROM * K && m.again < AGAIN && spent < AGAIN_NS) {
                    await yieldLoop();
                    const t0 = cpuNs();
                    const before = yardstick();
                    const again = await measure(s, true);
                    const after = yardstick();
                    spent += cpuNs() - t0;
                    m.again++;
                    yards.push(before, after);
                    const local = Math.min(before, after);
                    if (Math.max(again.ns, again.fresh) / (m.units * local) < worse(m)) Object.assign(m, { ns: again.ns, fresh: again.fresh, yard: local });
                    ratios(m);
                }
                measured.push(m);
                since++;
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
            // a yardstick every 50 shapes or so
            if (since >= 50) {
                yards.push(yardstick());
                since = 0;
            }
        }
        yards.push(yardstick());
        for (const m of measured) ratios(m);
        const worst = new Map<string, Measured>();
        for (const m of measured) if (!worst.has(m.pair) || worse(worst.get(m.pair)!) < worse(m)) worst.set(m.pair, m);
        const rows = [...worst.values()].sort((a, b) => worse(b) - worse(a));
        const fmt = (m: Measured): string => `${m.ratio.toFixed(3).padStart(7)} (first run ${m.freshRatio.toFixed(3)})${m.again ? ` again ${String(m.again).padStart(2)}` : '         '}  ${m.pair.padEnd(30)} ${String(m.units).padStart(10)} units ${(m.ns / 1e3).toFixed(1).padStart(9)} us  ${m.name}`;
        const over = measured.filter((m) => worse(m) > K).sort((a, b) => worse(b) - worse(a));
        if (process.env.METER_VERBOSE) console.log(`every shape:\n${[...measured].sort((a, b) => b.ratio - a.ratio).map(fmt).join('\n')}`);
        const again = measured.filter((m) => m.again);
        if (again.length) console.log(`measured again (first measurement against the fastest yardstick of the run, then against the yardstick of the moment):\n${again.map((m) => `${m.was!.toFixed(3).padStart(7)} -> ${worse(m).toFixed(3)}  ${m.again} times  y ${(m.yard ?? floor()).toFixed(1)}  ${m.pair}  ${m.name}`).join('\n')}`);
        console.log(`M1 (seed ${SEED}): ${measured.length} shapes, ${worst.size} ordered pairs of kinds; yardstick ${Math.min(...yards).toFixed(1)}..${Math.max(...yards).toFixed(1)} ns a unit\nratio = CPU / (units x the fastest yardstick, or for a shape measured again the yardstick of its moment), the best batch (the best batch of first runs of fresh input), measured again how many times, the worst shape of each pair; ${measured.filter((m) => m.again).length} shapes measured again, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB:\n${rows.map(fmt).join('\n')}`);
        expect(worst.size).toBe(ALL_KINDS.length ** 2);
        expect(measured.every((m) => m.units > 0 && Number.isFinite(m.ratio))).toBe(true);
        expect(over.map(fmt), `shapes over K = ${K} (seed ${SEED})`).toEqual([]);
    }, 1_200_000);
});
