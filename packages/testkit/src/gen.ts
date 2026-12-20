/**
 * State-dependent generators of valid canonical operations (spec 09 §3).
 * Sheets are deliberately tiny and dense so that concurrent operations collide often.
 */
import type { Book, CellPatch, CellsPatch, IndexedPatch, Json, JsonObject, Op, OpKind, PropsPatch, RawMutation, Rect, Sheet } from '../../ot/src/index';
import {
    applyOp, cloneBook, emptyBook, extractSheet, flattenStyle, foldName, normAxisProps, normContent, normStyle, normTextGroup, precheck, rectsIntersect, sheetToRaw,
    TEXT_GROUP_KEY,
} from '../../ot/src/index';
import { chance, pick, type Rng, weighted } from './rng';

export const FAMILIES = ['cf', 'dv'] as const;
/** A name of the longest length, so that T-P3 has to cut it (R2T-2, R2T-9). Names `dedupeName` gives are not in
 * the pool: a concurrent rename to one of them is LIM-18. */
export const LONG_NAME = 'L'.repeat(255);
const NAMES = ['Sheet1', 'Data', 'Plan', LONG_NAME] as const;
/** New sheet ids, one with the characters that separate chain keys (R2T-9). */
const NEW_SHEET_IDS = ['n1', 'n2', 'n@*!'] as const;
const HIDDEN = [0, 1, 2] as const;

export interface GenOptions {
    /** Relative weights per op kind; missing kinds use the default. Zero disables a kind. */
    weights?: Partial<Record<OpKind, number>>;
    maxSheets?: number;
    /**
     * The wide vocabulary (R3T-8, from the review's supplementary generator): every style key with values that are
     * the normal form of wild raw styles, content with p / si / ref / xf / ft / fd, custom data of every JSON shape,
     * sheet names that differ only in case, several sheet properties in one sheet.set, book names, sheet.insert raws
     * made from wild snapshots, fresh sheet ids, row and column properties from wild values, and (in `genBook`)
     * sheets built from wild snapshots with ids that use the chain-key separators. Off by default: other suites
     * replay the default streams by seed.
     */
    wide?: boolean;
    /**
     * Sparse indexes (R5T-A4, R5T-B6): sheets of about 1 000 rows and columns, and every row, column and position
     * drawn from two clusters, near 0 and near 1 000, so that operations and states hold objects keyed by indexes
     * far apart (which `keyedObject` builds through `JSON.parse`, 02 REQ-M40); custom data with such keys too.
     * Off by default: other suites replay the default streams by seed.
     */
    far?: boolean;
}

/** An index in [0, count - 1] (`far`: from the cluster near 0 or the one near 1 000, see GenOptions.far). */
function index(rng: Rng, count: number, far: boolean | undefined): number {
    if (!far) return rng.int(0, count - 1);
    const i = chance(rng, 1, 2) ? rng.int(0, 5) : rng.int(FAR, FAR + 5);
    return Math.min(i, count - 1);
}
const FAR = 1000;

/** Custom data with index keys far apart (`far`). */
function farCustom(rng: Rng): Json {
    return pick<Json>(rng, [{ [FAR]: rng.int(1, 2) }, { 0: 1, [FAR + rng.int(0, 3)]: { [FAR]: [1] } }, { k: 1, [FAR * 2]: 0 }]);
}

const DEFAULT_WEIGHTS: Record<OpKind, number> = {
    'cells.set': 30,
    'rows.set': 6,
    'cols.set': 6,
    'merges.add': 8,
    'merges.remove': 6,
    'rows.insert': 8,
    'cols.insert': 8,
    'rows.remove': 8,
    'cols.remove': 8,
    'rows.move': 4,
    'cols.move': 4,
    'sheet.insert': 3,
    'sheet.remove': 3,
    'sheet.move': 2,
    'sheet.set': 6,
    'book.set': 2,
    'opaque': 4,
    'exclusive': 2,
};

function genContent(rng: Rng): JsonObject | null {
    return weighted<() => JsonObject | null>(rng, [
        [() => null, 2],
        [() => ({ v: rng.int(1, 3), t: 2 }), 4],
        [() => ({ v: pick(rng, ['a', 'b']), t: 1 }), 3],
        [() => ({ f: pick(rng, ['=A1+1', '=SUM(A1:B2)']) }), 2],
        [() => ({ v: 1, t: 3 }), 1],
        // values as they come out of imported or hand-written snapshots, brought to normal form (R1P-26)
        [() => normContent(pick<JsonObject>(rng, WILD_CONTENT)) ?? null, 2],
    ])();
}

/** Raw cell contents that are not what Univer itself would store; `normContent` must type them the way Univer keeps them. */
export const WILD_CONTENT: JsonObject[] = [
    { v: '12' }, { v: 7 }, { v: 1.5 }, { v: true }, { v: false }, { v: 'text' }, { v: '' }, { v: 'TRUE' },
    { v: '7', t: 2 }, { v: 'abc', t: 2 }, { v: 5, t: 1 }, { v: 'TRUE', t: 3 }, { v: 0, t: 3 }, { v: 'no', t: 3 }, { v: 2, t: 3 },
    { v: '007', t: 4 }, { v: 9, t: 4 }, { v: 3, t: 9 }, { t: 1 }, { v: '1e3', t: 2 }, { v: ' 1 ', t: 3 },
];

function genStylePatch(rng: Rng): PropsPatch {
    const out: PropsPatch = {};
    const n = rng.int(1, 2);
    for (let i = 0; i < n; i++) {
        const key = pick(rng, ['bl', 'bg', 'bd.t', 'bd.l', TEXT_GROUP_KEY, 'n', 'fs', 'tr', 'pd']);
        if (chance(rng, 1, 5)) {
            out[key] = null;
            continue;
        }
        switch (key) {
            case 'bl':
                out[key] = rng.int(0, 1);
                break;
            case 'bg':
                out[key] = { rgb: pick(rng, ['#f00', '#0f0']) };
                break;
            case 'bd.t':
            case 'bd.l':
                out[key] = { s: rng.int(1, 2), cl: { rgb: '#000' } };
                break;
            case 'n':
                out[key] = { pattern: pick(rng, ['0.00', '@']) };
                break;
            case 'fs':
                out[key] = pick(rng, [10, 14]);
                break;
            case 'tr':
                out[key] = { a: pick(rng, [0, 45]) };
                break;
            case 'pd':
                out[key] = { t: rng.int(1, 2), l: 3 };
                break;
            default: {
                const g: JsonObject = {};
                if (chance(rng, 2, 3)) g.cl = { rgb: pick(rng, ['#111', '#222']) };
                if (chance(rng, 1, 2)) g.ul = { s: 1 };
                if (chance(rng, 1, 4)) g.st = { s: 1, cl: { rgb: '#333' } };
                // in normal form: the decorations take the text colour (REQ-M35)
                out[key] = Object.keys(g).length ? normTextGroup(g) : { cl: { rgb: '#111' } };
            }
        }
    }
    return out;
}

function genCellPatch(rng: Rng, far?: boolean): CellPatch {
    const p: CellPatch = {};
    const shape = rng.int(0, 9);
    if (shape <= 5) p.c = genContent(rng);
    if (shape >= 4 && shape <= 8) p.s = genStylePatch(rng);
    if (shape === 9) p.x = chance(rng, 1, 3) ? null : far ? farCustom(rng) : { k: rng.int(1, 2) };
    return p;
}

function genCellsSet(rng: Rng, id: string, s: Sheet, far?: boolean): Op | undefined {
    if (s.rowCount === 0 || s.colCount === 0) return undefined;
    const cells: CellsPatch = {};
    const n = rng.int(1, 4);
    for (let i = 0; i < n; i++) {
        const r = String(index(rng, s.rowCount, far));
        const c = String(index(rng, s.colCount, far));
        (cells[r] ??= {})[c] = genCellPatch(rng, far);
    }
    return { t: 'cells.set', sheet: id, cells };
}

/** Every replicated row / column property (R2T-9): sizes, flags, a style in normal form, custom data. */
const ROW_KEYS = ['h', 'h', 'hd', 'hd', 'ia', 's', 'custom'] as const;
const COL_KEYS = ['w', 'w', 'hd', 'hd', 's', 'custom'] as const;

function genAxisValue(rng: Rng, key: string, far?: boolean): JsonObject[string] {
    switch (key) {
        case 'hd':
        case 'ia':
            return rng.int(0, 1);
        case 's':
            return pick<JsonObject>(rng, [{ bl: 1 }, { bg: { rgb: '#f00' } }, { it: 1, fs: 12 }]);
        case 'custom':
            return far ? farCustom(rng) : { k: rng.int(1, 2) };
        default:
            return rng.int(20, 22);
    }
}

function genIndexed(rng: Rng, count: number, keys: readonly string[], far?: boolean): IndexedPatch | undefined {
    if (count === 0) return undefined;
    const out: IndexedPatch = {};
    const n = rng.int(1, 2);
    for (let i = 0; i < n; i++) {
        const idx = String(index(rng, count, far));
        const m = rng.int(1, 2);
        for (let j = 0; j < m; j++) {
            const key = pick(rng, keys);
            (out[idx] ??= {})[key] = chance(rng, 1, 5) ? null : genAxisValue(rng, key, far);
        }
    }
    return out;
}

function genRect(rng: Rng, s: Sheet, far?: boolean): Rect | undefined {
    if (s.rowCount === 0 || s.colCount === 0) return undefined;
    const r0 = index(rng, s.rowCount, far);
    const c0 = index(rng, s.colCount, far);
    const r1 = Math.min(s.rowCount - 1, r0 + rng.int(0, 2));
    const c1 = Math.min(s.colCount - 1, c0 + rng.int(0, 2));
    if ((r1 - r0 + 1) * (c1 - c0 + 1) < 2) return undefined;
    return { r0, r1, c0, c1 };
}

function genMergesAdd(rng: Rng, id: string, s: Sheet, far?: boolean): Op | undefined {
    const rects: Rect[] = [];
    const want = rng.int(1, 2);
    for (let tries = 0; tries < 6 && rects.length < want; tries++) {
        const r = genRect(rng, s, far);
        if (!r) continue;
        if (s.merges.some((m) => rectsIntersect(m, r)) || rects.some((m) => rectsIntersect(m, r))) continue;
        rects.push(r);
    }
    return rects.length ? { t: 'merges.add', sheet: id, rects } : undefined;
}

function genMergesRemove(rng: Rng, id: string, s: Sheet): Op | undefined {
    if (s.merges.length === 0) return undefined;
    const first = rng.int(0, s.merges.length - 1);
    const rects = [{ ...s.merges[first]! }];
    if (s.merges.length > 1 && chance(rng, 1, 3)) {
        const second = (first + 1 + rng.int(0, s.merges.length - 2)) % s.merges.length;
        rects.push({ ...s.merges[second]! });
    }
    return { t: 'merges.remove', sheet: id, rects };
}

/** The raw of a new sheet, in the normal form `sheet.insert` requires (REQ-M28): what the model makes of it. */
function genSheetRaw(rng: Rng, id: string): JsonObject {
    const rowCount = rng.int(3, 5);
    const columnCount = rng.int(3, 4);
    const raw: JsonObject = { name: pick(rng, NAMES), rowCount, columnCount };
    if (chance(rng, 1, 2)) {
        raw.cellData = { 0: { 0: { v: rng.int(1, 3), t: 2 } }, 1: { 1: { v: 'x', t: 1, s: { bl: 1, cl: { rgb: '#111' }, ul: { s: 1 }, bd: { t: { s: 1 } } } } } };
    }
    if (chance(rng, 1, 3)) raw.mergeData = [{ startRow: 0, endRow: 1, startColumn: 1, endColumn: 2 }];
    if (chance(rng, 1, 4)) raw.rowData = { 0: { h: 30, ia: 1, s: { bl: 1 } } };
    if (chance(rng, 1, 6)) raw.hidden = pick(rng, HIDDEN);
    return sheetToRaw(extractSheet(raw), id);
}

/** Generate one op that is valid on `book`. Returns undefined only when no kind is possible. */
export function genOp(rng: Rng, book: Book, opts: GenOptions = {}): Op | undefined {
    const weights = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
    const kinds = (Object.keys(weights) as OpKind[]).filter((k) => weights[k] > 0).map((k) => [k, weights[k]] as const);
    if (kinds.length === 0) return undefined;
    for (let attempt = 0; attempt < 12; attempt++) {
        const kind = weighted(rng, kinds);
        const op = genOfKind(rng, book, kind, opts);
        if (op && precheck(book, op) === null) return op;
    }
    return undefined;
}

function genOfKind(rng: Rng, book: Book, kind: OpKind, opts: GenOptions): Op | undefined {
    if (opts.wide) {
        const op = wideOfKind(rng, book, kind, opts);
        if (op !== null) return op;
    }
    if (kind === 'book.set') return { t: 'book.set', props: { name: pick(rng, ['Book', 'Budget', 'Q4']) } };
    if (kind === 'sheet.insert') {
        if (book.order.length >= (opts.maxSheets ?? 4)) return undefined;
        const free = NEW_SHEET_IDS.filter((x) => !book.sheets.has(x));
        if (free.length === 0) return undefined;
        const sheet = pick(rng, free);
        return { t: 'sheet.insert', sheet, index: rng.int(0, book.order.length), raw: genSheetRaw(rng, sheet) };
    }
    if ((kind === 'opaque' || kind === 'exclusive') && chance(rng, 1, 6)) {
        const muts = [{ id: 'x.mutation', params: { v: rng.int(1, 2) } }];
        return kind === 'opaque' ? { t: 'opaque', family: pick(rng, FAMILIES), muts } : { t: 'exclusive', muts };
    }
    if (book.order.length === 0) return undefined;
    const id = pick(rng, book.order);
    const s = book.sheets.get(id)!;
    const far = opts.far;
    switch (kind) {
        case 'cells.set':
            return genCellsSet(rng, id, s, far);
        case 'rows.set': {
            const rows = genIndexed(rng, s.rowCount, ROW_KEYS, far);
            return rows ? { t: 'rows.set', sheet: id, rows } : undefined;
        }
        case 'cols.set': {
            const cols = genIndexed(rng, s.colCount, COL_KEYS, far);
            return cols ? { t: 'cols.set', sheet: id, cols } : undefined;
        }
        case 'merges.add':
            return genMergesAdd(rng, id, s, far);
        case 'merges.remove':
            return genMergesRemove(rng, id, s);
        case 'rows.insert':
            return { t: kind, sheet: id, at: index(rng, s.rowCount + 1, far), n: chance(rng, 1, 8) ? rng.int(3, 4) : rng.int(1, 2) };
        case 'cols.insert':
            return { t: kind, sheet: id, at: index(rng, s.colCount + 1, far), n: chance(rng, 1, 8) ? rng.int(3, 4) : rng.int(1, 2) };
        case 'rows.remove':
        case 'cols.remove': {
            const count = kind === 'rows.remove' ? s.rowCount : s.colCount;
            if (count === 0) return undefined;
            const n = rng.int(1, Math.min(4, count));
            return { t: kind, sheet: id, at: index(rng, count - n + 1, far), n };
        }
        case 'rows.move':
        case 'cols.move': {
            const count = kind === 'rows.move' ? s.rowCount : s.colCount;
            if (count === 0) return undefined;
            const n = rng.int(1, Math.min(3, count));
            const from = index(rng, count - n + 1, far);
            const to = index(rng, count + 1, far);
            if (to >= from && to <= from + n) return undefined;
            return { t: kind, sheet: id, from, n, to };
        }
        case 'sheet.remove':
            return { t: 'sheet.remove', sheet: id, index: book.order.indexOf(id) };
        case 'sheet.move':
            return { t: 'sheet.move', sheet: id, to: rng.int(0, book.order.length - 1) };
        case 'sheet.set': {
            const props: PropsPatch = {};
            const key = pick(rng, [
                'name', 'name', 'hidden', 'hidden', 'tabColor', 'freeze', 'showGridlines', 'gridlinesColor', 'defaultStyle',
                'defaultRowHeight', 'defaultColumnWidth', 'rightToLeft',
            ]);
            if (key === 'name') props.name = pick(rng, NAMES);
            else if (key === 'hidden') props.hidden = pick(rng, HIDDEN);
            else if (key === 'defaultRowHeight') props.defaultRowHeight = pick(rng, [20, 24, 30]);
            else if (key === 'defaultColumnWidth') props.defaultColumnWidth = pick(rng, [60, 88]);
            else if (key === 'rightToLeft') props.rightToLeft = rng.int(0, 1);
            else if (key === 'tabColor') props.tabColor = pick(rng, ['', '#f00', '#00f']);
            else if (key === 'showGridlines') props.showGridlines = rng.int(0, 1);
            else if (key === 'gridlinesColor') props.gridlinesColor = chance(rng, 1, 3) ? null : pick(rng, ['#ccc', '#999']);
            else if (key === 'defaultStyle') props.defaultStyle = chance(rng, 1, 3) ? null : { bl: rng.int(0, 1) };
            else {
                const xSplit = rng.int(0, 1);
                const ySplit = rng.int(0, 1);
                props.freeze = { xSplit, ySplit, startRow: ySplit ? ySplit : -1, startColumn: xSplit ? xSplit : -1 };
            }
            if (chance(rng, 1, 4)) props.hidden = pick(rng, HIDDEN);
            return { t: 'sheet.set', sheet: id, props };
        }
        case 'opaque':
            return { t: 'opaque', family: pick(rng, FAMILIES), sheet: id, muts: [{ id: 'x.mutation', params: { v: rng.int(1, 2) } }] };
        case 'exclusive':
            return { t: 'exclusive', sheet: id, muts: [{ id: 'y.mutation', params: { v: rng.int(1, 2) } }] };
        default:
            return undefined;
    }
}

/** A sequence of ops, each valid on the state left by the previous ones. `book` is not modified. */
export function genSeq(rng: Rng, book: Book, len: number, opts: GenOptions = {}): Op[] {
    const b = cloneBook(book);
    const out: Op[] = [];
    for (let i = 0; i < len; i++) {
        const op = genOp(rng, b, opts);
        if (!op) break;
        out.push(op);
        applyOp(b, op);
    }
    return out;
}

const POPULATE: GenOptions = {
    weights: {
        'cells.set': 40, 'rows.set': 4, 'cols.set': 4, 'merges.add': 8, 'merges.remove': 0,
        'rows.insert': 0, 'cols.insert': 0, 'rows.remove': 0, 'cols.remove': 0, 'rows.move': 0, 'cols.move': 0,
        'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, 'opaque': 1, 'exclusive': 0,
    },
};

/**
 * A small random workbook: 1-3 sheets of at most 7 x 6 cells, about half full, sometimes a hidden sheet among
 * them (R2T-9). Normalised (REQ-M25). With `wide`, see `genWideBook`.
 */
export function genBook(rng: Rng, opts: GenOptions = {}): Book {
    if (opts.wide) return genWideBook(rng);
    const book = emptyBook();
    book.props.name = 'Book';
    const sheets = weighted(rng, [[1, 5], [2, 3], [3, 1]] as const);
    for (let i = 0; i < sheets; i++) {
        const id = `s${i + 1}`;
        // the first sheet stays visible
        const hidden = i > 0 && chance(rng, 1, 4) ? rng.int(1, 2) : 0;
        const size = (lo: number, hi: number): number => (opts.far ? FAR + rng.int(lo, hi) : rng.int(lo, hi));
        book.sheets.set(id, extractSheet({ name: `Tab${i + 1}`, rowCount: size(3, 7), columnCount: size(3, 6), hidden }));
        book.order.push(id);
    }
    const n = rng.int(0, 10 * sheets);
    const populate = opts.far ? { ...POPULATE, far: true } : POPULATE;
    for (let i = 0; i < n; i++) {
        const op = genOp(rng, book, populate);
        if (op) applyOp(book, op);
    }
    return book;
}

// ---------------------------------------------------------------------------
// The wide vocabulary (GenOptions.wide, R3T-8)
// ---------------------------------------------------------------------------

/**
 * Names for the wide profile: names that differ only in case (R3T-6), a counter suffix as Univer appends it, the
 * longest name in two cases, characters outside ASCII. Names `dedupeName` gives are not in the pool (LIM-18).
 */
export const WIDE_NAMES = ['Sheet1', 'sheet1', 'Data', 'DATA', 'Plan', 'plan', 'PLAN', 'Plan1', LONG_NAME, LONG_NAME.toLowerCase(), 'Ω', 'ω', ' ', `${'😀'.repeat(127)}x`] as const;
/** Half of the names the wide profile writes come from here, so that two concurrent sides often meet in case only. */
const CASE_NAMES = ['Plan', 'plan', 'PLAN', 'Data', 'DATA'] as const;
const wideName = (rng: Rng): string => (chance(rng, 1, 2) ? pick(rng, CASE_NAMES) : pick(rng, WIDE_NAMES));
/** Ids of the wide profile's first sheets, with the characters that separate chain keys. */
const WIDE_IDS = ['s1', 'a@b', '*', '!x', 's|2', 'Ω'] as const;

function wideColour(rng: Rng): Json {
    return weighted<() => Json>(rng, [
        [() => ({ rgb: pick(rng, ['#f00', '#0f0', '#00f']) }), 6],
        [() => ({ th: rng.int(1, 3) }), 2],
        [() => ({ rgb: '#111', th: 2 }), 1],
        [() => ({ rgb: null }), 1],
        [() => 'red', 1],
        [() => null, 1],
    ])();
}

function wideDecoration(rng: Rng): Json {
    const d: JsonObject = {};
    if (chance(rng, 3, 4)) d.s = rng.int(0, 1);
    if (chance(rng, 1, 3)) d.cl = wideColour(rng);
    if (chance(rng, 1, 4)) d.t = rng.int(0, 3);
    if (chance(rng, 1, 6)) d.zz = 1;
    return chance(rng, 1, 10) ? null : d;
}

const BORDER_SIDES = ['t', 'r', 'b', 'l', 'tl_br', 'tl_bc', 'tl_mr', 'bl_tr', 'ml_tr', 'bc_tr'] as const;

/** A Univer style object as a hand-written or imported snapshot may hold it; `normStyle` makes it legal. */
export function wildStyle(rng: Rng): JsonObject {
    const s: JsonObject = {};
    for (let i = rng.int(1, 5); i > 0; i--) {
        const k = pick(rng, ['ff', 'eastAsiaFontFamily', 'fs', 'it', 'bl', 'ul', 'bbl', 'st', 'ol', 'bg', 'bd', 'cl', 'va', 'n', 'stf', 'tr', 'td', 'ht', 'vt', 'tb', 'pd', 'zz']);
        switch (k) {
            case 'ff':
            case 'eastAsiaFontFamily':
                s[k] = pick<Json>(rng, ['Arial', '', 7, true, { x: 1 }, null]);
                break;
            case 'ul':
            case 'bbl':
            case 'st':
            case 'ol':
                s[k] = wideDecoration(rng);
                break;
            case 'bg':
            case 'cl':
                s[k] = wideColour(rng);
                break;
            case 'bd': {
                const b: JsonObject = {};
                for (let j = rng.int(1, 3); j > 0; j--) {
                    const side: JsonObject = {};
                    if (chance(rng, 3, 4)) side.s = rng.int(0, 13);
                    if (chance(rng, 2, 3)) side.cl = wideColour(rng);
                    b[pick(rng, [...BORDER_SIDES, 'zz'])] = chance(rng, 1, 10) ? null : side;
                }
                s[k] = chance(rng, 1, 12) ? null : b;
                break;
            }
            case 'n':
                s[k] = pick<Json>(rng, [{ pattern: '0.00' }, { pattern: '@', extra: 1 }, { pattern: 5 }, 'x', null]);
                break;
            case 'tr':
                s[k] = pick<Json>(rng, [{ a: 45 }, { a: 0, v: 1 }, { v: 1, q: 2 }, 5, null]);
                break;
            case 'pd':
                s[k] = pick<Json>(rng, [{ t: 1, l: 2 }, { r: 3 }, { b: null }, [], null]);
                break;
            default:
                s[k] = pick<Json>(rng, [0, 1, 2, 3, 12.5, 'x', false, null, [1]]);
        }
    }
    return s;
}

/** A style patch in normal form: entries of `flattenStyle(wildStyle)`, and some deletions. */
function wideStylePatch(rng: Rng): PropsPatch | undefined {
    const flat = flattenStyle(wildStyle(rng)) ?? {};
    const out: PropsPatch = {};
    for (const k of Object.keys(flat)) if (chance(rng, 3, 4)) out[k] = flat[k]!;
    if (chance(rng, 1, 4)) out[pick(rng, ['bl', TEXT_GROUP_KEY, 'bd.t', 'bd.tl_br', 'n', 'ff', 'it', 'va', 'td', 'ht', 'tb', 'pd', 'tr', 'bg'])] = null;
    return Object.keys(out).length ? out : undefined;
}

const RICH_TEXT: JsonObject = { id: 'd', body: { dataStream: 'ab\r\n', textRuns: [{ st: 0, ed: 1, ts: { bl: 1 } }], paragraphs: [{ startIndex: 2 }] }, documentStyle: {} };

/**
 * Raw contents beyond v/t/f, as `normContent` must bring them to normal form: rich text, formula ids, `ref`, `xf`,
 * formula type and data with and without a formula (R3T-4), odd values.
 */
export const WIDE_CONTENT: JsonObject[] = [
    { v: -0 }, { v: 1e21 }, { v: 'x'.repeat(300) }, { v: [1, 2] }, { v: { b: 1, a: [null] } }, { v: '1e999', t: 2 },
    { f: '=A1', v: 3, t: 2, si: 'id1' }, { f: '', v: 3, t: 2, si: '' }, { f: '', v: 3, t: 2, si: 'id1' }, { si: 'id2', ft: 'x', fd: 1 },
    { f: '', v: 'k', ft: 'x', fd: { a: 1 } }, { v: 1, t: 2, ft: 'x' }, { si: '', fd: 'y', v: 'a', t: 1 }, { ft: 'x' }, { f: '=B2', ft: 'x', fd: 2 },
    { p: RICH_TEXT, v: 'ab' }, { ref: 'A1:B2', xf: { q: 1 }, v: 2 }, { v: 5, t: 2, q: 'dropped' },
];

/** Custom data of every JSON shape (cell `x`, row and column `custom` go through `compact` where it applies). */
const WIDE_CUSTOM: Json[] = [{ k: 1 }, { k: { deep: null } }, [], [null, { a: 1 }], {}, false, 0, 'x', { a: [1, { b: null }] }];

function wideCellPatch(rng: Rng): CellPatch {
    const p: CellPatch = {};
    if (chance(rng, 2, 3)) p.c = chance(rng, 1, 6) ? null : (normContent(chance(rng, 1, 2) ? pick(rng, WIDE_CONTENT) : pick(rng, WILD_CONTENT)) ?? null);
    if (chance(rng, 1, 2)) {
        const st = wideStylePatch(rng);
        if (st) p.s = st;
    }
    if (chance(rng, 1, 4)) p.x = chance(rng, 1, 3) ? null : pick(rng, WIDE_CUSTOM);
    if (!Object.keys(p).length) p.x = null;
    return p;
}

function wideAxis(rng: Rng, count: number, axis: 'row' | 'col'): IndexedPatch | undefined {
    if (count === 0) return undefined;
    const out: IndexedPatch = {};
    for (let i = rng.int(1, 3); i > 0; i--) {
        const raw: JsonObject = {};
        for (let j = rng.int(1, 3); j > 0; j--) {
            const k = pick(rng, axis === 'row' ? ['h', 'hd', 'ia', 's', 'custom', 'ah'] : ['w', 'hd', 's', 'custom']);
            if (k === 's') raw.s = wildStyle(rng);
            else if (k === 'custom') raw.custom = pick(rng, WIDE_CUSTOM);
            else if (k === 'h' || k === 'w' || k === 'ah') raw[k] = pick<Json>(rng, [0, 20, 33.5, -1, null]);
            else raw[k] = rng.int(0, 1);
        }
        const p: PropsPatch = { ...(normAxisProps(raw, axis) ?? {}) };
        if (chance(rng, 1, 4)) p[pick(rng, axis === 'row' ? ['h', 'hd', 'ia', 's', 'custom'] : ['w', 'hd', 's', 'custom'])] = null;
        if (Object.keys(p).length) out[String(rng.int(0, count - 1))] = p;
    }
    return Object.keys(out).length ? out : undefined;
}

/** A worksheet snapshot as an import may hold it; `sheetToRaw(extractSheet(.))` is the raw of a sheet.insert. */
export function wildSheet(rng: Rng, name?: string): JsonObject {
    const rowCount = rng.int(1, 9);
    const columnCount = rng.int(1, 7);
    const raw: JsonObject = { rowCount, columnCount, name: name ?? wideName(rng) };
    if (chance(rng, 1, 4)) raw.hidden = pick<Json>(rng, [0, 1, 2, '1', null]);
    if (chance(rng, 1, 4)) raw.tabColor = pick(rng, ['#f00', '']);
    if (chance(rng, 1, 4)) raw.freeze = { xSplit: rng.int(0, 2), ySplit: rng.int(0, 2), startRow: rng.int(-1, 3), startColumn: rng.int(-1, 3) };
    if (chance(rng, 1, 4)) raw.showGridlines = rng.int(0, 1);
    if (chance(rng, 1, 4)) raw.gridlinesColor = '#ccc';
    if (chance(rng, 1, 4)) raw.defaultStyle = wildStyle(rng);
    if (chance(rng, 1, 5)) raw.defaultRowHeight = pick(rng, [19, 24, 0, -2]);
    if (chance(rng, 1, 5)) raw.defaultColumnWidth = pick(rng, [60, 88]);
    if (chance(rng, 1, 6)) raw.rightToLeft = rng.int(0, 1);
    if (chance(rng, 2, 3)) {
        const cd: JsonObject = {};
        for (let i = rng.int(1, 10); i > 0; i--) {
            const cell: JsonObject = { ...pick(rng, chance(rng, 1, 2) ? WIDE_CONTENT : WILD_CONTENT) };
            if (chance(rng, 1, 2)) cell.s = wildStyle(rng);
            if (chance(rng, 1, 4)) cell.custom = pick(rng, WIDE_CUSTOM);
            ((cd[String(rng.int(0, rowCount))] ??= {}) as JsonObject)[String(rng.int(0, columnCount))] = cell;
        }
        raw.cellData = cd;
    }
    if (chance(rng, 1, 2)) {
        const md: Json[] = [];
        for (let i = rng.int(1, 4); i > 0; i--) {
            const r0 = rng.int(0, rowCount - 1);
            const c0 = rng.int(0, columnCount - 1);
            md.push({ startRow: r0, endRow: Math.min(rowCount - 1, r0 + rng.int(0, 3)), startColumn: c0, endColumn: Math.min(columnCount - 1, c0 + rng.int(0, 3)) });
        }
        raw.mergeData = md;
    }
    if (chance(rng, 1, 3)) {
        const rd: JsonObject = {};
        for (let i = rng.int(1, 3); i > 0; i--) rd[String(rng.int(0, rowCount - 1))] = { h: pick<Json>(rng, [30, -1, 'x', null]), hd: rng.int(0, 2), ia: rng.int(0, 1), ah: 12, s: wildStyle(rng), custom: pick(rng, WIDE_CUSTOM) };
        raw.rowData = rd;
    }
    if (chance(rng, 1, 3)) {
        const cd: JsonObject = {};
        for (let i = rng.int(1, 3); i > 0; i--) cd[String(rng.int(0, columnCount - 1))] = { w: pick<Json>(rng, [70, 0, null]), hd: rng.int(0, 1), s: wildStyle(rng) };
        raw.columnData = cd;
    }
    return raw;
}

function wideSheetSet(rng: Rng, id: string): Op {
    const props: PropsPatch = {};
    for (let i = rng.int(1, 3); i > 0; i--) {
        const k = pick(rng, ['name', 'name', 'name', 'name', 'hidden', 'hidden', 'tabColor', 'freeze', 'showGridlines', 'gridlinesColor', 'defaultStyle', 'defaultRowHeight', 'defaultColumnWidth', 'rightToLeft']);
        if (k === 'name') props.name = wideName(rng);
        else if (k === 'hidden') props.hidden = pick(rng, HIDDEN);
        else if (k === 'tabColor') props.tabColor = pick(rng, ['', '#f00']);
        else if (k === 'freeze') {
            const x = rng.int(0, 2);
            const y = rng.int(0, 2);
            props.freeze = { xSplit: x, ySplit: y, startRow: y ? rng.int(0, 3) : -1, startColumn: x ? rng.int(0, 3) : -1 };
        } else if (k === 'showGridlines' || k === 'rightToLeft') props[k] = rng.int(0, 1);
        else if (k === 'gridlinesColor') props[k] = chance(rng, 1, 3) ? null : '#999';
        else if (k === 'defaultStyle') {
            const st = normStyle(wildStyle(rng));
            props[k] = chance(rng, 1, 3) || !st ? null : st;
        } else if (k === 'defaultRowHeight') props[k] = pick(rng, [20, 24.5]);
        else props[k] = pick(rng, [60, 88]);
    }
    return { t: 'sheet.set', sheet: id, props };
}

/** An op of the wide vocabulary, or null to fall back to the default generator for this kind. */
function wideOfKind(rng: Rng, book: Book, kind: OpKind, opts: GenOptions): Op | undefined | null {
    if (kind === 'book.set') return { t: 'book.set', props: { name: pick(rng, ['', 'B', 'x'.repeat(1024), 'Book']) } };
    if (kind === 'sheet.insert') {
        if (book.order.length >= (opts.maxSheets ?? 6)) return undefined;
        // fresh ids most of the time, as editors make them; the recycled ones meet T-L1
        const sheet = chance(rng, 2, 3) ? `x${rng.int(1, 1_000_000)}` : pick(rng, ['n1', 'n@1', 'n*', 'n!']);
        if (book.sheets.has(sheet)) return undefined;
        return { t: 'sheet.insert', sheet, index: rng.int(0, book.order.length), raw: sheetToRaw(extractSheet(wildSheet(rng)), sheet) };
    }
    if ((kind === 'opaque' || kind === 'exclusive') && chance(rng, 1, 5)) {
        const muts: RawMutation[] = [{ id: pick(rng, ['m.a', 'm.b']), params: pick<Json>(rng, [null, 1, { v: rng.int(1, 3) }, [1, { a: null }]]) }];
        return kind === 'opaque' ? { t: 'opaque', family: pick(rng, FAMILIES), muts } : { t: 'exclusive', muts };
    }
    if (book.order.length === 0) return undefined;
    const id = pick(rng, book.order);
    const s = book.sheets.get(id)!;
    switch (kind) {
        case 'cells.set': {
            if (s.rowCount === 0 || s.colCount === 0) return undefined;
            const cells: CellsPatch = {};
            for (let i = rng.int(1, 8); i > 0; i--) (cells[String(rng.int(0, s.rowCount - 1))] ??= {})[String(rng.int(0, s.colCount - 1))] = wideCellPatch(rng);
            return { t: 'cells.set', sheet: id, cells };
        }
        case 'rows.set': {
            const rows = wideAxis(rng, s.rowCount, 'row');
            return rows ? { t: 'rows.set', sheet: id, rows } : undefined;
        }
        case 'cols.set': {
            const cols = wideAxis(rng, s.colCount, 'col');
            return cols ? { t: 'cols.set', sheet: id, cols } : undefined;
        }
        case 'sheet.set':
            return wideSheetSet(rng, id);
        default:
            return null;
    }
}

/**
 * A workbook of the wide profile: 1-4 sheets built from wild snapshots, with ids that use the chain-key separators
 * and names from `WIDE_NAMES` (unique without regard to case, INV-M4), the first sheet visible; then some content.
 * Normalised (REQ-M25).
 */
export function genWideBook(rng: Rng): Book {
    const book = emptyBook();
    book.props.name = pick(rng, ['Book', '', 'x'.repeat(1024)]);
    const taken = new Set<string>();
    for (let i = rng.int(1, 4); i > 0; i--) {
        const id = pick(rng, WIDE_IDS);
        if (book.sheets.has(id)) continue;
        let name = `T${book.order.length}`;
        const cand = pick(rng, WIDE_NAMES);
        // unique by the model's fold (INV-M4, REQ-M49), which agrees with toLowerCase on every name of WIDE_NAMES
        if (chance(rng, 1, 2) && !taken.has(foldName(cand))) name = cand;
        taken.add(foldName(name));
        const sheet = extractSheet(wildSheet(rng, name));
        if (book.order.length === 0) sheet.props.hidden = 0;
        book.sheets.set(id, sheet);
        book.order.push(id);
    }
    const fill: GenOptions = { wide: true, weights: { ...POPULATE.weights, 'merges.add': 4, 'rows.set': 4, 'cols.set': 4 } };
    for (let i = rng.int(0, 12); i > 0; i--) {
        const op = genOp(rng, book, fill);
        if (op) applyOp(book, op);
    }
    return book;
}
