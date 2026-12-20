/**
 * Values deeper than the room of their place (02 REQ-M42, the OT side of the fifth round: extraction keeps plain JSON
 * within a room per place, cell content 59 levels, a cell's custom data 59, a row's or column's 60, a style field 55;
 * `validateOp` refuses deeper values there), the adapters' side: the comparison of `load` (REQ-AD69, REQ-AD76) takes a
 * value as extraction keeps it at its place, by the one predicate of REQ-AD75 (what the model does not keep of a value
 * is no difference to repair, and Univer keeps it: LIM-AD17); the parameters of an `exclusive` are kept within the room
 * `validateOp` leaves them (REQ-AD6).
 *
 * This file builds objects with a key the model does not allow (K1 = "\\") on purpose, by `Object.defineProperty`, and
 * puts them into Univer by mutations, never through a JSON text (02 REQ-M41, 10 LIM-43): see adapters.r4.keys.test.ts.
 *
 * Requirements of spec 04 checked here: REQ-AD6, REQ-AD75, REQ-AD76, LIM-AD17.
 */
import type { Book, Json, JsonObject } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { AXIS_CUSTOM_ROOM, bookToJson, canon, CELL_CUSTOM_ROOM, CONTENT_ROOM, fitsIn, MAX_JSON_DEPTH, normalizeBook, STYLE_FIELD_ROOM, validateOps } from '@univer-collab/ot';
import { headlessFromData, type Headless } from '../../testkit/src/headless';
import { readBook, UniverEditor } from '../src/index';

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

const K1 = '\\';

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

/** A value with `n` levels below it (02 REQ-M42): a scalar for 0, else an object holding one with n - 1. */
function deep(n: number, leaf: Json = 1): Json {
    let v: Json = leaf;
    for (let i = 0; i < n; i++) v = { a: v };
    return v;
}

/** `deep(n)` with a member under K1 next to its top member, made without a JSON text. */
function deepWithK1(n: number): JsonObject {
    const v = deep(n) as JsonObject;
    Object.defineProperty(v, K1, { value: 7, enumerable: true, writable: true, configurable: true });
    return v;
}

/** How many levels a value has below it (02 REQ-M42). */
function levels(x: unknown): number {
    if (x === null || typeof x !== 'object') return 0;
    const vals = Object.values(x as object);
    return vals.length ? 1 + Math.max(...vals.map(levels)) : 0;
}

function data(cellData: JsonObject, extra: JsonObject = {}): JsonObject {
    return {
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
        sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData, ...extra } },
    };
}

function start(d: JsonObject): Headless {
    const h = headlessFromData(d);
    open.push(h);
    return h;
}

function editor(h: Headless): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never' });
    editors.push(ed);
    return ed;
}

const wbOf = (h: Headless) => h.instances.getUnit<any>('wb');
const ws1 = (h: Headless) => wbOf(h).getSheetBySheetId('s1');

/** The document mutations a function makes Univer execute. */
function mutationsOf(h: Headless, fn: () => void): string[] {
    const seen: string[] = [];
    const d = h.commands.onCommandExecuted((info) => {
        if (info.type === 2 && info.id.startsWith('sheet.mutation.')) seen.push(info.id);
    });
    try {
        fn();
    } finally {
        d.dispose();
    }
    return seen;
}

/** A rich text document whose custom data has `n` levels below it: the content value `p` has n + 2. */
const richText = (n: number): JsonObject => ({ id: 'd', documentStyle: {}, body: { dataStream: 'x\r\n', paragraphs: [{ startIndex: 1 }] }, custom: { deep: deep(n) } } as unknown as JsonObject);

describe('REQ-AD75 / REQ-AD76 / LIM-AD17 / 02 REQ-M42: values deeper than the room of their place', () => {
    it('the rooms the OT side gives', () => {
        expect([CONTENT_ROOM, CELL_CUSTOM_ROOM, AXIS_CUSTOM_ROOM, STYLE_FIELD_ROOM, MAX_JSON_DEPTH]).toEqual([59, 59, 60, 55, 64]);
    });

    for (const over of [1, 3, 5]) {
        it(`raw data ${over} level(s) beyond the room (cell content, a cell's and a row's and a column's custom data, a style field): load three times rewrites nothing, Univer keeps them, the model holds what extraction keeps`, () => {
            const style = { bd: { t: { s: 1, cl: { rgb: deep(STYLE_FIELD_ROOM + over, 'x') } } } };
            const h = start(data(
                {
                    0: { 0: { p: richText(CONTENT_ROOM - 2 + over) }, 1: { v: 1, t: 2, custom: { k: deep(CELL_CUSTOM_ROOM - 1 + over) } }, 2: { v: 2, t: 2, s: style } },
                },
                { rowData: { 1: { h: 30, custom: { k: deep(AXIS_CUSTOM_ROOM - 1 + over) } } }, columnData: { 1: { w: 90, custom: { k: deep(AXIS_CUSTOM_ROOM - 1 + over) } } } },
            ));
            const ed = editor(h);
            const doc = normalizeBook(readBook(h));
            // extraction keeps each within its room
            const cells = doc.sheets.get('s1')!.cells.get(0)!;
            expect(fitsIn(cells.get(0)!.c!.p!, CONTENT_ROOM)).toBe(true);
            expect(fitsIn(cells.get(1)!.x!, CELL_CUSTOM_ROOM)).toBe(true);
            expect(fitsIn(doc.sheets.get('s1')!.rows.get(1)!.custom!, AXIS_CUSTOM_ROOM)).toBe(true);
            const ws = ws1(h);
            for (let k = 0; k < 3; k++) {
                expect(mutationsOf(h, () => ed.load(doc)), `load ${k + 1} wrote nothing`).toEqual([]);
                expect(ws1(h)).toBe(ws);
            }
            // Univer keeps what lies beyond the room (LIM-AD17)
            expect(levels(ws.getCellRaw(0, 0).p)).toBe(CONTENT_ROOM + over);
            expect(levels(ws.getCellRaw(0, 1).custom)).toBe(CELL_CUSTOM_ROOM + over);
            expect(levels(ws.getRowManager().getRowData()[1].custom)).toBe(AXIS_CUSTOM_ROOM + over);
            expect(levels(ws.getColumnManager().getColumnData()[1].custom)).toBe(AXIS_CUSTOM_ROOM + over);
            expect(state(readBook(h))).toBe(state(doc));
            expect(ed.flush()).toEqual([]);
        });
    }

    for (const n of [60, 62, 64]) {
        it(`a cell's and a row's custom data ${n} levels deep with a member under K1: load rewrites nothing (the room of the place, not 64)`, () => {
            const h = start(data({ 0: { 0: { v: 1, t: 2 } } }));
            // into Univer by mutations, which copy structurally (never a JSON text)
            h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 1: { v: 2, t: 2, custom: deepWithK1(n) } } } });
            h.commands.syncExecuteCommand('sheet.mutation.set-row-data', { unitId: 'wb', subUnitId: 's1', rowData: { 2: { h: 30, custom: deepWithK1(n) } } });
            const ed = editor(h);
            const doc = normalizeBook(readBook(h));
            const ws = ws1(h);
            for (let k = 0; k < 3; k++) expect(mutationsOf(h, () => ed.load(doc)), `load ${k + 1}`).toEqual([]);
            expect(ws1(h)).toBe(ws);
            expect(Object.keys(ws.getCellRaw(0, 1).custom)).toContain(K1);
            expect(levels(ws.getCellRaw(0, 1).custom)).toBe(n);
            expect(Object.keys(ws.getRowManager().getRowData()[2].custom)).toContain(K1);
            expect(state(readBook(h))).toBe(state(doc));
        });
    }

    it('a remote write of another group of a cell holding a value beyond the room: applied, the read-back passes, Univer keeps the value', () => {
        const h = start(data({ 0: { 1: { v: 1, t: 2, custom: { k: deep(CELL_CUSTOM_ROOM + 2) } } } }));
        const ed = editor(h);
        ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: 5, t: 2 } } } } }]);
        expect(ws1(h).getCellRaw(0, 1).v).toBe(5);
        expect(levels(ws1(h).getCellRaw(0, 1).custom)).toBe(CELL_CUSTOM_ROOM + 3);
        expect(ed.flush()).toEqual([]);
    });
});

describe('REQ-AD6 / 02 REQ-M42: the parameters of an exclusive are kept within the room `validateOp` leaves them', () => {
    // op, muts, the mutation, params: the parameters lie three levels down
    const PARAMS_ROOM = MAX_JSON_DEPTH - 3;
    for (const n of [PARAMS_ROOM - 1, PARAMS_ROOM, PARAMS_ROOM + 1, MAX_JSON_DEPTH - 1, MAX_JSON_DEPTH, MAX_JSON_DEPTH + 3]) {
        it(`parameters with ${n} levels below them: the exclusive is valid, kept within ${PARAMS_ROOM} levels`, () => {
            const h = start(data({}));
            h.commands.registerCommand({ id: 'test.mutation.deep', type: 2, handler: () => true });
            const ed = editor(h);
            // the unit id is one level, the rest n - 1
            h.commands.syncExecuteCommand('test.mutation.deep', { unitId: 'wb', tag: deep(n - 1) });
            const ops = ed.flush();
            expect(ops.map((o) => o.t)).toEqual(['exclusive']);
            expect(validateOps(ops)).toBe(null);
            const params = (ops[0] as unknown as { muts: { params: Json }[] }).muts[0]!.params;
            expect(levels(params)).toBe(Math.min(n, PARAMS_ROOM));
        });
    }
});
