/**
 * Regressions for the fourth-round review of the Univer adapters (docs/reviews/2026-12-07-impl-r4-adapters-a.md and
 * -b.md, R4A-A1..A8, R4A-B1..B10). Each test is a reviewer's probe (.review-scratch/r4-adapters-a/, -b/) turned into an
 * assertion; the triage record (docs/reviews/2026-12-07-r4-triage-adapters.md) says how each one failed before the fix.
 * What a creator's Univer holds after `load` (R4A-A3, A5, B4, B5, B6, the raw side of B1) is in adapters.r4.raw.test.ts.
 *
 * Requirements of spec 04 checked here: REQ-AD70, ASM-AD25, LIM-AD14 (R4A-A1, A2, B8); REQ-AD65 (R4A-B1); REQ-AD71
 * (R4A-A4); REQ-AD72, REQ-AD19 (R4A-B2); REQ-AD73, REQ-AD59, LIM-AD13 (R4A-B3); LIM-AD15, LIM-AD9 (R4A-B7); the killers of
 * the reviewers' surviving mutants (R4A-A8, R4A-B10).
 */
import type { Book, JsonObject, Op } from '@univer-collab/ot';
import type { ResyncInfo, UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, digestBook, emptyBook, extractSheet, limitCheck, precheck, validateOp } from '@univer-collab/ot';
import { Direction } from '@univerjs/core';
import { FormulaDataModel } from '@univerjs/engine-formula';
import {
    ClearSelectionFormatCommand, CopySheetCommand, InsertColByRangeCommand, InsertRowByRangeCommand, InsertSheetCommand, MoveRowsCommand,
    RemoveRowByRangeCommand, SetRangeValuesCommand, SetRowHeightCommand, SetStyleCommand, SetWorksheetNameCommand,
} from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless, headlessFromData, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { AdapterError, readBook, Session, UniverEditor } from '../src/index';

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
const pause = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));
/** Wait until the formula engines of this test's Univers are idle (`engineSettled`), not for a number of milliseconds (R6A-B6, QA4). */
const calm = async (): Promise<void> => {
    expect(await engineSettled(open), 'the formula engines came to rest').toBe(true);
};
/** The end of the current task: every microtask (the session's pump, the editor's default `later`) has run. */
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });

/** Workbook data: sheets 10 x 6 by default, named after their id in capitals. */
function data(sheets: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}) {
    const order = Object.keys(sheets);
    const out: Record<string, unknown> = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order, styles: {}, sheets: {}, ...extra };
    for (const id of order) (out.sheets as Record<string, unknown>)[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: {}, ...sheets[id] };
    return out;
}

function start(d: Record<string, unknown>, opts: { formula?: boolean } = {}): Headless {
    const h = headlessFromData(d as never, opts);
    open.push(h);
    return h;
}

function fresh(b: Book, opts: { formula?: boolean } = {}): Headless {
    const h = headless(b, opts);
    open.push(h);
    return h;
}

function editor(h: Headless, opts: UniverEditorOptions = {}): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never', ...opts });
    editors.push(ed);
    return ed;
}

function tryRun(fn: () => void): string | null {
    try {
        fn();
        return null;
    } catch (e) {
        return `${(e as AdapterError).code ?? ''} ${(e as Error).message}`;
    }
}

/** The first reason the operations are not valid one after the other on `before`, or null. */
function opsInvalid(before: Book, ops: readonly Op[]): string | null {
    const model = cloneBook(before);
    for (const [i, op] of ops.entries()) {
        const why = validateOp(op) ?? precheck(model, op) ?? limitCheck(model, op);
        if (why) return `op ${i} (${op.t}): ${why}`;
        applyOp(model, op);
    }
    return null;
}

function replay(before: Book, ops: readonly Op[]): Book {
    const model = cloneBook(before);
    for (const op of ops) applyOp(model, op);
    return model;
}

/** A queue standing in for the "later task" of the capture (CaptureOptions.later): the test decides when it runs. */
function laterQueue() {
    const queue: (() => void)[] = [];
    return { later: (fn: () => void) => queue.push(fn), run: () => { for (const fn of queue.splice(0)) fn(); }, get size() { return queue.length; } };
}

/** An editor pumped the way `Session` pumps it: every dirty signal asks for one flush on a microtask; a failure stops it. */
function pumped(h: Headless) {
    const ed = editor(h);
    const sent: Op[] = [];
    const errors: AdapterError[] = [];
    let scheduled = false;
    let stopped = false;
    ed.onDirty(() => {
        if (scheduled || stopped) return;
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            if (stopped) return;
            try {
                sent.push(...ed.flush());
            } catch (e) {
                errors.push(e as AdapterError);
                stopped = true;
            }
        });
    });
    return { ed, sent, errors };
}

const setCell = (h: Headless, r: number, c: number, v: string, sheet = 's1') =>
    h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: range(r, r, c, c), value: { v } });

const kinds = (ops: readonly Op[]) => ops.map((o) => (o.t === 'cells.set' ? `cells.set ${Object.keys(o.cells).join()}` : o.t === 'sheet.insert' || o.t === 'exclusive' ? `${o.t} ${(o as { sheet?: string }).sheet ?? ''}`.trim() : o.t));
const tags = (ops: readonly Op[]) => ops.map((o) => (o.t === 'exclusive' ? (o.muts[0]!.params as { tag?: string }).tag ?? o.muts[0]!.id : o.t === 'cells.set' ? 'cells' : o.t));

/** Two or three sessions with Univer editors against a hub, on the in-memory network the test moves (spec 07). */
function world(initial: () => Book = () => book(1, 8, 4), room: { allowExclusive?: boolean } = {}) {
    const storage = new MemoryStorage();
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage, create: initial, room: { clientId: (key) => key, ...room }, now: () => clock.t });
    const net = new Net(hub);
    const placeholder = () => {
        const b = emptyBook();
        b.props.name = 'loading';
        b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
        b.order.push('placeholder');
        return b;
    };
    const join = (name: string, opts: { setup?: (h: Headless) => void; editor?: UniverEditorOptions } = {}) => {
        const h = fresh(placeholder());
        opts.setup?.(h);
        const ed = editor(h, opts.editor);
        let n = 0;
        const session = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
        const resyncs: ResyncInfo[] = [];
        session.on('resync', (i) => resyncs.push(i));
        session.start();
        return { name, h, editor: ed, session, resyncs };
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { net, clock, join, committed };
}

const mentions = (ops: readonly Op[], needle: string) => JSON.stringify(ops).includes(needle);

// ---------------------------------------------------------------------------------------------------------------
// G2: what the formula engine writes carries no style (R4A-A1, A2, B8)
// ---------------------------------------------------------------------------------------------------------------

const ENGINE_FORMATS: Array<[string, Record<string, unknown>]> = [
    ['=DATE(2024,1,1)', { 0: { 1: { f: '=DATE(2024,1,1)' } } }],
    ['=TODAY()', { 0: { 1: { f: '=TODAY()' } } }],
    ['=A1*2 with A1 formatted 0%', { 0: { 0: { v: 0.5, t: 2, s: { n: { pattern: '0%' } } }, 1: { f: '=A1*2' } } }],
];

describe('R4A-A1 / A2 / B8 / REQ-AD70 / ASM-AD25 / LIM-AD14: the engine\'s result writes carry no style', () => {
    for (const [name, cellData] of ENGINE_FORMATS) {
        it(`${name}: after the calculation Univer holds the model's cell (no number format the user did not set)`, async () => {
            const h = start(data({ s1: { cellData } }), { formula: true });
            const ed = editor(h);
            await calm();
            expect(h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(0, 1)?.v, 'the engine has calculated').not.toBe(undefined);
            expect(h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(0, 1)?.s ?? null, 'no style on B1').toBe(null);
            expect(state(readBook(h)), 'Univer differs from the shadow after the engine wrote its result (A2)').toBe(state(ed.model));
            expect(ed.flush()).toEqual([]);
        });

        it(`${name}: a remote column insertion afterwards is applied without a mismatch (A2)`, async () => {
            const h = start(data({ s1: { cellData } }), { formula: true });
            const ed = editor(h);
            await calm();
            expect(ed.flush()).toEqual([]);
            expect(tryRun(() => ed.apply([{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]))).toBe(null);
        });

        it(`${name}: a local column insertion after the calculation sends no style (B8)`, async () => {
            const h = start(data({ s1: { cellData } }), { formula: true });
            const ed = editor(h);
            await calm();
            expect(ed.flush()).toEqual([]);
            h.commands.syncExecuteCommand(InsertColByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.LEFT, range: range(0, 9, 0, 0) });
            await calm();
            const ops = ed.flush();
            // the formula plugin may restate a moved formula with its references updated; no cell gets a style
            const styled = ops.flatMap((o) => (o.t === 'cells.set' ? Object.values(o.cells).flatMap((row) => Object.values(row!).filter((p) => p && 's' in p)) : []));
            expect(styled, JSON.stringify(ops)).toEqual([]);
        });
    }

    for (const [name, id, params] of [
        ['clear the formats of B1', ClearSelectionFormatCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(0, 0, 1, 1)] }],
        ['set the number format of B1 to none', SetStyleCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 1, 1), style: { type: 'n', value: null } }],
    ] as const) {
        it(`=DATE(2024,1,1): ${name}: the other replica shows the same (A1)`, async () => {
            const d = data({ s1: { cellData: { 0: { 1: { f: '=DATE(2024,1,1)' } } } } });
            const a = start(d, { formula: true });
            const b = start(d, { formula: true });
            const ea = editor(a);
            const eb = editor(b);
            await calm();
            expect([...ea.flush(), ...eb.flush()]).toEqual([]);
            await a.commands.executeCommand(id, params);
            expect(tryRun(() => eb.apply(ea.flush()))).toBe(null);
            await calm();
            expect([...ea.flush(), ...eb.flush()]).toEqual([]);
            expect(state(readBook(a))).toBe(state(readBook(b)));
            expect(viewDiff(viewOf(a), viewOf(b))).toEqual([]);
        });
    }

    it('a number format the user set on a formula cell stays, and is replicated as any style', async () => {
        const d = data({ s1: { cellData: { 0: { 1: { f: '=DATE(2024,1,1)', s: { n: { pattern: 'yyyy-mm-dd' } } } } } } });
        const a = start(d, { formula: true });
        const b = start(d, { formula: true });
        const ea = editor(a);
        const eb = editor(b);
        await calm();
        expect([...ea.flush(), ...eb.flush()]).toEqual([]);
        expect(readBook(a).sheets.get('s1')!.cells.get(0)!.get(1)!.s).toEqual({ n: { pattern: 'yyyy-mm-dd' } });
        await a.commands.executeCommand(SetStyleCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 1, 1), style: { type: 'n', value: null } });
        const ops = ea.flush();
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        eb.apply(ops);
        await calm();
        expect([...ea.flush(), ...eb.flush()]).toEqual([]);
        expect(state(readBook(a))).toBe(state(readBook(b)));
        expect(viewDiff(viewOf(a), viewOf(b))).toEqual([]);
    });

    it('LIM-AD14: =TODAY() shows the serial number until someone formats the cell', async () => {
        const h = start(data({ s1: { cellData: { 0: { 1: { f: '=TODAY()' } } } } }), { formula: true });
        editor(h);
        await calm();
        const raw = h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(0, 1);
        expect(typeof raw.v).toBe('number');
        expect(raw.s ?? null).toBe(null);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// G4: sheet names the model does not read as they are (R4A-B1)
// ---------------------------------------------------------------------------------------------------------------

const LONG = 'L'.repeat(255);

function twoSheets(names: [string, string]): Book {
    const b = emptyBook();
    b.props.name = 'B';
    b.sheets.set('s1', extractSheet({ name: names[0], rowCount: 6, columnCount: 4 }));
    b.sheets.set('s2', extractSheet({ name: names[1], rowCount: 6, columnCount: 4 }));
    b.order.push('s1', 's2');
    return b;
}

const shownNames = (h: Headless) => (h.instances.getUnit<any>('wb').getSheets() as { getName(): string }[]).map((s) => s.getName());

describe('R4A-B1 / REQ-AD65: a sheet name Univer accepts and the model reads otherwise is repaired in Univer', () => {
    for (const [label, names, act] of [
        ['a copy of a sheet whose name has 255 characters', ['Sheet1', LONG], (h: Headless) => h.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: 's2' })],
        ['the same, no other sheet called Sheet1', ['Alpha', LONG], (h: Headless) => h.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: 's2' })],
        ['a rename to 256 characters', ['Alpha', 'Beta'], (h: Headless) => h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's2', name: 'x'.repeat(256) })],
        ['a rename to the empty name', ['Alpha', 'Beta'], (h: Headless) => h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's2', name: '' })],
        ['a rename to the empty name, another sheet called Sheet1', ['Sheet1', 'Beta'], (h: Headless) => h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's2', name: '' })],
    ] as const) {
        it(`${label}: no capture failure, author and replica show the same names`, async () => {
            const b = twoSheets(names as unknown as [string, string]);
            const author = fresh(b);
            const replica = fresh(b);
            const ea = editor(author);
            const er = editor(replica);
            await act(author);
            await pause();
            let ops: Op[] = [];
            expect(tryRun(() => { ops = ea.flush(); })).toBe(null);
            expect(opsInvalid(b, ops)).toBe(null);
            er.apply(ops);
            expect(shownNames(author)).toEqual(shownNames(replica));
            expect(viewDiff(viewOf(author), viewOf(replica))).toEqual([]);
            for (const n of shownNames(author)) expect(n.length > 0 && n.length <= 255, n).toBe(true);
            expect(state(readBook(author))).toBe(state(ea.model));
        });
    }

    it('end to end: B renames a sheet to a valid 255-character name, A copies that sheet: no resync, the same tabs', async () => {
        const w = world(() => twoSheets(['Sheet1', 'Beta']));
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        b.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's2', name: LONG });
        await endOfTask();
        await w.net.settle();
        expect(readBook(a.h).sheets.get('s2')!.props.name).toBe(LONG);
        await a.h.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: 's2' });
        await endOfTask();
        await w.net.settle();
        expect(a.resyncs.map((r) => r.reason)).toEqual([]);
        expect(b.resyncs.map((r) => r.reason)).toEqual([]);
        expect(shownNames(a.h)).toHaveLength(3);
        expect(viewDiff(viewOf(a.h), viewOf(b.h))).toEqual([]);
        expect(a.editor.digest()).toBe(b.editor.digest());
    });
});

// ---------------------------------------------------------------------------------------------------------------
// G3: order and gaps (R4A-A4, B2, B3)
// ---------------------------------------------------------------------------------------------------------------

const ROWS = Object.fromEntries(Array.from({ length: 10 }, (_, r) => [r, { 0: { v: `r${r}`, t: 1 } }]));
const moveRows = (from: number, to: number) => {
    const r = { ...range(from, from, 0, 5), rangeType: 1 };
    return { unitId: 'wb', subUnitId: 's1', range: r, fromRange: r, toRange: { ...r, startRow: to, endRow: to } };
};
const mutMove = (from: number, to: number) => ({ unitId: 'wb', subUnitId: 's1', sourceRange: range(from, from, 0, 5), targetRange: range(to, to, 0, 5) });

const GAP_CASES: Array<[string, string, Record<string, unknown>, string, Record<string, unknown>]> = [
    ['async insert-row at 0, then a sync row move', 'sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }, MoveRowsCommand.id, moveRows(1, 6)],
    ['async move-rows 8 -> 2, then a sync row move 1 -> 5', 'sheet.mutation.move-rows', mutMove(8, 2), MoveRowsCommand.id, moveRows(1, 5)],
    ['async remove-rows 0, then a sync row move', 'sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }, MoveRowsCommand.id, moveRows(1, 6)],
    ['async insert-row at 0, then a sync row insertion', 'sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }, InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.UP, range: range(5, 5, 0, 5) }],
    ['async insert-row at 1, then a sync cell edit below it', 'sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) }, SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(5, 5, 0, 0), value: { v: 'mine' } }],
    ['async remove-rows 1, then a sync cell edit below it', 'sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) }, SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(5, 5, 0, 0), value: { v: 'mine' } }],
    ['async insert-row at 1, then a sync row height below it', 'sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) }, SetRowHeightCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(5, 5, 0, 5)], value: 48 }],
    ['async insert-row at 0, then a sync row removal', 'sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }, RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(3, 3, 0, 5) }],
];

describe('R4A-A4 / REQ-AD71: a mark or a structure mutation in the report gap of an async structure mutation of the same sheet', () => {
    for (const [name, asyncId, asyncParams, syncId, syncParams] of GAP_CASES) {
        it(`${name}: author = shadow = replica`, async () => {
            const h = start(data({ s1: { cellData: ROWS } }));
            const before = readBook(h);
            const p = pumped(h);
            const done = h.commands.executeCommand(asyncId, asyncParams);
            expect(h.commands.syncExecuteCommand(syncId, syncParams)).toBe(true);
            expect(await done).toBe(true);
            await pause();
            const after = readBook(h);
            expect(p.errors).toEqual([]);
            expect(opsInvalid(before, p.sent)).toBe(null);
            expect(state(p.ed.model), 'the shadow is what Univer shows').toBe(state(after));
            expect(state(replay(before, p.sent)), 'the operations take the state to what Univer shows').toBe(state(after));
            const rep = fresh(before);
            const re = editor(rep);
            expect(tryRun(() => re.apply(p.sent))).toBe(null);
            expect(state(readBook(rep)), 'the replica shows what the author shows').toBe(state(after));
        });
    }

    it('a mark on another sheet in the gap leaves the structure operation as it is', async () => {
        const h = start(data({ s1: { cellData: ROWS }, s2: {} }));
        const before = readBook(h);
        const p = pumped(h);
        const done = h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) });
        setCell(h, 2, 0, 'other', 's2');
        await done;
        await pause();
        expect(p.errors).toEqual([]);
        expect(kinds(p.sent)).toEqual(['rows.insert', 'cells.set 2']);
        expect(state(replay(before, p.sent))).toBe(state(readBook(h)));
    });
});

function traced() {
    const h = start(data({ s1: {} }));
    const trace: string[] = [];
    h.commands.registerCommand({ id: 'test.mutation.trace', type: 2, handler: (_a: unknown, params: { tag: string }) => { trace.push(params.tag); return true; } });
    return { h, trace };
}
const T = (tag: string, sheet = 's1') => ({ unitId: 'wb', subUnitId: sheet, tag });

describe('R4A-B2 / REQ-AD72 / REQ-AD19: exclusive operations leave capture in the order Univer executed them', () => {
    it('async E1 not awaited, then sync E2: [E1, E2], the replica runs them in that order, the chains agree', async () => {
        const a = traced();
        const ed = editor(a.h);
        const before = cloneBook(ed.model);
        const p1 = a.h.commands.executeCommand('test.mutation.trace', T('E1'));
        a.h.commands.syncExecuteCommand('test.mutation.trace', T('E2'));
        await p1;
        await pause();
        const ops = ed.flush();
        expect(tags(ops)).toEqual(['E1', 'E2']);
        expect(digestBook(replay(before, ops)), 'replaying what was handed over gives the shadow (fingerprint chain)').toBe(ed.digest());
        const r = traced();
        editor(r.h).apply(ops);
        expect(r.trace).toEqual(a.trace);
    });

    it('async E1, a cell edit, sync E2: [E1, cells, E2]', async () => {
        const a = traced();
        const ed = editor(a.h);
        const before = cloneBook(ed.model);
        const p1 = a.h.commands.executeCommand('test.mutation.trace', T('E1'));
        setCell(a.h, 1, 1, 'x');
        a.h.commands.syncExecuteCommand('test.mutation.trace', T('E2'));
        await p1;
        await pause();
        const ops = ed.flush();
        expect(tags(ops)).toEqual(['E1', 'cells', 'E2']);
        expect(digestBook(replay(before, ops))).toBe(ed.digest());
    });

    it('async E1 on s1, sync E2 on the workbook, sync E3 on s1: the order of execution, each chain in its order', async () => {
        const a = traced();
        const ed = editor(a.h);
        const before = cloneBook(ed.model);
        const p1 = a.h.commands.executeCommand('test.mutation.trace', T('E1'));
        a.h.commands.syncExecuteCommand('test.mutation.trace', { unitId: 'wb', tag: 'E2' });
        a.h.commands.syncExecuteCommand('test.mutation.trace', T('E3'));
        await p1;
        await pause();
        const ops = ed.flush();
        expect(tags(ops)).toEqual(['E1', 'E2', 'E3']);
        expect(digestBook(replay(before, ops))).toBe(ed.digest());
        const r = traced();
        editor(r.h).apply(ops);
        expect(r.trace).toEqual(['E1', 'E2', 'E3']);
    });

    it('a real pair: add-worksheet-protection not awaited, then delete-worksheet-protection: the replica holds no rule either', async () => {
        const a = start(data({ s1: {} }));
        const ed = editor(a);
        const rule = { unitId: 'wb', subUnitId: 's1', permissionId: 'pp1', unitType: 2, name: 'x' };
        const p1 = a.commands.executeCommand('sheet.mutation.add-worksheet-protection', { unitId: 'wb', subUnitId: 's1', rule });
        a.commands.syncExecuteCommand('sheet.mutation.delete-worksheet-protection', { unitId: 'wb', subUnitId: 's1' });
        await p1;
        await pause();
        const ops = ed.flush();
        expect(ops.map((o) => (o.t === 'exclusive' ? o.muts[0]!.id : o.t))).toEqual(['sheet.mutation.add-worksheet-protection', 'sheet.mutation.delete-worksheet-protection']);
        const r = start(data({ s1: {} }));
        editor(r).apply(ops);
        expect(viewDiff(viewOf(a), viewOf(r))).toEqual([]);
    });

    it('an exclusive on a sheet the shadow did not hold at its mark goes there, scoped to the workbook: the order is kept, nothing fails', async () => {
        // E1 on s9 runs first (async); in its gap E2 on s1 runs and is reported, then s9 is inserted. Until the fifth
        // round E1 was put after the insertion, which would have put it after E2, so capture failed. Since R5A-B1
        // (REQ-AD72) an exclusive goes to its mark, scoped to its sheet only if the shadow held that very sheet there:
        // s9 did not exist when E1 ran, so E1 goes first, for the whole workbook, as the author ran it
        const h = start(data({ s1: {} }));
        const before = readBook(h);
        const ed = editor(h);
        const x1 = probeExclusive(h, 1, 's9');
        h.commands.syncExecuteCommand('sheet.mutation.delete-range-protection', { unitId: 'wb', subUnitId: 's1', ruleIds: ['nosuch2'] });
        insertSheet(h, 's9');
        await x1;
        await pause();
        let ops: Op[] = [];
        expect(tryRun(() => (ops = ed.flush()))).toBe(null);
        expect(kinds(ops)).toEqual(['exclusive', 'exclusive s1', 'sheet.insert s9']);
        expect(opsInvalid(before, ops)).toBe(null);
    });
});

describe('R4A-B3 / REQ-AD73 / REQ-AD59: before a snapshot is loaded and when the session stops, the editor hands over everything', () => {
    const broken = (h: Headless) => {
        h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
        // a listener before the capture's collab callback throws: the report never comes (ASM-AD1)
        h.commands.onCommandExecuted((info) => {
            if (info.id === 'test.mutation.document') throw new Error('a broken plugin');
        });
    };

    it('flush(true): an exclusive whose report never came fails the capture, with everything captured in `captured`', () => {
        const h = start(data({ s1: {} }));
        broken(h);
        const q = laterQueue();
        const ed = editor(h, { later: q.later });
        setCell(h, 1, 0, 'before');
        expect(tryRun(() => h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' }))).not.toBe(null);
        setCell(h, 2, 0, 'after-the-broken-mutation');
        expect(kinds(ed.flush()), 'only what came before the mark').toEqual(['cells.set 1']);
        let err: AdapterError | undefined;
        try {
            ed.flush(true);
        } catch (e) {
            err = e as AdapterError;
        }
        expect(err?.code).toBe('capture-failed');
        expect(mentions(err?.captured ?? [], 'after-the-broken-mutation'), JSON.stringify(err?.captured)).toBe(true);
    });

    it('flush(true): a structure mutation whose report never came is settled by comparison, nothing fails', async () => {
        const h = start(data({ s1: { cellData: ROWS }, s2: {} }));
        const before = readBook(h);
        const q = laterQueue();
        const ed = editor(h, { later: q.later });
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'sheet.mutation.insert-row') throw new Error('a broken plugin');
        });
        expect(tryRun(() => h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }))).not.toBe(null);
        sub.dispose();
        // on another sheet: the structure mutation stays in flight (REQ-AD71 gives it up only for marks on its own sheet)
        setCell(h, 5, 1, 'after', 's2');
        expect(ed.flush()).toEqual([]);
        const ops = ed.flush(true);
        expect(state(replay(before, ops))).toBe(state(readBook(h)));
        // round 13: one later task for the record in flight, one for the reports awaited (REQ-AD151)
        expect(q.size).toBe(2);
        q.run();
        expect(ed.flush()).toEqual([]);
    });

    it('a ModelEditor takes the argument and ignores it', async () => {
        const { ModelEditor } = await import('../src/index');
        const m = new ModelEditor(book(1, 4, 4));
        expect(m.flush(true)).toEqual([]);
    });

    for (const timer of ['never', 'after-snapshot'] as const) {
        it(`a timer as \`later\`, a remote entry before it fires (${timer}): the edit made after the broken mutation is committed or reported`, async () => {
            const w = world(() => book(1, 8, 4), { allowExclusive: true });
            const q = laterQueue();
            const a = w.join('A', { setup: broken, editor: { later: q.later } });
            const b = w.join('B', { setup: broken });
            await w.net.settle();
            setCell(a.h, 1, 0, 'before');
            tryRun(() => a.h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' }));
            setCell(a.h, 2, 0, 'after-the-broken-mutation');
            await endOfTask();
            setCell(b.h, 5, 1, 'from-B');
            await endOfTask();
            await w.net.settle();
            if (timer === 'after-snapshot') {
                q.run();
                await endOfTask();
                await w.net.settle();
            }
            const committed = await w.committed();
            const reported = a.resyncs.flatMap((r) => [...r.discarded, ...r.uncertain]);
            expect(mentions(committed, 'before') || mentions(reported, 'before')).toBe(true);
            expect(mentions(committed, 'after-the-broken-mutation') || mentions(reported, 'after-the-broken-mutation'), JSON.stringify(a.resyncs)).toBe(true);
            expect(viewDiff(viewOf(a.h), viewOf(b.h))).toEqual([]);
        });
    }

    it('a slow async mutation, `later` a 60 ms timer, a remote entry in the window: the edit after it is committed or reported', async () => {
        const w = world(() => book(1, 8, 4), { allowExclusive: true });
        const slow = (h: Headless) => {
            h.commands.registerCommand({ id: 'test.mutation.slow', type: 2, handler: async () => { await new Promise((r) => setTimeout(r, 15)); return true; } });
        };
        // \`later\` a 60 ms timer; the test waits for that timer to have fired, not for a number of milliseconds (R6A-B6)
        let lapsed: Promise<void> = Promise.resolve();
        const a = w.join('A', { setup: slow, editor: { later: (fn) => { lapsed = new Promise<void>((r) => setTimeout(() => { fn(); r(); }, 60)); } } });
        const b = w.join('B', { setup: slow });
        await w.net.settle();
        const done = a.h.commands.executeCommand('test.mutation.slow', { unitId: 'wb', subUnitId: 's1' });
        setCell(a.h, 2, 0, 'edit-after-slow-mutation');
        await endOfTask();
        setCell(b.h, 5, 1, 'from-B');
        await endOfTask();
        await w.net.settle();
        await done;
        for (let i = 0; i < 2; i++) {
            await lapsed;
            await endOfTask();
            await w.net.settle();
        }
        const committed = await w.committed();
        const reported = a.resyncs.flatMap((r) => [...r.discarded, ...r.uncertain]);
        expect(mentions(committed, 'edit-after-slow-mutation') || mentions(reported, 'edit-after-slow-mutation'), JSON.stringify(a.resyncs)).toBe(true);
    });

    it('close() while a mutation is in flight: the edit made after it is in what close returns', async () => {
        const w = world(() => book(1, 8, 4), { allowExclusive: true });
        const q = laterQueue();
        const a = w.join('A', { setup: broken, editor: { later: q.later } });
        await w.net.settle();
        tryRun(() => a.h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' }));
        setCell(a.h, 2, 0, 'after-the-broken-mutation');
        const lost = a.session.close();
        expect(mentions([...lost.discarded, ...lost.uncertain], 'after-the-broken-mutation'), JSON.stringify(lost)).toBe(true);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// G5: derived values after structural operations on a replica (R4A-B7): present behaviour, pinned
// ---------------------------------------------------------------------------------------------------------------

// Until round 6 these were pinned as a limitation (LIM-AD15): the replica showed #SPILL! and the old position's value.
// The engine's stale array state is now cleaned (REQ-AD92) and a remote structure operation is followed by a full
// calculation (REQ-AD93), so the replica shows what the author, and a fresh Univer made from the model, show.
describe('R4A-B7 / REQ-AD92 / REQ-AD93 / LIM-AD9: what a replica\'s formula engine shows after a remote structure operation', () => {
    const shown = (h: Headless, r: number, c: number) => h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(r, c)?.v;
    const formulaBook = (cells: Record<string, unknown>) => {
        const b = emptyBook();
        b.props.name = 'F';
        b.sheets.set('s1', extractSheet({ name: 'Alpha', rowCount: 20, columnCount: 10, cellData: cells as JsonObject }));
        b.order.push('s1');
        return b;
    };

    it('=SEQUENCE(3,3) and a column inserted before it: the replica shows the array as the author does; its engine holds the new place only', async () => {
        const b = formulaBook({ 0: { 0: { v: 1, t: 2 } } });
        const author = fresh(b, { formula: true });
        const replica = fresh(b, { formula: true });
        const ea = editor(author);
        const er = editor(replica);
        await calm();
        author.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(4, 4, 4, 4), value: { f: '=SEQUENCE(3,3)' } });
        await calm();
        er.apply(ea.flush());
        await calm();
        expect([shown(author, 4, 4), shown(replica, 4, 4)]).toEqual([1, 1]);
        await author.commands.executeCommand(InsertColByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.LEFT, range: range(0, 19, 0, 0) });
        await calm();
        er.apply(ea.flush());
        await calm();
        const f = fresh(readBook(author), { formula: true });
        await calm();
        expect([shown(author, 4, 5), shown(replica, 4, 5), shown(f, 4, 5)]).toEqual([1, 1, 1]);
        expect(state(readBook(author))).toBe(state(readBook(replica)));
        const ranges = (replica.univer.__getInjector().get(FormulaDataModel).getArrayFormulaRange()?.wb?.s1 ?? {}) as Record<string, Record<string, unknown> | undefined>;
        expect(Object.keys(ranges).flatMap((r) => Object.keys(ranges[r] ?? {}).map((c) => `${r},${c}`)).sort()).toEqual(['4,5']);
    });

    it('=ROW() and a row inserted above it: the replica shows the new position\'s value as the author does', async () => {
        const b = formulaBook({ 4: { 0: { f: '=ROW()' } } });
        const author = fresh(b, { formula: true });
        const replica = fresh(b, { formula: true });
        const ea = editor(author);
        const er = editor(replica);
        await calm();
        expect([shown(author, 4, 0), shown(replica, 4, 0)]).toEqual([5, 5]);
        await author.commands.executeCommand(InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.UP, range: range(0, 0, 0, 9) });
        await calm();
        er.apply(ea.flush());
        await calm();
        expect([shown(author, 5, 0), shown(replica, 5, 0)]).toEqual([6, 6]);
        expect(state(readBook(author))).toBe(state(readBook(replica)));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// G6: killers of the reviewers' surviving mutants (R4A-A8: N1, N2, N3, N4, N11, N13; R4A-B10: M1, M2, M12, M13, M14, M23, M36)
// ---------------------------------------------------------------------------------------------------------------

const probeExclusive = (h: Headless, n: number, sheet = 's1') =>
    h.commands.executeCommand('sheet.mutation.delete-range-protection', { unitId: 'wb', subUnitId: sheet, ruleIds: [`nosuch${n}`] });
const insertSheet = (h: Headless, id: string) =>
    h.commands.syncExecuteCommand(InsertSheetCommand.id, { unitId: 'wb', index: 1, sheet: { id, name: id.toUpperCase(), rowCount: 4, columnCount: 4 } });

describe('R4A-A8: killers of reviewer A\'s surviving mutants', () => {
    it('N2: two exclusives in flight with an edit between them come out in execution order', async () => {
        const h = start(data({ s1: {} }));
        const ed = editor(h);
        setCell(h, 1, 0, 'a');
        const x1 = probeExclusive(h, 1);
        setCell(h, 2, 0, 'b');
        const x2 = probeExclusive(h, 2);
        setCell(h, 3, 0, 'c');
        await Promise.all([x1, x2]);
        await pause();
        expect(kinds(ed.flush())).toEqual(['cells.set 1', 'exclusive s1', 'cells.set 2', 'exclusive s1', 'cells.set 3']);
    });

    it('N13: a flush in the gap hands over only what came before the first exclusive in flight', async () => {
        const h = start(data({ s1: {} }));
        const ed = editor(h);
        setCell(h, 1, 0, 'a');
        const x1 = probeExclusive(h, 1);
        setCell(h, 2, 0, 'b');
        const x2 = probeExclusive(h, 2);
        const first = kinds(ed.flush());
        await Promise.all([x1, x2]);
        await pause();
        expect(first).toEqual(['cells.set 1']);
        expect([...first, ...kinds(ed.flush())]).toEqual(['cells.set 1', 'exclusive s1', 'cells.set 2', 'exclusive s1']);
    });

    it('N3: after a partial flush, an exclusive still goes before what was emitted in its gap', async () => {
        const h = start(data({ s1: {} }));
        const ed = editor(h);
        setCell(h, 1, 0, 'a');
        const x1 = probeExclusive(h, 1);
        const first = kinds(ed.flush());
        insertSheet(h, 's9');
        await x1;
        await pause();
        expect([...first, ...kinds(ed.flush())]).toEqual(['cells.set 1', 'exclusive s1', 'sheet.insert s9']);
    });

    it('N1: an exclusive on a sheet whose insertion was emitted in its gap goes to its mark, scoped to the workbook, and the operations are valid', async () => {
        // until the fifth round: after the insertion, scoped to s9. The mutation ran before s9 existed, so it goes
        // where it ran, for the whole workbook (REQ-AD72, R5A-B1)
        const h = start(data({ s1: {} }));
        const before = readBook(h);
        const ed = editor(h);
        const x = probeExclusive(h, 1, 's9');
        insertSheet(h, 's9');
        await x;
        await pause();
        const ops = ed.flush();
        expect(kinds(ops)).toEqual(['exclusive', 'sheet.insert s9']);
        expect(opsInvalid(before, ops)).toBe(null);
    });

    it('N4: a mutation registered after the later task was asked for, and cut off, is judged by a second later task', async () => {
        // the later edit is on another sheet: one on s1 would give the cut-off record up by itself (REQ-AD71)
        const h = start(data({ s1: {}, s2: {} }));
        const ed = editor(h);
        let cut = false;
        const sub = h.commands.beforeCommandExecuted((info) => {
            if (cut && info.id === 'sheet.mutation.insert-row') throw new Error('a listener after the capture threw');
        });
        const r1 = h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) });
        cut = true;
        tryRun(() => h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(5, 5, 0, 5) }));
        cut = false;
        await r1;
        await pause();
        setCell(h, 8, 0, 'later edit', 's2');
        await pause();
        sub.dispose();
        expect(kinds(ed.flush())).toContain('cells.set 8');
    });

    it('N11: two sheets with one name in other case, the second the shadow knows under it: the first is renamed back, nothing sent', () => {
        const h = start(data({ s2: { name: 'Other' }, s1: { name: 'Data' } }));
        const ed = editor(h);
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's2', name: 'DATA' });
        expect(ed.flush()).toEqual([]);
        const b = readBook(h);
        expect(b.order.map((id) => b.sheets.get(id)!.props.name)).toEqual(['Other', 'Data']);
    });
});

describe('R4A-B10: killers of reviewer B\'s surviving mutants', () => {
    it('K1 (M1): two exclusives in one report gap: replaying what was flushed gives the shadow\'s digest', async () => {
        const a = traced();
        const ed = editor(a.h);
        const before = cloneBook(ed.model);
        const p1 = a.h.commands.executeCommand('test.mutation.trace', T('E1'));
        a.h.commands.syncExecuteCommand('test.mutation.trace', T('E2'));
        await p1;
        await pause();
        const ops = ed.flush();
        expect(tags(ops)).toEqual(['E1', 'E2']);
        expect(digestBook(replay(before, ops))).toBe(ed.digest());
    });

    it('K2 (M2): two reports outstanding with an edit between: a flush in the gap hands over nothing, the order is E1, edit, E2', async () => {
        const a = traced();
        const ed = editor(a.h);
        const p1 = a.h.commands.executeCommand('test.mutation.trace', T('E1'));
        a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 1: { 1: { v: 'x', t: 1 } } } });
        const p2 = a.h.commands.executeCommand('test.mutation.trace', T('E2'));
        expect(ed.flush()).toEqual([]);
        await Promise.all([p1, p2]);
        await pause();
        expect(tags(ed.flush())).toEqual(['E1', 'cells', 'E2']);
    });

    it('K3 (M14): a row count changed without a mutation on a sheet touched by an edit: the rows are emitted', () => {
        const h = start(data({ s1: {} }));
        const ed = editor(h);
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 1: { 1: { v: 'x', t: 1 } } } });
        (h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getConfig() as { rowCount: number }).rowCount = 12;
        const ops = ed.flush();
        expect(ops.some((o) => o.t === 'rows.insert' && o.at === 10 && o.n === 2), JSON.stringify(ops)).toBe(true);
    });

    it('K4 (M23): an exclusive addressed to a sheet the model has is scoped to it', async () => {
        const a = traced();
        const ed = editor(a.h);
        await a.h.commands.executeCommand('test.mutation.trace', T('E1'));
        await pause();
        const ops = ed.flush();
        expect(ops).toHaveLength(1);
        expect(ops[0]!.t === 'exclusive' && ops[0]!.sheet).toBe('s1');
    });

    it('K5 (M36): load starts from what Univer holds, also when the capture never saw it', () => {
        const h = start(data({ s1: {} }));
        const ed = editor(h, { later: () => {} });
        const target = cloneBook(ed.model);
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 1: { 1: { v: 'unflushed', t: 1 } } } });
        ed.load(target);
        expect(h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(1, 1) ?? null).toBe(null);
        expect(ed.flush()).toEqual([]);
    });

    it('K5 (M36), a count: rows the capture never saw are taken out in place, the sheet is not replaced (LIM-AD16)', () => {
        // the raw repair after the diff writes cells in place but no count: a count it does not undo costs the sheet
        const h = start(data({ s1: {}, s2: {} }));
        const ed = editor(h);
        const target = cloneBook(ed.model);
        const ws = h.instances.getUnit<any>('wb').getSheetBySheetId('s1');
        (ws.getConfig() as { rowCount: number }).rowCount = 12;
        ed.load(target);
        const now = h.instances.getUnit<any>('wb').getSheetBySheetId('s1');
        expect(now, 'the sheet was replaced').toBe(ws);
        expect(now.getRowCount()).toBe(10);
        expect(ed.flush()).toEqual([]);
    });

    const counted = (h: Headless) => {
        const rows: number[] = [];
        h.commands.registerCommand({ id: 'test.mutation.rows', type: 2, handler: () => { rows.push(h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getRowCount()); return true; } });
        return rows;
    };

    it('K6 (M13): an exclusive that starts while a structure mutation is unreported is replayed after that structure change', async () => {
        const a = start(data({ s1: {} }));
        const ra = counted(a);
        const ed = editor(a);
        const p1 = a.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(3, 3, 0, 5) });
        a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 5: { 1: { v: 'x', t: 1 } } } });
        a.commands.syncExecuteCommand('test.mutation.rows', { unitId: 'wb', subUnitId: 's1' });
        await p1;
        await pause();
        const ops = ed.flush();
        const b = start(data({ s1: {} }));
        const rb = counted(b);
        editor(b).apply(ops);
        expect(ra).toEqual([11]);
        expect(rb).toEqual(ra);
        expect(state(readBook(b))).toBe(state(readBook(a)));
    });

    it('K7 (M13): the same with a move of rows (the counts stay): the exclusive is replayed after the move', async () => {
        const mk = () => data({ s1: { cellData: { 3: { 0: { v: 'R3', t: 1 } } } } });
        const seen = (h: Headless) => {
            const v: unknown[] = [];
            h.commands.registerCommand({ id: 'test.mutation.cell', type: 2, handler: () => { v.push(h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(3, 0)?.v ?? null); return true; } });
            return v;
        };
        const a = start(mk());
        const ra = seen(a);
        const ed = editor(a);
        const p1 = a.commands.executeCommand('sheet.mutation.move-rows', { unitId: 'wb', subUnitId: 's1', sourceRange: range(3, 3, 0, 5), targetRange: range(8, 8, 0, 5) });
        a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 1: { 1: { v: 'x', t: 1 } } } });
        a.commands.syncExecuteCommand('test.mutation.cell', { unitId: 'wb', subUnitId: 's1' });
        await p1;
        await pause();
        const ops = ed.flush();
        const b = start(mk());
        const rb = seen(b);
        editor(b).apply(ops);
        expect(ra).toEqual([null]);
        expect(rb).toEqual(ra);
        expect(state(readBook(b))).toBe(state(readBook(a)));
    });

    // K6 and K7 put a cell edit into the gap, which since REQ-AD71 gives the structure record up by itself; here the
    // exclusive comes straight after the structure mutation, so only giving the record up at the exclusive replays it
    for (const [what, params, probe, expected] of [
        ['an insertion of rows', { id: 'sheet.mutation.insert-row', range: range(3, 3, 0, 5) }, 'rows', [11]],
        ['a move of rows', { id: 'sheet.mutation.move-rows', sourceRange: range(3, 3, 0, 5), targetRange: range(8, 8, 0, 5) }, 'cell', [null]],
    ] as const) {
        it(`K8 (M13): an exclusive straight after ${what} whose report has not come is replayed after it`, async () => {
            const mk = () => data({ s1: { cellData: { 3: { 0: { v: 'R3', t: 1 } } } } });
            const seen = (h: Headless) => {
                const v: unknown[] = [];
                h.commands.registerCommand({ id: 'test.mutation.probe', type: 2, handler: () => {
                    const ws = h.instances.getUnit<any>('wb').getSheetBySheetId('s1');
                    v.push(probe === 'rows' ? ws.getRowCount() : ws.getCellRaw(3, 0)?.v ?? null);
                    return true;
                } });
                return v;
            };
            const a = start(mk());
            const ra = seen(a);
            const ed = editor(a);
            const { id, ...rest } = params;
            const p1 = a.commands.executeCommand(id, { unitId: 'wb', subUnitId: 's1', ...rest });
            a.commands.syncExecuteCommand('test.mutation.probe', { unitId: 'wb', subUnitId: 's1' });
            await p1;
            await pause();
            const ops = ed.flush();
            const b = start(mk());
            const rb = seen(b);
            editor(b).apply(ops);
            expect(ra).toEqual(expected);
            expect(rb).toEqual(ra);
            expect(state(readBook(b))).toBe(state(readBook(a)));
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Reviewer B's doubt "set-worksheet-order with a wrong fromOrder" (probe x10): a sheet Univer holds and its order
// does not list (ASM-AD27, REQ-AD65, REQ-AD69)
// ---------------------------------------------------------------------------------------------------------------

describe('ASM-AD27 / REQ-AD65 / REQ-AD69: a sheet Univer holds and its order does not list', () => {
    const three = () => data({ s1: { cellData: { 0: { 0: { v: 's1', t: 1 } } } }, s2: { cellData: { 0: { 0: { v: 's2', t: 1 } } } }, s3: {} });
    // splice(1, 1) takes s2 out, s1 goes in at 2 and is listed twice, Univer keeps the first: [s1, s3], s2 held
    const wrongOrder = (h: Headless) => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-order', { unitId: 'wb', subUnitId: 's1', fromOrder: 1, toOrder: 2 });

    it('capture lists it again at the end, as the model reads it: author = shadow = replica, and an edit on it is sent', () => {
        const a = start(three());
        const ea = editor(a);
        const r = fresh(readBook(a));
        const er = editor(r);
        wrongOrder(a);
        er.apply(ea.flush());
        expect([...a.instances.getUnit<any>('wb').getSheetOrders()]).toEqual(['s1', 's3', 's2']);
        expect(state(readBook(a)), 'the shadow is what Univer holds').toBe(state(ea.model));
        expect(state(readBook(r))).toBe(state(readBook(a)));
        a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's2', cellValue: { 1: { 1: { v: 'on s2', t: 1 } } } });
        const ops = ea.flush();
        expect(JSON.stringify(ops)).toContain('on s2');
        er.apply(ops);
        expect(state(readBook(r))).toBe(state(readBook(a)));
        expect(viewDiff(viewOf(a), viewOf(r))).toEqual([]);
    });

    it('load lists it before anything else: the order is not cut, Univer holds the state loaded', () => {
        // made before the editor is attached: capture lists such a sheet itself at the report of the mutation
        const a = start(three());
        const target = readBook(a);
        wrongOrder(a);
        const ed = editor(a);
        let err: unknown;
        try {
            ed.load(target);
        } catch (e) {
            err = e;
        }
        expect(err === undefined ? null : (err as Error).message).toBe(null);
        expect([...a.instances.getUnit<any>('wb').getSheetOrders()]).toEqual(['s1', 's2', 's3']);
        expect(state(readBook(a))).toBe(state(target));
        expect(viewDiff(viewOf(a), viewOf(fresh(target)))).toEqual([]);
        expect(ed.flush()).toEqual([]);
    });
});
