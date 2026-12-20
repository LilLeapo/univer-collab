/**
 * Operational transformation of canonical operations (spec 03).
 *
 * transform(a, b): `a` is FIRST (earlier in server order), `b` is SECOND. Both are defined on the same state.
 * The result satisfies TP1:  apply(apply(S, a), b1) == apply(apply(S, b), a1).
 * A conflict means there is no rule for the pair: the caller rejects the second side.
 */
import type { JsonObject } from './json';
import type { CellPatch, CellsPatch, IndexedPatch, Op, OpKind, OpOf, PropsPatch, Rect, SheetId } from './types';
import { sameName } from './fold';
import { sheetNameOf } from './extract';
import { hashStr } from './json';
import { keyedObject } from './keyed';
import { actionOf, adjustRect, intersectingFlags, isRowAxis, isStructOp, mapIndex, rectKey, type StructOp } from './struct';
import { MAX_SHEET_NAME_LENGTH } from './types';

export interface ConflictInfo {
    rule: string;
    a: OpKind;
    b: OpKind;
    reason: string;
}

export type TransformResult = { a1: Op[]; b1: Op[]; conflict?: undefined } | { conflict: ConflictInfo; a1?: undefined; b1?: undefined };

/**
 * A conflict, thrown from a rule to `transform` and from a pair to the grid. Not an `Error`: V8 captures the stack of
 * an `Error` when it is made, and in a process whose transform code is optimised and inlined that took 20 to 60 us
 * (two of them a conflict), more than the `SEQ_WORK` that pays for the conflict (05 REQ-P35 point 1; R7 QA2, QB5).
 * Throwing an object that is not an `Error` captures nothing.
 */
class Conflict {
    constructor(readonly info: ConflictInfo) {}
}

function conflict(rule: string, a: Op, b: Op, reason: string): never {
    throw new Conflict({ rule, a: a.t, b: b.t, reason });
}

/** Longest prefix of a name that dedupeName keeps: the suffix `_xxxx` must fit in MAX_SHEET_NAME_LENGTH. */
const DEDUPE_KEEP = MAX_SHEET_NAME_LENGTH - 5;

/**
 * T-P3: the name a sheet takes when a concurrent operation gives another sheet the same name. The name is cut
 * to 250 code units first, one less when that would split a surrogate pair, so the result is a valid name (R2T-2).
 */
export function dedupeName(name: string, sheetId: string): string {
    let keep = name;
    if (keep.length > DEDUPE_KEEP) {
        const high = keep.charCodeAt(DEDUPE_KEEP - 1);
        keep = keep.slice(0, high >= 0xd800 && high <= 0xdbff ? DEDUPE_KEEP - 1 : DEDUPE_KEEP);
    }
    return `${keep}_${hashStr(sheetId).slice(0, 4)}`;
}

/** Sheet an op is scoped to; undefined for workbook-scoped ops. */
export function sheetOf(op: Op): SheetId | undefined {
    return op.t === 'book.set' ? undefined : op.sheet;
}

const same = (a: Op, b: Op): TransformResult => ({ a1: [a], b1: [b] });

export function isHiddenValue(v: unknown): boolean {
    return v !== undefined && v !== null && v !== 0;
}

/** The sheet an op takes out of view (by hiding or removing it), if any. A workbook must keep one visible sheet. */
export function sheetTakenOutOfView(op: Op): SheetId | undefined {
    if (op.t === 'sheet.remove') return op.sheet;
    if (op.t === 'sheet.set' && isHiddenValue(op.props.hidden)) return op.sheet;
    return undefined;
}

// ---------------------------------------------------------------------------
// LWW helpers
// ---------------------------------------------------------------------------

/**
 * Remove from `mine` every key that `theirs` writes. Returns undefined when nothing is left, `mine` itself when
 * nothing is removed. What is left is built as a dictionary from the start (an object that lost a property that was
 * not its last, which V8 keeps as a dictionary from then on): built key by key in the order of `mine`, V8 made a new
 * hidden class for every order of keys it had not seen, and a server meets every input once (R6T-A3: style entries in
 * a different order in every cell took 1.9 to 2.8 times the yardstick a unit on a first run, 0.6 to 1.2 on a second).
 * The keys are names of properties or style entries, never indexes (02 REQ-M40).
 */
function dropKeys(mine: PropsPatch, theirs: PropsPatch): PropsPatch | undefined {
    const keys = Object.keys(mine);
    let hit = 0;
    for (const k of keys) if (Object.prototype.hasOwnProperty.call(theirs, k)) hit++;
    if (hit === 0) return mine;
    if (hit === keys.length) return undefined;
    const out: PropsPatch = { a: null, b: null };
    delete out.a;
    delete out.b;
    for (const k of keys) if (!Object.prototype.hasOwnProperty.call(theirs, k)) out[k] = mine[k]!;
    return out;
}

function dropIndexed(mine: IndexedPatch, theirs: IndexedPatch): IndexedPatch | undefined {
    const keys: string[] = [];
    const kept: PropsPatch[] = [];
    for (const i of Object.keys(mine)) {
        const t = theirs[i];
        const k = t ? dropKeys(mine[i]!, t) : mine[i]!;
        if (k) {
            keys.push(i);
            kept.push(k);
        }
    }
    return keys.length ? keyedObject(keys, kept) : undefined;
}

function dropCell(mine: CellPatch, theirs: CellPatch): CellPatch | undefined {
    const out: CellPatch = {};
    let n = 0;
    if (mine.c !== undefined && theirs.c === undefined) {
        out.c = mine.c;
        n++;
    }
    if (mine.x !== undefined && theirs.x === undefined) {
        out.x = mine.x;
        n++;
    }
    if (mine.s !== undefined) {
        const s = theirs.s ? dropKeys(mine.s, theirs.s) : mine.s;
        if (s && Object.keys(s).length) {
            out.s = s;
            n++;
        }
    }
    return n ? out : undefined;
}

function dropCells(mine: CellsPatch, theirs: CellsPatch): CellsPatch | undefined {
    const rows: string[] = [];
    const kept: { [c: string]: CellPatch }[] = [];
    for (const r of Object.keys(mine)) {
        const tr = theirs[r];
        const mr = mine[r]!;
        if (!tr) {
            rows.push(r);
            kept.push(mr);
            continue;
        }
        const cols: string[] = [];
        const cells: CellPatch[] = [];
        for (const c of Object.keys(mr)) {
            const tc = tr[c];
            const k = tc ? dropCell(mr[c]!, tc) : mr[c]!;
            if (k) {
                cols.push(c);
                cells.push(k);
            }
        }
        if (cols.length) {
            rows.push(r);
            kept.push(keyedObject(cols, cells));
        }
    }
    return rows.length ? keyedObject(rows, kept) : undefined;
}

// ---------------------------------------------------------------------------
// Remapping content ops through a structural op (T-S1)
// ---------------------------------------------------------------------------

function remapKeys<T>(obj: { [k: string]: T }, op: StructOp): { [k: string]: T } | undefined {
    const keys: string[] = [];
    const values: T[] = [];
    for (const k of Object.keys(obj)) {
        const ni = mapIndex(op, Number(k));
        if (ni !== null) {
            keys.push(String(ni));
            values.push(obj[k]!);
        }
    }
    return keys.length ? keyedObject(keys, values) : undefined;
}

/** Rewrite a content op so that it means the same thing after `s` has been applied. */
function remapContent(o: Op, s: StructOp): Op[] {
    const rowAxis = isRowAxis(s);
    switch (o.t) {
        case 'cells.set': {
            let cells: CellsPatch | undefined;
            if (rowAxis) {
                cells = remapKeys(o.cells, s);
            } else {
                // every row is rebuilt (05 REQ-P25: the meter counts rows)
                const rows: string[] = [];
                const kept: { [c: string]: CellPatch }[] = [];
                for (const r of Object.keys(o.cells)) {
                    const row = remapKeys(o.cells[r]!, s);
                    if (row) {
                        rows.push(r);
                        kept.push(row);
                    }
                }
                if (rows.length) cells = keyedObject(rows, kept);
            }
            return cells ? [{ t: 'cells.set', sheet: o.sheet, cells }] : [];
        }
        case 'rows.set': {
            if (!rowAxis) return [o];
            const rows = remapKeys(o.rows, s);
            return rows ? [{ t: 'rows.set', sheet: o.sheet, rows }] : [];
        }
        case 'cols.set': {
            if (rowAxis) return [o];
            const cols = remapKeys(o.cols, s);
            return cols ? [{ t: 'cols.set', sheet: o.sheet, cols }] : [];
        }
        case 'merges.add':
        case 'merges.remove': {
            const rects: Rect[] = [];
            for (const r of o.rects) {
                const nr = adjustRect(s, r);
                if (nr) rects.push(nr);
            }
            return rects.length ? [{ t: o.t, sheet: o.sheet, rects }] : [];
        }
        default:
            return [o];
    }
}

// ---------------------------------------------------------------------------
// Structural x structural on the same axis (T-S2, T-S3, T-S4)
// ---------------------------------------------------------------------------

type InsOp = OpOf<'rows.insert'> | OpOf<'cols.insert'>;
type RemOp = OpOf<'rows.remove'> | OpOf<'cols.remove'>;

function insertVsRemove(p: InsOp, q: RemOp): { p1: Op[]; q1: Op[] } {
    const i = p.at;
    const n = p.n;
    const j = q.at;
    const m = q.n;
    if (i <= j) return { p1: [p], q1: [{ ...q, at: j + n }] };
    if (i >= j + m) return { p1: [{ ...p, at: i - m }], q1: [q] };
    // insertion point strictly inside the removed range: keep the new rows, split the removal
    return {
        p1: [{ ...p, at: j }],
        q1: [
            { ...q, at: i + n, n: j + m - i },
            { ...q, at: j, n: i - j },
        ],
    };
}

/** What is left of removal x after removal y has happened. */
function removeVsRemove(x: RemOp, y: RemOp): Op[] {
    const xs = x.at;
    const xe = x.at + x.n;
    const ys = y.at;
    const ye = y.at + y.n;
    const overlap = Math.max(0, Math.min(xe, ye) - Math.max(xs, ys));
    const left = x.n - overlap;
    if (left === 0) return [];
    const at = xs < ys ? xs : xs >= ye ? xs - y.n : ys;
    return [{ ...x, at, n: left }];
}

function structVsStruct(a: StructOp, b: StructOp): TransformResult {
    if (isRowAxis(a) !== isRowAxis(b)) return same(a, b);
    const ka = actionOf(a);
    const kb = actionOf(b);
    if (ka === 'move' || kb === 'move') conflict('T-S6', a, b, 'a move is concurrent with another structural change on the same axis');
    if (ka === 'insert' && kb === 'insert') {
        const x = a as InsOp;
        const y = b as InsOp;
        return {
            a1: [{ ...x, at: x.at <= y.at ? x.at : x.at + y.n }],
            b1: [{ ...y, at: y.at < x.at ? y.at : y.at + x.n }],
        };
    }
    if (ka === 'insert' && kb === 'remove') {
        const r = insertVsRemove(a as InsOp, b as RemOp);
        return { a1: r.p1, b1: r.q1 };
    }
    if (ka === 'remove' && kb === 'insert') {
        const r = insertVsRemove(b as InsOp, a as RemOp);
        return { a1: r.q1, b1: r.p1 };
    }
    return { a1: removeVsRemove(a as RemOp, b as RemOp), b1: removeVsRemove(b as RemOp, a as RemOp) };
}

// ---------------------------------------------------------------------------
// Names (T-P3)
// ---------------------------------------------------------------------------

function nameSetBy(op: Op): string | undefined {
    if (op.t === 'sheet.set') {
        const n = op.props.name;
        return typeof n === 'string' ? n : undefined;
    }
    // the name the new sheet gets, the same one precheck tests (R2T-1)
    if (op.t === 'sheet.insert') return sheetNameOf(op.raw);
    return undefined;
}

function withName<T extends OpOf<'sheet.set'> | OpOf<'sheet.insert'>>(op: T, name: string): T {
    if (op.t === 'sheet.set') return { ...op, props: { ...op.props, name } } as T;
    return { ...op, raw: { ...(op.raw as JsonObject), name } } as T;
}

// ---------------------------------------------------------------------------
// Pair transform
// ---------------------------------------------------------------------------

function isBookScopeOpaque(op: Op): boolean {
    return (op.t === 'opaque' || op.t === 'exclusive') && op.sheet === undefined;
}

function pair(a: Op, b: Op): TransformResult {
    // --- exclusive (T-E1, T-E2) -------------------------------------------------
    if (a.t === 'exclusive' || b.t === 'exclusive') {
        const e = a.t === 'exclusive' ? a : (b as OpOf<'exclusive'>);
        const o = a.t === 'exclusive' ? b : a;
        if (e.sheet === undefined || (o.t === 'exclusive' && o.sheet === undefined)) {
            conflict('T-E2', a, b, 'a workbook-wide exclusive operation is concurrent with another change');
        }
        if (o.t === 'sheet.remove' && o.sheet === e.sheet) {
            return a === e ? { a1: [], b1: [b] } : { a1: [a], b1: [] };
        }
        if (isBookScopeOpaque(o)) conflict('T-E1', a, b, 'an exclusive operation is concurrent with a workbook-wide plugin change');
        if (sheetOf(o) === e.sheet) conflict('T-E1', a, b, 'an exclusive operation is concurrent with another change on the same sheet');
        return same(a, b);
    }

    // --- visibility (T-V1) ------------------------------------------------------
    // Each side may take a different sheet out of view (hide or remove it). Each is fine alone, but together
    // they can leave the workbook without a visible sheet, which Univer cannot represent.
    {
        const va = sheetTakenOutOfView(a);
        const vb = sheetTakenOutOfView(b);
        if (va !== undefined && vb !== undefined && va !== vb) {
            conflict(a.t === 'sheet.remove' && b.t === 'sheet.remove' ? 'T-L3' : 'T-V1', a, b, 'two different sheets are hidden or deleted concurrently');
        }
    }

    // --- sheet.remove (T-L2, T-L3, T-L4, T-L5, T-O4) ----------------------------
    if (a.t === 'sheet.remove' || b.t === 'sheet.remove') {
        if (a.t === 'sheet.remove' && b.t === 'sheet.remove') {
            return { a1: [], b1: [] }; // same sheet (different sheets were rejected above)
        }
        const rm = a.t === 'sheet.remove' ? a : (b as OpOf<'sheet.remove'>);
        const o = a.t === 'sheet.remove' ? b : a;
        const out = (rm1: Op[], o1: Op[]): TransformResult => (a === rm ? { a1: rm1, b1: o1 } : { a1: o1, b1: rm1 });
        if (o.t === 'sheet.insert') {
            if (o.sheet === rm.sheet) conflict('T-L1', a, b, 'a sheet id is inserted while it still exists');
            return out(
                [{ ...rm, index: rm.index >= o.index ? rm.index + 1 : rm.index }],
                [{ ...o, index: rm.index < o.index ? o.index - 1 : o.index }]
            );
        }
        // T-L5: whatever targets the removed sheet is dropped. A move of that sheet changes where it sits,
        // so the removal's recorded position follows it.
        if (o.t === 'sheet.move' && o.sheet === rm.sheet) return out([{ ...rm, index: o.to }], []);
        if (sheetOf(o) === rm.sheet) return out([rm], []);
        if (o.t === 'sheet.move') conflict('T-L4', a, b, 'a sheet is reordered while another sheet is deleted');
        if (isBookScopeOpaque(o)) conflict('T-O4', a, b, 'a workbook-wide plugin change is concurrent with a sheet deletion');
        return same(a, b);
    }

    // --- sheet.insert (T-L1, T-L4, T-P3) ----------------------------------------
    if (a.t === 'sheet.insert' || b.t === 'sheet.insert') {
        if (a.t === 'sheet.insert' && b.t === 'sheet.insert') {
            if (a.sheet === b.sheet) conflict('T-L1', a, b, 'the same sheet id is inserted twice');
            let a1: Op[] = [{ ...a, index: a.index <= b.index ? a.index : a.index + 1 }];
            let b1: OpOf<'sheet.insert'> = { ...b, index: b.index < a.index ? b.index : b.index + 1 };
            const na = nameSetBy(a);
            const nb = nameSetBy(b);
            // names compared without regard to case, by the model's fold (INV-M4, REQ-M49, R3T-6, R7T-B4)
            if (na !== undefined && nb !== undefined && sameName(na, nb)) {
                const alt = dedupeName(nb, b.sheet);
                b1 = withName(b1, alt);
                a1 = [{ t: 'sheet.set', sheet: b.sheet, props: { name: alt } }, ...a1];
            }
            return { a1, b1: [b1] };
        }
        const ins = a.t === 'sheet.insert' ? a : (b as OpOf<'sheet.insert'>);
        const o = a.t === 'sheet.insert' ? b : a;
        if (sheetOf(o) === ins.sheet) conflict('T-L1', a, b, 'an operation targets a sheet id that is being inserted');
        if (o.t === 'sheet.move') conflict('T-L4', a, b, 'a sheet is reordered while another sheet is inserted');
        if (o.t === 'sheet.set') return renameVsRename(a, b);
        return same(a, b);
    }

    // --- sheet.move (T-L4) ------------------------------------------------------
    if (a.t === 'sheet.move' && b.t === 'sheet.move') conflict('T-L4', a, b, 'two sheets are reordered concurrently');
    if (a.t === 'sheet.move' || b.t === 'sheet.move') return same(a, b);

    // --- book.set (T-P2) --------------------------------------------------------
    if (a.t === 'book.set' && b.t === 'book.set') {
        const props = dropKeys(a.props, b.props);
        return { a1: props ? [{ t: 'book.set', props }] : [], b1: [b] };
    }
    if (a.t === 'book.set' || b.t === 'book.set') return same(a, b);

    // --- opaque (T-O1, T-O2, T-O3) ----------------------------------------------
    if (a.t === 'opaque' && b.t === 'opaque') {
        if (a.family !== b.family) return same(a, b);
        if (a.sheet === undefined || b.sheet === undefined || a.sheet === b.sheet) {
            conflict('T-O1', a, b, `two "${a.family}" plugin changes overlap`);
        }
        return same(a, b);
    }
    if (a.t === 'opaque' || b.t === 'opaque') {
        const op = a.t === 'opaque' ? a : (b as OpOf<'opaque'>);
        const o = a.t === 'opaque' ? b : a;
        if (isStructOp(o) && (op.sheet === undefined || op.sheet === o.sheet)) {
            conflict('T-O2', a, b, `a "${op.family}" plugin change is concurrent with a row/column structure change`);
        }
        return same(a, b);
    }

    // From here on both ops are sheet scoped: cells/rows/cols/merges/struct/sheet.set
    const sa = sheetOf(a)!;
    const sb = sheetOf(b)!;

    // --- sheet.set (T-P1, T-P3) -------------------------------------------------
    if (a.t === 'sheet.set' && b.t === 'sheet.set') {
        if (sa === sb) {
            const props = dropKeys(a.props, b.props);
            return { a1: props ? [{ t: 'sheet.set', sheet: sa, props }] : [], b1: [b] };
        }
        return renameVsRename(a, b);
    }
    if (a.t === 'sheet.set' || b.t === 'sheet.set') return same(a, b);

    if (sa !== sb) return same(a, b);

    // --- structure --------------------------------------------------------------
    const as = isStructOp(a);
    const bs = isStructOp(b);
    if (as && bs) return structVsStruct(a, b);
    if (as) return { a1: [a], b1: remapContent(b, a) };
    if (bs) return { a1: remapContent(a, b), b1: [b] };

    // --- content x content ------------------------------------------------------
    if (a.t === 'cells.set' && b.t === 'cells.set') {
        const cells = dropCells(a.cells, b.cells);
        return { a1: cells ? [{ t: 'cells.set', sheet: sa, cells }] : [], b1: [b] };
    }
    if (a.t === 'rows.set' && b.t === 'rows.set') {
        const rows = dropIndexed(a.rows, b.rows);
        return { a1: rows ? [{ t: 'rows.set', sheet: sa, rows }] : [], b1: [b] };
    }
    if (a.t === 'cols.set' && b.t === 'cols.set') {
        const cols = dropIndexed(a.cols, b.cols);
        return { a1: cols ? [{ t: 'cols.set', sheet: sa, cols }] : [], b1: [b] };
    }
    if (a.t === 'merges.add' && b.t === 'merges.add') {
        // T-M2: second's merges win. First keeps only the rectangles that do not touch second's;
        // second explicitly removes the ones of first's that it displaces, so that it stays valid after first.
        const kept: Rect[] = [];
        const displaced: Rect[] = [];
        const hit = intersectingFlags(a.rects, b.rects);
        a.rects.forEach((r, i) => (hit[i] ? displaced : kept).push(r));
        return {
            a1: kept.length ? [{ t: 'merges.add', sheet: sa, rects: kept }] : [],
            b1: displaced.length ? [{ t: 'merges.remove', sheet: sa, rects: displaced }, b] : [b],
        };
    }
    if (a.t === 'merges.remove' && b.t === 'merges.remove') {
        // T-M3: a merge both sides remove is removed once.
        const ka = new Set(a.rects.map(rectKey));
        const kb = new Set(b.rects.map(rectKey));
        const ra = a.rects.filter((r) => !kb.has(rectKey(r)));
        const rb = b.rects.filter((r) => !ka.has(rectKey(r)));
        return {
            a1: ra.length ? [{ t: 'merges.remove', sheet: sa, rects: ra }] : [],
            b1: rb.length ? [{ t: 'merges.remove', sheet: sa, rects: rb }] : [],
        };
    }
    return same(a, b);
}

/** T-P3 for two ops that may name two different sheets identically (sheet.set / sheet.insert, different sheets). */
function renameVsRename(a: Op, b: Op): TransformResult {
    const na = nameSetBy(a);
    const nb = nameSetBy(b);
    // without regard to case, by the model's fold (INV-M4, REQ-M49, R3T-6, R7T-B4); second keeps its own spelling
    if (na === undefined || nb === undefined || !sameName(na, nb)) return same(a, b);
    const second = b as OpOf<'sheet.set'> | OpOf<'sheet.insert'>;
    const alt = dedupeName(nb, second.sheet);
    // On the other path second's sheet already carries the name: move it out of the way first, then apply `a`,
    // so that no intermediate state has two sheets with one name.
    return {
        a1: [{ t: 'sheet.set', sheet: second.sheet, props: { name: alt } }, a],
        b1: [withName(second, alt)],
    };
}

export function transform(a: Op, b: Op): TransformResult {
    try {
        return pair(a, b);
    } catch (e) {
        if (e instanceof Conflict) return { conflict: e.info };
        throw e;
    }
}

// ---------------------------------------------------------------------------
// Sequences (spec 03 §1.2)
// ---------------------------------------------------------------------------

export type PairTransform = (a: Op, b: Op) => TransformResult;

export type TransformSeqResult =
    | { A1: Op[]; B1: Op[]; conflict?: undefined }
    | { conflict: ConflictInfo; A1?: undefined; B1?: undefined };

/**
 * Result of a sequence transform that was given a budget (05 §14): the transform, a conflict, or `exceeded` when
 * the work metered while the grid was evaluated went over the budget. `work` is what was charged.
 */
export type BudgetedTransformSeqResult =
    | { A1: Op[]; B1: Op[]; work: number; conflict?: undefined; exceeded?: undefined }
    | { conflict: ConflictInfo; work: number; A1?: undefined; B1?: undefined; exceeded?: undefined }
    | { exceeded: true; work: number; A1?: undefined; B1?: undefined; conflict?: undefined };

/** A sequence transform. Without a budget it runs to the end; with one it stops as soon as the metered work exceeds it. */
export interface SeqTransformFn {
    (A: readonly Op[], B: readonly Op[], budget: number): BudgetedTransformSeqResult;
    // last, so that `ReturnType<typeof transformSeq>` is the result of the plain call
    (A: readonly Op[], B: readonly Op[]): TransformSeqResult;
}

// ---------------------------------------------------------------------------
// The work meter (05 REQ-P25, REQ-P34). A unit is the yardstick's CPU time over 801 600 (05 REQ-P35), about 50 ns.
// ---------------------------------------------------------------------------

/** Every pair, whatever its kinds: the dispatch, the rule's fixed work, the arrays of its result (REQ-P34). */
export const PAIR_WORK = 16;

/** Every metered call: its setup, and the conflict that may end it (two errors with their stack traces, REQ-P25). */
export const SEQ_WORK = 500;

/**
 * Every entry of an object keyed by index that a rule reads and builds anew (02 REQ-M40): a row of a `cells.set`, a
 * row or column of a `rows.set` / `cols.set`. Far apart (rows 64 apart: a dictionary in V8) it takes 200 to 300 ns.
 */
export const ENTRY_WORK = 10;

/** Every cell a rule reads and builds into a new row: a remapped column, a cell T-C1 compares (REQ-P34). */
export const CELL_WORK = 8;

/**
 * Every style entry T-C1 walks: of each cell of the first side that the second side also writes (R5T-A1). A style of
 * more than 16 entries rebuilt key by key becomes a dictionary in V8; 27 entries took about 1.5 µs a cell.
 */
export const STYLE_WORK = 2;

/** Every rectangle a structure operation adjusts (T-S1, REQ-P34). */
export const RECT_WORK = 3;

/**
 * Every rectangle of both sides of a pair of two `merges.add` or of two `merges.remove`: such a pair compares every
 * rectangle of one side with those of the other (a sweep over the rows for T-M2, a key per rectangle for T-M3; R4P-A1).
 */
export const RECT_PAIR_WORK = 10;

/** How many own keys an object has (`Object.keys`, as the rules list them: faster than `for…in`, also for a dictionary). */
const keyCount = (o: object): number => Object.keys(o).length;

/**
 * What remapping the content operation `o` through `s` walks (T-S1, `remapContent`): the rows of a `cells.set`, and when
 * `s` moves columns every row is built anew with every cell in it; the keys of a `rows.set` / `cols.set` on the axis
 * of `s` (on the other axis it is passed on as it is); the rectangles of a `merges.*`. Other kinds: nothing.
 */
function remapWork(o: Op, s: StructOp): number {
    switch (o.t) {
        case 'cells.set': {
            if (isRowAxis(s)) return ENTRY_WORK * keyCount(o.cells);
            let n = 0;
            for (const r of Object.keys(o.cells)) n += ENTRY_WORK + CELL_WORK * keyCount(o.cells[r]!);
            return n;
        }
        case 'rows.set':
            return isRowAxis(s) ? ENTRY_WORK * keyCount(o.rows) : 0;
        case 'cols.set':
            return isRowAxis(s) ? 0 : ENTRY_WORK * keyCount(o.cols);
        case 'merges.add':
        case 'merges.remove':
            return RECT_WORK * o.rects.length;
        default:
            return 0;
    }
}

/**
 * What T-C1 walks (`dropCells`): every row of the first side `mine`; every cell of the rows the second side also
 * writes; every style entry of the cells it also writes (`dropCell` walks the style of such a cell, `dropKeys` when
 * the second side writes a style too). The second side is only looked up.
 */
function cutCellsWork(mine: CellsPatch, theirs: CellsPatch): number {
    let n = 0;
    for (const r of Object.keys(mine)) {
        n += ENTRY_WORK;
        const tr = theirs[r];
        if (!tr) continue;
        const mr = mine[r]!;
        for (const c of Object.keys(mr)) {
            n += CELL_WORK;
            const s = tr[c] ? mr[c]!.s : undefined;
            if (s) n += STYLE_WORK * keyCount(s);
        }
    }
    return n;
}

/**
 * What T-C2 for row and column properties walks (`dropIndexed`): every key of the first side, once more for a key the
 * second side also sets (`dropKeys` over its properties, at most five). The second side is only looked up.
 */
function cutKeysWork(mine: IndexedPatch, theirs: IndexedPatch): number {
    let n = 0;
    for (const i of Object.keys(mine)) n += theirs[i] ? 2 * ENTRY_WORK : ENTRY_WORK;
    return n;
}

/**
 * Every code unit of the two names a pair of operations that both name a sheet compares (T-P3, REQ-P37): the rule
 * lowercases both, and for some characters (U+0130, U+03A3) V8 does so through ICU, up to about 20 ns a code unit
 * (R6T-A1: 255 of them a name, charged PAIR_WORK alone, took 9 to 11 times the yardstick a unit).
 */
export const NAME_WORK = 1;

/** The names T-P3 compares when both operations name a sheet (`nameSetBy`), charged before it lowercases them. */
function nameWork(a: Op, b: Op): number {
    if ((a.t !== 'sheet.set' && a.t !== 'sheet.insert') || (b.t !== 'sheet.set' && b.t !== 'sheet.insert')) return 0;
    const na = nameSetBy(a);
    const nb = nameSetBy(b);
    return na === undefined || nb === undefined ? 0 : NAME_WORK * (na.length + nb.length);
}

/** What the rule of the pair walks of what its two operations carry (REQ-P34); 0 where it walks nothing of it. */
function walked(a: Op, b: Op): number {
    const names = nameWork(a, b);
    if (names) return names;
    // only two operations on one sheet reach the rules of structure and content (03 §3); the others are O(1)
    const sheet = sheetOf(a);
    if (sheet === undefined || sheet !== sheetOf(b)) return 0;
    if (isStructOp(a)) return isStructOp(b) ? 0 : remapWork(b, a);
    if (isStructOp(b)) return remapWork(a, b);
    if (a.t === 'cells.set' && b.t === 'cells.set') return cutCellsWork(a.cells, b.cells);
    if (a.t === 'rows.set' && b.t === 'rows.set') return cutKeysWork(a.rows, b.rows);
    if (a.t === 'cols.set' && b.t === 'cols.set') return cutKeysWork(a.cols, b.cols);
    if ((a.t === 'merges.add' && b.t === 'merges.add') || (a.t === 'merges.remove' && b.t === 'merges.remove')) return RECT_PAIR_WORK * (a.rects.length + b.rects.length);
    return 0;
}

/**
 * What the meter charges the pair (a, b) before its rule runs (05 REQ-P25 point 2, REQ-P34): `PAIR_WORK`, and what the
 * rule walks of what the two operations carry, counted by a walk no longer than the rule's own. Only the operations
 * themselves count, not where they came from: an operation a pair produced is counted again when it meets the next.
 */
export function pairWork(a: Op, b: Op): number {
    return PAIR_WORK + walked(a, b);
}

/** The budget is spent; not an `Error`, for the same reason as `Conflict` */
class OverBudget {}

/**
 * Build the sequence transform from a pair transform (grid composition).
 * Production code uses `transformSeq`; tests use this to check that deliberately broken rules are detected.
 * Without a budget nothing is measured. Given one, the same grid is evaluated in the same order: the call is charged
 * `SEQ_WORK`, every pair `pairWork(a, b)` before it is transformed, every operation passed through without a pair one
 * unit; the transform stops as soon as the total exceeds the budget (R3P-1, 05 REQ-P25). A pair is charged for its
 * two operations as they are when it meets them, also for one a pair produced: T-M2 puts what one side carries into
 * an operation of the other side, so where an operation came from bounds nothing (R4P-A1).
 */
export function createTransformSeq(pairFn: PairTransform): SeqTransformFn {
    const pairOrThrow = (a: Op, b: Op): [Op[], Op[]] => {
        const r = pairFn(a, b);
        if (r.conflict) throw new Conflict(r.conflict);
        return [r.a1, r.b1];
    };

    /** One op (first) against a sequence (second). */
    const oneVsSeq = (a: Op, B: readonly Op[]): [Op[], Op[]] => {
        let as: Op[] = [a];
        const out: Op[] = [];
        for (let k = 0; k < B.length; k++) {
            const b = B[k]!;
            if (as.length === 0) {
                for (let r = k; r < B.length; r++) out.push(B[r]!);
                break;
            }
            const [an, bn] = as.length === 1 ? pairOrThrow(as[0]!, b) : seqVsOne(as, b);
            as = an;
            for (const x of bn) out.push(x);
        }
        return [as, out];
    };

    /** A sequence (first) against one op (second). */
    const seqVsOne = (A: readonly Op[], b: Op): [Op[], Op[]] => {
        let bs: Op[] = [b];
        const out: Op[] = [];
        for (let k = 0; k < A.length; k++) {
            const a = A[k]!;
            if (bs.length === 0) {
                for (let r = k; r < A.length; r++) out.push(A[r]!);
                break;
            }
            const [an, bn] = bs.length === 1 ? pairOrThrow(a, bs[0]!) : oneVsSeq(a, bs);
            for (const x of an) out.push(x);
            bs = bn;
        }
        return [out, bs];
    };

    const grid = (A: readonly Op[], B: readonly Op[]): { A1: Op[]; B1: Op[] } => {
        let Bcur: Op[] = [...B];
        const A1: Op[] = [];
        for (let i = 0; i < A.length; i++) {
            if (Bcur.length === 0) {
                for (let r = i; r < A.length; r++) A1.push(A[r]!);
                break;
            }
            const [an, bn] = oneVsSeq(A[i]!, Bcur);
            for (const x of an) A1.push(x);
            Bcur = bn;
        }
        return { A1, B1: Bcur };
    };

    // ---- the same grid, metered (05 REQ-P25): SEQ_WORK for the call, `pairWork` before every pair, one unit for
    //      every operation passed through without a pair ----

    let spent = 0;
    let limit = 0;
    const charge = (units: number): void => {
        if ((spent += units) > limit) throw new OverBudget();
    };

    const pairMetered = (a: Op, b: Op): [Op[], Op[]] => {
        charge(pairWork(a, b));
        return pairOrThrow(a, b);
    };

    const oneVsSeqMetered = (a: Op, B: readonly Op[]): [Op[], Op[]] => {
        let as: Op[] = [a];
        const out: Op[] = [];
        for (let k = 0; k < B.length; k++) {
            if (as.length === 0) {
                charge(B.length - k);
                for (let r = k; r < B.length; r++) out.push(B[r]!);
                break;
            }
            const [an, bn] = as.length === 1 ? pairMetered(as[0]!, B[k]!) : seqVsOneMetered(as, B[k]!);
            as = an;
            for (const x of bn) out.push(x);
        }
        return [as, out];
    };

    const seqVsOneMetered = (A: readonly Op[], b: Op): [Op[], Op[]] => {
        let bs: Op[] = [b];
        const out: Op[] = [];
        for (let k = 0; k < A.length; k++) {
            if (bs.length === 0) {
                charge(A.length - k);
                for (let r = k; r < A.length; r++) out.push(A[r]!);
                break;
            }
            const [an, bn] = bs.length === 1 ? pairMetered(A[k]!, bs[0]!) : oneVsSeqMetered(A[k]!, bs);
            for (const x of an) out.push(x);
            bs = bn;
        }
        return [out, bs];
    };

    const gridMetered = (A: readonly Op[], B: readonly Op[]): { A1: Op[]; B1: Op[] } => {
        charge(SEQ_WORK);
        let Bcur: Op[] = [...B];
        const A1: Op[] = [];
        for (let i = 0; i < A.length; i++) {
            if (Bcur.length === 0) {
                charge(A.length - i);
                for (let r = i; r < A.length; r++) A1.push(A[r]!);
                break;
            }
            const [an, bn] = oneVsSeqMetered(A[i]!, Bcur);
            for (const x of an) A1.push(x);
            Bcur = bn;
        }
        return { A1, B1: Bcur };
    };

    function seq(A: readonly Op[], B: readonly Op[], budget: number): BudgetedTransformSeqResult;
    function seq(A: readonly Op[], B: readonly Op[]): TransformSeqResult;
    function seq(A: readonly Op[], B: readonly Op[], budget?: number): TransformSeqResult | BudgetedTransformSeqResult {
        if (budget === undefined) {
            try {
                return grid(A, B);
            } catch (e) {
                if (e instanceof Conflict) return { conflict: e.info };
                throw e;
            }
        }
        // a pair function may itself transform sequences: keep the meter of an outer call
        const outer = [spent, limit] as const;
        spent = 0;
        limit = budget;
        try {
            const r = gridMetered(A, B);
            return { ...r, work: spent };
        } catch (e) {
            if (e instanceof Conflict) return { conflict: e.info, work: spent };
            if (e instanceof OverBudget) return { exceeded: true, work: spent };
            throw e;
        } finally {
            [spent, limit] = outer;
        }
    }
    return seq;
}

/** Transform two concurrent sequences defined on the same state. `A` is first. */
export const transformSeq = createTransformSeq(transform);
