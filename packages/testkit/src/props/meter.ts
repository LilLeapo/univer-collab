/**
 * Reference implementations, written from the spec text and not from the code, for the work-meter properties:
 *
 * - `specPairWork` is 05 REQ-P34's table (with REQ-P37 for names) and REQ-P25 point 2: `PAIR_WORK + walked(a, b)`.
 *   The weights are the spec's literal values, not the constants the code exports, so that a changed constant is a
 *   difference and not a shared assumption.
 * - `specGrid` is 03 T-4's grid composition, as its pseudo-code writes it, metered as the paragraph after it says:
 *   `SEQ_WORK` for the call, `pairWork` before every pair, 1 for every operation passed through without a pair.
 * - `specApplyWork` is the work of 02 REQ-M46 / REQ-M47 (the statement of `applyWork`): the sheet count for the
 *   operations on the list of sheets (plus the chains for `sheet.remove`), stored entries re-keyed for structure,
 *   merges plus rectangles for the merge operations, 0 for the rest.
 */
import type { Book, CellsPatch, ConflictInfo, IndexedPatch, Op, TransformResult } from '../../../ot/src/index';

/** 05 REQ-P25 / REQ-P34 / REQ-P37, as the spec writes them. */
export const SPEC = {
    SEQ_WORK: 500,
    PAIR_WORK: 16,
    ENTRY_WORK: 10,
    CELL_WORK: 8,
    STYLE_WORK: 2,
    RECT_WORK: 3,
    RECT_PAIR_WORK: 10,
    NAME_WORK: 1,
} as const;

const STRUCT = new Set(['rows.insert', 'cols.insert', 'rows.remove', 'cols.remove', 'rows.move', 'cols.move']);
const isStruct = (o: Op): boolean => STRUCT.has(o.t);
const rowAxis = (o: Op): boolean => o.t.startsWith('rows.');
const sheetOfOp = (o: Op): string | undefined => (o.t === 'book.set' ? undefined : o.sheet);
const keys = (o: object): string[] => Object.keys(o);

/** 03 T-P3's `nameSetBy`: the name a `sheet.set` writes, or the name a `sheet.insert` gives its sheet (02 `sheetNameOf`). */
export function specNameSetBy(op: Op): string | undefined {
    if (op.t === 'sheet.set') return typeof op.props.name === 'string' ? op.props.name : undefined;
    if (op.t === 'sheet.insert') {
        const n = Object.prototype.hasOwnProperty.call(op.raw, 'name') ? op.raw.name : undefined;
        return typeof n === 'string' && n.length >= 1 && n.length <= 255 ? n : 'Sheet1';
    }
    return undefined;
}

/** REQ-P34, structure x content: what remapping the content operation `o` through structure operation `s` walks. */
function remapWalk(s: Op, o: Op): number {
    switch (o.t) {
        case 'cells.set': {
            if (rowAxis(s)) return SPEC.ENTRY_WORK * keys(o.cells).length;
            let n = 0;
            for (const r of keys(o.cells)) n += SPEC.ENTRY_WORK + SPEC.CELL_WORK * keys(o.cells[r]!).length;
            return n;
        }
        case 'rows.set':
            return rowAxis(s) ? SPEC.ENTRY_WORK * keys(o.rows).length : 0;
        case 'cols.set':
            return rowAxis(s) ? 0 : SPEC.ENTRY_WORK * keys(o.cols).length;
        case 'merges.add':
        case 'merges.remove':
            return SPEC.RECT_WORK * o.rects.length;
        default:
            return 0;
    }
}

/** REQ-P34, T-C1: every row of first; every cell of a row second also writes; the style entries of a cell second also writes. */
function cellsWalk(a: CellsPatch, b: CellsPatch): number {
    let n = 0;
    for (const r of keys(a)) {
        n += SPEC.ENTRY_WORK;
        if (!Object.prototype.hasOwnProperty.call(b, r)) continue;
        for (const c of keys(a[r]!)) {
            n += SPEC.CELL_WORK;
            if (Object.prototype.hasOwnProperty.call(b[r]!, c)) {
                const s = a[r]![c]!.s;
                if (s) n += SPEC.STYLE_WORK * keys(s).length;
            }
        }
    }
    return n;
}

/** REQ-P34, T-C2: every index of first, twice for one second also sets. */
function indexedWalk(a: IndexedPatch, b: IndexedPatch): number {
    let n = 0;
    for (const i of keys(a)) n += Object.prototype.hasOwnProperty.call(b, i) ? 2 * SPEC.ENTRY_WORK : SPEC.ENTRY_WORK;
    return n;
}

/** 05 REQ-P34's `walked(a, b)` (REQ-P37 for two operations that both name a sheet). */
export function specWalked(a: Op, b: Op): number {
    const na = specNameSetBy(a);
    const nb = specNameSetBy(b);
    if (na !== undefined && nb !== undefined) return SPEC.NAME_WORK * (na.length + nb.length);
    const s = sheetOfOp(a);
    if (s === undefined || s !== sheetOfOp(b)) return 0;
    if (isStruct(a) && isStruct(b)) return 0;
    if (isStruct(a)) return remapWalk(a, b);
    if (isStruct(b)) return remapWalk(b, a);
    if (a.t === 'cells.set' && b.t === 'cells.set') return cellsWalk(a.cells, b.cells);
    if (a.t === 'rows.set' && b.t === 'rows.set') return indexedWalk(a.rows, b.rows);
    if (a.t === 'cols.set' && b.t === 'cols.set') return indexedWalk(a.cols, b.cols);
    if ((a.t === 'merges.add' && b.t === 'merges.add') || (a.t === 'merges.remove' && b.t === 'merges.remove')) return SPEC.RECT_PAIR_WORK * (a.rects.length + b.rects.length);
    return 0;
}

/** 05 REQ-P25 point 2: what a pair is charged before its rule runs. */
export function specPairWork(a: Op, b: Op): number {
    return SPEC.PAIR_WORK + specWalked(a, b);
}

export type SpecGridResult = { A1: Op[]; B1: Op[]; work: number; conflict?: undefined } | { conflict: ConflictInfo; work: number; A1?: undefined; B1?: undefined };

/** 03 T-4's grid, metered as 03 T-4 and 05 REQ-P25 say, with `pair` as the pair transform; no budget. */
export function specGrid(A: readonly Op[], B: readonly Op[], pair: (a: Op, b: Op) => TransformResult): SpecGridResult {
    let work = SPEC.SEQ_WORK;
    class Stop {
        constructor(readonly info: ConflictInfo) {}
    }
    const p = (a: Op, b: Op): [Op[], Op[]] => {
        work += specPairWork(a, b);
        const r = pair(a, b);
        if (r.conflict) throw new Stop(r.conflict);
        return [r.a1, r.b1];
    };
    const oneVsSeq = (a: Op, Bs: readonly Op[]): [Op[], Op[]] => {
        let X: Op[] = [a];
        const out: Op[] = [];
        for (let k = 0; k < Bs.length; k++) {
            if (X.length === 0) {
                for (let r = k; r < Bs.length; r++) {
                    work += 1;
                    out.push(Bs[r]!);
                }
                break;
            }
            const [x, bn] = X.length === 1 ? p(X[0]!, Bs[k]!) : seqVsOne(X, Bs[k]!);
            X = x;
            out.push(...bn);
        }
        return [X, out];
    };
    const seqVsOne = (As: readonly Op[], b: Op): [Op[], Op[]] => {
        let Y: Op[] = [b];
        const out: Op[] = [];
        for (let k = 0; k < As.length; k++) {
            if (Y.length === 0) {
                for (let r = k; r < As.length; r++) {
                    work += 1;
                    out.push(As[r]!);
                }
                break;
            }
            const [an, y] = Y.length === 1 ? p(As[k]!, Y[0]!) : oneVsSeq(As[k]!, Y);
            out.push(...an);
            Y = y;
        }
        return [out, Y];
    };
    try {
        let Bc: Op[] = [...B];
        const A1: Op[] = [];
        for (const a of A) {
            if (Bc.length === 0) {
                work += 1;
                A1.push(a);
                continue;
            }
            const [an, bn] = oneVsSeq(a, Bc);
            A1.push(...an);
            Bc = bn;
        }
        return { A1, B1: Bc, work };
    } catch (e) {
        if (e instanceof Stop) return { conflict: e.info, work };
        throw e;
    }
}

const isHidden = (v: unknown): boolean => v !== undefined && v !== null && v !== 0;

/** 02 REQ-M46 / REQ-M47: the work of applying `op` to `book`, in stored entries (no cap). */
export function specApplyWork(book: Book, op: Op): number {
    if (op.t === 'sheet.insert' || op.t === 'sheet.move') return book.order.length;
    if (op.t === 'sheet.remove') return book.order.length + book.opaque.size;
    if (op.t === 'sheet.set') return typeof op.props.name === 'string' || isHidden(op.props.hidden) ? book.order.length : 0;
    if (op.t === 'book.set' || (!isStruct(op) && op.t !== 'merges.add' && op.t !== 'merges.remove')) return 0;
    const sheet = op.sheet === undefined ? undefined : book.sheets.get(op.sheet);
    if (!sheet) return 0;
    if (op.t === 'merges.add' || op.t === 'merges.remove') return sheet.merges.length + op.rects.length;
    if (rowAxis(op)) return sheet.cells.size + sheet.rows.size + sheet.merges.length;
    let cells = 0;
    sheet.cells.forEach((row) => {
        cells += row.size;
    });
    return cells + sheet.cols.size + sheet.merges.length;
}
