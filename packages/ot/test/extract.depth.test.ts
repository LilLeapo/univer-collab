/**
 * What extraction admits (02 REQ-M42): plain JSON within the room of its place, so that every operation that carries
 * a value of the state stays within MAX_JSON_DEPTH.
 *
 * Round 5 of the OT review found that extraction kept values of any depth and of any kind:
 * - R5T-A5 (= R5T-B1): custom data 61 levels deep in a cell (60 in a whole sheet) gave a normal-form state whose
 *   `diffBook` operations `validateOps` refuses (REQ-M34);
 * - R5T-B2: from some 3 500 levels `extractBook` and `normalizeBook` overflowed the stack (REQ-M23: total);
 * - QB3: values that are not JSON (`NaN`, functions, symbols, `BigInt`, holes) stayed in the state; a `BigInt` made
 *   `digestBook` and `diffBook` throw, and a function, a symbol or a hole made the state the server holds differ
 *   from its text (the storage, every welcome).
 *
 * The rooms are written out here (64 minus the depth of the deepest operation that carries the place) rather than
 * taken from the code under test. Nothing here prints or compares a deep input with `expect`: only results, which
 * are shallow, or booleans.
 */
import type { Book, Json, JsonObject, Op } from '../src/index';
import { describe, expect, it } from 'vitest';
import { genSeq } from '../../testkit/src/gen';
import { chance, pick, type Rng, seeded } from '../../testkit/src/rng';
import {
    applyOp, bookFromJson, bookToJson, canon, cleanJson, cloneBook, compact, diffBook, digestBook, extractBook, extractSheet, normalizeBook, precheck, validateOp,
    validateOps,
} from '../src/index';

/** 02 REQ-M42: content values (op, cells, row, cell, c / op, raw, cellData, row, cell) */
const CONTENT_ROOM = 59;
/** custom data of a cell: 4 levels down in a cells.set (x), 5 in a sheet.insert (custom) */
const CELL_CUSTOM_ROOM = 59;
/** custom data of a row or column: 3 levels down in a rows.set, 4 in a sheet.insert */
const AXIS_CUSTOM_ROOM = 60;
/** a field of a style value: at most 9 levels down (op, raw, cellData, row, cell, s, bd, side, cl, rgb) */
const STYLE_FIELD_ROOM = 55;

/** Levels below `x`: none for a scalar or an empty array or object, else one more than its deepest member. */
function height(x: unknown): number {
    if (x === null || typeof x !== 'object') return 0;
    const vals = Array.isArray(x) ? x : Object.values(x);
    let h = -1;
    for (const v of vals) h = Math.max(h, height(v));
    return h + 1;
}

/** null, booleans, finite numbers, strings, arrays without holes and plain objects of such values (02 REQ-M42). */
function isPlainJson(x: unknown): boolean {
    if (x === null || typeof x === 'string' || typeof x === 'boolean') return true;
    if (typeof x === 'number') return Number.isFinite(x);
    if (typeof x !== 'object') return false;
    if (Array.isArray(x)) {
        if (Object.getPrototypeOf(x) !== Array.prototype) return false;
        for (let i = 0; i < x.length; i++) if (!(i in x) || !isPlainJson(x[i])) return false;
        return true;
    }
    const proto = Object.getPrototypeOf(x);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.keys(x).every((k) => isPlainJson((x as Record<string, unknown>)[k]));
}

/** `{a: {a: ... 1}}`, `h` levels, built without recursion */
function objChain(h: number): Json {
    let x: Json = 1;
    for (let i = 0; i < h; i++) x = { a: x };
    return x;
}

/** `[[... [1]]]`, `h` levels */
function arrChain(h: number): Json {
    let x: Json = 1;
    for (let i = 0; i < h; i++) x = [x];
    return x;
}

/** A place in a raw sheet where a value of any shape can be put, and where the extracted state has it. */
interface Place {
    name: string;
    room: number;
    put: (sheet: JsonObject, v: unknown) => void;
    get: (b: Book) => Json | undefined;
}

const cell00 = (b: Book) => b.sheets.get('s1')?.cells.get(0)?.get(0);
const at = (sheet: JsonObject, path: readonly string[], v: unknown): void => {
    let o = sheet as Record<string, unknown>;
    for (const k of path.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
    o[path[path.length - 1]!] = v;
};
const field = (x: Json | undefined, ...path: string[]): Json | undefined => {
    for (const k of path) {
        if (x === null || typeof x !== 'object' || Array.isArray(x)) return undefined;
        x = (x as JsonObject)[k];
    }
    return x;
};

const PLACES: Place[] = [
    { name: 'rich text of a cell (p)', room: CONTENT_ROOM, put: (s, v) => at(s, ['cellData', '0', '0', 'p'], v), get: (b) => cell00(b)?.c?.p },
    { name: 'content of a cell (xf)', room: CONTENT_ROOM, put: (s, v) => at(s, ['cellData', '0', '0', 'xf'], v), get: (b) => cell00(b)?.c?.xf },
    { name: 'custom data of a cell', room: CELL_CUSTOM_ROOM, put: (s, v) => at(s, ['cellData', '0', '0', 'custom'], v), get: (b) => cell00(b)?.x },
    { name: 'custom data of a row', room: AXIS_CUSTOM_ROOM, put: (s, v) => at(s, ['rowData', '1', 'custom'], v), get: (b) => b.sheets.get('s1')?.rows.get(1)?.custom },
    { name: 'custom data of a column', room: AXIS_CUSTOM_ROOM, put: (s, v) => at(s, ['columnData', '2', 'custom'], v), get: (b) => b.sheets.get('s1')?.cols.get(2)?.custom },
    {
        name: 'border colour of a cell style',
        room: STYLE_FIELD_ROOM,
        put: (s, v) => at(s, ['cellData', '0', '0', 's'], { bd: { t: { s: 1, cl: { rgb: v } } } }),
        get: (b) => field(cell00(b)?.s?.['bd.t'], 'cl', 'rgb'),
    },
    { name: 'text colour of a cell style', room: STYLE_FIELD_ROOM, put: (s, v) => at(s, ['cellData', '0', '0', 's'], { cl: { th: v } }), get: (b) => field(cell00(b)?.s?.$tx, 'cl', 'th') },
    { name: 'rotation of a row style', room: STYLE_FIELD_ROOM, put: (s, v) => at(s, ['rowData', '1', 's'], { tr: { a: v } }), get: (b) => field(b.sheets.get('s1')?.rows.get(1)?.s, 'tr', 'a') },
    {
        name: 'decoration of a column style',
        room: STYLE_FIELD_ROOM,
        put: (s, v) => at(s, ['columnData', '2', 's'], { ul: { s: 1, t: v } }),
        get: (b) => field(b.sheets.get('s1')?.cols.get(2)?.s, 'ul', 't'),
    },
    { name: 'padding of the default style', room: STYLE_FIELD_ROOM, put: (s, v) => at(s, ['defaultStyle'], { pd: { t: v } }), get: (b) => field(b.sheets.get('s1')?.props.defaultStyle, 'pd', 't') },
];

const bareSheet = (): JsonObject => ({ name: 'A', rowCount: 3, columnCount: 3 });
const snapshotOf = (sheet: JsonObject): JsonObject => ({ name: 'B', sheets: { s1: sheet }, sheetOrder: ['s1'] });
const withValue = (place: Place, v: unknown): JsonObject => {
    const s = bareSheet();
    place.put(s, v);
    return snapshotOf(s);
};
const noSheet = (): Book => ({ props: { name: 'B' }, order: [], sheets: new Map(), opaque: new Map() });

/** Precondition failures diffBook allows itself on the way (see its documentation): names and visibility only. */
const ALLOWED_ON_THE_WAY = /name already in use|last visible sheet|cannot remove the last sheet/;

/** The operations 02 REQ-M34 promises between two normal-form states: well formed, and leading from `a` to `b`. */
function expectDiffLeads(a: Book, b: Book, what: string): Op[] {
    const ops = diffBook(a, b);
    expect(validateOps(ops), `${what}: ${JSON.stringify(ops.map((o) => o.t))}`).toBe(null);
    const cur = cloneBook(a);
    for (const op of ops) {
        const why = precheck(cur, op);
        if (why) expect(why, `${what}: ${op.t}`).toMatch(ALLOWED_ON_THE_WAY);
        applyOp(cur, op);
    }
    // fingerprint chains are not part of the difference (REQ-M34)
    cur.opaque = new Map(b.opaque);
    expect(canon(bookToJson(cur)), what).toBe(canon(bookToJson(b)));
    return ops;
}

/** The state is plain JSON, a fixpoint of normalisation, and its text (the storage, a welcome) holds the same state. */
function expectSound(b: Book, what: string): void {
    const j = bookToJson(b);
    expect(isPlainJson(j), what).toBe(true);
    expect(canon(bookToJson(normalizeBook(b))), what).toBe(canon(j));
    const text = bookFromJson(JSON.parse(JSON.stringify(j)) as JsonObject);
    expect(canon(bookToJson(text)), what).toBe(canon(j));
    expect(digestBook(text), what).toBe(digestBook(b));
}

describe('extraction admits what an operation may carry (02 REQ-M42, REQ-M23, REQ-M34)', () => {
    it('R5T-A5 / R5T-B1 / REQ-M42 / LIM-54: at each place a value is kept whole up to the room of the place and cut there beyond it, and the operations between such states validate', () => {
        for (const place of PLACES) {
            for (const [shape, chain] of [['objects', objChain], ['arrays', arrChain]] as const) {
                for (const h of [0, 1, place.room - 1, place.room, place.room + 1, place.room + 2, 61, 64, 65, 70, 200]) {
                    const what = `${place.name}, ${shape}, ${h} levels`;
                    const b = extractBook(withValue(place, chain(h)));
                    const got = place.get(b);
                    if (h <= place.room) {
                        expect(canon(got ?? null), what).toBe(canon(chain(h)));
                    } else {
                        // cut where the room ends; a chain of arrays keeps its levels (an array at the limit is
                        // kept empty), a chain of objects too unless the place drops empty objects (compact)
                        expect(height(got ?? null), what).toBeLessThanOrEqual(place.room);
                        if (shape === 'arrays') expect(height(got), what).toBe(place.room);
                    }
                    expectSound(b, what);
                    // as a cells.set, rows.set, cols.set or sheet.set into the bare sheet, and as a sheet.insert
                    expectDiffLeads(extractBook(snapshotOf(bareSheet())), b, `${what}, into the bare sheet`);
                    expectDiffLeads(noSheet(), b, `${what}, as a new sheet`);
                }
            }
        }
    });

    it('R7T-B3 / REQ-M42: an array or an object at room 0 is kept empty, so that what lies deeper is dropped and the place stays (B09)', () => {
        expect(cleanJson([[1]] as Json, 1)).toEqual([[]]);
        expect(cleanJson([[1], 2] as Json, 1)).toEqual([[], 2]);
        expect(cleanJson({ a: [1] } as Json, 1)).toEqual({ a: [] });
        expect(cleanJson({ a: { b: 1 } } as Json, 1)).toEqual({ a: {} });
        expect(cleanJson([[[1]]] as Json, 0)).toEqual([]);
        // compact keeps an array emptied at room 0 (it drops only null members and objects left empty)
        expect(compact({ a: [1] } as Json, 1)).toEqual({ a: [] });
        expect(compact([[1], 2] as Json, 1)).toEqual([[], 2]);
        // a cell's custom data deeper than its room: the outermost array has CELL_CUSTOM_ROOM levels below it, the
        // innermost is kept empty
        const nest = (k: number): Json => (k === 0 ? 1 : [nest(k - 1)]);
        const b = extractBook({ name: 'B', sheets: { s1: { name: 'A', rowCount: 3, columnCount: 3, cellData: { 0: { 0: { v: 1, custom: nest(CELL_CUSTOM_ROOM + 5) } } } } }, sheetOrder: ['s1'] } as JsonObject);
        expect(JSON.stringify(b.sheets.get('s1')!.cells.get(0)?.get(0)?.x)).toBe('['.repeat(CELL_CUSTOM_ROOM + 1) + ']'.repeat(CELL_CUSTOM_ROOM + 1));
    });

    it('R5T-B2 / REQ-M23: extraction and normalisation never throw, whatever the nesting, and keep what fits the room', () => {
        for (const place of PLACES) {
            for (const [shape, chain] of [['objects', objChain], ['arrays', arrChain]] as const) {
                const what = `${place.name}, ${shape}, 20 000 levels`;
                const raw = withValue(place, chain(20000));
                let b: Book | undefined;
                expect(() => (b = extractBook(raw)), what).not.toThrow();
                expect(height(place.get(b!) ?? null), what).toBeLessThanOrEqual(place.room);
                let n: Book | undefined;
                expect(() => (n = normalizeBook(b!)), what).not.toThrow();
                expectSound(n!, what);
                expectDiffLeads(noSheet(), n!, what);
            }
        }
    });

    it('R5T-B2 / REQ-M25: normalizeBook of a book built in memory with values 20 000 levels deep everywhere', () => {
        for (const chain of [objChain, arrChain]) {
            const deep = chain(20000);
            const sheet = extractSheet({ name: 'A', rowCount: 3, columnCount: 3 });
            sheet.cells.set(0, new Map([[0, { c: { p: deep, xf: deep }, s: { 'bd.t': { s: 1, cl: { rgb: deep } }, $tx: { cl: { th: deep } } }, x: deep }]]));
            sheet.rows.set(1, { custom: deep, s: { tr: { a: deep } } });
            sheet.cols.set(2, { custom: deep });
            sheet.props.defaultStyle = { pd: { t: deep } };
            sheet.props.tabColor = deep;
            const b: Book = { props: { name: deep }, order: ['s1'], sheets: new Map([['s1', sheet]]), opaque: new Map([['cf*', 'h']]) };
            let n: Book | undefined;
            expect(() => (n = normalizeBook(b))).not.toThrow();
            for (const place of PLACES) expect(height(place.get(n!) ?? null), place.name).toBeLessThanOrEqual(place.room);
            expect(n!.props.name).toBe('');
            expect(n!.sheets.get('s1')!.props.tabColor).toBe('');
            expectSound(n!, chain.name);
        }
    });

    it('QB3 / REQ-M42: values that are not plain JSON are dropped at every place (an array element becomes null); the state is plain JSON and its text holds the same state', () => {
        const cyclic = (): unknown => {
            const o: Record<string, unknown> = { keep: 1 };
            o.self = o;
            return o;
        };
        const cyclicArray = (): unknown => {
            const a: unknown[] = [1];
            a.push(a);
            return a;
        };
        const NOT_JSON: [string, () => unknown][] = [
            ['NaN', () => Number.NaN],
            ['Infinity', () => Number.POSITIVE_INFINITY],
            ['-Infinity', () => Number.NEGATIVE_INFINITY],
            ['undefined', () => undefined],
            ['a function', () => () => 1],
            ['a symbol', () => Symbol('s')],
            ['a BigInt', () => BigInt(10)],
            ['a Date', () => new Date(0)],
            ['a Map', () => new Map([[1, 2]])],
            ['a boxed boolean', () => Object(true)],
            ['a boxed number', () => Object(1)],
            ['a boxed string', () => Object('s')],
            ['an instance of a class', () => new (class P { a = 1; })()],
        ];
        const holes = (): unknown => {
            const a: unknown[] = [1];
            a[2] = 3;
            return a;
        };
        let checked = 0;
        for (const place of PLACES) {
            for (const [name, make] of NOT_JSON) {
                // the value itself: nothing there; as a member: the member is dropped; as an element: null
                const alone = extractBook(withValue(place, make()));
                expect(place.get(alone), `${place.name}: ${name}`).toBe(undefined);
                const member = extractBook(withValue(place, { k: make(), keep: 1 }));
                expect(canon(place.get(member) ?? null), `${place.name}: ${name} as a member`).toBe(canon({ keep: 1 }));
                const element = extractBook(withValue(place, [make(), 1]));
                expect(canon(place.get(element) ?? null), `${place.name}: ${name} as an element`).toBe(canon([null, 1]));
                for (const [b, how] of [[alone, 'alone'], [member, 'member'], [element, 'element']] as const) {
                    const what = `${place.name}: ${name} ${how}`;
                    expectSound(b, what);
                    expectDiffLeads(extractBook(snapshotOf(bareSheet())), b, what);
                    expectDiffLeads(noSheet(), b, what);
                    checked++;
                }
            }
            const h = extractBook(withValue(place, holes()));
            expect(canon(place.get(h) ?? null), `${place.name}: holes`).toBe(canon([1, null, 3]));
            expectSound(h, `${place.name}: holes`);
            // a cycle is cut where the room ends, like any value that goes on too deep
            for (const make of [cyclic, cyclicArray]) {
                const c = extractBook(withValue(place, make()));
                expect(height(place.get(c) ?? null), `${place.name}: cycle`).toBeLessThanOrEqual(place.room);
                expectSound(c, `${place.name}: cycle`);
                expectDiffLeads(noSheet(), c, `${place.name}: cycle`);
            }
        }
        expect(checked).toBe(PLACES.length * 13 * 3);
    });

    it('QB3 / REQ-M42: a cell value that is not plain JSON is no value (it is not typed into a text of its JavaScript form)', () => {
        for (const v of [Number.NaN, Number.POSITIVE_INFINITY, () => 1, Symbol('s'), BigInt(7), new Date(0), Object(2)]) {
            const b = extractBook(snapshotOf({ ...bareSheet(), cellData: { 0: { 0: { v, custom: 1 } } } }));
            expect(cell00(b), String(typeof v)).toEqual({ x: 1 });
            expectSound(b, String(typeof v));
        }
        // a finite value, and a text, are typed as before (REQ-M4)
        const b = extractBook(snapshotOf({ ...bareSheet(), cellData: { 0: { 0: { v: 'NaN', t: 2 }, 1: { v: 3 } } } }));
        expect(cell00(b)?.c).toEqual({ v: 'NaN', t: 1 });
        expect(b.sheets.get('s1')!.cells.get(0)!.get(1)!.c).toEqual({ v: 3, t: 2 });
    });

    it('QB3 / REQ-M35 / REQ-M42: a plain style entry (fs, bl, ff, ...) whose value is not plain JSON is no entry, in a cell, a row and the default style', () => {
        const NOT_JSON: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, () => 1, Symbol('s'), BigInt(7), new Date(0), Object(2), undefined];
        for (const v of NOT_JSON) {
            for (const k of ['fs', 'bl', 'ff', 'va', 'ht']) {
                const what = `${k}: ${typeof v === 'number' ? String(v) : typeof v}`;
                const style = (): JsonObject => ({ [k]: v, it: 1 }) as unknown as JsonObject;
                const b = extractBook(snapshotOf({ ...bareSheet(), defaultStyle: style(), rowData: { 1: { s: style() } }, cellData: { 0: { 0: { v: 1, s: style() } } } }));
                expect(cell00(b)?.s, what).toEqual({ it: 1 });
                expect(b.sheets.get('s1')!.rows.get(1)?.s, what).toEqual({ it: 1 });
                expect(b.sheets.get('s1')!.props.defaultStyle, what).toEqual({ it: 1 });
                expectSound(b, what);
                expectDiffLeads(noSheet(), b, what);
            }
        }
    });

    it('LIM-55: a sub-object shared by several places is copied at each (the walk costs the value as a tree), and an accessor that throws makes extraction throw', () => {
        // a value whose every level refers twice to the next: 2^16 leaves as a tree, 17 objects in memory
        let shared: Json = 1;
        for (let i = 0; i < 16; i++) shared = { l: shared, r: shared };
        const b = extractBook(withValue(PLACES[2]!, shared));
        let leaves = 0;
        const count = (x: Json): void => {
            if (x !== null && typeof x === 'object') for (const v of Object.values(x)) count(v);
            else leaves++;
        };
        count(cell00(b)!.x!);
        expect(leaves).toBe(2 ** 16);
        // the copies are copies: the state holds no object twice
        const left = (cell00(b)!.x as JsonObject).l as JsonObject;
        expect(left).not.toBe((cell00(b)!.x as JsonObject).r);
        // the precondition of REQ-M23: a raw workbook is data
        const trap = Object.defineProperty({}, 'k', {
            enumerable: true,
            get() {
                throw new Error('accessor');
            },
        });
        expect(() => extractBook(withValue(PLACES[2]!, trap))).toThrow('accessor');
    });

    it('REQ-M27 / REQ-M42: validateOp refuses a value deeper than the room of its place, also where the operation itself would have room for it', () => {
        const cells = (patch: JsonObject): unknown => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: patch } } });
        // custom data of a cell: 60 levels fit a cells.set (64 - 4), not a sheet.insert (64 - 5)
        expect(validateOp(cells({ x: objChain(CELL_CUSTOM_ROOM) }))).toBe(null);
        expect(validateOp(cells({ x: objChain(CELL_CUSTOM_ROOM + 1) }))).toMatch(/custom/);
        expect(validateOp(cells({ x: arrChain(CELL_CUSTOM_ROOM + 1) }))).toMatch(/custom/);
        // custom data of a row: 61 levels fit a rows.set (64 - 3), not a sheet.insert (64 - 4)
        const rows = (custom: Json): unknown => ({ t: 'rows.set', sheet: 's1', rows: { 0: { custom } } });
        expect(validateOp(rows(objChain(AXIS_CUSTOM_ROOM)))).toBe(null);
        expect(validateOp(rows(objChain(AXIS_CUSTOM_ROOM + 1)))).not.toBe(null);
        expect(validateOp({ t: 'cols.set', sheet: 's1', cols: { 0: { custom: arrChain(AXIS_CUSTOM_ROOM + 1) } } })).not.toBe(null);
        // a style field: 57 levels fit the border of a cells.set (64 - 7), 55 the border of a cell in a sheet.insert
        expect(validateOp(cells({ s: { 'bd.t': { s: 1, cl: { rgb: objChain(STYLE_FIELD_ROOM) } } } }))).toBe(null);
        expect(validateOp(cells({ s: { 'bd.t': { s: 1, cl: { rgb: objChain(STYLE_FIELD_ROOM + 1) } } } }))).not.toBe(null);
        expect(validateOp({ t: 'rows.set', sheet: 's1', rows: { 0: { s: { tr: { a: arrChain(STYLE_FIELD_ROOM) } } } } })).toBe(null);
        expect(validateOp({ t: 'rows.set', sheet: 's1', rows: { 0: { s: { tr: { a: arrChain(STYLE_FIELD_ROOM + 1) } } } } })).not.toBe(null);
        expect(validateOp({ t: 'sheet.set', sheet: 's1', props: { defaultStyle: { pd: { t: objChain(STYLE_FIELD_ROOM) } } } })).toBe(null);
        expect(validateOp({ t: 'sheet.set', sheet: 's1', props: { defaultStyle: { pd: { t: objChain(STYLE_FIELD_ROOM + 1) } } } })).not.toBe(null);
        // content: 59 levels below c's members, as before (MAX_JSON_DEPTH itself)
        expect(validateOp(cells({ c: { p: objChain(CONTENT_ROOM) } }))).toBe(null);
        expect(validateOp(cells({ c: { p: objChain(CONTENT_ROOM + 1) } }))).not.toBe(null);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// property: wild raw snapshots, deep and not JSON at every place
// ---------------------------------------------------------------------------------------------------------------

const ODD: (() => unknown)[] = [
    () => Number.NaN, () => Number.NEGATIVE_INFINITY, () => undefined, () => () => 0, () => Symbol('w'), () => BigInt(3), () => new Date(1), () => Object(false),
    () => new Map(), () => {
        const a: unknown[] = [];
        a[1] = 'x';
        return a;
    },
];

/** Any value: plain JSON of every depth around the rooms, values that are not JSON, cycles; at any depth. */
function wildValue(rng: Rng, depth = 0): unknown {
    switch (rng.int(0, depth > 3 ? 2 : 6)) {
        case 0:
            return pick<Json>(rng, [1, 'x', null, true, 0, '']);
        case 1:
            return pick(rng, ODD)();
        case 2: {
            const h = pick(rng, [0, 1, 2, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 80, 300]);
            return (chance(rng, 1, 2) ? objChain : arrChain)(h);
        }
        case 3:
            return Array.from({ length: rng.int(0, 3) }, () => wildValue(rng, depth + 1));
        case 4: {
            const o: Record<string, unknown> = {};
            for (let i = rng.int(0, 3); i > 0; i--) o[pick(rng, ['a', 'b', '0', '7', 'k'])] = wildValue(rng, depth + 1);
            if (chance(rng, 1, 10)) o.self = o;
            return o;
        }
        case 5:
            return Object.assign(Object.create(null) as object, { n: wildValue(rng, depth + 1) });
        default:
            return { deep: (chance(rng, 1, 2) ? objChain : arrChain)(pick(rng, [58, 59, 60, 61])), other: wildValue(rng, depth + 1) };
    }
}

function wildStyle(rng: Rng): unknown {
    const st: Record<string, unknown> = {};
    const set = (k: string, x: () => unknown): void => {
        if (chance(rng, 1, 2)) st[k] = x();
    };
    set('bl', () => pick(rng, [1, 0, Number.NaN]));
    set('fs', () => pick<unknown>(rng, [11, Number.POSITIVE_INFINITY, BigInt(2)]));
    set('bg', () => ({ rgb: wildValue(rng) }));
    set('cl', () => ({ rgb: wildValue(rng), th: wildValue(rng) }));
    set('ul', () => ({ s: wildValue(rng), cl: { rgb: wildValue(rng) }, t: wildValue(rng) }));
    set('bd', () => ({ t: { s: wildValue(rng), cl: { th: wildValue(rng) } }, b: { s: 1 } }));
    set('tr', () => ({ a: wildValue(rng), v: wildValue(rng) }));
    set('pd', () => ({ t: wildValue(rng), l: 2 }));
    set('n', () => ({ pattern: pick<unknown>(rng, ['0.0', Number.NaN, () => 1]) }));
    return chance(rng, 1, 8) ? pick(rng, ODD)() : st;
}

function wildDeepSheet(rng: Rng, name: string): JsonObject {
    const raw: Record<string, unknown> = { name, rowCount: pick(rng, [3, 5, Number.NaN]), columnCount: pick<unknown>(rng, [4, 6, BigInt(4)]) };
    if (chance(rng, 1, 3)) raw.defaultStyle = wildStyle(rng);
    if (chance(rng, 1, 4)) raw.tabColor = wildValue(rng);
    if (chance(rng, 1, 4)) raw.hidden = pick(rng, ODD)();
    if (chance(rng, 1, 4)) raw.freeze = { xSplit: pick<unknown>(rng, [1, Number.NaN]), ySplit: 0 };
    if (chance(rng, 1, 4)) raw.defaultRowHeight = pick(rng, ODD)();
    const cellData: Record<string, Record<string, unknown>> = {};
    for (let i = rng.int(0, 6); i > 0; i--) {
        const row = (cellData[String(rng.int(0, 4))] ??= {});
        const cell: Record<string, unknown> = {};
        for (const k of ['v', 't', 'p', 'f', 'si', 'xf', 'ref', 'ft', 'fd']) if (chance(rng, 1, 4)) cell[k] = k === 'v' && chance(rng, 1, 2) ? pick<Json>(rng, [1, 'a', true]) : wildValue(rng);
        if (chance(rng, 1, 2)) cell.custom = wildValue(rng);
        if (chance(rng, 1, 3)) cell.s = wildStyle(rng);
        row[String(rng.int(0, 5))] = chance(rng, 1, 12) ? pick(rng, ODD)() : cell;
    }
    raw.cellData = cellData;
    for (const [key, size] of [['rowData', 'h'], ['columnData', 'w']] as const) {
        const out: Record<string, unknown> = {};
        for (let i = rng.int(0, 3); i > 0; i--) {
            const p: Record<string, unknown> = {};
            if (chance(rng, 1, 2)) p[size] = pick<unknown>(rng, [30, Number.NaN, BigInt(1), () => 1]);
            if (chance(rng, 1, 2)) p.custom = wildValue(rng);
            if (chance(rng, 1, 3)) p.s = wildStyle(rng);
            if (chance(rng, 1, 4)) p.hd = pick(rng, ODD)();
            out[String(rng.int(0, 4))] = p;
        }
        raw[key] = out;
    }
    if (chance(rng, 1, 3)) raw.mergeData = [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: pick<unknown>(rng, [1, Number.NaN]) }, pick(rng, ODD)()];
    return raw as JsonObject;
}

function wildDeepSnapshot(rng: Rng): JsonObject {
    const sheets: Record<string, unknown> = {};
    const order: string[] = [];
    for (let i = rng.int(1, 3); i > 0; i--) {
        const id = pick(rng, ['s1', 's2', 's3']);
        sheets[id] = chance(rng, 1, 15) ? pick(rng, ODD)() : wildDeepSheet(rng, pick(rng, ['A', 'B', 'C']));
        order.push(id);
    }
    const snap: Record<string, unknown> = { sheets };
    if (chance(rng, 2, 3)) snap.sheetOrder = chance(rng, 1, 6) ? [...order, pick(rng, ODD)()] : order;
    snap.name = chance(rng, 1, 3) ? wildValue(rng) : 'Book';
    if (chance(rng, 1, 4)) snap.styles = { sid: wildStyle(rng) };
    return snap as JsonObject;
}

/**
 * Every value of the state within the room of its place (02 REQ-M42), read from the state itself; how many are
 * exactly as deep as the room allows.
 */
function expectWithinRooms(b: Book, what: string): number {
    let full = 0;
    const within = (x: Json | undefined, room: number, where: string): void => {
        const h = height(x ?? null);
        expect(h, `${what}: ${where}`).toBeLessThanOrEqual(room);
        if (h === room) full++;
    };
    for (const [id, s] of b.sheets) {
        for (const [r, row] of s.cells) {
            for (const [c, cell] of row) {
                for (const k of Object.keys(cell.c ?? {})) within(cell.c![k], CONTENT_ROOM, `${id}!${r},${c} c.${k}`);
                within(cell.x, CELL_CUSTOM_ROOM, `${id}!${r},${c} x`);
            }
        }
        for (const m of [s.rows, s.cols]) for (const p of m.values()) within(p.custom, AXIS_CUSTOM_ROOM, `${id} custom`);
    }
    return full;
}

describe('extraction of wild snapshots (02 REQ-M42, REQ-M23, REQ-M25, REQ-M34)', () => {
    it('R5T-A5 / R5T-B2 / QB3 / REQ-M42: for raw snapshots with deep values and values that are not JSON at every place, extraction does not throw, the state is plain JSON within the rooms and a fixpoint, its text holds the same state, and every operation diffBook derives between two such states validates and leads from one to the other', async () => {
        const rng = seeded(20261207 + 42);
        let full = 0;
        let ops = 0;
        for (let i = 0; i < 1200; i++) {
            // a turn for the event loop every 50 cases (about half a second): the worker answers the runner (D4 of round 5)
            if (i % 50 === 49) await turn();
            const what = `case ${i}`;
            let a: Book | undefined;
            let b: Book | undefined;
            expect(() => (a = extractBook(wildDeepSnapshot(rng))), what).not.toThrow();
            expect(() => (b = chance(rng, 1, 3) && a!.order.length ? cloneBookAfter(rng, a!) : extractBook(wildDeepSnapshot(rng))), what).not.toThrow();
            for (const x of [a!, b!]) {
                expectSound(x, what);
                full += expectWithinRooms(x, what);
            }
            ops += expectDiffLeads(a!, b!, what).length;
            expectDiffLeads(noSheet(), b!, `${what}, from no sheet`);
        }
        console.log(`REQ-M42 wild snapshots: ${full} values as deep as the room of their place, ${ops} operations between the states`);
        // the generator reaches the rooms (values as deep as their place allows), and the states differ
        expect(full).toBeGreaterThan(300);
        expect(ops).toBeGreaterThan(3000);
    });
});

/** a turn of the event loop, so that the worker answers the test runner's calls while a long property runs */
function turn(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/** `a` after a few generated operations (02 REQ-M10: they keep it in normal form). */
function cloneBookAfter(rng: Rng, a: Book): Book {
    const b = cloneBook(a);
    for (const op of genSeq(rng, b, rng.int(1, 4))) if (validateOp(op) === null && precheck(b, op) === null) applyOp(b, op);
    return b;
}
