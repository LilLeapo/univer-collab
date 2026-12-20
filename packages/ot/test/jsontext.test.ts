/**
 * 02 REQ-M43: no state and no operation holds a value that its JSON text does not carry. The text of the state is
 * what the storage keeps and every welcome sends, the text of an operation is what the wire delivers; `canon`
 * writes -0 as "0" and a hole as "null", so a -0 or a hole kept in memory leaves two replicas (or a server before
 * and after a restart) with different content and equal digests, or with different digests (R6T-B1, R6T-B2).
 *
 * - extraction writes -0 as 0 and a hole as null, wherever it reads a number or an array;
 * - `validateOp` refuses an operation with a -0 or a hole at any depth, with the predicate extraction uses
 *   (`isJsonNumber`), and so do the value rules (`isFlag`, `isSize`, `isIndex`, `isHiddenState`, `isFreeze`) on
 *   their own;
 * - `cleanJson` and `compact` write -0 as 0 and a hole as null.
 *
 * The session side of R6T-B2 (an ack whose hash does not match) is 07 REQ-C54, tested in the client.
 */
import type { Book, Json, JsonObject, Op } from '../src/index';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
    applyOp, AXIS_CUSTOM_ROOM, bookFromJson, bookToJson, canon, canonEqual, cleanJson, cloneBook, cloneJson, compact, digestBook, emptyBook, extractBook, extractSheet, isFlag, isFreeze,
    isHiddenState, isIndex, isJsonNumber, isPositiveSize, isSize, normalizeBook, normAxisProps, sheetToRaw, validateOp,
} from '../src/index';

const NZ = -0;

/** Whether `x` holds a -0 or a hole anywhere. */
function textless(x: unknown, seen = new Set<unknown>()): string | null {
    if (typeof x === 'number') return Object.is(x, -0) ? '-0' : null;
    if (x === null || typeof x !== 'object' || seen.has(x)) return null;
    seen.add(x);
    if (x instanceof Map) {
        for (const [k, v] of x) {
            const w = textless(k, seen) ?? textless(v, seen);
            if (w) return w;
        }
        return null;
    }
    if (Array.isArray(x)) {
        for (let i = 0; i < x.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(x, i)) return 'hole';
            const w = textless(x[i], seen);
            if (w) return w;
        }
        return null;
    }
    for (const v of Object.values(x)) {
        const w = textless(v, seen);
        if (w) return w;
    }
    return null;
}

/** Every value of a book, -0 and holes told apart from 0 and null. */
function strict(x: unknown): string {
    return JSON.stringify(x, (_, v: unknown) => {
        if (Object.is(v, -0)) return '<-0>';
        if (v instanceof Map) return [...v].sort((p, q) => String(p[0]).localeCompare(String(q[0])));
        if (Array.isArray(v)) return Array.from({ length: v.length }, (_, i) => (Object.prototype.hasOwnProperty.call(v, i) ? v[i] : '<hole>'));
        return v;
    });
}

const snap = (sheet: Record<string, unknown>): JsonObject => ({ name: 'B', sheets: { s1: { name: 'A', rowCount: 6, columnCount: 5, ...sheet } }, sheetOrder: ['s1'] }) as JsonObject;

/** a raw sheet with -0 or a hole in one place (reviewer B's places, R6T-B1) */
const PLACES: Record<string, Record<string, unknown>> = {
    'cell value v: -0': { cellData: { 1: { 2: { v: NZ } } } },
    'cell value v: "-0", t: 2': { cellData: { 1: { 2: { v: '-0', t: 2 } } } },
    'cell value v: "-0" without a type': { cellData: { 1: { 2: { v: '-0' } } } },
    'cell custom data': { cellData: { 1: { 2: { custom: { a: NZ } } } } },
    'cell rich text': { cellData: { 1: { 2: { v: 1, p: { a: [NZ] } } } } },
    'cell style font size': { cellData: { 1: { 2: { v: 1, s: { fs: NZ } } } } },
    'row height': { rowData: { 1: { h: NZ } } },
    'row flag hd': { rowData: { 1: { hd: NZ } } },
    'row flag ia': { rowData: { 1: { ia: NZ } } },
    'row custom data': { rowData: { 1: { custom: { a: NZ } } } },
    'column width': { columnData: { 2: { w: NZ } } },
    'column flag hd': { columnData: { 2: { hd: NZ } } },
    'sheet rowCount': { rowCount: NZ },
    'sheet columnCount': { columnCount: NZ },
    'sheet hidden': { hidden: NZ },
    'sheet showGridlines': { showGridlines: NZ },
    'sheet rightToLeft': { rightToLeft: NZ },
    'sheet default style': { defaultStyle: { fs: NZ } },
    'freeze xSplit': { freeze: { xSplit: NZ, ySplit: 0, startRow: -1, startColumn: -1 } },
    'freeze startRow with ySplit 1': { freeze: { xSplit: 0, ySplit: 1, startRow: NZ, startColumn: -1 } },
    'merge bound': { mergeData: [{ startRow: NZ, endRow: 1, startColumn: 0, endColumn: 1 }] },
    // eslint-disable-next-line no-sparse-arrays
    'cell custom data with a hole': { cellData: { 1: { 2: { custom: { a: [1, , 3] } } } } },
    'cell rich text with holes': { cellData: { 1: { 2: { v: 1, p: { a: new Array(3) } } } } },
    // eslint-disable-next-line no-sparse-arrays
    'row custom data with a hole': { rowData: { 1: { custom: { a: [, 1] } } } },
};

describe('REQ-M43: extraction writes -0 as 0 and a hole as null', () => {
    for (const [name, sheet] of Object.entries(PLACES)) {
        it(`${name}: the state holds neither, and equals the state read back from its text`, () => {
            const b = extractBook(snap(sheet));
            expect(textless(b.sheets.get('s1')), 'R6T-B1/B2: a value the JSON text of the state does not carry').toBeNull();
            const viaText = bookFromJson(JSON.parse(JSON.stringify(bookToJson(b))) as JsonObject);
            expect(strict(viaText)).toBe(strict(b));
            // and the state is what the JSON text of the snapshot gives (what a server built from storage holds)
            const fromText = extractBook(JSON.parse(JSON.stringify(snap(sheet))) as JsonObject);
            expect(strict(b)).toBe(strict(fromText));
        });
    }

    it('cleanJson and compact write -0 as 0 and a hole as null, at any depth', () => {
        // eslint-disable-next-line no-sparse-arrays
        const v = { a: NZ, b: [NZ, , { c: NZ }], d: new Array(2) };
        expect(strict(cleanJson(v))).toBe(strict({ a: 0, b: [0, null, { c: 0 }], d: [null, null] }));
        expect(strict(compact(v))).toBe(strict({ a: 0, b: [0, null, { c: 0 }], d: [null, null] }));
        expect(Object.is(cleanJson(NZ), 0)).toBe(true);
    });

    it('normalizeBook of a state with -0 or a hole gives the state of its text', () => {
        const b = emptyBook();
        b.props = { name: 'B' };
        const s = extractBook(snap({})).sheets.get('s1')!;
        // eslint-disable-next-line no-sparse-arrays
        s.cells.set(1, new Map([[2, { c: { v: NZ, t: 2 }, x: [1, , NZ] as Json }]]));
        s.rows.set(1, { h: NZ });
        b.sheets.set('s1', s);
        b.order.push('s1');
        const n = normalizeBook(b);
        expect(textless(n)).toBeNull();
        expect(strict(n)).toBe(strict(normalizeBook(bookFromJson(JSON.parse(JSON.stringify(bookToJson(b))) as JsonObject))));
    });
});

describe('REQ-M43: validateOp refuses -0 and holes at any depth', () => {
    // each with the same operation carrying 0 (or null) instead, which validateOp accepts
    const cases: [string, (z: number | undefined) => unknown][] = [
        ['cell value', (z) => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { c: { v: z ?? 0, t: 2 } } } } })],
        ['cell custom data', (z) => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: { a: [[z ?? 0]] } } } } })],
        ['cell style', (z) => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { s: { fs: z ?? 0 } } } } })],
        ['row height', (z) => ({ t: 'rows.set', sheet: 's1', rows: { 1: { h: z ?? 0 } } })],
        ['row flag', (z) => ({ t: 'rows.set', sheet: 's1', rows: { 1: { hd: z ?? 0 } } })],
        ['column width', (z) => ({ t: 'cols.set', sheet: 's1', cols: { 1: { w: z ?? 0 } } })],
        ['sheet hidden', (z) => ({ t: 'sheet.set', sheet: 's1', props: { hidden: z ?? 0 } })],
        ['sheet gridlines', (z) => ({ t: 'sheet.set', sheet: 's1', props: { showGridlines: z ?? 0 } })],
        ['freeze', (z) => ({ t: 'sheet.set', sheet: 's1', props: { freeze: { xSplit: z ?? 0, ySplit: 0, startRow: -1, startColumn: -1 } } })],
        ['merge bound', (z) => ({ t: 'merges.add', sheet: 's1', rects: [{ r0: z ?? 0, r1: 1, c0: 0, c1: 0 }] })],
        ['insert position', (z) => ({ t: 'rows.insert', sheet: 's1', at: z ?? 0, n: 1 })],
        ['move target', (z) => ({ t: 'cols.move', sheet: 's1', from: 3, n: 1, to: z ?? 0 })],
        ['sheet index', (z) => ({ t: 'sheet.move', sheet: 's1', to: z ?? 0 })],
        ['opaque params', (z) => ({ t: 'opaque', family: 'cf', muts: [{ id: 'm', params: { a: [1, z ?? 0] } }] })],
        ['exclusive params', (z) => ({ t: 'exclusive', muts: [{ id: 'm', params: z ?? 0 }] })],
    ];
    for (const [name, make] of cases) {
        it(`${name}: -0 refused, 0 accepted`, () => {
            expect(validateOp(make(undefined))).toBeNull();
            expect(validateOp(make(NZ)), 'R6T-B1').not.toBeNull();
        });
    }
    const holes: [string, () => unknown][] = [
        // eslint-disable-next-line no-sparse-arrays
        ['cells.set x: [1, , 3]', () => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: [1, , 3] } } } })],
        ['cells.set x: new Array(3)', () => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: new Array(3) } } } })],
        // eslint-disable-next-line no-sparse-arrays
        ['cells.set x: {a: [ , 1]}', () => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: { a: [, 1] } } } } })],
        // eslint-disable-next-line no-sparse-arrays
        ['opaque params: [1, , 3]', () => ({ t: 'opaque', family: 'cf', muts: [{ id: 'm', params: [1, , 3] }] })],
        // eslint-disable-next-line no-sparse-arrays
        ['exclusive params: {k: [ , ]}', () => ({ t: 'exclusive', muts: [{ id: 'm', params: { k: [,] } }] })],
        // eslint-disable-next-line no-sparse-arrays
        ['merges.add rects with a hole', () => ({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }, , { r0: 3, r1: 4, c0: 0, c1: 0 }] })],
    ];
    for (const [name, make] of holes) {
        it(`${name}: refused (R6T-B2)`, () => {
            expect(validateOp(make())).not.toBeNull();
        });
    }

    it('an accepted operation reaches the same state and digest at its author and through its text', () => {
        const base = extractBook(snap({}));
        for (const [, make] of cases) {
            const op = make(undefined) as Op;
            if (validateOp(op) !== null) continue;
            const local = cloneBook(base);
            applyOp(local, op);
            const remote = cloneBook(base);
            applyOp(remote, JSON.parse(JSON.stringify(op)) as Op);
            expect(digestBook(local)).toBe(digestBook(remote));
            expect(strict(local)).toBe(strict(remote));
        }
    });
});

describe('R7T-B1 / REQ-M43: validateOp accepts only what its JSON text gives back', () => {
    // values whose text is not what validateOp reads: JSON.stringify calls a toJSON (own, hidden, or on the
    // prototype of an array subclass), runs an accessor once more, writes only the enumerable string-keyed members
    const hidden = (o: object, k: string, v: unknown): object => Object.defineProperty(o, k, { value: v, enumerable: false });
    const counting = (): object => {
        let n = 0;
        return Object.defineProperty({}, 'a', { get: () => ++n, enumerable: true });
    };
    class Listed extends Array<number> {
        toJSON(): number {
            return 5;
        }
    }
    const EXOTIC: [string, () => unknown][] = [
        ['object with a hidden toJSON', () => hidden({ a: 1 }, 'toJSON', () => 5)],
        ['array with a hidden toJSON', () => hidden([1], 'toJSON', () => 5)],
        ['null-prototype object with a hidden toJSON', () => hidden(Object.assign(Object.create(null) as object, { a: 1 }), 'toJSON', () => 5)],
        ['object with an accessor', counting],
        ['array with an accessor element', () => Object.defineProperty([0], 0, { get: () => 1, enumerable: true })],
        ['object with a hidden plain member', () => hidden({ a: 1 }, 'h', 2)],
        ['array with an extra enumerable member', () => Object.assign([1], { x: 1 })],
        ['array with a hidden extra member', () => hidden([1], 'x', 1)],
        ['array with a hidden element', () => hidden([1, 2], '0', 1)],
        ['object with a symbol-keyed member', () => ({ a: 1, [Symbol('s')]: 2 })],
        ['array of a subclass with a toJSON', () => Listed.from([1])],
        ['array without a prototype', () => Object.setPrototypeOf([1], null) as unknown],
    ];
    const PLACES: [string, (v: unknown) => unknown][] = [
        ['cell custom data', (v) => ({ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: v } } } })],
        ['opaque params', (v) => ({ t: 'opaque', family: 'cf', muts: [{ id: 'm', params: { a: v } }] })],
        ['row custom data', (v) => ({ t: 'rows.set', sheet: 's1', rows: { 1: { custom: { k: v } } } })],
    ];
    for (const [name, make] of EXOTIC) {
        for (const [place, at] of PLACES) {
            it(`${name}, in ${place}: refused`, () => {
                expect(validateOp(at(make())), 'accepted, and its text gives back another value').not.toBeNull();
                expect(validateOp(at(JSON.parse(JSON.stringify(make())))), 'the value its text gives back').toBeNull();
            });
        }
    }
    it('members of the operation itself: a hidden toJSON on its cells, an accessor for its sheet, a hidden member', () => {
        const cells = hidden({ 1: { 2: { x: 1 } } }, 'toJSON', () => ({ 9: { 4: { x: 2 } } }));
        expect(validateOp({ t: 'cells.set', sheet: 's1', cells }), 'the author applies (1,2), the text (9,4)').not.toBeNull();
        let n = 0;
        const op = Object.defineProperty({ t: 'sheet.move', to: 0 }, 'sheet', { get: () => (n++ ? 's2' : 's1'), enumerable: true });
        expect(validateOp(op), 'an accessor read once by the check and again by apply and the text').not.toBeNull();
        expect(validateOp(hidden({ t: 'sheet.move', sheet: 's1', to: 0 }, 'extra', 1))).not.toBeNull();
        expect(validateOp({ t: 'sheet.move', sheet: 's1', to: 0 })).toBeNull();
    });
    it('data members that are frozen, or of an object without a prototype, are accepted: their text is the same', () => {
        const base = extractBook(snap({}));
        const x = Object.freeze({ a: Object.freeze([1, { b: 2 }]), n: Object.assign(Object.create(null) as object, { c: 3 }) });
        const op = { t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x } } } } as unknown as Op;
        expect(validateOp(op)).toBeNull();
        const local = cloneBook(base);
        applyOp(local, op);
        const remote = cloneBook(base);
        applyOp(remote, JSON.parse(JSON.stringify(op)) as Op);
        expect(strict(local)).toBe(strict(remote));
    });
    it('LIM-82: a Proxy is not told from its target: validateOp accepts one whose reads change; the operation read back from its text is what the author must apply', () => {
        const base = extractBook(snap({}));
        let reads = 0;
        // every read of v after the check gives another number: the check, apply and the text each see their own
        const params = new Proxy({ v: 1 }, { get: (t, k) => (k === 'v' ? ++reads : Reflect.get(t, k)) });
        const op = { t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: params } } } } as unknown as Op;
        expect(validateOp(op), 'JavaScript cannot tell a Proxy from an object (LIM-82)').toBeNull();
        const local = cloneBook(base);
        applyOp(local, op);
        const text = JSON.stringify(op);
        const remote = cloneBook(base);
        applyOp(remote, JSON.parse(text) as Op);
        expect(strict(local), 'applied as given: not what the server applies').not.toBe(strict(remote));
        // the remedy where an operation enters (07, the session): validate and apply the operation its text gives back
        const read = JSON.parse(text) as Op;
        expect(validateOp(read)).toBeNull();
        const author = cloneBook(base);
        applyOp(author, read);
        expect(strict(author)).toBe(strict(remote));
    });
});

describe('QB2 (R8 review) / REQ-M43: objects and arrays of another realm', () => {
    // made by another global object (an iframe, a vm context): their prototypes are not this realm's
    const other = (): { o: object; a: unknown[] } => runInNewContext('({ o: { k: 1 }, a: [1, { k: 2 }] })') as { o: object; a: unknown[] };
    it('validateOp refuses them (their prototype is not this realm\'s), and accepts what their text gives back', () => {
        for (const v of [other().o, other().a]) {
            for (const op of [{ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { x: v } } } }, { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: v }] }]) {
                expect(validateOp(op)).toBe('op must be plain JSON with finite numbers and bounded depth');
                expect(validateOp(JSON.parse(JSON.stringify(op)))).toBeNull();
            }
        }
    });
    it('extraction keeps none of them as it is (an array is copied, an object dropped, as a Date is): the state equals the state read back from its text', () => {
        const { o, a } = other();
        const sheet = { cellData: { 1: { 2: { v: 1, t: 2, custom: { o, a } } } }, rowData: { 1: { h: 30, custom: { a } } } };
        const b = extractBook(snap(sheet));
        const viaText = bookFromJson(JSON.parse(JSON.stringify(bookToJson(b))) as JsonObject);
        expect(strict(viaText)).toBe(strict(b));
        // nothing of the other realm is left in the state: every object and array has this realm's prototype
        const foreign: string[] = [];
        const walk = (x: unknown, at: string): void => {
            if (x === null || typeof x !== 'object') return;
            if (x instanceof Map) {
                for (const [k, v] of x) walk(v, `${at}.${String(k)}`);
                return;
            }
            const proto = Object.getPrototypeOf(x) as unknown;
            if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) foreign.push(at);
            for (const [k, v] of Object.entries(x)) walk(v, `${at}.${k}`);
        };
        walk(b.sheets.get('s1'), 's1');
        expect(foreign).toEqual([]);
        // what is kept: the arrays, copied (Array.isArray holds across realms); an object of the other realm is no plain
        // object here and is dropped as a Date is (REQ-M42): a member goes, an element of an array becomes null
        expect(JSON.stringify(b.sheets.get('s1')!.cells.get(1)!.get(2)!.x)).toBe('{"a":[1,null]}');
        expect(JSON.stringify(b.sheets.get('s1')!.rows.get(1)!.custom)).toBe('{"a":[1,null]}');
    });
});

describe('REQ-M43: the value rules refuse -0 on their own', () => {
    it('isJsonNumber, isFlag, isSize, isPositiveSize, isIndex, isHiddenState, isFreeze', () => {
        expect([isJsonNumber(0), isJsonNumber(NZ), isJsonNumber(1.5), isJsonNumber(Number.NaN), isJsonNumber(Infinity)]).toEqual([true, false, true, false, false]);
        expect([isFlag(0), isFlag(NZ), isFlag(1)]).toEqual([true, false, true]);
        expect([isSize(0), isSize(NZ), isSize(3)]).toEqual([true, false, true]);
        expect([isPositiveSize(NZ), isPositiveSize(1)]).toEqual([false, true]);
        expect([isIndex(0), isIndex(NZ), isIndex(7)]).toEqual([true, false, true]);
        expect([isHiddenState(0), isHiddenState(NZ), isHiddenState(2)]).toEqual([true, false, true]);
        const f = (z: number): Json => ({ xSplit: z, ySplit: 1, startRow: 0, startColumn: -1 });
        expect([isFreeze(f(0)), isFreeze(f(NZ))]).toEqual([true, false]);
        expect(isFreeze({ xSplit: 0, ySplit: 1, startRow: NZ, startColumn: -1 })).toBe(false);
    });

    it('a state the rules accept stays the same through its text', () => {
        const b: Book = extractBook(snap({ rowData: { 1: { h: 0, hd: 0 } }, freeze: { xSplit: 0, ySplit: 1, startRow: 0, startColumn: -1 } }));
        expect(strict(bookFromJson(JSON.parse(JSON.stringify(bookToJson(b))) as JsonObject))).toBe(strict(b));
    });
});

/** deterministic pseudo-random numbers in [0, 1) (mulberry32) */
function rand(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
/** what `canon` takes alike or apart: -0 and 0, NaN and the infinities and null and undefined, strings that read as other values */
const LEAVES: unknown[] = [null, undefined, true, false, 0, NZ, 1, -1, 1.5, 1e21, NaN, Infinity, -Infinity, '', 'a', 'null', '0', '1', 'true', 'é', 'é', ' ', '\ud800', '"', ' '];
const KEYS = ['a', 'b', 'ab', 'A', '0', '1', '10', '01', '9', 'é', '😀', 'z'.repeat(40), ' ', ''];
/** a value of plain objects (with and without a prototype), arrays and the leaves, of at most `depth` levels */
function wild(r: () => number, depth: number): unknown {
    const x = r();
    if (depth <= 0 || x < 0.45) return LEAVES[Math.floor(r() * LEAVES.length)];
    if (x < 0.65) return Array.from({ length: Math.floor(r() * 4) }, () => wild(r, depth - 1));
    const o: Record<string, unknown> = r() < 0.2 ? Object.create(null) : {};
    for (let n = Math.floor(r() * 5); n > 0; n--) o[KEYS[Math.floor(r() * KEYS.length)]!] = wild(r, depth - 1);
    return o;
}
/** `x` with one thing changed, or written anew in another order, or with an undefined member more: equal or not under canon */
function nudge(r: () => number, x: unknown): unknown {
    const k = r();
    if (Array.isArray(x)) {
        if (x.length && k < 0.5) {
            const i = Math.floor(r() * x.length);
            return x.map((v, j) => (j === i ? nudge(r, v) : v));
        }
        return k < 0.75 ? [...x, wild(r, 1)] : x.slice(0, -1);
    }
    if (x !== null && typeof x === 'object') {
        const o = x as Record<string, unknown>;
        const keys = Object.keys(o);
        // the same members in another order, one of them changed, one more (undefined or not), one fewer
        const out: Record<string, unknown> = r() < 0.2 ? Object.create(null) : {};
        const order = keys.slice().sort(() => r() - 0.5);
        const change = k < 0.4 && keys.length ? order[Math.floor(r() * order.length)] : undefined;
        const drop = k >= 0.4 && k < 0.55 && keys.length ? order[0] : undefined;
        for (const key of order) if (key !== drop) out[key] = key === change ? nudge(r, o[key]) : o[key];
        if (k >= 0.55 && k < 0.75) out[KEYS[Math.floor(r() * KEYS.length)]!] = r() < 0.5 ? undefined : wild(r, 1);
        return out;
    }
    // a leaf: often one canon writes the same (0 and -0, null and NaN), sometimes another
    return k < 0.5 ? LEAVES[Math.floor(r() * LEAVES.length)] : x;
}

describe('R10T-A2 / REQ-M53: canonEqual answers what comparing the canon texts answers', () => {
    it('canonEqual(a, b) is canon(a) === canon(b), on random values and their nudged copies (-0, NaN, undefined members and elements, key order, prototypes)', () => {
        const r = rand(10);
        let equal = 0;
        const wrong: string[] = [];
        for (let i = 0; i < 40_000 && wrong.length < 5; i++) {
            const a = wild(r, 1 + Math.floor(r() * 4));
            let b = nudge(r, a);
            if (r() < 0.3) b = nudge(r, b);
            const want = canon(a as Json) === canon(b as Json);
            if (want) equal++;
            for (const [x, y] of [[a, b], [b, a]]) if (canonEqual(x as Json, y as Json) !== want) wrong.push(`${canon(x as Json)} / ${canon(y as Json)}: ${!want}`);
        }
        expect(wrong).toEqual([]);
        // both answers occur often
        expect(equal).toBeGreaterThan(8_000);
        expect(equal).toBeLessThan(32_000);
    });

    it('QB6 (round 11) / REQ-M53: canonEqual tells an array from an object with the same members and length, and reads only own members of the other value (an own "__proto__" against an inherited one)', () => {
        // reviewer B's C06 and C09 (canonEqual's mutants that no test killed): each pair, both ways, as canon answers
        const proto = JSON.parse('{"__proto__":{}}') as Json;
        const pairs: [Json, Json][] = [
            [[1, 2], { 0: 1, 1: 2, length: 2 }],
            [[], { length: 0 }],
            [[[0]], { 0: [0], length: 1 }],
            [proto, { x: 1 }],
            [proto, {}],
            [JSON.parse('{"__proto__":{},"a":1}') as Json, { a: 1, b: 2 }],
            [proto, JSON.parse('{"__proto__":{}}') as Json],
        ];
        for (const [a, b] of pairs) {
            const want = canon(a) === canon(b);
            expect([canonEqual(a, b), canonEqual(b, a)], `${canon(a)} / ${canon(b)}`).toEqual([want, want]);
        }
        expect(canonEqual(proto, JSON.parse('{"__proto__":{}}') as Json)).toBe(true);
        expect(canonEqual(proto, { x: 1 })).toBe(false);
    });

    it('a sheet.insert\'s raw: canonEqual of what the model makes of it and the raw answers what the two canon texts answer (validateOp\'s check), for normal and wild raws', () => {
        const r = rand(11);
        let normal = 0;
        for (let i = 0; i < 300; i++) {
            const raw = wildRaw(r);
            const id = `s${i}`;
            for (const x of [raw, sheetToRaw(extractSheet(raw), id)]) {
                const made = sheetToRaw(extractSheet(x), id, false);
                const want = canon(sheetToRaw(extractSheet(x), id)) === canon(x);
                if (want) normal++;
                expect(canonEqual(made, x), canon(x).slice(0, 300)).toBe(want);
            }
        }
        expect(normal).toBeGreaterThanOrEqual(300);
    });

    it('R10T-A2 / R10T-A3: the custom data of a row or a column is what compact makes of it, as before (compact, the rule, a copy): it is not checked or copied again', () => {
        const r = rand(12);
        const old = (x: unknown): Json | undefined => {
            const v = compact(x, AXIS_CUSTOM_ROOM);
            return v === undefined || canon(compact(v, AXIS_CUSTOM_ROOM) ?? null) !== canon(v) ? undefined : cloneJson(v);
        };
        for (let i = 0; i < 20_000; i++) {
            const x = r() < 0.05 ? deepNest(AXIS_CUSTOM_ROOM - 2 + Math.floor(r() * 5)) : wild(r, 1 + Math.floor(r() * 4));
            for (const axis of ['row', 'col'] as const) {
                const got = normAxisProps({ custom: x } as never, axis)?.custom;
                const want = old(x);
                expect(canon(got ?? null), canon(x as Json).slice(0, 200)).toBe(canon(want ?? null));
                expect(got === undefined).toBe(want === undefined);
            }
        }
    });
});

/** `[[...[{a: 1}]...]]`: `d` levels */
function deepNest(d: number): unknown {
    let x: unknown = { a: 1, b: null };
    for (let i = 1; i < d; i++) x = i % 2 ? [x] : { k: x, z: null };
    return x;
}

/** a worksheet as a host may give it: cells, rows and columns with values inside and outside the rules */
function wildRaw(r: () => number): JsonObject {
    const cells: Record<string, Record<string, unknown>> = {};
    for (let n = Math.floor(r() * 4); n > 0; n--) cells[String(Math.floor(r() * 6))] = { [String(Math.floor(r() * 6))]: { v: wild(r, 1), t: r() < 0.5 ? 1 : 2, custom: wild(r, 2), s: r() < 0.3 ? { bl: 1 } : undefined } };
    const axis = (): Record<string, unknown> => Object.fromEntries(Array.from({ length: Math.floor(r() * 3) }, () => [String(Math.floor(r() * 6)), { h: r() < 0.5 ? 20 : wild(r, 0), w: 30, hd: r() < 0.5 ? 1 : 0, custom: wild(r, 3) }]));
    const raw: Record<string, unknown> = { name: `N${Math.floor(r() * 100)}`, rowCount: 6, columnCount: 6, cellData: cells, rowData: axis(), columnData: axis() };
    if (r() < 0.3) raw.mergeData = [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 0 }];
    if (r() < 0.3) raw.tabColor = wild(r, 0);
    return raw as JsonObject;
}
