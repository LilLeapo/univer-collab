/**
 * Family "validation" (6 fixed bugs): `validateOp` (02 §6, REQ-M26 .. REQ-M28) and `precheck` (02 §7, REQ-M30)
 * refuse what the spec's tables refuse. Two properties:
 *
 * - format: an operation `validateOp` accepts, given one defect the table of REQ-M27 / REQ-M28 names (a merge of
 *   one cell, a move onto its own block, a row or column key that is not a canonical decimal, a row's or column's
 *   style or a sheet's default style that is a style id instead of a style), is refused;
 * - state: on generated states, `precheck` gives, for every well formed operation drawn with sheet ids that exist or
 *   not and indexes in and out of range, the verdict and the reason of the table of REQ-M30 (a reference written from
 *   that table, below).
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, Json, JsonObject, Op, PropsPatch, Rect } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { genBook, genOp } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { NAME_POOL, newSheetRaw } from '../../../testkit/src/props/shapes';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { applyOp, foldName, MAX_INDEX, precheck, rectsIntersect, validateOp } from '../../src/index';

const SEED = propsSeed(20261218);
const FAMILIES = { families: new Set(['cf', 'dv']) };

// ---------------------------------------------------------------------------------------------------------------
// The precheck table of 02 §7 (REQ-M30), written from the spec text
// ---------------------------------------------------------------------------------------------------------------

const hidden = (v: unknown): boolean => v !== undefined && v !== null && v !== 0;
const nameOfRaw = (raw: JsonObject): string => (typeof raw.name === 'string' && raw.name.length >= 1 && raw.name.length <= 255 ? raw.name : 'Sheet1');
const taken = (book: Book, name: string, except: string): boolean =>
    [...book.sheets].some(([id, s]) => id !== except && typeof s.props.name === 'string' && foldName(s.props.name) === foldName(name));
const otherVisible = (book: Book, except: string): boolean => [...book.sheets].some(([id, s]) => id !== except && !hidden(s.props.hidden));
const area = (r: Rect): number => (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1);
const same = (a: Rect, b: Rect): boolean => a.r0 === b.r0 && a.r1 === b.r1 && a.c0 === b.c0 && a.c1 === b.c1;

function specPrecheck(book: Book, op: Op): string | null {
    if (op.t === 'book.set') return null;
    if (op.t === 'sheet.insert') {
        if (book.sheets.has(op.sheet)) return 'sheet id already exists';
        if (op.index > book.order.length) return 'sheet index out of range';
        if (taken(book, nameOfRaw(op.raw), op.sheet)) return 'sheet name already in use';
        return null;
    }
    if ((op.t === 'opaque' || op.t === 'exclusive') && op.sheet === undefined) return null;
    const s = book.sheets.get(op.sheet!);
    if (!s) return 'sheet does not exist';
    switch (op.t) {
        case 'cells.set':
            for (const r of Object.keys(op.cells)) {
                if (Number(r) >= s.rowCount) return 'row out of range';
                for (const c of Object.keys(op.cells[r]!)) if (Number(c) >= s.colCount) return 'column out of range';
            }
            return null;
        case 'rows.set':
            return Object.keys(op.rows).some((i) => Number(i) >= s.rowCount) ? 'row out of range' : null;
        case 'cols.set':
            return Object.keys(op.cols).some((i) => Number(i) >= s.colCount) ? 'column out of range' : null;
        case 'merges.add':
            for (const r of op.rects) {
                if (area(r) < 2) return 'merge must cover at least two cells';
                if (!(r.r1 < s.rowCount && r.c1 < s.colCount)) return 'merge out of range';
            }
            if (op.rects.some((r) => s.merges.some((m) => rectsIntersect(r, m)))) return 'merge overlaps an existing merge';
            if (op.rects.some((r, i) => op.rects.some((q, j) => i !== j && rectsIntersect(r, q)))) return 'merges in one op overlap';
            return null;
        case 'merges.remove':
            for (let i = 0; i < op.rects.length; i++) {
                const r = op.rects[i]!;
                if (!s.merges.some((m) => same(m, r))) return 'merge does not exist';
                if (op.rects.slice(0, i).some((q) => same(q, r))) return 'duplicate merge in one op';
            }
            return null;
        case 'rows.insert':
            return op.at <= s.rowCount && s.rowCount + op.n <= MAX_INDEX ? null : 'row insert out of range';
        case 'cols.insert':
            return op.at <= s.colCount && s.colCount + op.n <= MAX_INDEX ? null : 'column insert out of range';
        case 'rows.remove':
            return op.at + op.n <= s.rowCount ? null : 'row removal out of range';
        case 'cols.remove':
            return op.at + op.n <= s.colCount ? null : 'column removal out of range';
        case 'rows.move':
            return op.from + op.n <= s.rowCount && op.to <= s.rowCount ? null : 'row move out of range';
        case 'cols.move':
            return op.from + op.n <= s.colCount && op.to <= s.colCount ? null : 'column move out of range';
        case 'sheet.remove':
            if (book.order.indexOf(op.sheet) !== op.index) return 'sheet index does not match its position';
            if (book.order.length < 2) return 'cannot remove the last sheet';
            if (!otherVisible(book, op.sheet)) return 'cannot remove the last visible sheet';
            return null;
        case 'sheet.move':
            return op.to > book.order.length - 1 ? 'sheet index out of range' : null;
        case 'sheet.set':
            if (typeof op.props.name === 'string' && taken(book, op.props.name, op.sheet)) return 'sheet name already in use';
            if (hidden(op.props.hidden) && !otherVisible(book, op.sheet)) return 'cannot hide the last visible sheet';
            return null;
        default:
            return null;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Operations drawn against a state, in range or not
// ---------------------------------------------------------------------------------------------------------------

/** An index around `count`: inside, at it, or just past it. */
function near(rng: Rng, count: number): number {
    return chance(rng, 2, 3) ? rng.int(0, Math.max(0, count - 1)) : count + rng.int(0, 2);
}

function rectNear(rng: Rng, rows: number, cols: number): Rect {
    const r0 = rng.int(0, rows);
    const c0 = rng.int(0, cols);
    return { r0, r1: r0 + rng.int(0, 2), c0, c1: c0 + rng.int(0, 2) };
}

/** An operation on `book`, often invalid on it: a missing sheet, indexes past the end, a taken name, the last visible sheet. */
function anyAgainst(rng: Rng, book: Book): Op {
    if (chance(rng, 1, 3)) {
        const op = genOp(rng, book);
        if (op) return op;
    }
    const sheet = chance(rng, 1, 6) ? pick(rng, ['zz', 'n1', 'missing']) : pick(rng, book.order);
    const s = book.sheets.get(sheet);
    const rows = s?.rowCount ?? 5;
    const cols = s?.colCount ?? 5;
    const kind = pick(rng, ['cells.set', 'rows.set', 'cols.set', 'merges.add', 'merges.remove', 'rows.insert', 'cols.insert', 'rows.remove', 'cols.remove', 'rows.move', 'cols.move', 'sheet.insert', 'sheet.remove', 'sheet.move', 'sheet.set', 'opaque', 'exclusive'] as const);
    switch (kind) {
        case 'cells.set': {
            const cells: { [r: string]: { [c: string]: { c: JsonObject } } } = {};
            for (let k = rng.int(1, 3); k > 0; k--) (cells[String(near(rng, rows))] ??= {})[String(near(rng, cols))] = { c: { v: k, t: 2 } };
            return { t: 'cells.set', sheet, cells };
        }
        case 'rows.set':
            return { t: 'rows.set', sheet, rows: { [String(near(rng, rows))]: { h: 20 } } };
        case 'cols.set':
            return { t: 'cols.set', sheet, cols: { [String(near(rng, cols))]: { w: 30 } } };
        case 'merges.add': {
            const rects = Array.from({ length: rng.int(1, 3) }, () => rectNear(rng, rows, cols)).filter((r) => area(r) >= 2);
            return { t: 'merges.add', sheet, rects: rects.length ? rects : [{ r0: 0, r1: 0, c0: 0, c1: 1 }] };
        }
        case 'merges.remove': {
            const existing = s?.merges ?? [];
            const rects: Rect[] = [];
            for (let k = rng.int(1, 3); k > 0; k--) rects.push(existing.length && chance(rng, 2, 3) ? { ...pick(rng, existing) } : rectNear(rng, rows, cols));
            return { t: 'merges.remove', sheet, rects: rects.filter((r) => area(r) >= 2).length ? rects.filter((r) => area(r) >= 2) : [{ r0: 0, r1: 1, c0: 0, c1: 0 }] };
        }
        case 'rows.insert':
        case 'rows.remove':
            return { t: kind, sheet, at: near(rng, rows), n: rng.int(1, 3) };
        case 'cols.insert':
        case 'cols.remove':
            return { t: kind, sheet, at: near(rng, cols), n: rng.int(1, 3) };
        case 'rows.move':
        case 'cols.move': {
            const count = kind === 'rows.move' ? rows : cols;
            const from = near(rng, count);
            const n = rng.int(1, 2);
            const to = chance(rng, 1, 2) && from > 0 ? rng.int(0, from - 1) : from + n + 1 + rng.int(0, 2);
            return { t: kind, sheet, from, n, to };
        }
        case 'sheet.insert': {
            const id = chance(rng, 1, 4) ? pick(rng, book.order) : pick(rng, ['n1', 'n2']);
            const nm = chance(rng, 1, 3) ? (book.sheets.get(pick(rng, book.order))!.props.name as string).toUpperCase() : pick(rng, NAME_POOL);
            return { t: 'sheet.insert', sheet: id, index: rng.int(0, book.order.length + 1), raw: newSheetRaw(rng, id, nm) };
        }
        case 'sheet.remove':
            return { t: 'sheet.remove', sheet, index: rng.int(0, book.order.length) };
        case 'sheet.move':
            return { t: 'sheet.move', sheet, to: rng.int(0, book.order.length) };
        case 'sheet.set': {
            const props: PropsPatch = {};
            if (chance(rng, 1, 2)) props.name = chance(rng, 1, 2) ? (book.sheets.get(pick(rng, book.order))!.props.name as string).toLowerCase() : pick(rng, NAME_POOL);
            if (chance(rng, 1, 2) || Object.keys(props).length === 0) props.hidden = pick(rng, [0, 1, 2]);
            return { t: 'sheet.set', sheet, props };
        }
        default:
            return kind === 'opaque' ? { t: 'opaque', family: 'cf', sheet, muts: [{ id: 'm', params: 1 }] } : { t: 'exclusive', sheet, muts: [{ id: 'm', params: 1 }] };
    }
}

/** A state of 1 to 4 sheets, some hidden (one stays visible), with merges, from `genBook` and a few sheets more. */
function someState(rng: Rng): Book {
    const book = genBook(rng);
    for (let k = rng.int(0, 6); k > 0; k--) {
        const op = genOp(rng, book, { weights: { 'merges.add': 4, 'sheet.insert': 2, 'sheet.set': 1, 'cells.set': 0, 'rows.set': 0, 'cols.set': 0, 'merges.remove': 0, 'rows.insert': 0, 'cols.insert': 0, 'rows.remove': 0, 'cols.remove': 0, 'rows.move': 0, 'cols.move': 0, 'sheet.remove': 0, 'sheet.move': 0, 'book.set': 0, opaque: 0, exclusive: 0 } });
        if (op) applyOp(book, op);
    }
    return book;
}

describe(`validation: precheck refuses what the table of REQ-M30 refuses (seed ${SEED})`, () => {
    it('REQ-M30: for every well formed operation, on generated states, precheck gives the verdict and the reason of the table (missing sheets, list indexes, row and column bounds, merges, names, the last visible sheet)', () => {
        const kinds = new Map<string, number>();
        check(
            SEED,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = someState(rng);
                for (let k = 0; k < 4; k++) {
                    const op = anyAgainst(rng, book);
                    if (validateOp(op, FAMILIES) !== null) continue;
                    const want = specPrecheck(book, op);
                    const got = precheck(book, op);
                    kinds.set(want ?? 'valid', (kinds.get(want ?? 'valid') ?? 0) + 1);
                    holds(got === want, 'REQ-M30', () => `precheck gave ${show(got)}, the table ${show(want)}, for ${show(op, 800)} on sheets ${show(book.order.map((id) => [id, book.sheets.get(id)!.props.name, book.sheets.get(id)!.props.hidden, book.sheets.get(id)!.rowCount, book.sheets.get(id)!.colCount, book.sheets.get(id)!.merges]), 1500)}`);
                }
            })
        );
        // every reason of the table is reached by the draws
        for (const why of ['valid', 'sheet does not exist', 'sheet id already exists', 'sheet index out of range', 'sheet index does not match its position', 'sheet name already in use', 'cannot hide the last visible sheet', 'row out of range', 'column out of range', 'merge out of range', 'merge overlaps an existing merge', 'merge does not exist', 'row insert out of range', 'column removal out of range', 'row move out of range']) {
            holds((kinds.get(why) ?? 0) > 0, 'generator', () => `no draw reached "${why}": ${show([...kinds])}`);
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The format table of 02 §6 (REQ-M27, REQ-M28)
// ---------------------------------------------------------------------------------------------------------------

type Defect = (rng: Rng) => { op: Op | JsonObject; what: string };

const NOT_CANONICAL = ['01', '00', '1.0', '+1', ' 1', '1 ', '1e1', '-0', '0x1', '', '1_0', '٣'];

const DEFECTS: readonly Defect[] = [
    (rng) => {
        const r = rng.int(0, 9);
        const c = rng.int(0, 9);
        const rects: Rect[] = [{ r0: r, r1: r, c0: c, c1: c }];
        if (chance(rng, 1, 2)) rects.unshift({ r0: 20, r1: 21, c0: 0, c1: 0 });
        return { op: { t: pick(rng, ['merges.add', 'merges.remove'] as const), sheet: 's1', rects }, what: 'a merge of one cell' };
    },
    (rng) => {
        const from = rng.int(0, 9);
        const n = rng.int(1, 4);
        return { op: { t: pick(rng, ['rows.move', 'cols.move'] as const), sheet: 's1', from, n, to: from + rng.int(0, n) }, what: 'a move onto its own block' };
    },
    (rng) => {
        const bad = pick(rng, NOT_CANONICAL);
        const where = rng.int(0, 3);
        if (where === 0) return { op: { t: 'cells.set', sheet: 's1', cells: { [bad]: { 0: { c: { v: 1, t: 2 } } } } }, what: `row key ${show(bad)}` };
        if (where === 1) return { op: { t: 'cells.set', sheet: 's1', cells: { 0: { [bad]: { c: { v: 1, t: 2 } } } } }, what: `column key ${show(bad)}` };
        if (where === 2) return { op: { t: 'rows.set', sheet: 's1', rows: { [bad]: { h: 20 } } }, what: `row index key ${show(bad)}` };
        return { op: { t: 'cols.set', sheet: 's1', cols: { [bad]: { w: 20 } } }, what: `column index key ${show(bad)}` };
    },
    (rng) => {
        const id: Json = pick(rng, ['s1', 'style-1', '0', 'bold']);
        const where = rng.int(0, 2);
        if (where === 0) return { op: { t: 'rows.set', sheet: 's1', rows: { [rng.int(0, 9)]: { s: id } } }, what: 'a row style id' };
        if (where === 1) return { op: { t: 'cols.set', sheet: 's1', cols: { [rng.int(0, 9)]: { s: id } } }, what: 'a column style id' };
        return { op: { t: 'sheet.set', sheet: 's1', props: { defaultStyle: id } }, what: 'a default style id' };
    },
];

/** The same operation without the defect, which the table accepts. */
function repaired(op: JsonObject): JsonObject | undefined {
    const t = op.t;
    if (t === 'merges.add' || t === 'merges.remove') return { ...op, rects: (op.rects as unknown as Rect[]).map((r) => (area(r) < 2 ? { ...r, c1: r.c1 + 1 } : r)) as unknown as Json };
    if (t === 'rows.move' || t === 'cols.move') return { ...op, to: (op.from as number) + (op.n as number) + 1 };
    return undefined;
}

describe(`validation: validateOp refuses what the format table refuses (seed ${SEED})`, () => {
    it('REQ-M27 / REQ-M28: an operation with a merge of one cell, a move onto its own block, a row or column key that is not a canonical decimal, or a style id where a style goes is refused; without the defect it is accepted', () => {
        check(
            SEED + 1,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const { op, what } = pick(rng, DEFECTS)(rng);
                const why = validateOp(op, FAMILIES);
                holds(why !== null, 'REQ-M27 / REQ-M28', () => `validateOp accepted ${what}: ${show(op)}`);
                const fixed = repaired(op as JsonObject);
                if (fixed) holds(validateOp(fixed, FAMILIES) === null, 'generator', () => `the repaired ${show(fixed)} is refused: ${validateOp(fixed, FAMILIES)}`);
            })
        );
    });
});
