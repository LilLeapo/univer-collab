/**
 * Generators of the property files: wider than `gen.ts` on purpose (sizes, indexes far apart, many style entries,
 * long names with characters whose fold is not ASCII, rectangles in random order), so that a property reaches the
 * members of a bug family nobody reported. Every generator draws from an `Rng`, so it shrinks under `rngOf`.
 */
import type { Book, CellPatch, CellsPatch, IndexedPatch, Json, JsonObject, Op, PropsPatch, Rect } from '../../../ot/src/index';
import { applyOp, emptyBook, extractSheet, rectsIntersect, sheetToRaw } from '../../../ot/src/index';
import { chance, pick, type Rng, weighted } from '../rng';

export const SHEETS = ['s1', 's2'] as const;

/** Row and column indexes: dense near 0, and a cluster far away (a dictionary in V8, 02 REQ-M40). */
export function idx(rng: Rng, far = true): number {
    return far && chance(rng, 1, 4) ? 1000 + rng.int(0, 3) : rng.int(0, 7);
}

/** Flat style entries in normal form (02 REQ-M35), many keys, so a cell can carry more than 16 of them (R5T-A1). */
export const STYLE_ENTRIES: readonly (readonly [string, Json])[] = [
    ['bl', 1], ['it', 1], ['fs', 12], ['ff', 'Arial'], ['va', 1], ['ht', 2], ['vt', 1], ['tb', 1], ['td', 1], ['stf', 1],
    ['eastAsiaFontFamily', 'Song'], ['bg', { rgb: '#f00' }], ['bd.t', { s: 1, cl: { rgb: '#000' } }], ['bd.b', { s: 2 }],
    ['bd.l', { s: 1 }], ['bd.r', { s: 3 }], ['bd.tl_br', { s: 1 }], ['bd.bl_tr', { s: 1 }], ['n', { pattern: '0.00' }],
    ['tr', { a: 45 }], ['pd', { t: 1, l: 2 }], ['bbl', { s: 1 }], ['$tx', { cl: { rgb: '#111' } }],
];

export function stylePatch(rng: Rng, max = 6): PropsPatch | undefined {
    const n = rng.int(0, max);
    if (n === 0) return undefined;
    const out: PropsPatch = {};
    for (let i = 0; i < n; i++) {
        const [k, v] = pick(rng, STYLE_ENTRIES);
        out[k] = chance(rng, 1, 6) ? null : v;
    }
    return out;
}

function cellPatch(rng: Rng, styles: number): CellPatch {
    const p: CellPatch = {};
    if (chance(rng, 2, 3)) p.c = weighted<JsonObject | null>(rng, [[{ v: rng.int(1, 3), t: 2 }, 3], [{ v: 'a', t: 1 }, 2], [{ f: '=A1' }, 1], [null, 1]]);
    const s = stylePatch(rng, styles);
    if (s) p.s = s;
    if (chance(rng, 1, 5)) p.x = chance(rng, 1, 2) ? null : { k: rng.int(1, 2) };
    if (Object.keys(p).length === 0) p.x = null;
    return p;
}

export function cellsPatch(rng: Rng, maxRows = 6, maxCols = 5, styles = 6, far = true): CellsPatch {
    const out: CellsPatch = {};
    for (let i = rng.int(1, maxRows); i > 0; i--) {
        const r = String(idx(rng, far));
        const row = (out[r] ??= {});
        for (let j = rng.int(1, maxCols); j > 0; j--) row[String(idx(rng, far))] = cellPatch(rng, styles);
    }
    return out;
}

function axisPatch(rng: Rng, axis: 'row' | 'col', maxKeys = 8, far = true): IndexedPatch {
    const out: IndexedPatch = {};
    for (let i = rng.int(1, maxKeys); i > 0; i--) {
        const p: PropsPatch = {};
        const k = pick(rng, axis === 'row' ? ['h', 'hd', 'ia', 's', 'custom'] : ['w', 'hd', 's', 'custom']);
        p[k] = chance(rng, 1, 6) ? null : k === 'h' || k === 'w' ? 20 : k === 's' ? { bl: 1 } : k === 'custom' ? { k: 1 } : 1;
        out[String(idx(rng, far))] = p;
    }
    return out;
}

/** A rectangle of at least two cells near the origin (or far away), within `span`. */
export function smallRect(rng: Rng, span = 12, far = true): Rect {
    for (;;) {
        const base = far && chance(rng, 1, 5) ? 1000 : 0;
        const r0 = base + rng.int(0, span);
        const c0 = base + rng.int(0, span);
        const r = { r0, r1: r0 + rng.int(0, 2), c0, c1: c0 + rng.int(0, 2) };
        if ((r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1) >= 2) return r;
    }
}

/** Names of up to 255 code units, with characters whose fold is not ASCII (U+0130, U+03A3, final sigma, astral). */
export const NAME_POOL = [
    'Data', 'DATA', 'Plan', 'ΑΣ', 'ας', 'ασ', 'İx', 'i̇x', '\u{10400}a', '\u{10428}A',
    'L'.repeat(255), 'l'.repeat(255), 'İ'.repeat(255), 'Σ'.repeat(254) + 'ς', 'σ'.repeat(255), `${'😀'.repeat(127)}x`,
] as const;

export function name(rng: Rng): string {
    return pick(rng, NAME_POOL);
}

/** A raw of a new sheet in normal form (02 REQ-M28). */
export function newSheetRaw(rng: Rng, id: string, nm = name(rng)): JsonObject {
    const raw: JsonObject = { name: nm, rowCount: rng.int(3, 9), columnCount: rng.int(3, 6) };
    if (chance(rng, 1, 2)) raw.cellData = { 0: { 0: { v: 1, t: 2 } } };
    return sheetToRaw(extractSheet(raw), id);
}

/**
 * One operation that passes `validateOp`, drawn without a state: what the transform and its meter take (03 §1: the
 * transform is total on well formed operations, precheck is not needed). Mostly on two sheets, so that pairs on one
 * sheet and on two different ones both occur.
 */
export function anyOp(rng: Rng, dense = false): Op {
    // dense: one sheet, indexes near 0 and the kinds that split and drop each other (structure, cells, merges), so
    // that the grid's nested cases (a side split in two, a side dropped to nothing) occur
    const sheet = dense ? 's1' : pick(rng, SHEETS);
    const far = !dense;
    if (dense) {
        const k = weighted<string>(rng, [['cells.set', 6], ['rows.set', 2], ['merges.add', 2], ['merges.remove', 1], ['rows.insert', 3], ['rows.remove', 4], ['cols.insert', 2], ['cols.remove', 3], ['rows.move', 2], ['cols.move', 1]]);
        switch (k) {
            case 'cells.set':
                return { t: 'cells.set', sheet, cells: cellsPatch(rng, 3, 3, 3, false) };
            case 'rows.set':
                return { t: 'rows.set', sheet, rows: axisPatch(rng, 'row', 4, false) };
            case 'merges.add':
            case 'merges.remove': {
                const rects: Rect[] = [];
                for (let i = rng.int(1, 3); i > 0; i--) rects.push(smallRect(rng, 6, false));
                return { t: k, sheet, rects };
            }
            case 'rows.move':
            case 'cols.move': {
                const from = rng.int(0, 6);
                const n = rng.int(1, 3);
                const to = chance(rng, 1, 2) ? rng.int(0, Math.max(0, from - 1)) : from + n + 1 + rng.int(0, 2);
                return { t: k, sheet, from, n, to: to >= from && to <= from + n ? from + n + 1 : to };
            }
            default:
                return { t: k as 'rows.insert', sheet, at: rng.int(0, 7), n: rng.int(1, 4) };
        }
    }
    const kind = weighted<string>(rng, [
        ['cells.set', 14], ['rows.set', 4], ['cols.set', 4], ['merges.add', 4], ['merges.remove', 4], ['rows.insert', 3], ['cols.insert', 3],
        ['rows.remove', 3], ['cols.remove', 3], ['rows.move', 1], ['cols.move', 1], ['sheet.set', 4], ['sheet.insert', 2], ['sheet.remove', 1],
        ['sheet.move', 1], ['book.set', 1], ['opaque', 1], ['exclusive', 1],
    ]);
    switch (kind) {
        case 'cells.set':
            return { t: 'cells.set', sheet, cells: cellsPatch(rng, 6, 5, chance(rng, 1, 4) ? 20 : 6) };
        case 'rows.set':
            return { t: 'rows.set', sheet, rows: axisPatch(rng, 'row') };
        case 'cols.set':
            return { t: 'cols.set', sheet, cols: axisPatch(rng, 'col') };
        case 'merges.add':
        case 'merges.remove': {
            const rects: Rect[] = [];
            for (let i = rng.int(1, 8); i > 0; i--) rects.push(smallRect(rng));
            return { t: kind, sheet, rects };
        }
        case 'rows.insert':
        case 'cols.insert':
        case 'rows.remove':
        case 'cols.remove':
            return { t: kind, sheet, at: idx(rng, far), n: rng.int(1, 4) };
        case 'rows.move':
        case 'cols.move': {
            const from = idx(rng, false);
            const n = rng.int(1, 3);
            const to = chance(rng, 1, 2) ? rng.int(0, Math.max(0, from - 1)) : from + n + 1 + rng.int(0, 3);
            return to >= from && to <= from + n ? { t: kind, sheet, from, n, to: from + n + 1 } : { t: kind, sheet, from, n, to };
        }
        case 'sheet.set': {
            const props: PropsPatch = {};
            if (chance(rng, 3, 4)) props.name = name(rng);
            if (chance(rng, 1, 3) || Object.keys(props).length === 0) props.hidden = pick(rng, [0, 1, 2]);
            return { t: 'sheet.set', sheet, props };
        }
        case 'sheet.insert': {
            const id = pick(rng, ['n1', 'n2', 's2']);
            return { t: 'sheet.insert', sheet: id, index: rng.int(0, 2), raw: newSheetRaw(rng, id) };
        }
        case 'sheet.remove':
            return { t: 'sheet.remove', sheet, index: rng.int(0, 1) };
        case 'sheet.move':
            return { t: 'sheet.move', sheet, to: rng.int(0, 1) };
        case 'book.set':
            return { t: 'book.set', props: { name: pick(rng, ['B', 'Budget']) } };
        case 'opaque':
            return chance(rng, 1, 2) ? { t: 'opaque', family: pick(rng, ['cf', 'dv']), sheet, muts: [{ id: 'm', params: 1 }] } : { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 2 }] };
        default:
            return chance(rng, 1, 2) ? { t: 'exclusive', sheet, muts: [{ id: 'e', params: 1 }] } : { t: 'exclusive', muts: [{ id: 'e', params: 2 }] };
    }
}

export function anySeq(rng: Rng, min = 1, max = 4, dense = false): Op[] {
    const out: Op[] = [];
    for (let i = rng.int(min, max); i > 0; i--) out.push(anyOp(rng, dense));
    return out;
}

export interface BigBookOptions {
    sheets?: number;
    maxRows?: number;
    maxCells?: number;
    maxMerges?: number;
    chains?: number;
    names?: boolean;
}

/**
 * A state with some weight: up to `sheets` sheets of up to `maxRows` rows holding cells (several per row), row and
 * column properties, merges that do not overlap (sorted, 02 §2.1), fingerprint chains on the sheets and the
 * workbook. Built through `extractSheet` and `applyOp`, so it is a state the model makes (02 §2.6).
 */
export function bigBook(rng: Rng, o: BigBookOptions = {}): Book {
    const book = emptyBook();
    book.props.name = 'Book';
    const n = rng.int(1, o.sheets ?? 3);
    for (let i = 0; i < n; i++) {
        const id = `s${i + 1}`;
        const nm = o.names ? `${pick(rng, NAME_POOL).slice(0, 250)}${i}` : `Tab${i + 1}`;
        book.sheets.set(id, extractSheet({ name: nm, rowCount: 2000, columnCount: 1200, hidden: 0 }));
        book.order.push(id);
        const s = book.sheets.get(id)!;
        const rows = rng.int(0, o.maxRows ?? 40);
        const cells: CellsPatch = {};
        for (let r = 0; r < rows; r++) {
            const row: { [c: string]: CellPatch } = {};
            for (let c = rng.int(1, o.maxCells ?? 6); c > 0; c--) row[String(chance(rng, 1, 5) ? 1000 + rng.int(0, 50) : rng.int(0, 30))] = { c: { v: r, t: 2 } };
            cells[String(chance(rng, 1, 5) ? 1000 + rng.int(0, 500) : rng.int(0, 60))] = row;
        }
        if (rows) applyOp(book, { t: 'cells.set', sheet: id, cells });
        const rp: IndexedPatch = {};
        for (let k = rng.int(0, 10); k > 0; k--) rp[String(rng.int(0, 1500))] = { h: 20 };
        if (Object.keys(rp).length) applyOp(book, { t: 'rows.set', sheet: id, rows: rp });
        const cp: IndexedPatch = {};
        for (let k = rng.int(0, 10); k > 0; k--) cp[String(rng.int(0, 1100))] = { w: 30 };
        if (Object.keys(cp).length) applyOp(book, { t: 'cols.set', sheet: id, cols: cp });
        const rects: Rect[] = [];
        for (let k = rng.int(0, o.maxMerges ?? 20); k > 0; k--) {
            const r0 = rng.int(0, 1900);
            const c0 = rng.int(0, 1100);
            const r = { r0, r1: r0 + rng.int(0, 3), c0, c1: c0 + rng.int(1, 3) };
            if (!rects.some((q) => rectsIntersect(q, r)) && r.r1 < s.rowCount && r.c1 < s.colCount) rects.push(r);
        }
        if (rects.length) applyOp(book, { t: 'merges.add', sheet: id, rects });
    }
    for (let k = rng.int(0, o.chains ?? 6); k > 0; k--) {
        const family = pick(rng, ['cf', 'dv']);
        applyOp(book, chance(rng, 1, 4) ? { t: 'opaque', family, muts: [{ id: 'm', params: k }] } : { t: 'opaque', family, sheet: pick(rng, book.order), muts: [{ id: 'm', params: k }] });
    }
    return book;
}

/**
 * A pair of sequences that reaches the grid's nested case (03 T-4): first removes rows (columns) [j, j+m), second
 * inserts inside that range, which splits the removal in two (T-S3), then writes only inside the upper part, which
 * the first half of the split removal drops; the second half then passes through without a pair. Each side may go on
 * with more operations.
 */
export function splitThenDrop(rng: Rng): [Op[], Op[]] {
    const rows = chance(rng, 1, 2);
    const j = rng.int(0, 4);
    const m = rng.int(2, 5);
    const i = j + rng.int(1, m - 1);
    const n = rng.int(1, 2);
    const lo = i + n;
    const hi = j + m + n - 1;
    const inside = (): number => rng.int(lo, hi);
    const A: Op[] = [rows ? { t: 'rows.remove', sheet: 's1', at: j, n: m } : { t: 'cols.remove', sheet: 's1', at: j, n: m }];
    const B: Op[] = [rows ? { t: 'rows.insert', sheet: 's1', at: i, n } : { t: 'cols.insert', sheet: 's1', at: i, n }];
    const k = rng.int(0, 2);
    if (k === 0) {
        const cells: CellsPatch = {};
        for (let t = rng.int(1, 3); t > 0; t--) {
            const r = String(rows ? inside() : rng.int(0, 6));
            const c = String(rows ? rng.int(0, 6) : inside());
            (cells[r] ??= {})[c] = { c: { v: t, t: 2 } };
        }
        B.push({ t: 'cells.set', sheet: 's1', cells });
    } else if (k === 1) {
        const p: IndexedPatch = {};
        for (let t = rng.int(1, 3); t > 0; t--) p[String(inside())] = rows ? { h: 20 } : { w: 30 };
        B.push(rows ? { t: 'rows.set', sheet: 's1', rows: p } : { t: 'cols.set', sheet: 's1', cols: p });
    } else {
        const a = inside();
        const o = rng.int(0, 5);
        B.push({ t: 'merges.add', sheet: 's1', rects: [rows ? { r0: a, r1: a, c0: o, c1: o + 1 } : { r0: o, r1: o + 1, c0: a, c1: a }] });
    }
    if (chance(rng, 1, 2)) A.push(anyOp(rng, true));
    if (chance(rng, 1, 2)) B.push(anyOp(rng, true));
    return [A, B];
}
