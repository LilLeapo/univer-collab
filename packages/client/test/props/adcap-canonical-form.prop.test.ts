/**
 * Batch "adapters-capture", family canonical-form (R5A-depth, R7A-A8, R8A-A3; R10A-structuredClone is a source rule,
 * see the record): what the model keeps of a value is the one form the adapters compare and send, whatever the value's
 * place, depth or number form.
 *
 * - CF1 (04 REQ-AD75, REQ-AD76, LIM-AD17; 02 REQ-M42): a raw workbook with values at generated depths around the room of
 *   each place (a cell's content through rich text, a cell's custom data, a row's and a column's custom data, a style
 *   field inline and in the styles table), some with an own "__proto__" member, and plain cells: the model `readBook`
 *   gives fits each room; three loads of that model execute no sheet mutation and replace no sheet; Univer keeps every
 *   value at its full depth; the flush after the loads sends nothing.
 * - CF2 (04 REQ-AD6, REQ-AD74; 02 REQ-M42): an unnamed document mutation whose parameters have a generated depth around
 *   `PARAMS_ROOM` (objects and arrays): the flush sends one `exclusive`, valid by `validateOps`, its parameters within
 *   the room, and equal to the given ones when those fit.
 * - CF3 (04 REQ-AD103, ASM-AD52): generated local writes bringing in -0, NaN, ±Infinity and ordinary numbers (a
 *   set-range-values by command and by mutation, a sheet inserted by command and by mutation with those values, a move
 *   of a range by mutation): after each write no cell the author holds has -0 or a non-finite number; the flush is
 *   valid and a replica applying it holds the author's cell values.
 * - CF4 (04 REQ-AD103, REQ-AD69): a creator's raw workbook whose cells hold -0, NaN or ±Infinity (put on the cell objects
 *   of the Univer, as an importer building the snapshot as objects would): after the load of the model `readBook` gives,
 *   no cell holds such a number, and the other cells keep their values.
 *
 * No key with a backslash is made here; the raw workbooks go through `headlessFromData` (a JSON round trip, harmless
 * without such keys). No formula engine is loaded (the write-back does not depend on it).
 */
import type { Book, Json, JsonObject } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { AXIS_CUSTOM_ROOM, CELL_CUSTOM_ROOM, CONTENT_ROOM, emptyBook, extractSheet, fitsIn, MAX_JSON_DEPTH, normalizeBook, STYLE_FIELD_ROOM, validateOps } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import type { Headless } from '../../../testkit/src/headless';
import { readBook } from '../../src/index';
import { attempt, mutationsOf, opsText, replicated, sameData, sheet, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271521);
const PARAMS_ROOM = MAX_JSON_DEPTH - 3;

/** A value with `n` levels below it (02 REQ-M42). */
function deep(n: number, leaf: Json = 1): Json {
    let v: Json = leaf;
    for (let i = 0; i < n; i++) v = { a: v };
    return v;
}

/** `n` levels through arrays and objects in turn. */
function deepMixed(n: number): Json {
    let v: Json = 'x';
    for (let i = 0; i < n; i++) v = i % 2 ? [v] : { b: v };
    return v;
}

/** How many levels a value has below it (02 REQ-M42). */
function levels(x: unknown): number {
    if (x === null || typeof x !== 'object') return 0;
    const vals = Object.values(x as object);
    return vals.length ? 1 + Math.max(...vals.map(levels)) : 0;
}

/** An own "__proto__" member beside `v`'s (made with defineProperty; JSON keeps it as an own key). */
function withProto(v: Json): Json {
    const o: JsonObject = { k: v };
    Object.defineProperty(o, '__proto__', { value: { q: 1 }, enumerable: true, writable: true, configurable: true });
    return o;
}

const raw = (cellData: JsonObject, extra: JsonObject = {}, styles: JsonObject = {}): JsonObject => ({
    id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles,
    sheets: { s1: { id: 's1', name: 'S1', rowCount: 12, columnCount: 8, cellData, ...extra } },
});

const num = (v: unknown) => (Object.is(v, -0) ? '-0' : String(v));
const isOdd = (v: unknown) => typeof v === 'number' && (Object.is(v, -0) || !Number.isFinite(v));

/** Every cell of every sheet whose raw `v` is -0 or a non-finite number. */
function oddCells(h: Headless): string[] {
    const out: string[] = [];
    for (const ws of workbook(h).getSheets()) {
        ws.getCellMatrix().forValue((r, c, cell) => {
            if (cell && isOdd(cell.v)) out.push(`${ws.getSheetId()}!${r},${c}=${num(cell.v)}`);
        });
    }
    return out;
}

/** Every cell's raw `v` and `t`, by sheet, structurally. */
function cellValues(h: Headless): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const ws of workbook(h).getSheets()) {
        const m: Record<string, unknown> = {};
        ws.getCellMatrix().forValue((r, c, cell) => {
            if (cell && (cell.v !== undefined && cell.v !== null)) m[`${r},${c}`] = [cell.v, cell.t];
        });
        out[ws.getSheetId()] = m;
    }
    return out;
}

// ---- CF1 ---------------------------------------------------------------------------------------------------------------

const overArb = fc.option(fc.integer({ min: -4, max: 7 }), { nil: undefined, freq: 4 });
const cf1Arb = fc.record({
    content: overArb, cell: overArb, row: overArb, col: overArb, style: overArb, tableStyle: overArb,
    proto: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
    at: fc.array(fc.integer({ min: 0, max: 7 }), { minLength: 6, maxLength: 6 }),
    plain: fc.array(fc.tuple(fc.integer({ min: 8, max: 11 }), fc.integer({ min: 0, max: 7 }), fc.oneof(fc.integer({ min: -9, max: 9 }), fc.constantFrom('a', 'x y'))), { maxLength: 4 }),
});

describe('adcap canonical-form: the load compares a value as the model keeps it at its place [04 REQ-AD75, REQ-AD76, LIM-AD17; 02 REQ-M42]', () => {
    it('CF1: values around each room: the model fits the rooms, three loads write nothing, Univer keeps the full depth', async () => {
        await checkAsync(
            SEED,
            250,
            fc.asyncProperty(cf1Arb, async (g) => {
                await withWorld(async (w) => {
                    const cells: Record<number, Record<number, JsonObject>> = {};
                    const put = (r: number, c: number, v: JsonObject) => ((cells[r] ??= {})[c] = v);
                    const wrap = (i: number, v: Json) => (g.proto[i] ? withProto(v) : { k: v });
                    const expected: Array<[string, () => unknown, number]> = [];
                    const extra: JsonObject = {};
                    const styles: JsonObject = {};
                    if (g.content !== undefined) {
                        // a rich text whose custom data puts the content value p at CONTENT_ROOM + over levels
                        const n = CONTENT_ROOM - 2 + g.content - (g.proto[0] ? 1 : 0);
                        put(0, g.at[0]!, { p: { id: 'd', documentStyle: {}, body: { dataStream: 'x\r\n', paragraphs: [{ startIndex: 1 }] }, custom: { deep: g.proto[0] ? withProto(deep(n - 1)) : deep(n) } } as unknown as JsonObject });
                    }
                    if (g.cell !== undefined) put(1, g.at[1]!, { v: 1, t: 2, custom: wrap(1, deep(CELL_CUSTOM_ROOM - 1 + g.cell)) as JsonObject });
                    if (g.style !== undefined) put(2, g.at[4]!, { v: 2, t: 2, s: { bd: { t: { s: 1, cl: { rgb: deep(STYLE_FIELD_ROOM + g.style, 'x') } } } } });
                    if (g.tableStyle !== undefined) {
                        styles.st = { bg: { rgb: deep(STYLE_FIELD_ROOM + g.tableStyle, 'y') }, it: 1 } as JsonObject;
                        put(3, g.at[5]!, { v: 3, t: 2, s: 'st' });
                    }
                    if (g.row !== undefined) extra.rowData = { [4 + (g.at[2]! % 4)]: { h: 30, custom: wrap(2, deep(AXIS_CUSTOM_ROOM - 1 + g.row)) } };
                    if (g.col !== undefined) extra.columnData = { [g.at[3]!]: { w: 90, custom: wrap(3, deep(AXIS_CUSTOM_ROOM - 1 + g.col)) } };
                    for (const [r, c, v] of g.plain) put(r, c, typeof v === 'number' ? { v, t: 2 } : { v, t: 1 });
                    const h = w.univerOf(raw(cells as JsonObject, extra, styles));
                    const ws = sheet(h, 's1')!;
                    // what Univer holds before the editor, by level count
                    if (g.content !== undefined) expected.push(['content p', () => levels(ws.getCellRaw(0, g.at[0]!)?.p), levels(ws.getCellRaw(0, g.at[0]!)?.p)]);
                    if (g.cell !== undefined) expected.push(['cell custom', () => levels(ws.getCellRaw(1, g.at[1]!)?.custom), levels(ws.getCellRaw(1, g.at[1]!)?.custom)]);
                    if (g.row !== undefined) {
                        const r = 4 + (g.at[2]! % 4);
                        expected.push(['row custom', () => levels(ws.getRowManager().getRowData()[r]?.custom), levels(ws.getRowManager().getRowData()[r]?.custom)]);
                    }
                    if (g.col !== undefined) expected.push(['column custom', () => levels(ws.getColumnManager().getColumnData()[g.at[3]!]?.custom), levels(ws.getColumnManager().getColumnData()[g.at[3]!]?.custom)]);
                    const ed = w.editor(h);
                    const doc = normalizeBook(readBook(h));
                    const s = doc.sheets.get('s1')!;
                    for (const [r, row] of s.cells) {
                        for (const [c, cell] of row) {
                            if (cell.c?.p !== undefined) holds(fitsIn(cell.c.p, CONTENT_ROOM), 'REQ-M42', () => `content at ${r},${c} beyond ${CONTENT_ROOM}`);
                            if (cell.x !== undefined) holds(fitsIn(cell.x, CELL_CUSTOM_ROOM), 'REQ-M42', () => `cell custom at ${r},${c} beyond ${CELL_CUSTOM_ROOM}`);
                        }
                    }
                    for (const [i, p] of [...s.rows, ...s.cols]) if (p.custom !== undefined) holds(fitsIn(p.custom, AXIS_CUSTOM_ROOM), 'REQ-M42', () => `axis custom at ${i} beyond ${AXIS_CUSTOM_ROOM}`);
                    for (let k = 0; k < 3; k++) {
                        const r = attempt(() => mutationsOf(h, () => ed.load(doc)).ids);
                        holds(r.thrown === undefined, 'REQ-AD75, REQ-AD76', () => `load ${k + 1} threw ${r.thrown}`);
                        holds(r.value!.length === 0, 'REQ-AD75, REQ-AD76, REQ-M42', () => `load ${k + 1} of the model Univer holds executed ${show(r.value)}`);
                        holds(sheet(h, 's1') === ws, 'REQ-AD76', () => `load ${k + 1} replaced the sheet`);
                    }
                    for (const [what, now, before] of expected) holds(now() === before, 'LIM-AD17', () => `Univer's ${what} has ${now()} levels after the loads, ${before} before`);
                    holds(replicated(normalizeBook(readBook(h))) === replicated(doc), 'REQ-AD76', () => 'the model Univer gives changed over the loads');
                    const ops = ed.flush();
                    holds(ops.length === 0, 'REQ-AD76', () => `the flush after the loads sent ${opsText(ops)}`);
                });
            }),
        );
    });
});

// ---- CF2 ---------------------------------------------------------------------------------------------------------------

const cf2Arb = fc.record({
    n: fc.integer({ min: PARAMS_ROOM - 4, max: MAX_JSON_DEPTH + 4 }),
    shape: fc.constantFrom('object', 'mixed', 'beside', 'array'),
    more: fc.array(fc.tuple(fc.constantFrom('x', 'y', 'z'), fc.oneof(fc.integer(), fc.constant(null), fc.constant({}))), { maxLength: 3 }),
});

describe('adcap canonical-form: the parameters of an exclusive are kept within the room validateOp leaves them [04 REQ-AD6, REQ-AD74; 02 REQ-M42]', () => {
    it('CF2: parameters of a generated depth: one valid exclusive, within PARAMS_ROOM, equal to the given ones when those fit', async () => {
        await checkAsync(
            SEED + 1,
            200,
            fc.asyncProperty(cf2Arb, async (g) => {
                await withWorld(async (w) => {
                    const h = w.univerOf(raw({ 0: { 0: { v: 1, t: 2 } } }));
                    const d = h.commands.registerCommand({ id: 'test.mutation.deep', type: 2, handler: () => true });
                    w.later(() => d.dispose());
                    const ed = w.editor(h);
                    // the unit id is one level below the parameters: the rest has n - 1
                    const params: Record<string, unknown> = { unitId: 'wb' };
                    if (g.shape === 'object') params.tag = deep(g.n - 1);
                    else if (g.shape === 'mixed') params.tag = deepMixed(g.n - 1);
                    else if (g.shape === 'beside') params.tag = { flat: 1, deep: deep(g.n - 2) };
                    else params.tag = [1, deep(g.n - 2), 'z'];
                    for (const [k, v] of g.more) params[k] = v;
                    const given = levels(params);
                    holds(given === g.n, 'generator', () => `parameters have ${given} levels, meant ${g.n}`);
                    holds(h.commands.syncExecuteCommand('test.mutation.deep', params), 'generator', () => 'the mutation was refused');
                    const r = attempt(() => ed.flush());
                    holds(r.thrown === undefined, 'REQ-AD6', () => `the flush threw ${r.thrown}`);
                    const ops = r.value!;
                    holds(ops.length === 1 && ops[0]!.t === 'exclusive', 'REQ-AD6', () => `sent ${opsText(ops)}`);
                    const bad = validateOps(ops);
                    holds(bad === null, 'REQ-AD6, REQ-M42', () => `the exclusive of parameters with ${g.n} levels is invalid: ${show(bad)}`);
                    const sent = (ops[0] as unknown as { muts: { params: Json }[] }).muts[0]!.params;
                    holds(levels(sent) <= PARAMS_ROOM, 'REQ-AD6, REQ-M42', () => `sent parameters have ${levels(sent)} levels`);
                    if (g.n <= PARAMS_ROOM) holds(sameData(sent, params), 'REQ-AD6, REQ-AD74', () => `parameters within the room changed: ${show(sent, 400)}`);
                });
            }),
        );
    });
});

// ---- CF3 ---------------------------------------------------------------------------------------------------------------

const ODD = [-0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const numArb = fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...ODD) }, { weight: 1, arbitrary: fc.constantFrom(0, 1, -2.5, 7) });
const placeArb = fc.tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 3 }));
const writeArb = fc.oneof(
    fc.record({ t: fc.constant('srv-command' as const), at: placeArb, v: numArb }),
    fc.record({ t: fc.constant('srv-mutation' as const), cells: fc.array(fc.tuple(placeArb, numArb), { minLength: 1, maxLength: 4 }) }),
    fc.record({ t: fc.constantFrom('insert-mutation' as const, 'insert-command' as const), cells: fc.array(fc.tuple(placeArb, numArb), { minLength: 1, maxLength: 4 }) }),
    fc.record({ t: fc.constant('move-mutation' as const), from: placeArb, cells: fc.array(fc.tuple(placeArb, numArb), { minLength: 1, maxLength: 3 }), toInserted: fc.boolean() }),
);
const cf3Arb = fc.record({
    start: fc.array(fc.tuple(placeArb, fc.integer({ min: -5, max: 5 })), { maxLength: 5 }),
    writes: fc.array(writeArb, { minLength: 1, maxLength: 5 }),
});

function startBook(cells: ReadonlyArray<readonly [readonly [number, number], number]>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData: Record<number, Record<number, unknown>> = {};
    for (const [[r, c], v] of cells) (cellData[r] ??= {})[c] = { v, t: 2 };
    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 8, columnCount: 6, cellData } as never));
    b.order.push('s1');
    return normalizeBook(b);
}

const matrix = (cells: ReadonlyArray<readonly [readonly [number, number], number]>) => {
    const m: Record<number, Record<number, unknown>> = {};
    for (const [[r, c], v] of cells) (m[r] ??= {})[c] = { v, t: 2 };
    return m;
};

describe('adcap canonical-form: the author holds the model\'s form of a number the model does not hold [04 REQ-AD103, ASM-AD52]', () => {
    it('CF3: local writes with -0, NaN, ±Infinity (set-range-values, insert-sheet, move-range; command and mutation): no such number is held, a replica holds the author\'s values', async () => {
        await checkAsync(
            SEED + 2,
            300,
            fc.asyncProperty(cf3Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = startBook(g.start);
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const ea = w.editor(a);
                    const eb = w.editor(b);
                    let inserted = 0;
                    for (const [i, wr] of g.writes.entries()) {
                        let ok: unknown;
                        if (wr.t === 'srv-command') {
                            ok = await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: wr.at[0], endRow: wr.at[0], startColumn: wr.at[1], endColumn: wr.at[1] }, value: { v: wr.v, t: 2 } });
                        } else if (wr.t === 'srv-mutation') {
                            ok = a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: matrix(wr.cells) });
                        } else if (wr.t === 'insert-mutation' || wr.t === 'insert-command') {
                            inserted++;
                            const snap = mergeWorksheetSnapshotWithDefault({ id: `x${inserted}`, name: `Imported ${inserted}`, rowCount: 6, columnCount: 4, cellData: matrix(wr.cells) } as never);
                            const params = { unitId: 'wb', index: 1, sheet: snap };
                            ok = wr.t === 'insert-mutation' ? a.commands.syncExecuteCommand('sheet.mutation.insert-sheet', params) : await a.commands.executeCommand('sheet.command.insert-sheet', params);
                        } else {
                            const mv = wr as { from: [number, number]; toInserted: boolean; cells: [[number, number], number][] };
                            const to = mv.toInserted && inserted > 0 && sheet(a, `x${inserted}`) ? `x${inserted}` : 's1';
                            ok = a.commands.syncExecuteCommand('sheet.mutation.move-range', { unitId: 'wb', from: { subUnitId: 's1', value: { [mv.from[0]]: { [mv.from[1]]: null } } }, to: { subUnitId: to, value: matrix(mv.cells) } });
                        }
                        holds(ok === true, 'generator', () => `write ${i} (${wr.t}) was refused`);
                        const odd = oddCells(a);
                        holds(odd.length === 0, 'REQ-AD103, ASM-AD52', () => `after write ${i} (${wr.t}) the author holds ${odd.join(' ')}`);
                    }
                    const r = attempt(() => ea.flush());
                    holds(r.thrown === undefined, 'REQ-AD103', () => `the flush threw ${r.thrown}`);
                    const ops = r.value!;
                    holds(validateOps(ops) === null, 'REQ-AD103', () => `invalid ${opsText(ops)}`);
                    const applied = attempt(() => eb.apply(ops));
                    holds(applied.thrown === undefined, 'REQ-AD103', () => `the replica failed: ${applied.thrown}`);
                    holds(oddCells(a).length === 0, 'REQ-AD103', () => `after the flush the author holds ${oddCells(a).join(' ')}`);
                    const va = cellValues(a);
                    const vb = cellValues(b);
                    holds(sameData(va, vb), 'REQ-AD103', () => `author ${show(va, 800)}\n  replica ${show(vb, 800)}`);
                    holds(eb.flush().length === 0, 'REQ-AD103', () => 'the replica sent something back');
                });
            }),
        );
    });
});

// ---- CF4 ---------------------------------------------------------------------------------------------------------------

const cf4Arb = fc.record({
    cells: fc.array(fc.tuple(placeArb, fc.integer({ min: -5, max: 5 })), { minLength: 1, maxLength: 8 }),
    odd: fc.array(fc.tuple(fc.nat(), fc.constantFrom(...ODD)), { minLength: 1, maxLength: 4 }),
});

describe('adcap canonical-form: the load rewrites a number the model does not hold in the creator\'s raw workbook [04 REQ-AD103, REQ-AD69]', () => {
    it('CF4: -0, NaN, ±Infinity on cells of the raw workbook: after the load none is held, the other cells keep their values', async () => {
        await checkAsync(
            SEED + 3,
            400,
            fc.asyncProperty(cf4Arb, async (g) => {
                const cellData = matrix(g.cells);
                const places = Object.entries(cellData).flatMap(([r, row]) => Object.keys(row).map((c) => [Number(r), Number(c)] as const));
                await withWorld((w) => {
                    const h = w.univerOf(raw(cellData as JsonObject));
                    const ws = sheet(h, 's1')!;
                    const oddAt = new Map<string, number>();
                    for (const [k, v] of g.odd) {
                        const [r, c] = places[k % places.length]!;
                        (ws.getCellMatrix().getValue(r, c) as { v: unknown }).v = v;
                        oddAt.set(`${r},${c}`, v);
                    }
                    const keep = places.filter(([r, c]) => !oddAt.has(`${r},${c}`)).map(([r, c]) => [r, c, ws.getCellRaw(r, c)?.v] as const);
                    const ed = w.editor(h);
                    const doc = normalizeBook(readBook(h));
                    const r = attempt(() => ed.load(doc));
                    holds(r.thrown === undefined, 'REQ-AD69', () => `load threw ${r.thrown}`);
                    const odd = oddCells(h);
                    holds(odd.length === 0, 'REQ-AD103', () => `after the load the creator holds ${odd.join(' ')} (put: ${show([...oddAt].map(([k, v]) => `${k}=${num(v)}`))})`);
                    for (const [rr, cc, v] of keep) holds(Object.is(ws.getCellRaw(rr, cc)?.v, v), 'REQ-AD69', () => `${rr},${cc} held ${num(v)}, now ${num(ws.getCellRaw(rr, cc)?.v)}`);
                    holds(ed.flush().length === 0, 'REQ-AD103', () => 'the flush after the load sent something');
                });
            }),
        );
    });
});
