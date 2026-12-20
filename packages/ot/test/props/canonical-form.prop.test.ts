/**
 * Family "canonical-form" (9 fixed bugs): what the model holds is in one normal form, and only that form travels.
 *
 * - valid operations keep the normal form (02 REQ-M25 "合法操作保持规范形"): on generated states, operations drawn
 *   with distortions of every kind (content Univer rewrites, style entries out of normal form, row and column
 *   properties, sheet.insert raws of imports, reserved sheet ids) that `validateOp` and `precheck` accept give a
 *   state that satisfies the invariants and `normalizeBook` gives back; a sheet.insert creates exactly its raw
 *   (REQ-M38) under an id an operation may name (REQ-M39);
 * - extraction keeps what the walk of REQ-M42 keeps, at every place, against a reference written from its bullets
 *   (plain JSON only, cut at the room of the place from the table of REQ-M42, compact where the place compacts);
 * - extraction and `normalizeBook` are total on values of any depth and on cycles (REQ-M42, REQ-M23, REQ-M25);
 * - `validateOp` takes a value at a place exactly up to its room (REQ-M42 "校验一侧", REQ-M27), and what extraction
 *   keeps travels: the sheet.insert of an extracted sheet and `diffBook` between extracted states pass (REQ-M34);
 * - the content normal form (REQ-M4, including `ft`/`fd` without a formula) and the row and column sizes and flags
 *   (REQ-M36, null heights read as 0) match references written from their pseudo-code.
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, Json, JsonObject, Op, Props, Sheet } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { checkInvariants } from '../../../testkit/src/check';
import { genBook, genOp, WIDE_CONTENT, WILD_CONTENT, wildSheet, wildStyle } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { differ, layers, RESERVED_IDS, ROOM, specAdmit, specAxisProps, specIsSheetId, specNormContent } from './spec';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import {
    applyOp, canonEqual, diffBook, extractBook, extractSheet, flattenStyle, isFlatStyleKey, limitCheck, normalizeBook, normAxisProps, normContent, precheck,
    sheetToRaw, validateOp, validateOps,
} from '../../src/index';

const SEED = propsSeed(20261223);

const put = (o: Record<string, unknown>, k: string, v: unknown): void => {
    Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
};

// ---------------------------------------------------------------------------------------------------------------
// Valid operations keep the normal form
// ---------------------------------------------------------------------------------------------------------------

function someBook(rng: Rng): Book {
    const book = genBook(rng);
    for (let k = rng.int(0, 5); k > 0; k--) {
        const op = genOp(rng, book);
        if (op && validateOp(op) === null && precheck(book, op) === null && limitCheck(book, op) === null) applyOp(book, op);
    }
    return book;
}

type Kind = 'content' | 'style' | 'axis' | 'insert' | 'any';

/** One distortion of a raw of normal form, as an import or a hand-written snapshot holds it. */
function distortRaw(rng: Rng, raw: JsonObject): void {
    const rows = raw.rowCount as number;
    const cd = (raw.cellData ??= {}) as JsonObject;
    switch (rng.int(0, 10)) {
        case 0:
            raw.rowCount = pick<Json>(rng, [-1, 1.5, '3', null]);
            break;
        case 1:
            raw.zoomRatio = 1;
            break;
        case 2:
            raw.hidden = pick<Json>(rng, ['1', true, null, 3]);
            break;
        case 3:
            raw.mergeData = [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }, { startRow: 1, endRow: 2, startColumn: 1, endColumn: 2 }];
            break;
        case 4:
            cd['01'] = { 0: { v: 1, t: 2 } };
            break;
        case 5:
            cd[String(rows + rng.int(0, 3))] = { 0: { v: 1, t: 2 } };
            break;
        case 6:
            raw.rowData = { 0: { h: pick<Json>(rng, [-1, null, 'x']), ah: 12 } };
            break;
        case 7:
            raw.id = 'another';
            break;
        case 8:
            raw.defaultRowHeight = pick<Json>(rng, [-2, 0, null]);
            break;
        case 9:
            cd['0'] = { 0: pick(rng, [...WILD_CONTENT, ...WIDE_CONTENT]) };
            break;
        default:
            cd['0'] = { 0: { v: 1, t: 2, s: { bg: { rgb: '#f00', x: 1 } } } };
    }
}

function distorted(rng: Rng, book: Book): [Kind, Op] {
    const sid = pick(rng, book.order);
    const sh = book.sheets.get(sid)!;
    const r = String(rng.int(0, Math.max(0, sh.rowCount - 1)));
    const c = String(rng.int(0, Math.max(0, sh.colCount - 1)));
    switch (rng.int(0, 4)) {
        case 0: {
            const base = pick(rng, [...WILD_CONTENT, ...WIDE_CONTENT]);
            let content: JsonObject = chance(rng, 1, 2) ? (normContent(base) ?? { v: 1, t: 2 }) : { ...base };
            if (chance(rng, 1, 3)) content = { ...content, [pick(rng, ['f', 'si', 'ft', 'fd', 'p', 'zz', 't'])]: pick<Json>(rng, [null, '', 'x', 0]) };
            return ['content', { t: 'cells.set', sheet: sid, cells: { [r]: { [c]: { c: content } } } } as Op];
        }
        case 1: {
            const s: Props = {};
            if (chance(rng, 1, 4)) {
                // entries of a style as an import holds it, under the keys of the flat form
                const w = wildStyle(rng);
                for (const k of Object.keys(w)) if (isFlatStyleKey(k) && w[k] !== null) s[k] = w[k]!;
            } else {
                const flat = flattenStyle(wildStyle(rng)) ?? {};
                for (const k of Object.keys(flat)) if (chance(rng, 3, 4)) s[k] = flat[k]!;
                const keys = Object.keys(s);
                if (keys.length && chance(rng, 1, 2)) {
                    const k = pick(rng, keys);
                    const v = s[k]!;
                    s[k] = typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v, [pick(rng, ['x', 'th', 'q', 'cl'])]: pick<Json>(rng, [1, null, {}, { rgb: '#0f0', z: 1 }]) } : pick<Json>(rng, [{ x: 1 }, [1]]);
                }
            }
            if (!Object.keys(s).length) s.bl = 1;
            return ['style', { t: 'cells.set', sheet: sid, cells: { [r]: { [c]: { s } } } } as Op];
        }
        case 2: {
            const axis = chance(rng, 1, 2) ? 'row' : 'col';
            const raw: JsonObject = {};
            if (chance(rng, 1, 2)) raw[axis === 'row' ? 'h' : 'w'] = pick<Json>(rng, [20, -1, 'x', 0, 33.5]);
            if (chance(rng, 1, 3)) raw.hd = pick(rng, [0, 1, 2]);
            if (axis === 'row' && chance(rng, 1, 4)) raw.ah = 12;
            if (chance(rng, 1, 3)) raw.s = wildStyle(rng);
            if (chance(rng, 1, 3)) raw.custom = pick<Json>(rng, [{ k: 1 }, { k: { deep: null } }, [], {}, 'x', [null, { a: null }], { a: {} }]);
            if (!Object.keys(raw).length) raw.hd = 1;
            const patch = chance(rng, 1, 2) ? (normAxisProps(raw, axis) ?? { hd: 1 }) : raw;
            const i = String(rng.int(0, Math.max(0, (axis === 'row' ? sh.rowCount : sh.colCount) - 1)));
            return ['axis', (axis === 'row' ? { t: 'rows.set', sheet: sid, rows: { [i]: patch } } : { t: 'cols.set', sheet: sid, cols: { [i]: patch } }) as Op];
        }
        case 3: {
            const id = chance(rng, 1, 4) ? pick(rng, RESERVED_IDS) : chance(rng, 1, 6) ? sid : `n${rng.int(0, 99)}`;
            const wild = wildSheet(rng, `N${rng.int(0, 99999)}`);
            let raw: JsonObject;
            if (chance(rng, 1, 3)) raw = { ...wild, id };
            else {
                raw = sheetToRaw(extractSheet(wild), id);
                if (chance(rng, 1, 2)) distortRaw(rng, raw);
            }
            return ['insert', { t: 'sheet.insert', sheet: id, index: rng.int(0, book.order.length), raw } as Op];
        }
        default:
            return ['any', genOp(rng, book) ?? ({ t: 'book.set', props: { name: 'B' } } as Op)];
    }
}

describe(`canonical-form: valid operations keep the normal form (seed ${SEED})`, () => {
    it('REQ-M25 / REQ-M27 / REQ-M35 / REQ-M38 / REQ-M39: an operation validateOp and precheck accept, drawn with distortions of content, styles, properties and sheet.insert raws, gives a state in normal form; a sheet.insert creates its raw, under an id an operation may name', () => {
        const accepted = new Map<Kind, number>();
        check(
            SEED,
            800,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = someBook(rng);
                holds(checkInvariants(book) === null, 'generator', () => `a generated state out of the invariants: ${checkInvariants(book)}`);
                for (let k = 0; k < 6; k++) {
                    const [kind, op] = distorted(rng, book);
                    if (validateOp(op) !== null || precheck(book, op) !== null || limitCheck(book, op) !== null) continue;
                    accepted.set(kind, (accepted.get(kind) ?? 0) + 1);
                    if (op.t === 'sheet.insert') holds(specIsSheetId(op.sheet), 'REQ-M39 / REQ-M38', () => `a sheet.insert under the id ${show(op.sheet)} was accepted`);
                    applyOp(book, op);
                    const bad = checkInvariants(book);
                    holds(bad === null, 'REQ-M25 / REQ-M27 / REQ-M35', () => `after the accepted ${show(op, 1500)}: ${bad}`);
                    if (op.t === 'sheet.insert') {
                        const made = book.sheets.get(op.sheet)!;
                        holds(canonEqual(sheetToRaw(made, op.sheet), op.raw), 'REQ-M38', () => `the accepted ${show(op, 1500)} created ${show(sheetToRaw(made, op.sheet), 1500)}`);
                    }
                }
            })
        );
        for (const kind of ['content', 'style', 'axis', 'insert'] as const) holds((accepted.get(kind) ?? 0) > 50, 'generator', () => `few accepted operations of kind ${kind}: ${show([...accepted])}`);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Extraction keeps what the walk of REQ-M42 keeps
// ---------------------------------------------------------------------------------------------------------------

class Thing {
    a = 1;
}

/** A value as a snapshot given as a JavaScript object may hold it: plain JSON or not (REQ-M42 "纯 Json"). */
function oddLeaf(rng: Rng): unknown {
    return pick<() => unknown>(rng, [
        () => Number.NaN,
        () => Number.POSITIVE_INFINITY,
        () => Number.NEGATIVE_INFINITY,
        () => undefined,
        () => () => 1,
        () => Symbol('s'),
        () => 10n,
        () => new Date(0),
        () => new Map([['a', 1]]),
        () => new Set([1]),
        () => Object(1),
        () => Object('s'),
        () => new Thing(),
        () => -0,
        () => Object.assign(Object.create(null) as object, { a: 1 }),
        () => {
            const a = [1, 2, 3];
            delete a[1];
            return a;
        },
        () => Array.from({ length: 0 }).concat(new Array(2)),
        () => null,
        () => 0,
        () => '',
        () => 'x',
        () => true,
        () => 1.5,
        () => JSON.parse('{"__proto__": 1, "k": 2}') as unknown,
        () => ({ 'a\\b': 1, 'b': 2 }),
        () => ({}),
        () => [],
    ])();
}

const KEYS = ['a', 'b', '0', '3', '__proto__', 'x\\y', '中', 'p'];

function wild(rng: Rng, depth: number): unknown {
    if (depth <= 0 || chance(rng, 1, 3)) return oddLeaf(rng);
    const n = rng.int(0, 3);
    if (chance(rng, 1, 2)) {
        const a: unknown[] = [];
        for (let i = 0; i < n; i++) a.push(wild(rng, depth - 1));
        if (n && chance(rng, 1, 5)) delete a[rng.int(0, n - 1)];
        return a;
    }
    const o = (chance(rng, 3, 4) ? {} : Object.create(null)) as Record<string, unknown>;
    for (let i = 0; i < n; i++) put(o, pick(rng, KEYS), wild(rng, depth - 1));
    return o;
}

/** A value `d` levels deep (one more at most when a side member is a container), with side members of `side`. */
function chain(rng: Rng, d: number, side: (rng: Rng) => unknown): unknown {
    let v: unknown = pick<Json>(rng, [1, 'z', true, 0, 2.5]);
    for (let i = 0; i < d; i++) {
        if (chance(rng, 1, 2)) {
            const a: unknown[] = [v];
            if (chance(rng, 1, 3)) a.splice(rng.int(0, 1), 0, side(rng));
            v = a;
        } else {
            const o: Record<string, unknown> = {};
            if (chance(rng, 1, 3)) put(o, pick(rng, ['c', '0', '__proto__', 'q\\']), side(rng));
            put(o, pick(rng, ['a', 'b', '7']), v);
            v = o;
        }
    }
    return v;
}

/** A value for a place of room `room`: a wild shallow one, or a chain about as deep as the room. */
const forRoom = (rng: Rng, room: number): unknown => (chance(rng, 1, 3) ? wild(rng, 4) : chain(rng, room + rng.int(-2, 2), oddLeaf));

/** The scalar entry of a style (`fs`): REQ-M35 "其余" then the final compact (REQ-M42: NaN and infinities dropped, -0 as 0). */
function styleScalar(v: unknown): unknown {
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v === 0 ? 0 : v;
    return undefined;
}

function absentOr(where: string, got: unknown, want: unknown): string | null {
    if (want === undefined) return got === undefined ? null : `${where}: kept, the walk keeps nothing`;
    if (got === undefined) return `${where}: dropped, the walk keeps a value`;
    const d = differ(got, want, false);
    return d && `${where}: ${d}`;
}

describe(`canonical-form: extraction keeps what the walk keeps (seed ${SEED})`, () => {
    it('REQ-M42 / REQ-M41 / REQ-M35 / REQ-M36: at every place (content, cell custom data, row and column custom data, style fields and scalars) extraction keeps exactly the plain JSON within the room of the place', () => {
        check(
            SEED + 1,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const P = forRoom(rng, ROOM.content);
                const X = forRoom(rng, ROOM.cellCustom);
                const R = forRoom(rng, ROOM.axisCustom);
                const C = forRoom(rng, ROOM.axisCustom);
                const S = forRoom(rng, ROOM.styleField);
                const B = forRoom(rng, ROOM.styleField);
                const Y = oddLeaf(rng);
                const raw = {
                    name: 'S',
                    rowCount: 4,
                    columnCount: 4,
                    cellData: { 0: { 0: { v: 1, p: P, custom: X, s: { fs: Y, bg: { rgb: S }, bd: { t: { s: 1, cl: { rgb: B } } } } } } },
                    rowData: { 1: { h: 20, custom: R } },
                    columnData: { 2: { w: 30, custom: C } },
                } as unknown as JsonObject;
                const sheet = total('REQ-M23', 'extractSheet', () => extractSheet(raw));
                const cell = sheet.cells.get(0)?.get(0);
                holds(cell?.c !== undefined, 'REQ-M4', () => 'the cell lost its content');
                const rgb = specAdmit(S, ROOM.styleField, true);
                const brgb = specAdmit(B, ROOM.styleField, true);
                const wantS: Record<string, unknown> = {};
                if (styleScalar(Y) !== undefined) wantS.fs = styleScalar(Y);
                if (rgb !== undefined) wantS.bg = { rgb };
                wantS['bd.t'] = brgb !== undefined ? { s: 1, cl: { rgb: brgb } } : { s: 1 };
                const wrong
                    = absentOr('content p (cleanJson, CONTENT_ROOM 59)', cell.c.p, P === null || P === undefined ? undefined : specAdmit(P, ROOM.content, false))
                    ?? absentOr('cell custom (cleanJson, CELL_CUSTOM_ROOM 59)', cell.x, X === null || X === undefined ? undefined : specAdmit(X, ROOM.cellCustom, false))
                    ?? absentOr('row custom (compact, AXIS_CUSTOM_ROOM 60)', sheet.rows.get(1)?.custom, specAdmit(R, ROOM.axisCustom, true))
                    ?? absentOr('column custom (compact, AXIS_CUSTOM_ROOM 60)', sheet.cols.get(2)?.custom, specAdmit(C, ROOM.axisCustom, true))
                    ?? absentOr('cell style (fields compact, STYLE_FIELD_ROOM 55)', cell.s, wantS);
                holds(wrong === null, 'REQ-M42 / REQ-M41', () => `${wrong} (input depths p ${layers(P, 200)}, x ${layers(X, 200)}, row ${layers(R, 200)}, col ${layers(C, 200)}, bg ${layers(S, 200)}, border ${layers(B, 200)}; fs ${show(String(Y))})`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Total on any depth
// ---------------------------------------------------------------------------------------------------------------

/** A value deeper than any stack: a chain of tens of thousands of levels, or a cycle. */
function abyss(rng: Rng): unknown {
    const kind = rng.int(0, 3);
    if (kind === 2) {
        const o: Record<string, unknown> = { a: 1 };
        o.self = o;
        return chance(rng, 1, 2) ? o : { k: [o] };
    }
    if (kind === 3) {
        const a: unknown[] = [1];
        a.push(a);
        return a;
    }
    let v: unknown = 1;
    for (let i = rng.int(60_000, 100_000); i > 0; i--) v = kind === 0 ? { a: v } : (i & 1) === 0 ? [v] : { 0: v };
    return v;
}

const fits = (x: unknown, room: number): boolean => layers(x, room + 2) <= room;

describe(`canonical-form: extraction and normalizeBook are total on any depth (seed ${SEED})`, () => {
    it('REQ-M42 / REQ-M23 / REQ-M25: a snapshot or a book holding values tens of thousands of levels deep, or cycles, at every place, is extracted and normalised without a throw, each value within the room of its place and as the walk keeps it', () => {
        check(
            SEED + 2,
            40,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const [P, X, R, S, B] = [abyss(rng), abyss(rng), abyss(rng), abyss(rng), abyss(rng)];
                const raw = {
                    name: 'S',
                    rowCount: 4,
                    columnCount: 4,
                    cellData: { 0: { 0: { v: 1, p: P, custom: X, s: { bg: { rgb: S }, bd: { t: { s: 1, cl: { rgb: B } } } } } } },
                    rowData: { 1: { h: 20, custom: R } },
                } as unknown as JsonObject;
                const book = total('REQ-M23 / REQ-M42', 'extractBook', () => extractBook({ sheets: { s1: raw } }));
                const read = (b: Book, what: string): void => {
                    const sheet = b.sheets.get('s1')!;
                    const cell = sheet.cells.get(0)!.get(0)!;
                    const s = cell.s as Record<string, { rgb?: unknown; cl?: { rgb?: unknown } }>;
                    const ok
                        = fits(cell.c!.p, ROOM.content) && fits(cell.x, ROOM.cellCustom) && fits(sheet.rows.get(1)?.custom, ROOM.axisCustom)
                        && fits(s?.bg?.rgb, ROOM.styleField) && fits(s?.['bd.t']?.cl?.rgb, ROOM.styleField);
                    holds(ok, 'REQ-M42', () => `${what} kept a value deeper than the room of its place`);
                    const wrong
                        = absentOr('content p', cell.c!.p, specAdmit(P, ROOM.content, false))
                        ?? absentOr('cell custom', cell.x, specAdmit(X, ROOM.cellCustom, false))
                        ?? absentOr('row custom', sheet.rows.get(1)?.custom, specAdmit(R, ROOM.axisCustom, true));
                    holds(wrong === null, 'REQ-M42', () => `${what}: ${wrong}`);
                };
                read(book, 'extractBook');
                // a book given as a JavaScript object (a server's `create`), its values of any depth put in place
                const given = extractBook({ sheets: { s1: { name: 'S', rowCount: 4, columnCount: 4, cellData: { 0: { 0: { v: 1 } } } } } });
                const sheet: Sheet = given.sheets.get('s1')!;
                sheet.cells.get(0)!.set(0, { c: { v: 1, t: 2, p: P as Json }, s: { 'bg': { rgb: S as Json }, 'bd.t': { s: 1, cl: { rgb: B as Json } } }, x: X as Json });
                sheet.rows.set(1, { h: 20, custom: R as Json });
                const norm = total('REQ-M25 / REQ-M42', 'normalizeBook', () => normalizeBook(given));
                read(norm, 'normalizeBook');
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// validateOp takes a value up to the room of its place; what extraction keeps travels
// ---------------------------------------------------------------------------------------------------------------

/** Plain JSON exactly `d` levels deep; with `compactable`, also what `compact` leaves alone (no null member, no empty object). */
function cleanChain(rng: Rng, d: number, compactable: boolean): Json {
    let v: Json = pick<Json>(rng, [1, 'z', true, 0, 2.5]);
    const side = (): Json => (compactable ? pick<Json>(rng, [3, 'w', false]) : pick<Json>(rng, [3, 'w', false, null]));
    for (let i = 0; i < d; i++) {
        if (chance(rng, 1, 2)) {
            const a: Json[] = [v];
            if (chance(rng, 1, 3)) a.splice(rng.int(0, 1), 0, side());
            v = a;
        } else {
            const o: JsonObject = {};
            if (chance(rng, 1, 3)) o.c = side();
            o[pick(rng, ['a', 'b', '7'])] = v;
            v = o;
        }
    }
    return v;
}

describe(`canonical-form: validateOp takes a value up to the room of its place (seed ${SEED})`, () => {
    it('REQ-M42 / REQ-M27 / REQ-M28 / REQ-M35: a cells.set content value or custom data, a rows.set or cols.set custom data, a style field of a cell or a row is accepted exactly when it is no deeper than the room of its place', () => {
        check(
            SEED + 3,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const place = rng.int(0, 5);
                const room = [ROOM.cellCustom, ROOM.content, ROOM.axisCustom, ROOM.axisCustom, ROOM.styleField, ROOM.styleField][place]!;
                const d = room + rng.int(-2, 2);
                const X = cleanChain(rng, d, place >= 2);
                const op = [
                    { t: 'cells.set', sheet: 's1', cells: { 0: { 1: { x: X } } } },
                    { t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: 1, t: 2, p: X } } } } },
                    { t: 'rows.set', sheet: 's1', rows: { 1: { custom: X } } },
                    { t: 'cols.set', sheet: 's1', cols: { 1: { custom: X } } },
                    { t: 'cells.set', sheet: 's1', cells: { 0: { 1: { s: { bg: { rgb: X } } } } } },
                    { t: 'rows.set', sheet: 's1', rows: { 1: { s: { bg: { rgb: X } } } } },
                ][place]!;
                const why = validateOp(op);
                holds((why === null) === (d <= room), 'REQ-M42 / REQ-M27', () => `a value ${d} levels deep at a place of room ${room} (${op.t}): ${why === null ? 'accepted' : `refused, ${why}`}`);
            })
        );
    });

    it('REQ-M42 / REQ-M34 / REQ-M38: the sheet.insert of a sheet extracted from a snapshot holding values about as deep as the rooms passes validateOp, and so does every operation diffBook gives between two such states', () => {
        check(
            SEED + 4,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const rawOf = (): JsonObject =>
                    ({
                        name: `S${rng.int(0, 999)}`,
                        rowCount: 4,
                        columnCount: 4,
                        cellData: { 0: { 0: { v: 1, p: forRoom(rng, ROOM.content), custom: forRoom(rng, ROOM.cellCustom), s: { bg: { rgb: forRoom(rng, ROOM.styleField) }, bd: { t: { s: 1, cl: { rgb: forRoom(rng, ROOM.styleField) } } } } } } },
                        rowData: { 1: { h: 20, custom: forRoom(rng, ROOM.axisCustom) } },
                        columnData: { 2: { w: 30, custom: forRoom(rng, ROOM.axisCustom) } },
                    }) as unknown as JsonObject;
                const a = rawOf();
                const raw = sheetToRaw(extractSheet(a), 'n1');
                const op = { t: 'sheet.insert', sheet: 'n1', index: 0, raw };
                const why = validateOp(op);
                holds(why === null, 'REQ-M42 / REQ-M38', () => `the sheet.insert of an extracted sheet was refused: ${why}`);
                const from = extractBook({ sheets: { s1: { name: 'A', rowCount: 4, columnCount: 4 } } });
                const to = extractBook({ sheets: { s1: { ...rawOf(), name: 'A' }, s2: { ...a, name: 'B' } } });
                const ops = diffBook(from, to);
                const bad = validateOps(ops);
                holds(bad === null, 'REQ-M42 / REQ-M34', () => `diffBook between extracted states gave an operation validateOps refuses: ${bad}`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Content normal form, row and column sizes and flags
// ---------------------------------------------------------------------------------------------------------------

const ABSENT = Symbol('absent');
const CONTENT_POOL: unknown[] = [
    ABSENT, ABSENT, ABSENT, null, undefined, '', 'x', '=A1', 'id1', 0, 1, 2, 3, 4, 9, -0, 1.5, true, false, '12', ' 1 ', 'TRUE', 'false', '1e3', '-0', '0x10',
    Number.NaN, Number.POSITIVE_INFINITY, { a: 1 }, [1, 2], { b: 1, a: [null] }, new Date(0),
];

describe(`canonical-form: content normal form, row and column sizes and flags (seed ${SEED})`, () => {
    it('REQ-M4: extraction gives a raw cell the content of the pseudo-code of normContent (formula type and data only with a formula, no value with a formula, typed values)', () => {
        check(
            SEED + 5,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const raw: Record<string, unknown> = {};
                for (const k of ['v', 't', 'f', 'si', 'p', 'ref', 'xf', 'ft', 'fd', 'zz', 'custom']) {
                    const v = k === 'f' || k === 'si' ? pick(rng, [ABSENT, ABSENT, null, '', '=A1', 'id1', 3]) : pick(rng, CONTENT_POOL);
                    if (v !== ABSENT) raw[k] = v;
                }
                if (chance(rng, 1, 2)) raw[pick(rng, ['ft', 'fd'])] = pick(rng, ['x', 1, { a: 1 }]);
                const sheet = total('REQ-M23', 'extractSheet', () => extractSheet({ name: 'S', rowCount: 2, columnCount: 2, cellData: { 0: { 0: raw } } } as unknown as JsonObject));
                const got = sheet.cells.get(0)?.get(0)?.c;
                const want = specNormContent(raw);
                const wrong = absentOr('content', got, want);
                holds(wrong === null, 'REQ-M4', () => `${wrong}: raw ${show(raw)} gave ${show(got)}, the pseudo-code ${show(want)}`);
            })
        );
    });

    it('REQ-M36: extraction gives a raw row or column the sizes and flags of the pseudo-code of normAxisProps (an invalid height or width, null included, is 0)', () => {
        const SIZES: unknown[] = [ABSENT, undefined, null, -1, 0, -0, 20, 33.5, 'x', '20', Number.NaN, Number.POSITIVE_INFINITY, true, {}, []];
        const FLAGS: unknown[] = [ABSENT, ABSENT, undefined, null, 0, 1, 2, -0, '1', true, 0.5];
        check(
            SEED + 6,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const row: Record<string, unknown> = {};
                const col: Record<string, unknown> = {};
                const set = (o: Record<string, unknown>, k: string, v: unknown): void => {
                    if (v !== ABSENT) o[k] = v;
                };
                set(row, 'h', pick(rng, SIZES));
                set(row, 'hd', pick(rng, FLAGS));
                set(row, 'ia', pick(rng, FLAGS));
                set(col, 'w', pick(rng, SIZES));
                set(col, 'hd', pick(rng, FLAGS));
                if (chance(rng, 1, 4)) row.ah = 12;
                if (chance(rng, 1, 4)) row.custom = wild(rng, 3);
                if (chance(rng, 1, 4)) col.custom = wild(rng, 3);
                const sheet = total('REQ-M23', 'extractSheet', () => extractSheet({ name: 'S', rowCount: 3, columnCount: 3, rowData: { 1: row }, columnData: { 1: col } } as unknown as JsonObject));
                const wrong = absentOr('row', sheet.rows.get(1), specAxisProps(row, 'row')) ?? absentOr('column', sheet.cols.get(1), specAxisProps(col, 'col'));
                holds(wrong === null, 'REQ-M36', () => `${wrong}: row ${show(row)} gave ${show(sheet.rows.get(1))}, column ${show(col)} gave ${show(sheet.cols.get(1))}`);
            })
        );
    });
});
