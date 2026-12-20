/** L1/L2: state differences as operations. */
import { describe, expect, it } from 'vitest';
import type { Book, Json, JsonObject } from '../src/index';
import { genBook, genSeq, WILD_CONTENT } from '../../testkit/src/gen';
import { chance, pick, type Rng, seeded } from '../../testkit/src/rng';
import {
    applied, applyOp, bookToJson, canon, cloneBook, diffBook, diffCell, diffProps, extractBook, extractSheet, normalizeBook, precheck, precheckOps, sheetToJson, sheetToRaw, validateOps,
} from '../src/index';
import { book, forbidden, keysOf, own } from './helpers';

describe('diffProps / diffCell', () => {
    it('reports sets and deletions, and nothing when equal', () => {
        expect(diffProps({ a: 1, b: 2 }, { a: 1, c: 3 })).toEqual({ b: null, c: 3 });
        expect(diffProps({ a: { x: 1 } }, { a: { x: 1 } })).toBeUndefined();
        expect(diffProps({ a: 1, b: 2 }, { a: 9, b: 3 }, ['a'])).toEqual({ a: 9 });
        expect(diffProps(undefined, undefined)).toBeUndefined();
    });

    it('compares the three groups of a cell independently', () => {
        expect(diffCell({ c: { v: 1 }, s: { bl: 1 } }, { c: { v: 1 }, s: { bl: 1 } })).toBeUndefined();
        expect(diffCell({ c: { v: 1 }, s: { bl: 1, it: 1 }, x: 1 }, { c: { v: 2 }, s: { bl: 1 } })).toEqual({ c: { v: 2 }, s: { it: null }, x: null });
        expect(diffCell(undefined, { c: { f: '=A1' } })).toEqual({ c: { f: '=A1' } });
        expect(diffCell({ c: { v: 1 } }, undefined)).toEqual({ c: null });
    });
});

describe('diffBook', () => {
    it('R4T-A5 / REQ-M34: a sheet only `to` has is inserted in normal form (sheet.insert builds it with extractSheet); a sheet both have gets its content written as it is', () => {
        // the reviewer's case: both states are legal (INV-M1..M6), neither cell content is in normal form ({v: 1} without t)
        const from = book(1, 3, 3);
        const to = cloneBook(from);
        to.sheets.get('s1')!.cells.set(0, new Map([[0, { c: { v: 1 } }]]));
        const s2 = extractSheet({ name: 'Two', rowCount: 3, columnCount: 3 });
        s2.cells.set(0, new Map([[0, { c: { v: 1 } }]]));
        to.sheets.set('s2', s2);
        to.order.push('s2');
        const got = applied(from, diffBook(from, to));
        expect(got.sheets.get('s1')!.cells.get(0)!.get(0)).toEqual({ c: { v: 1 } });
        expect(got.sheets.get('s2')!.cells.get(0)!.get(0)).toEqual({ c: { v: 1, t: 2 } });
        // so the first guarantee of REQ-M34 holds for states in normal form, not for every legal state
        expect(canon(bookToJson(got))).not.toBe(canon(bookToJson(to)));
        const sheetOf = (b: Book, id: string): Json => (bookToJson(b).sheets as JsonObject)[id]!;
        expect(canon(sheetOf(got, 's2'))).toBe(canon(sheetOf(normalizeBook(to), 's2')));
    });

    it('shows a sheet before it hides another one, so every step keeps a visible sheet (REQ-M34, R3T-7)', () => {
        const from = book(2);
        from.sheets.get('s2')!.props.hidden = 1;
        const to = book(2);
        to.sheets.get('s1')!.props.hidden = 1;
        const ops = diffBook(from, to);
        expect(precheckOps(from, ops)).toBe(null);
        expect(canon(bookToJson(applied(from, ops)))).toBe(canon(bookToJson(to)));
    });

    it('takes any state to any other state', () => {
        const rng = seeded(31);
        for (let i = 0; i < 400; i++) {
            const from = genBook(rng);
            // a related state (some edits later) and an unrelated one
            const related = applied(from, genSeq(rng, from, rng.int(0, 12)));
            const unrelated = genBook(rng);
            for (const to of [related, unrelated]) {
                const ops = diffBook(from, to);
                expect(validateOps(ops, { families: new Set(['cf', 'dv']) }), JSON.stringify(ops)).toBe(null);
                const got = applied(from, ops);
                got.opaque = new Map(to.opaque);
                expect(canon(bookToJson(got))).toBe(canon(bookToJson(to)));
            }
        }
    });

    it('is empty for equal states', () => {
        const rng = seeded(5);
        const b = genBook(rng);
        expect(diffBook(b, applied(b, []))).toEqual([]);
    });
});

/** Snapshot values of every kind, valid or not, as imported or hand-written files hold them. */
function wild(rng: Rng, choices: readonly Json[]): Json | undefined {
    return chance(rng, 1, 4) ? undefined : pick(rng, choices);
}

/**
 * Keys of every kind (02 REQ-M41, R4T-F2, R4T-F3): plain ones, an index, "__proto__", keys with a backslash, and keys
 * that only need escaping. `wildSheet` and `wildBook` put them in these places, which are the places a snapshot can
 * hold a key extraction keeps: sheet ids, style ids, the members of a sheet and of the workbook; row and cell keys;
 * in a cell, its own members and the values of p, f, si, ref, xf, ft, fd and custom; style values (top level and
 * fields); row and column properties and their custom data. Until round 5 the content keys other than p and f held
 * fixed values only (WILD_CONTENT), though this comment said every place (R5T-B4).
 */
const WILD_KEYS = ['k', 'a', '0', '__proto__', '\\', 'a\\b', '\\\\', '\n', '"', '\t', '\u0001', '/', '\ud800'];

/** An object with keys from WILD_KEYS (own properties, see `own`). */
function wildKeyed(rng: Rng, value: () => Json): JsonObject {
    const entries: [string, Json][] = [];
    for (let i = rng.int(0, 3); i > 0; i--) entries.push([pick(rng, WILD_KEYS), value()]);
    return own(entries);
}

/** Copy the own properties of `src` into `into` as own properties ("__proto__" too, unlike `Object.assign`). */
function addOwn(into: JsonObject, src: JsonObject): void {
    for (const k of Object.keys(src)) Object.defineProperty(into, k, { value: src[k], enumerable: true, writable: true, configurable: true });
}

/** Any Json, with keys of every kind at every depth. */
function wildJson(rng: Rng, depth = 0): Json {
    switch (rng.int(0, depth > 2 ? 1 : 3)) {
        case 0:
            return pick<Json>(rng, [1, 'x', '\\', null, true]);
        case 1:
            return pick<Json>(rng, [0, 'y']);
        case 2:
            return Array.from({ length: rng.int(0, 2) }, () => wildJson(rng, depth + 1));
        default:
            return wildKeyed(rng, () => wildJson(rng, depth + 1));
    }
}

/** A style whose keys, and the values its sanitisers copy as they are, hold keys of every kind. */
function wildKeyStyle(rng: Rng): JsonObject {
    const st = wildKeyed(rng, () => ({ bl: 1 }));
    const set = (k: string, x: Json): void => {
        if (chance(rng, 1, 2)) st[k] = x;
    };
    set('bl', 1);
    set('bg', { rgb: wildJson(rng) });
    set('ul', { s: wildJson(rng), cl: { rgb: wildJson(rng) } });
    set('bd', { t: { s: 1, cl: { th: wildJson(rng) } }, ...wildKeyed(rng, () => ({ s: 1 })) });
    set('tr', { a: wildJson(rng), v: 1 });
    set('pd', { t: wildJson(rng), ...wildKeyed(rng, () => 1) });
    return st;
}

const WILD_STYLES: Json[] = [
    { bl: 1 }, { ff: { x: 1 } }, 'sid', 'missing', 'constructor', { cl: { rgb: '#f00' }, ul: { s: 1 } }, { bd: { t: { s: 1 }, zz: { s: 2 } }, n: { pattern: 3 } },
    { bg: { rgb: '#0f0', extra: 1 }, tr: { a: 45, v: 1, q: 2 }, pd: { t: 1 } }, { cl: null, st: { s: 1, cl: { rgb: '#00f' } } }, { fs: 'big', it: null }, [],
];

function wildSheet(rng: Rng): JsonObject {
    const raw: JsonObject = {};
    const set = (k: string, choices: readonly Json[]): void => {
        const v = wild(rng, choices);
        if (v !== undefined) raw[k] = v;
    };
    set('name', ['A', 'B', '', 'x'.repeat(300), 3, null]);
    set('rowCount', [1, 3, 6, 0, -1, 2.5, 'x', Number.NaN]);
    set('columnCount', [1, 3, 5, -2, 1e9, 'y']);
    set('hidden', [0, 1, 2, 3, '1']);
    set('tabColor', ['', '#f00', 7]);
    set('freeze', [{ xSplit: 1, ySplit: 0, startRow: 3, startColumn: 1 }, { xSplit: -2 }, 'x', { xSplit: 1, ySplit: 1, startRow: 1, startColumn: 1 }]);
    set('defaultRowHeight', [30, 0, -1, 'x', Number.POSITIVE_INFINITY]);
    set('defaultColumnWidth', [100.5, 0, 'w']);
    set('rightToLeft', [0, 1, 2, true]);
    set('showGridlines', [0, 1, true]);
    set('gridlinesColor', ['#ccc', 5]);
    set('defaultStyle', WILD_STYLES);
    if (chance(rng, 1, 4)) raw.defaultStyle = wildKeyStyle(rng);
    addOwn(raw, wildKeyed(rng, () => 1));
    const keys = ['0', '1', '2', '4', '01', '-1', 'x', '1e0', '9999999', '\\', '1\\'];
    const cellData: JsonObject = {};
    for (let i = rng.int(0, 6); i > 0; i--) {
        const row = (cellData[pick(rng, keys)] ??= {}) as JsonObject;
        const cell: JsonObject = { ...(chance(rng, 2, 3) ? pick(rng, WILD_CONTENT) : {}) };
        const st = chance(rng, 1, 3) ? wildKeyStyle(rng) : wild(rng, [...WILD_STYLES, 'a\\b']);
        if (st !== undefined) cell.s = st;
        const x = chance(rng, 1, 2) ? wildJson(rng) : wild(rng, [{ k: 1 }, null, 3]);
        if (x !== undefined) cell.custom = x;
        if (chance(rng, 1, 4)) cell.p = wildKeyed(rng, () => wildJson(rng));
        if (chance(rng, 1, 8)) cell.f = wildJson(rng);
        // the other content keys hold any JSON too (R5T-B4); ft and fd are kept only beside a formula
        if (chance(rng, 1, 4)) {
            if (chance(rng, 1, 2)) cell.f = pick<Json>(rng, ['=A1', '=SUM(1)']);
            cell[pick(rng, ['ft', 'fd', 'xf', 'ref', 'si'])] = chance(rng, 1, 4) ? wildJson(rng) : wildKeyed(rng, () => wildJson(rng));
        }
        addOwn(cell, wildKeyed(rng, () => 1));
        row[pick(rng, keys)] = cell;
    }
    raw.cellData = cellData;
    const axis = (size: string): JsonObject => {
        const out: JsonObject = {};
        for (let i = rng.int(0, 3); i > 0; i--) {
            const p: JsonObject = {};
            for (const [k, choices] of [[size, [30, -1, 'x', 0, 2e6]], ['ah', [20]], ['hd', [0, 1, 2]], ['ia', [0, 1, 5]], ['s', WILD_STYLES], ['custom', [{ a: null, b: 1 }, {}, 2]], ['extra', [1]]] as const) {
                const v = wild(rng, choices);
                if (v !== undefined) p[k] = v;
            }
            if (chance(rng, 1, 3)) p.custom = wildJson(rng);
            if (chance(rng, 1, 4)) p.s = wildKeyStyle(rng);
            addOwn(p, wildKeyed(rng, () => 1));
            out[pick(rng, keys)] = p;
        }
        return out;
    };
    raw.rowData = axis('h');
    raw.columnData = axis('w');
    const merges: Json[] = [];
    for (let i = rng.int(0, 4); i > 0; i--) {
        const r0 = rng.int(-1, 4);
        const c0 = rng.int(0, 4);
        merges.push({ startRow: r0, endRow: r0 + rng.int(-1, 2), startColumn: c0, endColumn: c0 + rng.int(0, 2) });
    }
    raw.mergeData = merges;
    return raw;
}

function wildBook(rng: Rng): Book {
    const ids = ['s1', 's2', 's3', '__proto__', 'n@*!', '\\', 's\\2', 'q"\n', '\u0001'];
    const sheets: JsonObject = {};
    const order: string[] = [];
    for (let i = rng.int(1, 3); i > 0; i--) {
        const id = pick(rng, ids);
        Object.defineProperty(sheets, id, { value: wildSheet(rng), enumerable: true, writable: true, configurable: true });
        order.push(id);
    }
    const styles = own([['sid', { bl: 1, it: 1, cl: { rgb: '#123' }, ul: { s: 1 } }], ['a\\b', wildKeyStyle(rng)]]);
    const snapshot: JsonObject = { sheets, styles, ...wildKeyed(rng, () => 1) };
    if (chance(rng, 2, 3)) snapshot.sheetOrder = order;
    const name = wild(rng, ['Book', 3, '']);
    if (name !== undefined) snapshot.name = name;
    return extractBook(snapshot);
}

/** Precondition failures diffBook allows itself on the way (see its documentation): names and visibility only. */
const ALLOWED_ON_THE_WAY = /name already in use|last visible sheet|cannot remove the last sheet/;

describe('diffBook between any two normalised books (REQ-M25, REQ-M32, REQ-M33, REQ-M34, REQ-M41, R2A-13)', () => {
    it('R4T-F3 / REQ-M41: extraction of any snapshot is normalised and holds no forbidden key, sheetToRaw and back is the identity, and diffBook(a, b) is well formed and leads from a to b', () => {
        const rng = seeded(2026);
        const families = new Set(['cf', 'dv']);
        // keys that only need escaping are kept (REQ-M41); counted so that the generator is seen to put them there
        const escaped = new Map<string, number>();
        for (let i = 0; i < 1500; i++) {
            const a = wildBook(rng);
            const b = chance(rng, 1, 2) ? wildBook(rng) : applied(a, genSeq(rng, a, rng.int(1, 6)));
            for (const x of [a, b]) {
                expect(canon(bookToJson(normalizeBook(x))), `case ${i}`).toBe(canon(bookToJson(x)));
                // R4T-F2, R4T-F3: nothing a state holds is a key that an operation may not carry (02 REQ-M41)
                const keys = keysOf(bookToJson(x));
                expect(keys.filter(forbidden), `case ${i}`).toEqual([]);
                for (const k of keys) if (/["\n\t\u0001\ud800]/.test(k)) escaped.set(k, (escaped.get(k) ?? 0) + 1);
                for (const id of x.order) if (/["\n\u0001]/.test(id)) escaped.set(`sheet ${id}`, (escaped.get(`sheet ${id}`) ?? 0) + 1);
                for (const [id, s] of x.sheets) expect(canon(sheetToJson(extractSheet(sheetToRaw(s, id)))), `case ${i}: ${id}`).toBe(canon(sheetToJson(s)));
            }
            const ops = diffBook(a, b);
            expect(validateOps(ops, { families }), `case ${i}: ${JSON.stringify(ops).slice(0, 2000)}`).toBe(null);
            const cur = cloneBook(a);
            for (const op of ops) {
                const why = precheck(cur, op);
                if (why) expect(why, `case ${i}: ${op.t}`).toMatch(ALLOWED_ON_THE_WAY);
                applyOp(cur, op);
            }
            cur.opaque = new Map(b.opaque);
            expect(canon(bookToJson(cur)), `case ${i}`).toBe(canon(bookToJson(b)));
        }
        for (const k of ['\t', '\n', '\u0001', '"', '\ud800', 'sheet \u0001', 'sheet q"\n']) expect(escaped.get(k), JSON.stringify(k)).toBeGreaterThan(0);
    });

    it('splits merge changes into operations of at most MAX_RECTS_PER_OP rectangles', () => {
        const a = genBook(seeded(1));
        const id = a.order[0]!;
        const b = cloneBook(a);
        const s = b.sheets.get(id)!;
        s.rowCount = 30000;
        s.colCount = 4;
        s.merges = Array.from({ length: 25000 }, (_, r) => ({ r0: r, r1: r, c0: 0, c1: 1 }));
        s.cells = new Map();
        s.rows = new Map();
        const ops = diffBook(a, b).filter((op) => op.t === 'merges.add');
        expect(ops.map((op) => (op.t === 'merges.add' ? op.rects.length : 0))).toEqual([10000, 10000, 5000]);
        expect(validateOps(ops)).toBe(null);
    });
});

/** Killers of mutants that survived the whole unit project in the round-5 OT review (R5T-B5, `r5b-killers.test.ts`). */
describe('the operations diffBook gives, as REQ-M33 and REQ-M34 list them (R5T-B5)', () => {
    const mk = (sheets: Record<string, JsonObject>, order = Object.keys(sheets)): Book => extractBook({ sheets, sheetOrder: order });
    const sh = (name: string, extra: JsonObject = {}): JsonObject => ({ name, rowCount: 5, columnCount: 5, ...extra });

    it('R5T-B5 / REQ-M34 step 4: a sheet shown in step 0 gets no second "hidden" from its diffSheet; its other properties come there', () => {
        const a = mk({ a: sh('A'), b: sh('B', { hidden: 1 }) });
        expect(diffBook(a, mk({ a: sh('A'), b: sh('B') }))).toEqual([{ t: 'sheet.set', sheet: 'b', props: { hidden: 0 } }]);
        expect(diffBook(a, mk({ a: sh('A'), b: sh('B', { hidden: 0, tabColor: '#f00' }) }))).toEqual([
            { t: 'sheet.set', sheet: 'b', props: { hidden: 0 } },
            { t: 'sheet.set', sheet: 'b', props: { tabColor: '#f00' } },
        ]);
    });

    it('R5T-B5 / REQ-M33: diffSheet gives the counts, the merges (removals first), the cells, the rows, the columns and the sheet properties, in this order', () => {
        const m = (r: number): JsonObject => ({ startRow: r, endRow: r + 1, startColumn: 0, endColumn: 1 });
        const a = mk({ a: sh('A', { mergeData: [m(0)] }) });
        const b = mk({ a: sh('A', { rowCount: 7, columnCount: 4, tabColor: '#fff', mergeData: [m(2)], cellData: { 3: { 3: { v: 1 } } }, rowData: { 2: { h: 40 } }, columnData: { 2: { w: 100 } } }) });
        expect(diffBook(a, b).map((o) => o.t)).toEqual(['cols.remove', 'rows.insert', 'merges.remove', 'merges.add', 'cells.set', 'rows.set', 'cols.set', 'sheet.set']);
        const c = mk({ a: sh('A', { rowCount: 3, columnCount: 6 }) });
        expect(diffBook(a, c).map((o) => o.t)).toEqual(['rows.remove', 'cols.insert', 'merges.remove']);
    });
});
