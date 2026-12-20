/**
 * State difference as canonical operations (spec 04 §2, 07 §4).
 *
 * `diffSheetContent` / `diffCell` are what the capture adapter uses: given what the model holds and what the
 * editor now shows, the operations that take the first to the second.
 * `diffBook` turns one whole workbook state into another; the client uses it to resynchronise in place.
 */
import type { JsonObject } from './json';
import type { Book, Cell, CellPatch, IndexedPatch, Op, Props, PropsPatch, Rect, Sheet } from './types';
import { sheetToRaw } from './extract';
import { IndexSet } from './indexed';
import { canon, getOwn, setOwn } from './json';
import { keyedObject } from './keyed';
import { applyOp, cloneBook } from './model';
import { rectKey } from './struct';
import { isHiddenValue } from './transform';
import { MAX_RECTS_PER_OP } from './types';

/** Patch taking property bag `from` to `to`, restricted to `keys` when given. Undefined when equal. */
export function diffProps(from: Props | undefined, to: Props | undefined, keys?: Iterable<string>): PropsPatch | undefined {
    let out: PropsPatch | undefined;
    const all = keys ?? new Set([...Object.keys(from ?? {}), ...Object.keys(to ?? {})]);
    for (const k of all) {
        const a = from ? getOwn(from, k) : undefined;
        const b = to ? getOwn(to, k) : undefined;
        if (b === undefined) {
            if (a !== undefined) setOwn((out ??= {}), k, null);
        } else if (a === undefined || canon(a) !== canon(b)) {
            setOwn((out ??= {}), k, b);
        }
    }
    return out;
}

/** Patch taking cell `from` to `to`. Undefined when equal. */
export function diffCell(from: Cell | undefined, to: Cell | undefined): CellPatch | undefined {
    const out: CellPatch = {};
    let n = 0;
    if (canon(from?.c) !== canon(to?.c)) {
        out.c = to?.c ?? null;
        n++;
    }
    if (canon(from?.x) !== canon(to?.x)) {
        out.x = to?.x ?? null;
        n++;
    }
    const s = diffProps(from?.s, to?.s);
    if (s) {
        out.s = s;
        n++;
    }
    return n ? out : undefined;
}

function diffIndexed(from: Map<number, Props>, to: Map<number, Props>): IndexedPatch | undefined {
    const keys: string[] = [];
    const patches: PropsPatch[] = [];
    for (const i of new IndexSet([...from.keys(), ...to.keys()])) {
        const p = diffProps(from.get(i), to.get(i));
        if (p) {
            keys.push(String(i));
            patches.push(p);
        }
    }
    return keys.length ? keyedObject(keys, patches) : undefined;
}

export function diffMerges(from: readonly Rect[], to: readonly Rect[]): { remove: Rect[]; add: Rect[] } {
    const inFrom = new Set(from.map(rectKey));
    const inTo = new Set(to.map(rectKey));
    return {
        remove: from.filter((m) => !inTo.has(rectKey(m))).map((m) => ({ ...m })),
        add: to.filter((w) => !inFrom.has(rectKey(w))).map((m) => ({ ...m })),
    };
}

/** `rects` in operations of at most MAX_RECTS_PER_OP rectangles each (02 §6, REQ-M34). */
function mergeOps(t: 'merges.add' | 'merges.remove', sheet: string, rects: Rect[]): Op[] {
    const ops: Op[] = [];
    for (let i = 0; i < rects.length; i += MAX_RECTS_PER_OP) ops.push({ t, sheet, rects: rects.slice(i, i + MAX_RECTS_PER_OP) });
    return ops;
}

/** Operations taking sheet `from` to `to`, both existing under `id`. Sizes are adjusted at the end of the axis. */
export function diffSheet(id: string, from: Sheet, to: Sheet): Op[] {
    const ops: Op[] = [];
    // shrink first (drops what lies beyond), grow last is not needed: growing adds empty rows, do it up front
    if (to.rowCount < from.rowCount) ops.push({ t: 'rows.remove', sheet: id, at: to.rowCount, n: from.rowCount - to.rowCount });
    if (to.colCount < from.colCount) ops.push({ t: 'cols.remove', sheet: id, at: to.colCount, n: from.colCount - to.colCount });
    if (to.rowCount > from.rowCount) ops.push({ t: 'rows.insert', sheet: id, at: from.rowCount, n: to.rowCount - from.rowCount });
    if (to.colCount > from.colCount) ops.push({ t: 'cols.insert', sheet: id, at: from.colCount, n: to.colCount - from.colCount });
    // what the resizing leaves behind is what the remaining operations start from
    let base = from;
    if (ops.length) {
        const tmp: Book = { props: {}, order: [id], sheets: new Map([[id, from]]), opaque: new Map() };
        const b = cloneBook(tmp);
        for (const op of ops) applyOp(b, op);
        base = b.sheets.get(id)!;
    }
    const merges = diffMerges(base.merges, to.merges);
    ops.push(...mergeOps('merges.remove', id, merges.remove), ...mergeOps('merges.add', id, merges.add));
    // rows and cells keyed through keyedObject (REQ-M40, R4T-A3)
    const keys: string[] = [];
    const patches: { [c: string]: CellPatch }[] = [];
    // index sets (REQ-M50): rows and columns chosen to share a bucket of V8's table cost what others do
    for (const r of new IndexSet([...base.cells.keys(), ...to.cells.keys()])) {
        const a = base.cells.get(r);
        const b = to.cells.get(r);
        const cols: string[] = [];
        const cells: CellPatch[] = [];
        for (const c of new IndexSet([...(a?.keys() ?? []), ...(b?.keys() ?? [])])) {
            const p = diffCell(a?.get(c), b?.get(c));
            if (p) {
                cols.push(String(c));
                cells.push(p);
            }
        }
        if (cols.length) {
            keys.push(String(r));
            patches.push(keyedObject(cols, cells));
        }
    }
    if (keys.length) ops.push({ t: 'cells.set', sheet: id, cells: keyedObject(keys, patches) });
    const rows = diffIndexed(base.rows, to.rows);
    if (rows) ops.push({ t: 'rows.set', sheet: id, rows });
    const cols = diffIndexed(base.cols, to.cols);
    if (cols) ops.push({ t: 'cols.set', sheet: id, cols });
    const props = diffProps(base.props, to.props);
    if (props) ops.push({ t: 'sheet.set', sheet: id, props });
    return ops;
}

/**
 * Operations taking workbook `from` to `to` (replicated sheet state only; fingerprint chains are not operations).
 * When both are normalised (REQ-M25), every operation is well formed (`validateOp`) and they lead from `from` to
 * `to` (REQ-M34). The result is meant to be applied locally, not submitted: intermediate states may break the
 * naming and visibility preconditions.
 */
export function diffBook(from: Book, to: Book): Op[] {
    const ops: Op[] = [];
    const order = [...from.order];
    // 0. sheets that become visible, first: an editor may insist on a visible sheet at every step
    const shown = new Set<string>();
    for (const id of from.order) {
        const a = from.sheets.get(id)!;
        const b = to.sheets.get(id);
        if (b && isHiddenValue(a.props.hidden) && !isHiddenValue(b.props.hidden)) {
            ops.push({ t: 'sheet.set', sheet: id, props: { hidden: b.props.hidden ?? null } });
            shown.add(id);
        }
    }
    // 1. sheets that must exist: insert the missing ones (complete, from the target state)
    for (let i = 0; i < to.order.length; i++) {
        const id = to.order[i]!;
        if (from.sheets.has(id)) continue;
        const index = Math.min(i, order.length);
        ops.push({ t: 'sheet.insert', sheet: id, index, raw: sheetToRaw(to.sheets.get(id)!, id) as JsonObject });
        order.splice(index, 0, id);
    }
    // 2. sheets that must go
    for (const id of from.order) {
        if (to.sheets.has(id)) continue;
        ops.push({ t: 'sheet.remove', sheet: id, index: order.indexOf(id) });
        order.splice(order.indexOf(id), 1);
    }
    // 3. order
    for (let i = 0; i < to.order.length; i++) {
        const id = to.order[i]!;
        if (order[i] === id) continue;
        order.splice(order.indexOf(id), 1);
        order.splice(i, 0, id);
        ops.push({ t: 'sheet.move', sheet: id, to: i });
    }
    // 4. content of the sheets both have
    for (const id of to.order) {
        const a = from.sheets.get(id);
        if (!a) continue;
        const b = to.sheets.get(id)!;
        if (!shown.has(id)) {
            ops.push(...diffSheet(id, a, b));
            continue;
        }
        const props = { ...a.props };
        if (b.props.hidden === undefined) delete props.hidden;
        else props.hidden = b.props.hidden;
        ops.push(...diffSheet(id, { ...a, props }, b));
    }
    const props = diffProps(from.props, to.props);
    if (props) ops.push({ t: 'book.set', props });
    return ops;
}
