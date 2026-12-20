/**
 * Family "index-key-objects" (4 fixed bugs): an object keyed by data is built as `JSON.parse` builds it when its index
 * keys are sparse, and its entries are metered by count (02 REQ-M40, 05 REQ-P25 / REQ-P34).
 *
 * - every object keyed by row or column index that the transform (remapping through structure, T-S1, and dropping
 *   what the other side writes, T-C1), the JSON form (`bookToJson`), the raw form (`sheetToRaw`), the diff and the
 *   copies of Json values (`cloneJson`, `cleanJson`, `compact`, extraction) build from a few index keys far apart has
 *   the elements `JSON.parse` gives it, a dictionary (V8 `%HasDictionaryElements`), and not a flat array sized by its
 *   largest key, as assigning the keys one by one to `{}` makes it (REQ-M40: the two differ only in memory, about 12 KB
 *   for one key near 1 000 against 200 B);
 * - the metered transform charges ENTRY_WORK for each row or column key a structure operation remaps (REQ-P34's
 *   table, against the reference of `meter.ts`).
 *
 * The inputs are built with `JSON.parse`, so that whatever the code passes on unchanged already has the elements of
 * its text. PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, Json, JsonObject, Op } from '../../src/index';
import { setFlagsFromString } from 'node:v8';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { specGrid } from '../../../testkit/src/props/meter';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { arrayIndexOf, bookToJson, cleanJson, cloneJson, compact, diffBook, extractBook, sheetToRaw, transform, transformSeq } from '../../src/index';

const SEED = propsSeed(20261226);

setFlagsFromString('--allow-natives-syntax');
// eslint-disable-next-line no-new-func
const dictionary = new Function('o', 'return %HasDictionaryElements(o)') as (o: object) => boolean;

/**
 * Index keys this sparse make `JSON.parse` build a dictionary (past 16 times their number, REQ-M40's measurement) while
 * assigning them to `{}` keeps a flat array (each key less than 1 024 slots past the array, V8's gap).
 */
const SPARSE_MIN = (count: number): number => 16 * count + 64;
const SPARSE_MAX = 1000;

/** `count` distinct index keys between SPARSE_MIN(count) and SPARSE_MAX, in a random order. */
function sparseKeys(rng: Rng, count: number): number[] {
    // one key in each of `count` bands, so that they are distinct however the draws shrink
    const lo = SPARSE_MIN(count) + 1;
    const band = Math.floor((SPARSE_MAX - lo + 1) / count);
    const ks = Array.from({ length: count }, (_, i) => lo + i * band + rng.int(0, band - 1));
    if (chance(rng, 1, 2)) ks.reverse();
    if (chance(rng, 1, 2)) ks.sort((a, b) => a - b);
    return ks;
}

/** How many objects of sparse index keys `flat` has looked at (that the properties look at something). */
let examined = 0;

/** Every object below `x` whose index keys are sparse (as above) and whose elements are not a dictionary, with its path. */
function flat(x: unknown, path = '$', out: string[] = [], seen = new Set<object>()): string[] {
    if (typeof x !== 'object' || x === null || seen.has(x)) return out;
    seen.add(x);
    if (!Array.isArray(x) && !(x instanceof Map)) {
        const idx = Object.keys(x)
            .map(arrayIndexOf)
            .filter((n) => n >= 0);
        const max = idx.length ? Math.max(...idx) : -1;
        if (idx.length && max > SPARSE_MIN(idx.length) && max <= SPARSE_MAX) {
            examined++;
            if (!dictionary(x)) out.push(`${path} {${idx.join(',')}}`);
        }
    }
    for (const k of Object.keys(x)) flat((x as Record<string, unknown>)[k], `${path}.${k}`, out, seen);
    return out;
}

const parsed = <T>(x: unknown): T => JSON.parse(JSON.stringify(x)) as T;

/** A cells.set on s1 of rows and columns far apart, built through its text. */
function sparseCells(rng: Rng): Op {
    const cells: Record<string, Record<string, JsonObject>> = {};
    for (const r of sparseKeys(rng, rng.int(1, 3))) {
        const row: Record<string, JsonObject> = {};
        for (const c of sparseKeys(rng, rng.int(1, 3))) row[String(c)] = { c: { v: c, t: 2 } };
        cells[String(r)] = row;
    }
    return parsed({ t: 'cells.set', sheet: 's1', cells });
}

const struct = (rng: Rng, axis: 'rows' | 'cols'): Op =>
    pick<Op>(rng, [
        { t: `${axis}.insert`, sheet: 's1', at: rng.int(0, 1200), n: rng.int(1, 30) } as Op,
        { t: `${axis}.remove`, sheet: 's1', at: rng.int(0, 1200), n: rng.int(1, 30) } as Op,
        { t: `${axis}.move`, sheet: 's1', from: rng.int(0, 400), n: rng.int(1, 5), to: rng.int(600, 1200) } as Op,
    ]);

/** A sheet of cells, rows and columns far apart, read from a parsed snapshot. */
function sparseBook(rng: Rng): Book {
    const cellData: Record<string, Record<string, JsonObject>> = {};
    for (const r of sparseKeys(rng, rng.int(1, 3))) {
        const row: Record<string, JsonObject> = {};
        for (const c of sparseKeys(rng, rng.int(1, 3))) row[String(c)] = { v: c, custom: pick<Json>(rng, [1, parsed({ [String(rng.int(500, 900))]: 1 })]) };
        cellData[String(r)] = row;
    }
    const rowData: Record<string, JsonObject> = {};
    for (const r of sparseKeys(rng, rng.int(1, 3))) rowData[String(r)] = { h: 30, custom: parsed({ [String(rng.int(500, 900))]: { a: 1 } }) };
    const columnData: Record<string, JsonObject> = {};
    for (const c of sparseKeys(rng, rng.int(1, 3))) columnData[String(c)] = { w: 40 };
    return extractBook(parsed({ sheets: { s1: { name: 'S', rowCount: 2000, columnCount: 2000, cellData, rowData, columnData } } }));
}

describe(`index-key-objects: objects keyed by data far apart are built as JSON.parse builds them (seed ${SEED})`, () => {
    it('REQ-M40 / T-S1 / T-C1: the cells.set, rows.set and cols.set a transform gives, against structure on either axis and against a cells.set that writes some of the same cells, hold no object of index keys far apart with a flat array of elements', () => {
        const before = examined;
        check(
            SEED,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const a = sparseCells(rng);
                const cases: [Op, Op][] = [[a, struct(rng, chance(rng, 1, 2) ? 'rows' : 'cols')]];
                // the same rows, some of the same cells: T-C1 drops what the other writes and keeps the rest
                const cells = (a as unknown as { cells: Record<string, Record<string, JsonObject>> }).cells;
                const some: Record<string, Record<string, JsonObject>> = {};
                for (const r of Object.keys(cells)) {
                    const cs = Object.keys(cells[r]!);
                    const one = pick(rng, cs);
                    some[r] = { [one]: { c: { v: 'b', t: 1 } } };
                }
                cases.push([a, parsed({ t: 'cells.set', sheet: 's1', cells: some })]);
                const rk = sparseKeys(rng, rng.int(1, 3));
                const rowsSet: Op = parsed({ t: 'rows.set', sheet: 's1', rows: Object.fromEntries(rk.map((k) => [String(k), { h: 20 }])) });
                const colsSet: Op = parsed({ t: 'cols.set', sheet: 's1', cols: Object.fromEntries(rk.map((k) => [String(k), { w: 20 }])) });
                cases.push([rowsSet, struct(rng, 'rows')], [colsSet, struct(rng, 'cols')]);
                for (const [x, y] of cases) {
                    for (const [p, q] of [[x, y], [y, x]] as const) {
                        const r = transform(p, q);
                        const bad = flat({ a1: r.a1, b1: r.b1 });
                        holds(bad.length === 0, 'REQ-M40', () => `transform(${show(p, 600)}, ${show(q, 300)}) built ${bad.slice(0, 3).join('; ')} with a flat array of elements`);
                    }
                }
            })
        );
        holds(examined - before > 500, 'generator', () => `only ${examined - before} objects of sparse index keys looked at`);
    });

    it('REQ-M40: the JSON form, the raw form and the diff of a sheet of cells, rows and columns far apart hold no object of index keys far apart with a flat array of elements', () => {
        const before = examined;
        check(
            SEED + 1,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = sparseBook(rng);
                const sheet = book.sheets.get('s1')!;
                const empty = extractBook({ sheets: { s1: { name: 'S', rowCount: 2000, columnCount: 2000 } } });
                const made: [string, unknown][] = [
                    ['bookToJson', bookToJson(book)],
                    ['sheetToRaw', sheetToRaw(sheet, 's1')],
                    ['sheetToRaw without copies', sheetToRaw(sheet, 's1', false)],
                    ['diffBook', diffBook(empty, book)],
                ];
                for (const [how, x] of made) {
                    const bad = flat(x);
                    holds(bad.length === 0, 'REQ-M40', () => `${how} built ${bad.slice(0, 3).join('; ')} with a flat array of elements`);
                }
            })
        );
        holds(examined - before > 500, 'generator', () => `only ${examined - before} objects of sparse index keys looked at`);
    });

    it('REQ-M40 / REQ-M42: a copy of a Json value whose objects start with index keys far apart (cloneJson, cleanJson, compact, and extraction of cell and row custom data) holds no such object with a flat array of elements', () => {
        const before = examined;
        check(
            SEED + 2,
            800,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const value = (depth: number): Json => {
                    const ks = sparseKeys(rng, rng.int(1, 3));
                    const o: Record<string, Json> = {};
                    for (const k of ks) o[String(k)] = depth > 0 && chance(rng, 1, 2) ? value(depth - 1) : pick<Json>(rng, [1, 'x', [1, 2], { a: 1 }]);
                    if (chance(rng, 1, 3)) o.name = 1;
                    return chance(rng, 1, 4) ? [o] : o;
                };
                const x = parsed<Json>(value(2));
                const made: [string, unknown][] = [
                    ['cloneJson', cloneJson(x)],
                    ['cleanJson', cleanJson(x)],
                    ['compact', compact(x)],
                ];
                const book = extractBook(parsed({ sheets: { s1: { name: 'S', rowCount: 4, columnCount: 4, cellData: { 0: { 0: { v: 1, custom: x } } }, rowData: { 1: { custom: x } } } } }));
                const sheet = book.sheets.get('s1')!;
                made.push(['extraction of a cell\'s custom data', sheet.cells.get(0)?.get(0)?.x], ['extraction of a row\'s custom data', sheet.rows.get(1)?.custom], ['sheetToRaw', sheetToRaw(sheet, 's1')]);
                for (const [how, y] of made) {
                    const bad = flat(y);
                    holds(bad.length === 0, 'REQ-M40', () => `${how} of ${show(x, 400)} built ${bad.slice(0, 3).join('; ')} with a flat array of elements`);
                }
            })
        );
        holds(examined - before > 500, 'generator', () => `only ${examined - before} objects of sparse index keys looked at`);
    });
});

describe(`index-key-objects: entries are metered by count (seed ${SEED})`, () => {
    it('REQ-P25 / REQ-P34: the metered transform of cells.set, rows.set and cols.set against structure charges ENTRY_WORK for each key it remaps, as the table of REQ-P34 and the grid of T-4 give', () => {
        check(
            SEED + 3,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const keys = (): number[] => Array.from(new Set(Array.from({ length: rng.int(1, 12) }, () => rng.int(0, pick(rng, [20, 1000])))));
                const content = pick<() => Op>(rng, [
                    () => ({ t: 'rows.set', sheet: 's1', rows: Object.fromEntries(keys().map((k) => [String(k), { h: 20 }])) }),
                    () => ({ t: 'cols.set', sheet: 's1', cols: Object.fromEntries(keys().map((k) => [String(k), { w: 20 }])) }),
                    () => sparseCells(rng),
                ])();
                const A = [content];
                const B = Array.from({ length: rng.int(1, 3) }, () => struct(rng, chance(rng, 1, 2) ? 'rows' : 'cols'));
                const [X, Y] = chance(rng, 1, 2) ? [A, B] : [B, A];
                const got = transformSeq(X, Y, Number.MAX_SAFE_INTEGER);
                const want = specGrid(X, Y, transform);
                holds(got.work === want.work, 'REQ-P25 / REQ-P34', () => `charged ${got.work}, the table gives ${want.work}: A=${show(X, 800)} B=${show(Y, 800)}`);
            })
        );
    });
});
