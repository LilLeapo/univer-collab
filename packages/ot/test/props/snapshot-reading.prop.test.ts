/**
 * Families "load-raw-forms", "extract-order", "normalisation" and "derived-echo" (1, 2, 1 and 1 fixed bugs), under
 * their common invariant: reading a snapshot gives the state Univer holds after loading it, in the one normal form
 * the model keeps (02 §5): `hidden` read as Univer reads it (REQ-M22, §2.4), the sheets in Univer's order, unlisted
 * ones appended (REQ-M23 step 4) and kept by `normalizeBook` (REQ-M25), every cell value typed (REQ-M4), and nothing
 * derived replicated (INV-11: the auto row height `ah`).
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, Json, JsonObject } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { newSheetRaw } from '../../../testkit/src/props/shapes';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { canon, emptyBook, extractBook, extractSheet, isSheetId, normalizeBook, normContent, sheetToRaw, validateOp } from '../../src/index';

const SEED = propsSeed(20261221);

const ODD: readonly (Json | undefined)[] = [undefined, null, 0, -0, 1, 2, 3, -1, 0.5, '0', '1', '2', '', 'yes', true, false, [], {}, [0], { a: 1 }];

describe(`snapshot-reading: hidden, as Univer reads it (seed ${SEED})`, () => {
    it('REQ-M22 / §2.4: a sheet\'s hidden is 0 when the raw writes 0 or nothing, 2 when it writes 2, and 1 for every other value, null included', () => {
        check(
            SEED,
            1000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const v = pick(rng, ODD);
                const raw: JsonObject = { name: 'S', rowCount: 3, columnCount: 3 };
                if (v !== undefined) raw.hidden = v as Json;
                const want = v === undefined || v === 0 ? 0 : v === 2 ? 2 : 1;
                const got = extractSheet(raw).props.hidden;
                holds(got === want, 'REQ-M22', () => `hidden ${show(v)} was read as ${show(got)}, Univer reads it as ${want}`);
            })
        );
    });
});

/** Univer's order of the keys of an object built with `ids` in this order (integer keys first, ascending). */
const keyOrder = (ids: readonly string[]): string[] => {
    const o: { [k: string]: number } = Object.create(null) as { [k: string]: number };
    for (const id of ids) o[id] = 1;
    return Object.keys(o);
};

function sheetsOf(rng: Rng): { sheets: JsonObject; ids: string[] } {
    const ids = [...new Set(Array.from({ length: rng.int(1, 6) }, () => pick(rng, ['a', 'b', 'c', 'd', '1', '2', '10', 'x y'])))];
    const sheets: JsonObject = {};
    ids.forEach((id, i) => {
        sheets[id] = chance(rng, 1, 12) ? 5 : newSheetRaw(rng, id, `N${i}`);
    });
    return { sheets, ids };
}

describe(`snapshot-reading: the order of the sheets (seed ${SEED})`, () => {
    it('REQ-M23 step 4: extractBook orders the sheets as sheetOrder\'s string entries, then the sheets it does not list in Univer\'s order of the keys; ids that are not sheets are skipped', () => {
        check(
            SEED + 1,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const { sheets, ids } = sheetsOf(rng);
                const listed = ids.filter(() => chance(rng, 2, 3));
                const sheetOrder: Json[] = [...listed];
                if (chance(rng, 1, 3)) sheetOrder.push(pick<Json>(rng, ['zz', 3, null, listed[0] ?? 'a']));
                for (let i = sheetOrder.length - 1; i > 0; i--) {
                    const j = rng.int(0, i);
                    [sheetOrder[i], sheetOrder[j]] = [sheetOrder[j]!, sheetOrder[i]!];
                }
                const book = extractBook({ sheets, sheetOrder });
                const strings = sheetOrder.filter((x): x is string => typeof x === 'string');
                const seen = new Set<string>();
                const want: string[] = [];
                for (const id of [...strings, ...keyOrder(Object.keys(sheets)).filter((k) => !strings.includes(k))]) {
                    const raw = Object.prototype.hasOwnProperty.call(sheets, id) ? sheets[id] : undefined;
                    if (!isSheetId(id) || typeof raw !== 'object' || raw === null || Array.isArray(raw) || seen.has(id)) continue;
                    seen.add(id);
                    want.push(id);
                }
                holds(canon(book.order) === canon(want), 'REQ-M23', () => `order ${show(book.order)}, the spec ${show(want)}; sheets ${show(Object.keys(sheets))}, sheetOrder ${show(sheetOrder)}`);
            })
        );
    });

    it('REQ-M25: normalizeBook keeps a sheet the order does not list, after the listed ones, as a snapshot keeps it', () => {
        check(
            SEED + 2,
            1000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book: Book = emptyBook();
                book.props.name = 'B';
                const ids = [...new Set(Array.from({ length: rng.int(1, 5) }, () => pick(rng, ['a', 'b', 'c', '1', '2', '10'])))];
                ids.forEach((id, i) => book.sheets.set(id, extractSheet(newSheetRaw(rng, id, `N${i}`))));
                book.order.push(...ids.filter(() => chance(rng, 2, 3)));
                const out = normalizeBook(book);
                const unlisted = keyOrder([...book.order, ...ids.filter((id) => !book.order.includes(id))]).filter((id) => !book.order.includes(id));
                const want = [...book.order, ...unlisted];
                holds(canon([...out.sheets.keys()].sort()) === canon([...ids].sort()) && canon(out.order) === canon(want), 'REQ-M25', () => `normalizeBook of sheets ${show(ids)} with order ${show(book.order)} gave sheets ${show([...out.sheets.keys()])} and order ${show(out.order)}; want order ${show(want)}`);
            })
        );
    });
});

describe(`snapshot-reading: values in normal form (seed ${SEED})`, () => {
    it('REQ-M4: normContent types every value it keeps (1 text, 2 number, 3 boolean as 1 or 0, 4), as its JavaScript value when untyped, keeps no value with a formula, and gives its own result back', () => {
        const VALUES: readonly Json[] = [0, 1, -3, 2.5, '7', 'abc', '', 'TRUE', 'false', true, false, '1e3', ' 2', [1], { b: 1, a: 2 }];
        check(
            SEED + 3,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const raw: JsonObject = {};
                if (chance(rng, 5, 6)) raw.v = pick(rng, VALUES);
                if (chance(rng, 1, 2)) raw.t = pick<Json>(rng, [1, 2, 3, 4, 0, 5, null, '2']);
                if (chance(rng, 1, 6)) raw.f = pick<Json>(rng, ['=A1', '', null]);
                if (chance(rng, 1, 8)) raw.si = pick<Json>(rng, ['id1', '']);
                if (chance(rng, 1, 8)) raw.zz = 1;
                const c = normContent(raw);
                const formula = (typeof raw.f === 'string' && raw.f.length > 0) || (typeof raw.si === 'string' && raw.si.length > 0);
                if (c && c.v !== undefined) {
                    holds(c.t === 1 || c.t === 2 || c.t === 3 || c.t === 4, 'REQ-M4', () => `normContent(${show(raw)}) = ${show(c)}: a value without a type`);
                    if (raw.t === undefined || raw.t === null || ![1, 2, 3, 4].includes(raw.t as number)) {
                        const v = raw.v;
                        const t = typeof v === 'number' ? 2 : typeof v === 'boolean' ? 3 : 1;
                        holds(c.t === t || (t === 2 && c.t === 1), 'REQ-M4', () => `normContent(${show(raw)}) = ${show(c)}: an untyped ${typeof v} is type ${t}`);
                    }
                    holds(c.t !== 2 || typeof c.v === 'number', 'REQ-M4', () => `normContent(${show(raw)}) = ${show(c)}: a number that is not one`);
                    holds(c.t !== 3 || c.v === 0 || c.v === 1, 'REQ-M4', () => `normContent(${show(raw)}) = ${show(c)}: a boolean that is not 1 or 0`);
                }
                if (formula && c) holds(c.v === undefined && c.t === undefined, 'REQ-M4', () => `normContent(${show(raw)}) = ${show(c)} keeps a formula result`);
                if (c) holds(canon(normContent(c)) === canon(c), 'REQ-M4', () => `normContent is not idempotent on ${show(c)}: ${show(normContent(c))}`);
            })
        );
    });

    it('INV-11 / REQ-M36: the derived auto row height ah is not replicated: a rows.set or sheet.set carrying it is refused, extraction drops it, and a sheet.insert whose rows carry it is not in normal form', () => {
        check(
            SEED + 4,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const ah = pick<Json>(rng, [0, 12, 20.5, 100]);
                const row: JsonObject = { ah };
                if (chance(rng, 1, 2)) row.h = 20;
                if (chance(rng, 1, 3)) row.hd = 1;
                const i = String(rng.int(0, 5));
                const op = { t: 'rows.set', sheet: 's1', rows: { [i]: row } };
                holds(validateOp(op) !== null, 'INV-11', () => `validateOp accepted ${show(op)}`);
                const sheet = extractSheet({ name: 'S', rowCount: 8, columnCount: 3, rowData: { [i]: row } });
                const props = sheet.rows.get(Number(i));
                holds(props === undefined || !('ah' in props), 'INV-11 / REQ-M36', () => `extraction kept ${show(props)}`);
                const raw = sheetToRaw(sheet, 'n1');
                (raw.rowData as JsonObject)[i] = { ...((raw.rowData as JsonObject)[i] as JsonObject | undefined), ah };
                holds(validateOp({ t: 'sheet.insert', sheet: 'n1', index: 0, raw }) !== null, 'INV-11', () => `validateOp accepted a sheet.insert whose row ${i} carries ah: ${show(raw.rowData)}`);
            })
        );
    });
});
