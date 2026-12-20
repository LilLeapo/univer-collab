/**
 * What applying a submit costs (02 REQ-M47, §8): `tryApplyOps(S, C, limitCheck)`, as the room calls it, takes at most
 * `y x (APPLY_UNIT x W + CHAR_UNIT x |C|)` of CPU time, where `y` is the yardstick of 05 §14 (./yardstick.ts),
 * `W` the work the budget charged the operations it admitted (`applyWork` and `copyWork`, LIM-13, REQ-M48) and `|C|`
 * the characters of the changeset. With the default limits a submit therefore takes at most
 * `y x (APPLY_UNIT x (MAX_APPLY_WORK + the work of its first operation) + CHAR_UNIT x MAX_FRAME_CHARS)` (the entry a
 * server applies is at most a frame, 05 REQ-P27).
 *
 * The shapes: the calibration of 02 §8 (a column operation on a sheet of one cell a row is the worst a unit), the
 * reviewers' (R6T-A4: renames against 256 sheets with names V8 lowercases slowly; R6T-A5: a merges.add against a
 * million merges at random columns, and a changeset of them the budget turns down), and the copies of copy on write
 * (02 §9: one cell edited on a sheet of a million rows copies the matrix of rows; REQ-M48 charges them). CPU time is
 * this thread's; each shape is the best of its runs after one to warm up, against the faster of the yardsticks
 * measured before and after it, and measured again (after a full collection) while it is near the bound. What this
 * leaves (the first operation, a changeset of edits on several very large sheets turned down): LIM-71. The shapes that
 * make an object a row are bound by memory: a unit of them costs more with a larger live heap (QA2 of round 10: 4.2
 * million rows of one cell, more than operations can make), which the yardstick does not, and it varies with what else
 * the machine is doing in ways its load does not predict: LIM-156.
 *
 * R10T-A1: a column operation the budget turns down after a small first one counts the cells of its sheet until they
 * are more than what is left of the budget (REQ-M45); the rows that count goes through are V in the statement, at
 * `ROW_UNIT` yardsticks each. R10T-A3: a sheet.insert of an object of many keys is applied as it is validated, once.
 * R11T-A2: the chain's hash of an opaque or exclusive operation is of the `canon` text of its mutations, which sorts the
 * keys of every object in them: the characters of those mutations are M in the statement, at `MUTS_UNIT` yardsticks
 * each; a text group of a style and a styled sheet.insert are applied within the statement as it was.
 */
import type { ApplyUsage, Book, Cell, Op, Rect, Sheet } from '../src/index';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
    bookFromJson, bookToJson, cloneBook, diffBook, emptyBook, extractBook, extractSheet, indexKeySalt, limitCheck, MAX_APPLY_WORK, seedIndexKeys, sheetToRaw, tryApplyOps, validateOps,
} from '../src/index';
import { cjk2, key3, manyKeys, STYLE_PLACES } from './keyshapes';
import { cpuNs, yardstick } from './yardstick';

/**
 * yardsticks a unit of work charged: the calibrated worst shape of 02 §8 measures 5.0 to 6.9 run alone and 10.2 with
 * the whole OT test directory running beside it (it allocates a map a row and is bound by memory, the yardstick is not)
 */
const APPLY_UNIT = 16;
/** yardsticks a character of the changeset: measured at most about 1 (renames against 256 sheets, R6T-A4) */
const CHAR_UNIT = 2;
/** 05 LIMITS.MAX_FRAME_CHARS (the protocol package is not a dependency of this one) */
const MAX_FRAME_CHARS = 4 * 1024 * 1024;
/**
 * units of work every call is allowed besides what it is charged (QA1 of the R8 review): the first call on a state just
 * loaded, whose objects are not in the processor's caches, took 0.36 to 0.62 us for an empty changeset (7 to 13 y)
 */
const CALL_WORK = 2;
/**
 * yardsticks a row that a column operation turned down by the budget counts (REQ-M47's V, R10T-A1): reviewer A's a1
 * measured about 0.4 (25 ns a row at y 58-62; 1 000 000 rows of 4 cells in 24.5-28.6 ms) on a state built row by row;
 * through a room, on the state Room.create made, the first such call took 1.7 (90 ns a row), later ones 0.7-1.0
 */
const ROW_UNIT = 4;
/**
 * yardsticks a character of the `muts` of the opaque and exclusive operations (REQ-M47's M, R11T-A2): the chain's hash
 * is of their `canon` text, which sorts the keys of every object in them. One object of many keys of two CJK characters
 * near a frame took 2.15 yardsticks a character of the changeset in all (0.15 beyond CHAR_UNIT; every other shape tried
 * less than CHAR_UNIT, `.review-scratch/r11-ot-fix/probes/opaque-canon.test.ts`, load about 8)
 */
const MUTS_UNIT = 2;
/** the M of REQ-M47: the characters of the JSON text of the muts of the opaque and exclusive operations of `ops` */
const mutsChars = (ops: Op[]): number => ops.reduce((n, op) => n + (op.t === 'opaque' || op.t === 'exclusive' ? JSON.stringify(op.muts).length : 0), 0);
/**
 * the statement of REQ-M47, in nanoseconds, for the yardstick `y`; `visited`, the V of a call that refuses a column
 * operation; `muts`, the M of the changeset (`mutsChars`)
 */
const statement = (y: number, work: number, chars: number, visited = 0, muts = 0): number => y * (APPLY_UNIT * (work + CALL_WORK) + ROW_UNIT * visited + CHAR_UNIT * chars + MUTS_UNIT * muts);

const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));
setFlagsFromString('--expose-gc');
/** a full collection, run only before a shape is measured again */
const gc = runInNewContext('gc') as () => void;
/**
 * A shape measured above this share of the statement is measured again, after a full collection, up to AGAIN more
 * times, keeping the best (the coordinator's note of round 10: one run failed at a load of about 39 and passed alone).
 * One measurement the machine slowed down does not decide; a shape over the statement every time still fails, and the
 * statement stays the same.
 */
const AGAIN_FROM = 0.8;
const AGAIN = 3;

/**
 * REQ-M47's V for a call that refused `ops[index]` with `work` charged: when it is a column operation, the rows its
 * count went through (as applyWork counts, until the cells are more than what is left of the budget), else 0
 */
function rowsCounted(S: Book, ops: Op[], index: number, work: number): number {
    const op = ops[index]!;
    if (op.t !== 'cols.insert' && op.t !== 'cols.remove' && op.t !== 'cols.move') return 0;
    const at = index ? tryApplyOps(S, ops.slice(0, index)) : { ok: true as const, book: S };
    if (!at.ok) throw new Error(at.why);
    const sheet = at.book.sheets.get(op.sheet);
    if (!sheet) return 0;
    const cap = Math.max(0, MAX_APPLY_WORK - work);
    let cells = 0;
    let rows = 0;
    for (const row of sheet.cells.values()) {
        rows++;
        cells += row.size;
        if (cells > cap) break;
    }
    return rows;
}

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

function book(sheets: [string, Sheet][]): Book {
    const b = emptyBook();
    b.props.name = '';
    for (const [id, s] of sheets) {
        b.sheets.set(id, s);
        b.order.push(id);
    }
    return b;
}
/** a sheet with `rows` rows of `perRow` cells (built directly: extraction of a million rows takes seconds) */
function cellsSheet(rows: number, perRow: number, rowCount = rows + 10, colCount = Math.max(perRow + 10, 20)): Sheet {
    const s = extractSheet({ name: 'T', rowCount, columnCount: colCount });
    for (let r = 0; r < rows; r++) {
        const m = new Map<number, Cell>();
        for (let c = 0; c < perRow; c++) m.set(c, { c: { v: c, t: 2 } });
        s.cells.set(r, m);
    }
    return s;
}
/** `m` one-row merges at random columns, between two in the corners (R6T-A5, reviewer A's w1-merges-apply) */
function mergesSheet(m: number): Sheet {
    const r = mulberry(m);
    const s = extractSheet({ name: 'T', rowCount: m + 2, columnCount: 16_384 });
    const merges: Rect[] = [{ r0: 0, r1: 0, c0: 0, c1: 1 }];
    for (let i = 1; i <= m; i++) {
        const c0 = 2 * Math.floor(r() * 8190) + 2;
        merges.push({ r0: i, r1: i, c0, c1: c0 + 1 });
    }
    merges.push({ r0: m + 1, r1: m + 1, c0: 16_382, c1: 16_383 });
    s.merges = merges;
    return s;
}
/** `k` merges.add of two rectangles in free places of the first and the last row: they span every merge */
const spanning = (m: number, k: number): object[] =>
    Array.from({ length: k }, (_, i) => ({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 0, c0: 4 + 2 * i, c1: 5 + 2 * i }, { r0: m + 1, r1: m + 1, c0: 16_378 - 2 * i, c1: 16_379 - 2 * i }] }));
/** 256 sheets named with 250 code units of `ch` */
function named(ch: string, n = 256): Book {
    const sheets: [string, Sheet][] = [];
    for (let i = 1; i <= n; i++) sheets.push([`s${i}`, extractSheet({ name: `${ch.repeat(250)}s${String(i).padStart(4, '0')}`, rowCount: 2, columnCount: 2 })]);
    return book(sheets);
}
const sheetRaw = (id: string, name: string): object => sheetToRaw(extractSheet({ name, rowCount: 2, columnCount: 2 }), id);

interface Shape {
    name: string;
    /** the state and the changeset as its text; what the room's verdict must be */
    make: () => { S: Book; text: string; verdict: string };
}

/**
 * 255 sheets (the most the protocol lets a book have) and the fingerprint chains 64 registered families can leave on
 * every sheet and on the whole book, 16 639 (R7T-A2, reviewer A's a2-apply-shapes)
 */
function chained(): Book {
    const b = book(Array.from({ length: 255 }, (_, i): [string, Sheet] => [`s${i}`, extractSheet({ name: `S${i}`, rowCount: 2, columnCount: 2 })]));
    for (let f = 0; f < 64; f++) {
        b.opaque.set(`family${f}*`, '0123456789abcdef');
        for (let i = 0; i < 255; i++) b.opaque.set(`family${f}@s${i}`, '0123456789abcdef');
    }
    for (let i = 0; i < 255; i++) b.opaque.set(`!@s${i}`, '0123456789abcdef');
    return b;
}
const insertRemove = (k: number): object[] =>
    Array.from({ length: k }, (_, i) => [{ t: 'sheet.insert', sheet: `x${i}`, index: 0, raw: sheetRaw(`x${i}`, `X${i}`) }, { t: 'sheet.remove', sheet: `x${i}`, index: 0 }]).flat();

/** the states, built once each and shared by the shapes that use them */
let rowsOfOne: Book | undefined;
const oneCellRows = (): Book => (rowsOfOne ??= book([['s1', cellsSheet(1_000_000, 1)]]));
/** 1 048 576 rows of 4 cells (reviewer A's a1, 4 194 304 cells, more than the budget), the four cell objects shared */
let rowsOfFour: Book | undefined;
function fourCellRows(): Book {
    // the shapes of the million rows of one cell are done: let them go (the state is about 250 MB)
    rowsOfOne = undefined;
    if (rowsOfFour) return rowsOfFour;
    const s = extractSheet({ name: 'T', rowCount: 1_048_576, columnCount: 20 });
    const four: Cell[] = [0, 1, 2, 3].map((c) => ({ c: { v: c, t: 2 } }));
    for (let r = 0; r < 1_048_576; r++) s.cells.set(r, new Map(four.map((cell, c) => [c, cell])));
    return (rowsOfFour = book([['s1', s]]));
}

/**
 * the budget's verdict on 1 000 pairs of sheet.insert and sheet.remove on 255 sheets and 16 639 chains: each removal
 * walks every chain and is charged for them (REQ-M46, R7T-A2), so the budget turns the changeset down
 */
const SHEET_PAIRS_VERDICT = 'refused at 465';

const SHAPES: Shape[] = [
    // 02 §8: the calibration's worst shape, and its neighbours
    { name: '02 §8: cols.insert on 1 000 000 rows of one cell (the calibrated worst)', make: () => ({ S: oneCellRows(), text: JSON.stringify([{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]), verdict: 'accepted' }) },
    { name: '02 §8: rows.insert on 1 000 000 rows of one cell', make: () => ({ S: oneCellRows(), text: JSON.stringify([{ t: 'rows.insert', sheet: 's1', at: 0, n: 1 }]), verdict: 'accepted' }) },
    // the 40th turned down: the first write also copies the book's map of sheets, one unit (REQ-M51)
    { name: '02 §8: 50 cols.insert on 100 000 rows of one cell (the 40th turned down)', make: () => ({ S: book([['s1', cellsSheet(100_000, 1)]]), text: JSON.stringify(Array.from({ length: 50 }, () => ({ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }))), verdict: 'refused at 39' }) },
    // 02 §9 / REQ-M48: what copy on write copies
    { name: 'REQ-M48: one cell edited on 1 000 000 rows of one cell (copies the matrix of rows)', make: () => ({ S: oneCellRows(), text: JSON.stringify([{ t: 'cells.set', sheet: 's1', cells: { 5: { 0: { c: { v: 2, t: 2 } } } } }]), verdict: 'accepted' }) },
    { name: 'REQ-M48: 4 one-cell edits on 4 sheets of 1 000 000 rows of one cell (the 4th turned down)', make: () => {
        const S = oneCellRows();
        const b = book([1, 2, 3, 4].map((i) => [`s${i}`, { ...S.sheets.get('s1')!, props: { ...S.sheets.get('s1')!.props, name: `T${i}` } }]));
        return { S: b, text: JSON.stringify([1, 2, 3, 4].map((i) => ({ t: 'cells.set', sheet: `s${i}`, cells: { 5: { 0: { c: { v: 2, t: 2 } } } } }))), verdict: 'refused at 3' };
    } },
    { name: 'REQ-M48: one cell edited in each of 122 rows of 16 000 cells (copies the rows)', make: () => ({ S: book([['s1', cellsSheet(122, 16_000, 200, 16_384)]]), text: JSON.stringify([{ t: 'cells.set', sheet: 's1', cells: Object.fromEntries(Array.from({ length: 122 }, (_, r) => [r, { 3: { c: { v: 2, t: 2 } } }])) }]), verdict: 'accepted' }) },
    { name: 'REQ-M48: one row height among 1 000 000 row properties (copies them)', make: () => {
        const s = cellsSheet(0, 0, 1_000_010);
        for (let r = 0; r < 1_000_000; r++) s.rows.set(r, { h: 20 });
        return { S: book([['s1', s]]), text: JSON.stringify([{ t: 'rows.set', sheet: 's1', rows: { 5: { h: 30 } } }]), verdict: 'accepted' };
    } },
    // R8T-A3: many operations writing a structure the changeset has copied already; copyWork charges each copy once,
    // so this holds only if copy on write copies each once (reviewer A's g1-cow-repeat)
    { name: 'R8T-A3: 200 opaque operations on 255 sheets and 16 639 chains (copies the chains once)', make: () => ({ S: chained(), text: JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ t: 'opaque', family: 'family3', muts: [{ id: 'm', params: { a: i } }] }))), verdict: 'accepted' }) },
    { name: 'R8T-A3: 500 one-cell edits in a row of 16 000 cells (copies the row once)', make: () => ({ S: book([['s1', cellsSheet(1, 16_000, 10, 16_384)]]), text: JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ t: 'cells.set', sheet: 's1', cells: { 0: { [i * 7]: { c: { v: -i - 1, t: 2 } } } } }))), verdict: 'accepted' }) },
    { name: 'R8T-A3: 100 one-cell edits on 200 000 rows of one cell (copies the matrix of rows once)', make: () => ({ S: book([['s1', cellsSheet(200_000, 1, 200_010)]]), text: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ t: 'cells.set', sheet: 's1', cells: { [i * 1999]: { 0: { c: { v: -i - 1, t: 2 } } } } }))), verdict: 'accepted' }) },
    { name: 'R8T-A3: 100 row heights among 200 000 row properties (copies them once)', make: () => {
        const s = cellsSheet(0, 0, 200_010);
        for (let r = 0; r < 200_000; r++) s.rows.set(r, { h: 20 });
        return { S: book([['s1', s]]), text: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ t: 'rows.set', sheet: 's1', rows: { [i * 1999]: { h: 30 + i } } }))), verdict: 'accepted' };
    } },
    { name: 'a paste of 200 000 cells as 2 000 cells.set of one row of 100', make:() => ({ S: book([['s1', cellsSheet(0, 0, 3000, 200)]]), text: JSON.stringify(Array.from({ length: 2000 }, (_, r) => ({ t: 'cells.set', sheet: 's1', cells: { [r]: Object.fromEntries(Array.from({ length: 100 }, (_, c) => [c, { c: { v: r * 100 + c, t: 2 } }])) } }))), verdict: 'accepted' }) },
    // R6T-A5: merges at random columns. Within the bound on the weight of the merges of a sheet (02 REQ-M55) a sheet
    // holds at most 104 857 merges of two cells, so the accepted shapes have 100 000; beyond it (a sheet extracted or
    // stored before the bound, REQ-M56) the same merges.add is refused by the bound, which reads the merges only until
    // they weigh more than it, after the budget has charged them (the wrap-up's fix of R15A-B6)
    { name: 'R6T-A5: merges.add of 2 rectangles spanning 100000 merges at random columns (within the bound on merges)', make: () => ({ S: book([['s1', mergesSheet(100_000)]]), text: JSON.stringify(spanning(100_000, 1)), verdict: 'accepted' }) },
    ...[250_000, 1_000_000].map((m): Shape => ({ name: `R6T-A5 / REQ-M56: merges.add of 2 rectangles spanning ${m} merges at random columns (beyond the bound on merges: refused by it)`, make: () => ({ S: book([['s1', mergesSheet(m)]]), text: JSON.stringify(spanning(m, 1)), verdict: 'refused at 0 (merges)' }) })),
    { name: 'R6T-A5: 40 such merges.add on 100 000 merges (the 40th turned down by the budget)', make: () => ({ S: book([['s1', mergesSheet(100_000)]]), text: JSON.stringify(spanning(100_000, 40)), verdict: 'refused at 39' }) },
    { name: 'R6T-A5 / REQ-M56: 6 such merges.add on 1 000 000 merges (the 1st refused by the bound on merges)', make: () => ({ S: book([['s1', mergesSheet(1_000_000)]]), text: JSON.stringify(spanning(1_000_000, 6)), verdict: 'refused at 0 (merges)' }) },
    { name: 'R6T-A5: merges.remove of 10 000 of 1 000 000 merges', make: () => {
        const S = book([['s1', mergesSheet(1_000_000)]]);
        const rects = S.sheets.get('s1')!.merges.filter((_, i) => i % 100 === 1).slice(0, 10_000);
        return { S, text: JSON.stringify([{ t: 'merges.remove', sheet: 's1', rects }]), verdict: 'accepted' };
    } },
    // R6T-A4: names that V8 lowercases through ICU, against every sheet
    ...([['N', 'ASCII'], ['İ', 'U+0130'], ['Σ', 'U+03A3']] as const).map(([ch, label]): Shape => ({
        name: `R6T-A4: 1 000 renames against 256 sheets, names of 255 code units, ${label}`,
        make: () => ({ S: named(ch), text: JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ t: 'sheet.set', sheet: 's1', props: { name: `${ch.repeat(250)}r${String(i).padStart(4, '0')}` } }))), verdict: 'accepted' }),
    })),
    { name: 'R6T-A4: 200 sheet.insert into 56 sheets, names of 255 code units, U+0130', make: () => ({ S: named('İ', 56), text: JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ t: 'sheet.insert', sheet: `n${i}`, index: 0, raw: sheetRaw(`n${i}`, `${'İ'.repeat(250)}n${String(i).padStart(4, '0')}`) }))), verdict: 'accepted' }) },
    // R7T-A2: what a call costs that does not grow with the changeset: the list of sheets and the chains
    { name: 'R7T-A2: book.set of a name on 255 sheets and 16 639 chains', make: () => ({ S: chained(), text: JSON.stringify([{ t: 'book.set', props: { name: 'x' } }]), verdict: 'accepted' }) },
    { name: 'R7T-A2: one cell edited on 255 sheets and 16 639 chains', make: () => ({ S: chained(), text: JSON.stringify([{ t: 'cells.set', sheet: 's7', cells: { 1: { 1: { c: { v: 2, t: 2 } } } } }]), verdict: 'accepted' }) },
    { name: 'R7T-A2: an opaque operation on 255 sheets and 16 639 chains (copies the chains)', make: () => ({ S: chained(), text: JSON.stringify([{ t: 'opaque', family: 'family3', muts: [{ id: 'm', params: { a: 1 } }] }]), verdict: 'accepted' }) },
    { name: 'R7T-A2: one sheet.remove on 255 sheets and 16 639 chains (walks every chain)', make: () => ({ S: chained(), text: JSON.stringify([{ t: 'sheet.remove', sheet: 's9', index: 9 }]), verdict: 'accepted' }) },
    { name: 'R7T-A2: 1 000 x (sheet.insert, sheet.remove) on 255 sheets and 16 639 chains', make: () => ({ S: chained(), text: JSON.stringify(insertRemove(1000)), verdict: SHEET_PAIRS_VERDICT }) },
    { name: 'R6T-A4: 1 000 hide and show of a sheet among 256, the only other visible one last', make: () => {
        const S = named('N');
        for (const id of S.order.slice(1, -1)) S.sheets.get(id)!.props.hidden = 1;
        return { S, text: JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ t: 'sheet.set', sheet: 's1', props: { hidden: i % 2 ? 0 : 1 } }))), verdict: 'accepted' };
    } },
    // R10T-A3 (R10 reviewer A's a2): a sheet.insert of nearly a frame whose row holds one object of many short keys;
    // applying it re-extracted the raw (2.66 to 2.86 times the statement)
    { name: 'R10T-A3: a sheet.insert whose row\'s custom data is one object of 3-character keys, nearly a frame', make: () => ({ S: book([['s1', cellsSheet(1, 1)]]), text: manyKeys('a sheet.insert, one row\'s custom data', key3, MAX_FRAME_CHARS - 4096).text, verdict: 'accepted' }) },
    { name: 'R10T-A3 / QA3: the same with keys of two CJK characters', make: () => ({ S: book([['s1', cellsSheet(1, 1)]]), text: manyKeys('a sheet.insert, one row\'s custom data', cjk2, MAX_FRAME_CHARS - 4096).text, verdict: 'accepted' }) },
    // R11T-A2 (R11 reviewer A's s1): the same object in the places of a style a valid changeset holds, and in a
    // mutation's params. Applying a text group copied it and wrote and sorted six `canon` texts of its colour (2.08 to
    // 2.26 times the statement); a sheet.insert extracted its styles as validation did (2.83); an opaque or exclusive
    // mutation is hashed through the `canon` text of its mutations, which sorts every key (1.36)
    ...(Object.keys(STYLE_PLACES) as (keyof typeof STYLE_PLACES)[]).filter((place) => STYLE_PLACES[place][1] === null).flatMap((place): Shape[] =>
        [['keys of two CJK characters', cjk2] as const, ...(place.includes('normal form (the colour four times)') || place.includes('params') ? [['3-character keys', key3] as const] : [])].map(([kn, key]) => ({
            name: `R11T-A2: ${place}, one object of ${kn}, nearly a frame`,
            make: () => ({ S: book([['s1', cellsSheet(1, 1)]]), text: manyKeys(place, key, MAX_FRAME_CHARS - 4096).text, verdict: 'accepted' }),
        }))),
    // R10T-A1 (R10 reviewer A's a1): after a first operation of one unit, a column operation on 4 194 304 cells is
    // turned down; it counts 1 000 000 rows first (V), 1 404 to 1 728 times the statement without V. Last: their state
    // takes the place of the million rows of one cell
    { name: 'R10T-A1: a tab colour, then cols.insert on 1 048 576 rows of 4 cells (turned down by the budget)', make: () => ({ S: fourCellRows(), text: JSON.stringify([{ t: 'sheet.set', sheet: 's1', props: { tabColor: '#ff0000' } }, { t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]), verdict: 'refused at 1' }) },
    { name: 'R10T-A1: a row height, then cols.insert on 1 048 576 rows of 4 cells (turned down by the budget)', make: () => ({ S: fourCellRows(), text: JSON.stringify([{ t: 'rows.set', sheet: 's1', rows: { 7: { h: 30 } } }, { t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]), verdict: 'refused at 1' }) },
    { name: 'R10T-A1 / QA1: cols.insert alone on 1 048 576 rows of 4 cells (admitted, charged every cell)', make: () => ({ S: fourCellRows(), text: JSON.stringify([{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]), verdict: 'accepted' }) },
];

describe('the CPU time of applying a submit (02 REQ-M47)', () => {
    it('REQ-M47 / REQ-M44 / REQ-M45 / REQ-M46 / REQ-M48 / R6T-A4 / R6T-A5: tryApplyOps with limitCheck takes at most APPLY_UNIT yardsticks a unit of work charged and CHAR_UNIT a character, on every shape', async () => {
        const rows: string[] = [];
        const over: string[] = [];
        const wrong: string[] = [];
        let yard = Infinity;
        for (const shape of SHAPES) {
            await yieldLoop();
            const { S, text, verdict } = shape.make();
            const ops = JSON.parse(text) as Op[];
            expect(validateOps(ops), shape.name).toBeNull();
            // the work the budget charged the operations it admitted, as the room's call computes it
            let usage: ApplyUsage | undefined;
            const r = tryApplyOps(S, ops, (b, op, u) => {
                usage = u;
                return limitCheck(b, op, u);
            });
            const got = r.ok ? 'accepted' : `refused at ${r.index}: ${r.why}`;
            // a refusal is the budget's, or with " (merges)" the bound on the merges of a sheet's (02 REQ-M55)
            const want = verdict === 'accepted' ? verdict : verdict.endsWith(' (merges)') ? `${verdict.slice(0, -' (merges)'.length)}: too many merged cells` : `${verdict}: too many cells, rows and merges moved by one changeset`;
            if (got !== want) wrong.push(`${shape.name}: ${got}`);
            const work = usage?.work ?? 0;
            // REQ-M47's V: the rows a refused column operation counted
            const visited = r.ok ? 0 : rowsCounted(S, ops, r.index, work);
            // REQ-M47's M (R11T-A2)
            const muts = mutsChars(ops);
            let y = yardstick();
            let best = Infinity;
            // calls of a few microseconds (R7T-A2's shapes) are timed in batches: the thread's clock counts whole
            // microseconds, and a few calls leave the code cold
            let batch = 1;
            for (let k = 0, runs = 4; k < runs; k++) {
                await yieldLoop();
                const t0 = cpuNs();
                for (let j = 0; j < batch; j++) tryApplyOps(S, ops, limitCheck);
                const ns = (cpuNs() - t0) / batch;
                if (k > 0) best = Math.min(best, ns);
                // shapes of a second or so: one to warm up and two
                if (k === 0 && ns > 3e8) runs = 3;
                if (k === 0 && ns < 1e5) {
                    for (let j = 0; j < 1000; j++) tryApplyOps(S, ops, limitCheck);
                    batch = 200;
                    runs = 11;
                }
            }
            y = Math.min(y, yardstick());
            let again = 0;
            while (best > AGAIN_FROM * statement(y, work, text.length, visited, muts) && again < AGAIN) {
                again++;
                gc();
                await yieldLoop();
                const t0 = cpuNs();
                for (let j = 0; j < batch; j++) tryApplyOps(S, ops, limitCheck);
                best = Math.min(best, (cpuNs() - t0) / batch);
                y = Math.min(y, yardstick());
            }
            yard = Math.min(yard, y);
            const ratio = best / statement(y, work, text.length, visited, muts);
            const line = `${ratio.toFixed(3).padStart(7)}  ${(best / 1e6).toFixed(1).padStart(7)} ms  ${(best / y / Math.max(1, work)).toFixed(2).padStart(9)} y a unit  work ${String(work).padStart(8)}  V ${String(visited).padStart(7)}  ${String(text.length).padStart(8)} chars${muts ? ` (M ${muts})` : ''}  ${verdict.padEnd(13)} ${shape.name}${again ? ` (measured ${again} more times)` : ''}`;
            rows.push(line);
            if (ratio > 1) over.push(line);
        }
        const worst = statement(yard, MAX_APPLY_WORK, MAX_FRAME_CHARS, 0, MAX_FRAME_CHARS) / 1e9;
        console.log(`REQ-M47: CPU / (y x (${APPLY_UNIT} x (work + ${CALL_WORK}) + ${ROW_UNIT} x V + ${CHAR_UNIT} x chars + ${MUTS_UNIT} x M)), yardstick ${yard.toFixed(1)} ns; the stated worst submit, apart from the work of its first operation: ${worst.toFixed(2)} s\n${rows.join('\n')}`);
        expect(over, 'shapes over the stated cost').toEqual([]);
        expect(wrong, 'verdicts of the budget').toEqual([]);
    }, 600_000);

    it('QA1 (R8 review) / REQ-M47: the first call on a state just loaded costs at most the statement, with its two units a call: tiny changesets, each on 50 fresh states of 255 sheets and 16 639 chains', async () => {
        // a room applies a submit to the state it has just read back (REQ-S55), whose objects no call has touched yet:
        // reviewer A measured 480 ns for an empty changeset there, 2.4 times y x 2 |C| (a1-apply); warm, 80 ns
        const text = JSON.stringify(bookToJson(chained()));
        const fresh = (): Book => bookFromJson(JSON.parse(text) as never);
        const changesets: [string, Op[]][] = [
            ['[] (empty)', []],
            ['book.set of a name', [{ t: 'book.set', props: { name: 'x' } }]],
            ['one cell edited on a sheet', [{ t: 'cells.set', sheet: 's7', cells: { 1: { 1: { c: { v: 3, t: 2 } } } } }]],
            ['sheet.set of a tab colour', [{ t: 'sheet.set', sheet: 's7', props: { tabColor: '#ff0000' } }]],
        ];
        // the code warm, as on a server that has served submits; the states cold
        for (let i = 0; i < 3; i++) {
            const S = fresh();
            for (const [, ops] of changesets) for (let j = 0; j < 2000; j++) tryApplyOps(S, ops, limitCheck);
        }
        const rows: string[] = [];
        const over: string[] = [];
        for (const [name, ops] of changesets) {
            const chars = JSON.stringify(ops).length;
            let usage: ApplyUsage | undefined;
            expect(tryApplyOps(fresh(), ops, (b, op, u) => limitCheck(b, op, (usage = u))).ok).toBe(true);
            const work = usage?.work ?? 0;
            let y = yardstick();
            let first = Infinity;
            for (let round = 0; round < 3 + AGAIN; round++) {
                // measured again, after a full collection, only while near the bound
                if (round >= 3) {
                    if (first <= AGAIN_FROM * statement(y, work, chars)) break;
                    gc();
                }
                // built outside the timed part; each called once
                const states = Array.from({ length: 50 }, fresh);
                await yieldLoop();
                const t0 = cpuNs();
                for (const S of states) tryApplyOps(S, ops, limitCheck);
                first = Math.min(first, (cpuNs() - t0) / states.length);
                if (round >= 2) y = Math.min(y, yardstick());
            }
            const line = `${(first / statement(y, work, chars)).toFixed(3)} of the statement, ${first.toFixed(0)} ns the first call on a fresh state; work ${work}, ${chars} chars, y ${y.toFixed(1)}  ${name}`;
            rows.push(line);
            if (first > statement(y, work, chars)) over.push(line);
        }
        console.log(`REQ-M47, the first call on a state just loaded:\n${rows.join('\n')}`);
        expect(over).toEqual([]);
    }, 600_000);

    it('R9T-A1 / REQ-M54 / REQ-M47 / REQ-M45: the first call that looks at the names, on a state just read back or recoloured, costs at most the statement: renames, sheet.insert, hiding and removing, accepted and refused', async () => {
        // reviewer A's a1, a2, a2b: 255 sheets named with 255 code units; on a state just read back the first rename
        // folded every other name (U+0130: 1.68 times the statement accepted, 14.6 times refused and charged nothing)
        const N = 255;
        const nameOf = (ch: string, i: number): string => ch.repeat(251) + String(i).padStart(4, '0');
        /** the ways a state is read or made anew: a room reads its document back and a session its welcome (bookFromJson), the session's editor copies it (cloneBook), a host's workbook is extracted (extractBook), a changeset replaces every sheet's properties (a tab colour on each) */
        const ways: [string, (b: Book) => () => Book][] = [
            ['bookFromJson', (b) => {
                const text = JSON.stringify(bookToJson(b));
                return () => bookFromJson(JSON.parse(text) as never);
            }],
            ['cloneBook of bookFromJson', (b) => {
                const text = JSON.stringify(bookToJson(b));
                return () => cloneBook(bookFromJson(JSON.parse(text) as never));
            }],
            ['extractBook', (b) => {
                const text = JSON.stringify({ name: 'B', sheetOrder: b.order, sheets: Object.fromEntries(b.order.map((id) => [id, sheetToRaw(b.sheets.get(id)!, id)])) });
                return () => extractBook(JSON.parse(text) as never);
            }],
            ['every sheet recoloured after bookFromJson', (b) => {
                const text = JSON.stringify(bookToJson(b));
                const colour = b.order.map((id): Op => ({ t: 'sheet.set', sheet: id, props: { tabColor: '#00ff00' } }));
                return () => {
                    const r = tryApplyOps(bookFromJson(JSON.parse(text) as never), colour);
                    if (!r.ok) throw new Error(r.why);
                    return r.book;
                };
            }],
        ];
        const lines: string[] = [];
        const over: string[] = [];
        const wrong: string[] = [];
        /** the verdict and the first call of `ops` on states `read` makes, against the statement */
        const measure = async (label: string, read: () => Book, ops: Op[], verdict: string): Promise<void> => {
            const chars = JSON.stringify(ops).length;
            let usage: ApplyUsage | undefined;
            const r = tryApplyOps(read(), ops, (b, op, u) => limitCheck(b, op, (usage = u)));
            const got = r.ok ? 'accepted' : r.why;
            if (got !== verdict) wrong.push(`${label}: ${got}`);
            const work = usage?.work ?? 0;
            // REQ-M47: a call that refuses an operation pays besides the sheets of the state it refuses it on
            const refused = r.ok ? 0 : N;
            // the code warm, as on a server that has served submits; the states cold
            for (let i = 0; i < 2; i++) {
                const S = read();
                for (let j = 0; j < 300; j++) tryApplyOps(S, ops, limitCheck);
            }
            let y = yardstick();
            let first = Infinity;
            for (let round = 0; round < 3 + AGAIN; round++) {
                // measured again, after a full collection, only while near the bound
                if (round >= 3) {
                    if (first <= AGAIN_FROM * statement(y, work + refused, chars)) break;
                    gc();
                }
                // built outside the timed part; each called once
                const states = Array.from({ length: 16 }, read);
                await yieldLoop();
                const t0 = cpuNs();
                for (const S of states) tryApplyOps(S, ops, limitCheck);
                first = Math.min(first, (cpuNs() - t0) / states.length);
                if (round >= 2) y = Math.min(y, yardstick());
            }
            const bound = statement(y, work + refused, chars);
            const line = `${(first / bound).toFixed(3)} of the statement, ${(first / 1e3).toFixed(1)} us the first call; W ${work}, R ${refused}, ${chars} chars, y ${y.toFixed(1)}  ${label}`;
            lines.push(line);
            if (first > bound) over.push(line);
        };
        for (const ch of ['İ', 'N']) {
            const visible = book(Array.from({ length: N }, (_, i): [string, Sheet] => [`s${i}`, extractSheet({ name: nameOf(ch, i), rowCount: 2, columnCount: 2 })]));
            const lastVisible = cloneBook(visible);
            for (const id of lastVisible.order.slice(1)) lastVisible.sheets.get(id)!.props = { ...lastVisible.sheets.get(id)!.props, hidden: 1 };
            const taken = nameOf(ch, N - 1);
            const shapes: [string, Book, Op[], string][] = [
                ['an accepted rename', visible, [{ t: 'sheet.set', sheet: 's7', props: { name: nameOf(ch, 9999) } }], 'accepted'],
                ['a rename to the last sheet\'s name, refused', visible, [{ t: 'sheet.set', sheet: 's0', props: { name: taken } }], 'sheet name already in use'],
                ['a sheet.insert of the last sheet\'s name, refused', visible, [{ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetRaw('n', taken) as never }], 'sheet name already in use'],
                ['hiding the only visible sheet, refused', lastVisible, [{ t: 'sheet.set', sheet: 's0', props: { hidden: 1 } }], 'cannot hide the last visible sheet'],
                ['removing the only visible sheet, refused', lastVisible, [{ t: 'sheet.remove', sheet: 's0', index: 0 }], 'cannot remove the last visible sheet'],
            ];
            for (const [shape, from, ops, verdict] of shapes) {
                expect(validateOps(ops), shape).toBeNull();
                for (const [way, reader] of ways) await measure(`${ch === 'N' ? 'ASCII' : 'U+0130'}, ${way}: ${shape}`, reader(from), ops, verdict);
            }
        }
        // R10T-A4 (R10 reviewer A's p1): a host's workbook whose sheets all have one name; extractBook renames every one
        // but the first (REQ-M23) and must give each renamed sheet its fold again (REQ-M54). Without it the first call
        // folded 254 names (R10MA1: 1.74 times the statement accepted, 3.05 refused)
        for (const ch of ['İ', 'N']) {
            const text = JSON.stringify({
                name: 'B',
                sheetOrder: Array.from({ length: N }, (_, i) => `s${i}`),
                sheets: Object.fromEntries(Array.from({ length: N }, (_, i) => [`s${i}`, { id: `s${i}`, name: ch.repeat(255), rowCount: 2, columnCount: 2 }])),
            });
            const read = (): Book => extractBook(JSON.parse(text) as never);
            const probe = read();
            const names = probe.order.map((id) => probe.sheets.get(id)!.props.name as string);
            expect(new Set(names).size, 'extractBook makes the names unique').toBe(N);
            expect(names.filter((n) => n !== ch.repeat(255)).length, 'sheets extractBook renamed').toBe(N - 1);
            const taken = names[N - 1]!;
            const shapes: [string, Op[], string][] = [
                ['a rename to the last sheet\'s name, refused', [{ t: 'sheet.set', sheet: 's0', props: { name: taken } }], 'sheet name already in use'],
                ['a sheet.insert of the last sheet\'s name, refused', [{ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetRaw('n', taken) as never }], 'sheet name already in use'],
                ['an accepted rename', [{ t: 'sheet.set', sheet: 's7', props: { name: ch.repeat(250) + 'zzzzz' } }], 'accepted'],
            ];
            for (const [shape, ops, verdict] of shapes) {
                expect(validateOps(ops), shape).toBeNull();
                await measure(`R10T-A4, ${ch === 'N' ? 'ASCII' : 'U+0130'}, extractBook of ${N} sheets of one name: ${shape}`, read, ops, verdict);
            }
        }
        console.log(`R9T-A1 / REQ-M47, the first call that looks at the names or the visible sheets:\n${lines.join('\n')}`);
        expect(wrong, 'verdicts').toEqual([]);
        expect(over, 'first calls over the statement').toEqual([]);
    }, 600_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// R7T-A1 / REQ-M50: row indexes chosen to share a bucket of V8's hash tables
// ---------------------------------------------------------------------------------------------------------------------

/** V8's ComputeUnseededHash (src/utils/utils.h): the hash of a small integer key of a Map or a Set */
function unseeded(key: number): number {
    let h = key >>> 0;
    h = (~h + (h << 15)) >>> 0;
    h = (h ^ (h >>> 12)) >>> 0;
    h = (h + (h << 2)) >>> 0;
    h = (h ^ (h >>> 4)) >>> 0;
    h = Math.imul(h, 2057) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return h & 0x3fffffff;
}
const RANGE = 1_000_000;
/** `n` rows below `range` whose keys, stored with `salt`, fall in bucket 0 of a table of 512 buckets (and of every smaller one) */
function collidingRows(n: number, salt: number, range = RANGE): number[] {
    const out: number[] = [];
    for (let k = 0; k < range && out.length < n; k++) if ((unseeded(k ^ salt) & 511) === 0) out.push(k);
    expect(out.length).toBe(n);
    return out;
}
function randomRows(n: number, seed: number): number[] {
    const rnd = mulberry(seed);
    const seen = new Set<number>();
    while (seen.size < n) seen.add(Math.floor(rnd() * RANGE));
    return [...seen].sort((a, b) => a - b);
}
/** one cell in column 0 and a row height on each row (the maps are made with the salt of the time) */
function rowsSheet(rows: number[]): Sheet {
    const s = extractSheet({ name: 'T', rowCount: 1_048_000, columnCount: 20 });
    for (const r of rows) {
        s.cells.set(r, new Map<number, Cell>([[0, { c: { v: r, t: 2 } }]]));
        s.rows.set(r, { h: 20 });
    }
    return s;
}
const cellsOf = (rows: number[]): Op => JSON.parse(`{"t":"cells.set","sheet":"s1","cells":{${rows.map((r) => `"${r}":{"0":{"c":{"v":1,"t":2}}}`).join(',')}}}`) as Op;
function rowShapes(rows: number[]): [string, () => Book, Op[]][] {
    const full = (): Book => book([['s1', rowsSheet(rows)]]);
    const ends: Op[] = [];
    for (let i = 0; i < 20; i++) ends.push({ t: 'rows.insert', sheet: 's1', at: RANGE, n: 1 }, { t: 'rows.remove', sheet: 's1', at: RANGE, n: 1 });
    const cellData: Record<string, Record<string, unknown>> = {};
    for (const r of rows) cellData[r] = { 0: { v: r, t: 2 } };
    return [
        ['cols.insert at 0 (copies the matrix, sets every row anew)', full, [{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]],
        ['200 cols.insert at 0', full, Array.from({ length: 200 }, (): Op => ({ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }))],
        ['rows.insert / rows.remove past the last row, 40 operations (each rebuilds the matrix and the row properties)', full, ends],
        ['cells.set of one cell into each row of an empty sheet (builds the matrix)', () => book([['s1', rowsSheet([])]]), [cellsOf(rows)]],
        ['cells.set of one cell into one row (copies the matrix, as every later edit of the sheet does)', full, [cellsOf([rows[rows.length >> 1]!])]],
        ['rows.set of {h: 21} on each row (copies the row properties)', full, [JSON.parse(`{"t":"rows.set","sheet":"s1","rows":{${rows.map((r) => `"${r}":{"h":21}`).join(',')}}}`) as Op]],
        ['sheet.insert of a sheet with one cell in each row (extraction builds the matrix)', full, [{ t: 'sheet.insert', sheet: 's2', index: 1, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: 1_048_000, columnCount: 20, cellData } as never), 's2') }]],
    ];
}
/** tryApplyOps with limitCheck on a state built anew for each run: the first run on it (every submit's case) and the best of the runs */
async function applyCost(make: () => Book, ops: Op[], runs = 4): Promise<{ first: number; best: number; work: number; chars: number }> {
    expect(validateOps(ops)).toBeNull();
    const chars = JSON.stringify(ops).length;
    let first = 0;
    let best = Infinity;
    let work = 0;
    for (let k = 0; k < runs; k++) {
        const S = make();
        await yieldLoop();
        let usage: ApplyUsage | undefined;
        const t0 = cpuNs();
        const r = tryApplyOps(S, ops, (b, op, u) => {
            usage = u;
            return limitCheck(b, op, u);
        });
        const ns = cpuNs() - t0;
        expect(r.ok).toBe(true);
        work = usage?.work ?? 0;
        if (k === 0) first = ns;
        best = Math.min(best, ns);
    }
    return { first, best, work, chars };
}
/** best of `runs` of `f`, in ns */
async function bestOf(f: () => unknown, runs = 5): Promise<number> {
    let best = Infinity;
    for (let k = 0; k < runs; k++) {
        await yieldLoop();
        const t0 = cpuNs();
        f();
        best = Math.min(best, cpuNs() - t0);
    }
    return best;
}
/** a random salt for the process, as a host gives one (REQ-M50), never 0 */
const SALT = 1 + Math.floor(Math.random() * (2 ** 30 - 1));
/** what a colliding shape may cost against the same shape on random rows: well under the 3 to 46 times of R7T-A1 */
const CONTROL_FACTOR = 3;
/** absolute slack for the smallest shapes (tens of microseconds), whose ratio a scheduler tick can double */
const SLACK_NS = 300_000;

describe('row indexes chosen to share a bucket of V8 hash tables (02 REQ-M50, R7T-A1)', () => {
    it('R7T-A1 / REQ-M50 / REQ-M47: on the rows reviewer A chose, each shape costs at most the statement and about what it costs on random rows', async () => {
        // optional calls: the same test runs on the code before REQ-M50 (fail first)
        seedIndexKeys?.(SALT);
        if (indexKeySalt) expect(indexKeySalt()).toBe(SALT);
        const lines: string[] = [`salt ${SALT}`];
        const over: string[] = [];
        // reviewer A's rows: colliding as the keys are without a salt (the salt is 0 there)
        const chosen = collidingRows(1900, 0);
        const control = randomRows(1900, 7);
        for (let i = 0, shapes = rowShapes(chosen), others = rowShapes(control); i < shapes.length; i++) {
            const [name, make, ops] = shapes[i]!;
            const y0 = yardstick();
            const c = await applyCost(make, ops, name.startsWith('200') ? 3 : 4);
            const r = await applyCost(others[i]![1], others[i]![2], name.startsWith('200') ? 3 : 4);
            const y = Math.min(y0, yardstick());
            const bound = statement(y, c.work, c.chars);
            const line = `${(c.best / bound).toFixed(3)} of the statement (first run ${(c.first / bound).toFixed(3)}); ${(c.best / 1e3).toFixed(0)} us against ${(r.best / 1e3).toFixed(0)} us on random rows (${(c.best / r.best).toFixed(2)} x); work ${c.work}  ${name}`;
            lines.push(line);
            if (c.best > bound || c.best > CONTROL_FACTOR * r.best + SLACK_NS) over.push(line);
        }
        console.log(`R7T-A1, 1 900 rows chosen to collide without a salt, with the salt of the process:\n${lines.join('\n')}`);
        expect(over, 'shapes over the statement, or over CONTROL_FACTOR x the same shape on random rows').toEqual([]);
    }, 600_000);

    it('R7T-A1 / REQ-M50 / LIM-83: the salt is what protects: rows chosen to collide with the salt itself (an attacker who knows it) are as slow as reviewer A\'s were', async () => {
        seedIndexKeys?.(SALT);
        // about 2 045 such rows below 1 047 000 for any salt; 1 800 leaves more than five standard deviations
        const known = collidingRows(1800, SALT, 1_047_000);
        const control = randomRows(1800, 11);
        const [name, make, ops] = rowShapes(known)[0]!;
        const c = await applyCost(make, ops);
        const r = await applyCost(rowShapes(control)[0]![1], ops);
        console.log(`R7T-A1, rows colliding with the salt ${SALT}: ${(c.best / 1e3).toFixed(0)} us against ${(r.best / 1e3).toFixed(0)} us on random rows (${(c.best / r.best).toFixed(1)} x), ${name}`);
        expect(c.best, 'the construction collides').toBeGreaterThan(5 * r.best);
    }, 600_000);

    it('R7T-A1 / REQ-M50: loading and copying a state with such rows (bookFromJson, extractBook, cloneBook, diffBook) costs about what random rows cost', async () => {
        seedIndexKeys?.(SALT);
        const lines: string[] = [];
        const over: string[] = [];
        const chosen = book([['s1', rowsSheet(collidingRows(1900, 0))]]);
        const random = book([['s1', rowsSheet(randomRows(1900, 13))]]);
        const snapshot = (b: Book): Record<string, unknown> => {
            const s = b.sheets.get('s1')!;
            const cellData: Record<string, Record<string, unknown>> = {};
            s.cells.forEach((row, r) => (cellData[r] = { 0: { v: row.get(0)!.c!.v, t: 2 } }));
            return { name: 'B', sheetOrder: ['s1'], sheets: { s1: { id: 's1', name: 'T', rowCount: 1_048_000, columnCount: 20, cellData } } };
        };
        const cases: [string, (b: Book) => () => unknown][] = [
            ['bookFromJson (the room loads a snapshot, the session a welcome)', (b) => { const j = JSON.parse(JSON.stringify(bookToJson(b))) as never; return () => bookFromJson(j); }],
            ['extractBook (a snapshot given to the server)', (b) => { const j = snapshot(b) as never; return () => extractBook(j); }],
            ['cloneBook', (b) => () => cloneBook(b)],
            ['diffBook against an empty sheet', (b) => { const e = book([['s1', rowsSheet([])]]); return () => diffBook(e, b); }],
        ];
        for (const [name, f] of cases) {
            const c = await bestOf(f(chosen));
            const r = await bestOf(f(random));
            const line = `${(c / 1e3).toFixed(0)} us against ${(r / 1e3).toFixed(0)} us on random rows (${(c / r).toFixed(2)} x)  ${name}`;
            lines.push(line);
            if (c > CONTROL_FACTOR * r + SLACK_NS) over.push(line);
        }
        console.log(`R7T-A1, the other places that build the maps, salt ${SALT}:\n${lines.join('\n')}`);
        expect(over).toEqual([]);
    }, 600_000);
});
