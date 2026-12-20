/**
 * Reference model: state and application of canonical operations (spec 02).
 * `applyOp` is total: it never throws for a format-valid op, whatever the state.
 */
import type { Json, JsonObject } from './json';
import type { Book, Cell, CellPatch, Op, Props, PropsPatch, Rect, Sheet, SheetId } from './types';
import { extractSheet } from './extract';
import { carryFold, keepFold } from './fold';
import { canon, cloneJson, hashStr, isObject, setOwn } from './json';
import { copyIndexed, IndexMap } from './indexed';
import { keyedObject } from './keyed';
import { adjustRect, compareRect, intersectingFlags, isRowAxis, isStructOp, mapIndex, rectArea, rectsIntersect, type StructOp, withoutRects } from './struct';
import { normTextGroup, TEXT_GROUP_KEY } from './style';
import { sheetOfChainKey } from './types';

export function emptySheet(rowCount = 1000, colCount = 20): Sheet {
    return { props: {}, rowCount, colCount, cells: new IndexMap(), rows: new IndexMap(), cols: new IndexMap(), merges: [] };
}

export function emptyBook(): Book {
    return { props: {}, order: [], sheets: new Map(), opaque: new Map() };
}

function cloneCell(c: Cell): Cell {
    const out: Cell = {};
    if (c.c !== undefined) out.c = cloneJson(c.c);
    if (c.s !== undefined) out.s = cloneJson(c.s);
    if (c.x !== undefined) out.x = cloneJson(c.x);
    return out;
}

export function cloneSheet(s: Sheet): Sheet {
    // index maps (REQ-M50), filled by forEach, which reads a key back without an iterator object
    const cells = new IndexMap<Map<number, Cell>>();
    s.cells.forEach((row, r) => {
        const nr = new IndexMap<Cell>();
        row.forEach((cell, c) => nr.set(c, cloneCell(cell)));
        cells.set(r, nr);
    });
    const rows = new IndexMap<Props>();
    s.rows.forEach((p, i) => rows.set(i, cloneJson(p)));
    const cols = new IndexMap<Props>();
    s.cols.forEach((p, i) => cols.set(i, cloneJson(p)));
    // the copy of the properties takes the fold of the name the original holds (02 REQ-M54, R9T-A1)
    const props = cloneJson(s.props);
    carryFold(s.props, props);
    return {
        props,
        rowCount: s.rowCount,
        colCount: s.colCount,
        cells,
        rows,
        cols,
        merges: s.merges.map((m) => ({ ...m })),
    };
}

export function cloneBook(b: Book): Book {
    const sheets = new Map<string, Sheet>();
    for (const [id, s] of b.sheets) sheets.set(id, cloneSheet(s));
    return { props: cloneJson(b.props), order: [...b.order], sheets, opaque: new Map(b.opaque) };
}

// ---------------------------------------------------------------------------
// Plain JSON form (canonical; used for comparison, digests, snapshots)
// ---------------------------------------------------------------------------

// objects keyed by index or id are built by keyedObject (REQ-M40): one row near column 1 000 built by assignment
// holds some 12 KB (R4T-A3)
function mapToObj<T extends Json>(m: Map<number, T>): JsonObject {
    const keys = [...m.keys()].sort((a, b) => a - b);
    return keyedObject(
        keys.map((k) => String(k)),
        keys.map((k) => m.get(k) as Json)
    );
}

export function sheetToJson(s: Sheet): JsonObject {
    const rows: string[] = [];
    const values: Json[] = [];
    for (const r of [...s.cells.keys()].sort((a, b) => a - b)) {
        const row = s.cells.get(r)!;
        if (row.size === 0) continue;
        rows.push(String(r));
        values.push(mapToObj(row as Map<number, Json>));
    }
    return {
        props: s.props,
        rowCount: s.rowCount,
        colCount: s.colCount,
        cells: keyedObject(rows, values),
        rows: mapToObj(s.rows),
        cols: mapToObj(s.cols),
        merges: [...s.merges].sort(compareRect).map((m) => ({ r0: m.r0, r1: m.r1, c0: m.c0, c1: m.c1 })),
    };
}

export function bookToJson(b: Book): JsonObject {
    // own properties, whatever the id (a sheet id "__proto__" must not set the prototype; R2T-3)
    const ids = [...b.sheets.keys()].sort();
    const sheets = keyedObject(
        ids,
        ids.map((id) => sheetToJson(b.sheets.get(id)!)),
        true
    );
    const keys = [...b.opaque.keys()].sort();
    const opaque = keyedObject(
        keys,
        keys.map((k) => b.opaque.get(k)!),
        true
    );
    return { props: b.props, order: [...b.order], sheets, opaque };
}

function objToMap<T>(o: Json | undefined): Map<number, T> {
    const m = new IndexMap<T>();
    if (isObject(o)) for (const k of Object.keys(o)) m.set(Number(k), cloneJson(o[k]!) as T);
    return m;
}

export function sheetFromJson(j: JsonObject): Sheet {
    const cells = new IndexMap<Map<number, Cell>>();
    if (isObject(j.cells)) {
        for (const r of Object.keys(j.cells)) {
            const row = objToMap<Cell>(j.cells[r]);
            if (row.size) cells.set(Number(r), row);
        }
    }
    // the name is folded where the state is read back, not at the first call that looks at it (02 REQ-M54, R9T-A1)
    const props = isObject(j.props) ? cloneJson(j.props) : {};
    keepFold(props);
    return {
        props,
        rowCount: typeof j.rowCount === 'number' ? j.rowCount : 0,
        colCount: typeof j.colCount === 'number' ? j.colCount : 0,
        cells,
        rows: objToMap<Props>(j.rows),
        cols: objToMap<Props>(j.cols),
        merges: Array.isArray(j.merges) ? (cloneJson(j.merges) as unknown as Rect[]).sort(compareRect) : [],
    };
}

export function bookFromJson(j: JsonObject): Book {
    const sheets = new Map<string, Sheet>();
    if (isObject(j.sheets)) for (const id of Object.keys(j.sheets)) sheets.set(id, sheetFromJson(j.sheets[id] as JsonObject));
    const opaque = new Map<string, string>();
    if (isObject(j.opaque)) for (const k of Object.keys(j.opaque)) opaque.set(k, String(j.opaque[k]));
    return {
        props: isObject(j.props) ? cloneJson(j.props) : {},
        order: Array.isArray(j.order) ? j.order.map(String) : [],
        sheets,
        opaque,
    };
}

export function digestSheet(s: Sheet): string {
    return hashStr(canon(sheetToJson(s)));
}

export function digestBook(b: Book): string {
    return hashStr(canon(bookToJson(b)));
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

// The patches build new objects and never change the ones they are given, so a property bag or a cell may be
// shared between states (copy on write in `tryApplyOps`, REQ-S5).

function patchProps(target: Props | undefined, patch: PropsPatch): Props | undefined {
    const out: Props = target ? { ...target } : {};
    for (const k of Object.keys(patch)) {
        const v = patch[k];
        if (v === null || v === undefined) delete out[k];
        else setOwn(out, k, cloneJson(v));
    }
    return Object.keys(out).length ? out : undefined;
}

function patchCell(cell: Cell | undefined, patch: CellPatch): Cell | undefined {
    const out: Cell = cell ? { ...cell } : {};
    if ('c' in patch && patch.c !== undefined) {
        if (patch.c === null || Object.keys(patch.c).length === 0) delete out.c;
        else out.c = cloneJson(patch.c);
    }
    if ('x' in patch && patch.x !== undefined) {
        if (patch.x === null) delete out.x;
        else out.x = cloneJson(patch.x);
    }
    if (patch.s !== undefined && patch.s !== null) {
        const s: Props = out.s ? { ...out.s } : {};
        for (const k of Object.keys(patch.s)) {
            const v = patch.s[k];
            if (v === null || v === undefined) delete s[k];
            else setOwn(s, k, k === TEXT_GROUP_KEY ? normTextGroup(cloneJson(v)) : cloneJson(v));
        }
        if (Object.keys(s).length) out.s = s;
        else delete out.s;
    }
    return out.c === undefined && out.s === undefined && out.x === undefined ? undefined : out;
}

function remapIndexed<T>(m: Map<number, T>, op: StructOp): Map<number, T> {
    return IndexMap.remap(m, (i) => mapIndex(op, i));
}

/**
 * Where `applyOp` may write (REQ-S5). `IN_PLACE` writes into the state it is given. `copyOnWrite()` serves one
 * `tryApplyOps` call: the first write into the book's map of sheets, its list of sheets, its fingerprint chains, a
 * sheet, its cell matrix, a row of it, or its row or column properties replaces that one object by a shallow copy
 * that belongs to the call; whatever is not written stays shared with the state the call started from and is never
 * written. So a call costs nothing that grows with the state until it writes (02 REQ-M51, R7T-A2); only the book
 * object itself must belong to the caller.
 */
export interface Writer {
    /** the map of sheets of `book`, ready to take sheets */
    sheets(book: Book): Map<SheetId, Sheet>;
    /** the list of sheets of `book`, ready to be changed */
    order(book: Book): SheetId[];
    /** the fingerprint chains of `book`, ready to take writes */
    opaque(book: Book): Map<string, string>;
    /** the sheet `id`, ready to take new fields (the maps and the merge list it holds may still be shared) */
    sheet(book: Book, id: string): Sheet | undefined;
    /** the cell matrix of a sheet `sheet` returned, ready to take rows */
    cells(sheet: Sheet): Map<number, Map<number, Cell>>;
    /** row `r` of a matrix `cells` returned, ready to take cells; undefined when the row is empty */
    row(cells: Map<number, Map<number, Cell>>, r: number): Map<number, Cell> | undefined;
    /** the row (`rows`) or column properties of a sheet `sheet` returned, ready to take entries */
    axis(sheet: Sheet, rows: boolean): Map<number, Props>;
    /** a map (or a list of sheets) this application built: written in place from now on */
    own(m: Map<number, unknown> | SheetId[]): void;
    /** a sheet this application built (`sheet.insert`), with everything in it */
    adopt(sheet: Sheet): void;
}

export const IN_PLACE: Writer = {
    sheets: (book) => book.sheets,
    order: (book) => book.order,
    opaque: (book) => book.opaque,
    sheet: (book, id) => book.sheets.get(id),
    cells: (sheet) => sheet.cells,
    row: (cells, r) => cells.get(r),
    axis: (sheet, rows) => (rows ? sheet.rows : sheet.cols),
    own: () => {},
    adopt: () => {},
};

/** A writer for one changeset: see `Writer`. The cost of a write is the size of what it copies, never the sheet. */
export function copyOnWrite(): Writer {
    // a Set, not a WeakSet: it lives for one changeset, and weak collections with many entries are slow to collect
    const mine = new Set<object>();
    const take = <T extends object>(x: T): T => {
        mine.add(x);
        return x;
    };
    const sheets = (book: Book): Map<SheetId, Sheet> => {
        if (!mine.has(book.sheets)) book.sheets = take(new Map(book.sheets));
        return book.sheets;
    };
    return {
        sheets,
        order(book) {
            if (!mine.has(book.order)) book.order = take([...book.order]);
            return book.order;
        },
        opaque(book) {
            if (!mine.has(book.opaque)) book.opaque = take(new Map(book.opaque));
            return book.opaque;
        },
        sheet(book, id) {
            const s = book.sheets.get(id);
            if (!s || mine.has(s)) return s;
            const copy = take({ ...s });
            sheets(book).set(id, copy);
            return copy;
        },
        cells(sheet) {
            if (!mine.has(sheet.cells)) sheet.cells = take(copyIndexed(sheet.cells));
            return sheet.cells;
        },
        row(cells, r) {
            const row = cells.get(r);
            if (!row || mine.has(row)) return row;
            const copy = take(copyIndexed(row));
            cells.set(r, copy);
            return copy;
        },
        axis(sheet, rows) {
            const m = rows ? sheet.rows : sheet.cols;
            if (mine.has(m)) return m;
            const copy = take(copyIndexed(m));
            if (rows) sheet.rows = copy;
            else sheet.cols = copy;
            return copy;
        },
        own(m) {
            mine.add(m);
        },
        adopt(sheet) {
            mine.add(sheet);
            mine.add(sheet.cells);
            for (const row of sheet.cells.values()) mine.add(row);
            mine.add(sheet.rows);
            mine.add(sheet.cols);
        },
    };
}

function applyStruct(sheet: Sheet, op: StructOp, w: Writer): void {
    if (isRowAxis(op)) {
        sheet.cells = remapIndexed(sheet.cells, op);
        sheet.rows = remapIndexed(sheet.rows, op);
        w.own(sheet.cells);
        w.own(sheet.rows);
        if (op.t === 'rows.insert') sheet.rowCount += op.n;
        else if (op.t === 'rows.remove') sheet.rowCount = Math.max(0, sheet.rowCount - op.n);
    } else {
        // every row is replaced by a re-keyed copy, so the rows of another state are never written; the matrix is
        // one this application may write (copied at the first write of the changeset). The new rows are not
        // registered as owned: one entry per row would cost more than copying the few rows a later write touches.
        IndexMap.replaceEach(w.cells(sheet), (row) => {
            const nr = remapIndexed(row, op);
            return nr.size ? nr : undefined;
        });
        sheet.cols = remapIndexed(sheet.cols, op);
        w.own(sheet.cols);
        if (op.t === 'cols.insert') sheet.colCount += op.n;
        else if (op.t === 'cols.remove') sheet.colCount = Math.max(0, sheet.colCount - op.n);
    }
    const merges: Rect[] = [];
    for (const m of sheet.merges) {
        const nm = adjustRect(op, m);
        if (nm) merges.push(nm);
    }
    sheet.merges = merges.sort(compareRect);
}

/** The rectangles of two lists sorted by `compareRect`, in that order, as a new list: O(m + n). */
function mergeSorted(xs: readonly Rect[], ys: readonly Rect[]): Rect[] {
    const out: Rect[] = new Array<Rect>(xs.length + ys.length);
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < xs.length && j < ys.length) out[k++] = compareRect(ys[j]!, xs[i]!) < 0 ? ys[j++]! : xs[i++]!;
    while (i < xs.length) out[k++] = xs[i++]!;
    while (j < ys.length) out[k++] = ys[j++]!;
    return out;
}

function clamp(i: number, lo: number, hi: number): number {
    return i < lo ? lo : i > hi ? hi : i;
}

/**
 * Keys of the fingerprint chains. A family name cannot contain '@', '*' or '!' (validateOp), so the first '@'
 * always separates the scope: `family@sheet` / `family*` for the whole workbook, `!@sheet` / `!*` for exclusive.
 */
export function chainKeyOpaque(family: string, sheet: string | undefined): string {
    return sheet === undefined ? `${family}*` : `${family}@${sheet}`;
}
export function chainKeyExclusive(sheet: string | undefined): string {
    return sheet === undefined ? '!*' : `!@${sheet}`;
}


/**
 * Apply one op: in place by default; with `copyOnWrite()` (as `tryApplyOps` does) without writing into anything
 * the op does not copy first.
 */
export function applyOp(book: Book, op: Op, w: Writer = IN_PLACE): void {
    switch (op.t) {
        case 'cells.set': {
            const sheet = w.sheet(book, op.sheet);
            if (!sheet) return;
            const matrix = w.cells(sheet);
            for (const rk of Object.keys(op.cells)) {
                const r = Number(rk);
                const rowPatch = op.cells[rk]!;
                let row = w.row(matrix, r);
                for (const ck of Object.keys(rowPatch)) {
                    const c = Number(ck);
                    const next = patchCell(row?.get(c), rowPatch[ck]!);
                    if (next) {
                        if (!row) {
                            row = new IndexMap();
                            w.own(row);
                            matrix.set(r, row);
                        }
                        row.set(c, next);
                    } else if (row) {
                        row.delete(c);
                    }
                }
                if (row && row.size === 0) matrix.delete(r);
            }
            return;
        }
        case 'rows.set':
        case 'cols.set': {
            const sheet = w.sheet(book, op.sheet);
            if (!sheet) return;
            const target = w.axis(sheet, op.t === 'rows.set');
            const patch = op.t === 'rows.set' ? op.rows : op.cols;
            for (const k of Object.keys(patch)) {
                const i = Number(k);
                const next = patchProps(target.get(i), patch[k]!);
                if (next) target.set(i, next);
                else target.delete(i);
            }
            return;
        }
        case 'merges.add': {
            const sheet = w.sheet(book, op.sheet);
            if (!sheet) return;
            // as if the rectangles were added one by one, each one displacing the merges it intersects; with a
            // sweep instead of pairwise tests (R2T-5), in O(m + n log n) for n rectangles against m merges (REQ-M44)
            const rects = op.rects.filter((r) => rectArea(r) >= 2).map((r) => ({ r0: r.r0, r1: r.r1, c0: r.c0, c1: r.c1 }));
            const hit = intersectingFlags(sheet.merges, rects);
            const kept = hit.includes(true) ? sheet.merges.filter((_, i) => !hit[i]) : sheet.merges;
            let added = rects;
            // only for an operation that precheck turns down: later rectangles displace earlier ones
            if (intersectingFlags(rects, null).some((f) => f)) added = rects.filter((r, i) => !rects.some((q, j) => j > i && rectsIntersect(r, q)));
            sheet.merges = mergeSorted(kept, added.sort(compareRect));
            return;
        }
        case 'merges.remove': {
            const sheet = w.sheet(book, op.sheet);
            if (!sheet) return;
            // binary search in the sorted list, one copy per operation (R3T-3)
            sheet.merges = withoutRects(sheet.merges, op.rects);
            return;
        }
        case 'sheet.insert': {
            if (book.sheets.has(op.sheet)) return;
            const sheet = extractSheet(op.raw);
            w.adopt(sheet);
            w.sheets(book).set(op.sheet, sheet);
            const order = w.order(book);
            order.splice(clamp(op.index, 0, order.length), 0, op.sheet);
            return;
        }
        case 'sheet.remove': {
            if (!book.sheets.has(op.sheet)) return;
            w.sheets(book).delete(op.sheet);
            book.order = book.order.filter((id) => id !== op.sheet);
            w.own(book.order);
            // every chain is looked at (02 REQ-M46 charges them), and taken as written (copied once a changeset, as
            // REQ-M51 charges)
            const chains = w.opaque(book);
            for (const key of [...chains.keys()]) if (sheetOfChainKey(key) === op.sheet) chains.delete(key);
            return;
        }
        case 'sheet.move': {
            if (!book.order.includes(op.sheet)) return;
            const order = w.order(book);
            order.splice(order.indexOf(op.sheet), 1);
            order.splice(clamp(op.to, 0, order.length), 0, op.sheet);
            return;
        }
        case 'sheet.set': {
            const sheet = w.sheet(book, op.sheet);
            if (!sheet) return;
            const props = patchProps(sheet.props, op.props) ?? {};
            // new properties: a rename folds the new name, which the operation carries; any other patch keeps the fold
            // the old properties hold (02 REQ-M54, R9T-A1)
            carryFold(sheet.props, props);
            sheet.props = props;
            return;
        }
        case 'book.set': {
            book.props = patchProps(book.props, op.props) ?? {};
            return;
        }
        case 'opaque': {
            if (op.sheet !== undefined && !book.sheets.has(op.sheet)) return;
            const key = chainKeyOpaque(op.family, op.sheet);
            w.opaque(book).set(key, hashStr(`${book.opaque.get(key) ?? ''}|${canon(op.muts as unknown as Json)}`));
            return;
        }
        case 'exclusive': {
            if (op.sheet !== undefined && !book.sheets.has(op.sheet)) return;
            const key = chainKeyExclusive(op.sheet);
            w.opaque(book).set(key, hashStr(`${book.opaque.get(key) ?? ''}|${canon(op.muts as unknown as Json)}`));
            return;
        }
        default: {
            if (isStructOp(op)) {
                const sheet = w.sheet(book, op.sheet);
                if (sheet) applyStruct(sheet, op, w);
            }
        }
    }
}

export function applyOps(book: Book, ops: readonly Op[]): void {
    for (const op of ops) applyOp(book, op);
}

/** Non-mutating convenience used by tests and tools. */
export function applied(book: Book, ops: readonly Op[]): Book {
    const b = cloneBook(book);
    applyOps(b, ops);
    return b;
}
