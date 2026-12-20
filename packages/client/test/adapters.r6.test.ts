/**
 * Regressions for the sixth-round review of the Univer adapters (docs/reviews/2026-12-07-impl-r6-adapters-a.md and -b.md):
 * what capture refuses, records and writes back. The values the formula engine shows are in `adapters.r6.engine.test.ts`.
 * The triage record (docs/reviews/2026-12-08-r6-triage-adapters.md) says how each test failed before the fix.
 *
 * Spec 04: REQ-AD79 and REQ-AD86 (every rule of the model's limits and sheet ids refused before Univer executes the
 * mutation: R6A-A7, A9, B3, B4), REQ-AD87 (structure records carry the sheet instance: R6A-B1), REQ-AD88 (a sheet id
 * inserted again while its removal is unreported: R6A-B2), REQ-AD89 (a value written into a shared-formula member: R6A-A3,
 * ASM-AD36), REQ-AD94 (a member written with a style only: R6A-B7), REQ-AD72, REQ-AD71 and REQ-AD39 (killers of the
 * reviewer's surviving mutants and the coordinator's A91: R6A-B5), REQ-AD95 and ASM-AD40 (a column insertion compares the
 * new columns, not the whole sheet: QB2, LIM-AD23). Spec 10: LIM-13, LIM-56, LIM-68.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Refusal, ResyncInfo, UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, emptyBook, extractSheet, limitCheck, MAX_COLS, MAX_ROWS, precheck, validateOp } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { RemoveColByRangeCommand, RemoveRowByRangeCommand, SetRangeValuesCommand, SetWorksheetColumnCountCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless, type Headless } from '../../testkit/src/headless';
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
const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);

function univer(b: Book, opts: { formula?: boolean } = {}): Headless {
    const h = headless(b, opts);
    open.push(h);
    return h;
}
function editor(h: Headless, opts: UniverEditorOptions = {}): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never', ...opts });
    editors.push(ed);
    return ed;
}
const wbOf = (h: Headless) => h.instances.getUnit<any>('wb');
const counts = (h: Headless, sheet = 's1') => {
    const ws = wbOf(h).getSheetBySheetId(sheet);
    return [ws.getRowCount(), ws.getColumnCount()];
};
const setCell = (h: Headless, sheet: string, r: number, c: number, v: unknown) =>
    h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: at(r, c), value: { v } });

function attempt(fn: () => void): string | null {
    try {
        fn();
        return null;
    } catch (e) {
        return `${(e as AdapterError).code ?? ''} ${(e as Error).message}`;
    }
}
/** The first operation the model would turn down, applied in order from `before`; null when all pass. */
function rejected(before: Book, ops: readonly Op[]): string | null {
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
/** A sheet in the form Univer's insert-sheet mutation takes. */
const rawSheet = (id: string, rows: number, cols: number, label = id) =>
    mergeWorksheetSnapshotWithDefault({ id, name: `${label}`.slice(0, 30).toUpperCase(), rowCount: rows, columnCount: cols, cellData: Object.fromEntries(Array.from({ length: Math.min(rows, 12) }, (_, r) => [r, { 0: { v: `${label}${r}`, t: 1 } }])) } as never);
/** Everything the reports due have brought, and the default `later` of capture (REQ-AD67). */
const reported = async () => {
    for (let i = 0; i < 3; i++) await nextTask();
};

/** Sessions against a hub on the in-memory network the test moves (07). */
function world(initial: () => Book) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: initial, room: { clientId: (key) => key }, now: () => clock.t });
    const net = new Net(hub);
    const placeholder = () => {
        const b = emptyBook();
        b.props.name = 'loading';
        b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
        b.order.push('placeholder');
        return b;
    };
    const join = (name: string, opts: UniverEditorOptions = {}) => {
        const h = univer(placeholder());
        const ed = editor(h, opts);
        let n = 0;
        const session = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
        const resyncs: ResyncInfo[] = [];
        session.on('resync', (i) => resyncs.push(i));
        session.start();
        return { h, ed, session, resyncs };
    };
    const settle = async () => {
        for (let k = 0; k < 4; k++) {
            await nextTask();
            await net.settle();
        }
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { join, settle, committed };
}

// ---------------------------------------------------------------------------------------------------------------
// R6A-A7, B3, B4, A9: every rule of the model's limits, refused before Univer executes the mutation (REQ-AD79, REQ-AD86)
// ---------------------------------------------------------------------------------------------------------------

type Edit = [label: string, mutation: string, run: (h: Headless) => unknown, reason: string];
const LOWER: Edit[] = [
    ['RemoveRowByRangeCommand over every row', 'sheet.mutation.remove-rows', (h) => h.commands.executeCommand(RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 0, 5) }), 'a sheet must keep at least one row'],
    ['RemoveColByRangeCommand over every column', 'sheet.mutation.remove-col', (h) => h.commands.executeCommand(RemoveColByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 0, 5) }), 'a sheet must keep at least one column'],
    ['SetWorksheetRowCountCommand 0', 'sheet.mutation.set-worksheet-row-count', (h) => h.commands.executeCommand(SetWorksheetRowCountCommand.id, { unitId: 'wb', subUnitId: 's1', rowCount: 0 }), 'a sheet must keep at least one row'],
    ['SetWorksheetColumnCountCommand 0', 'sheet.mutation.set-worksheet-column-count', (h) => h.commands.executeCommand(SetWorksheetColumnCountCommand.id, { unitId: 'wb', subUnitId: 's1', columnCount: 0 }), 'a sheet must keep at least one column'],
    ['the remove-rows mutation over every row', 'sheet.mutation.remove-rows', (h) => h.commands.syncExecuteCommand('sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 0, 5) }), 'a sheet must keep at least one row'],
    ['the remove-col mutation over every column', 'sheet.mutation.remove-col', (h) => h.commands.syncExecuteCommand('sheet.mutation.remove-col', { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 0, 5) }), 'a sheet must keep at least one column'],
    ['the row count mutation to -3', 'sheet.mutation.set-worksheet-row-count', (h) => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: -3 }), 'a sheet must keep at least one row'],
    ['the column count mutation to 0', 'sheet.mutation.set-worksheet-column-count', (h) => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-column-count', { unitId: 'wb', subUnitId: 's1', columnCount: 0 }), 'a sheet must keep at least one column'],
];
const IDS: Edit[] = [
    ['a sheet id of 129 characters', 'sheet.mutation.insert-sheet', (h) => h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('x'.repeat(129), 4, 4, 'long') }), 'sheet must be a string of length 1-128'],
    ['a sheet id with a backslash', 'sheet.mutation.insert-sheet', (h) => h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('a\\b', 4, 4, 'slash') }), 'sheet must be a string of length 1-128'],
    ['a sheet with more rows than MAX_ROWS', 'sheet.mutation.insert-sheet', (h) => h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('big', MAX_ROWS + 1, 4) }), 'sheet row count out of range'],
];

describe('R6A-A7 / B3 / B4 / REQ-AD79 / REQ-AD86 / LIM-13: what the model would refuse is refused before Univer executes it', () => {
    for (const [label, mutation, run, reason] of [...LOWER, ...IDS]) {
        it(`${label}: refused and reported; a cell edit of the same flush on another sheet is captured; capture does not fail`, async () => {
            const h = univer(book(2, 10, 6));
            const refused: Refusal[] = [];
            const ed = editor(h, { onRefused: (r) => refused.push(r) });
            const before = cloneBook(ed.model);
            setCell(h, 's2', 1, 1, 'kept');
            await run(h);
            await reported();
            let ops: Op[] = [];
            expect(attempt(() => (ops = ed.flush()))).toBe(null);
            expect(ops.map((o) => o.t)).toEqual(['cells.set']);
            expect(JSON.stringify(ops)).toContain('kept');
            expect(rejected(before, ops)).toBe(null);
            expect(counts(h), 'Univer did nothing of it').toEqual([10, 6]);
            expect(wbOf(h).getSheetOrders()).toEqual(['s1', 's2']);
            expect(state(readBook(h))).toBe(state(ed.model));
            expect(refused.map((r) => [r.mutation, r.reason])).toEqual([[mutation, reason]]);
        });
    }

    it('alone (no other edit in the flush): refused, nothing to send, no failure', async () => {
        const h = univer(book(1, 10, 6));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        await h.commands.executeCommand(RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 0, 5) });
        await reported();
        expect(attempt(() => expect(ed.flush()).toEqual([]))).toBe(null);
        expect(counts(h)).toEqual([10, 6]);
        expect(refused.length).toBe(1);
    });

    it('the removal mutation of the last sheet (its command does not run on the last sheet; the mutation does): refused, reported, the sheet kept', async () => {
        const h = univer(book(1, 10, 6));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        setCell(h, 's1', 1, 1, 'kept');
        expect(h.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's1' })).toBe(false);
        await reported();
        let ops: Op[] = [];
        expect(attempt(() => (ops = ed.flush()))).toBe(null);
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        expect(wbOf(h).getSheetOrders()).toEqual(['s1']);
        expect(state(readBook(h))).toBe(state(ed.model));
        expect(refused.map((r) => [r.mutation, r.reason])).toEqual([['sheet.mutation.remove-sheet', 'cannot remove the last sheet']]);
    });

    it('the boundaries (A9): one row and one column kept, an insertion that fills MAX_ROWS or MAX_COLS exactly, counts set to exactly the limits, a 128-character id, a sheet of MAX_COLS columns: all carried out', async () => {
        const h = univer(book(1, 10, 6));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        const before = cloneBook(ed.model);
        await h.commands.executeCommand(RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(1, 9, 0, 5) });
        await h.commands.executeCommand(RemoveColByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 1, 5) });
        expect(counts(h)).toEqual([1, 1]);
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: MAX_ROWS - 2 });
        h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 1, 0, 0) });
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-column-count', { unitId: 'wb', subUnitId: 's1', columnCount: MAX_COLS - 3 });
        h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 2) });
        expect(counts(h)).toEqual([MAX_ROWS, MAX_COLS]);
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: MAX_ROWS });
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-column-count', { unitId: 'wb', subUnitId: 's1', columnCount: MAX_COLS });
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('y'.repeat(128), 4, 4, 'longest') })).toBe(true);
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 2, sheet: rawSheet('wide', 2, MAX_COLS) })).toBe(true);
        await reported();
        let ops: Op[] = [];
        expect(attempt(() => (ops = ed.flush()))).toBe(null);
        expect(refused).toEqual([]);
        expect(rejected(before, ops)).toBe(null);
        expect(state(readBook(h))).toBe(state(ed.model));
        expect(ed.model.sheets.get('s1')!.rowCount).toBe(MAX_ROWS);
        expect(ed.model.sheets.get('s1')!.colCount).toBe(MAX_COLS);
        expect(ed.model.order).toEqual(['s1', 'y'.repeat(128), 'wide']);
    });

    it('a count set past the limit and a sheet past MAX_ROWS rows: refused as before (B21, B23)', async () => {
        const h = univer(book(1, 10, 6));
        const refused: Refusal[] = [];
        editor(h, { onRefused: (r) => refused.push(r) });
        expect(h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-column-count', { unitId: 'wb', subUnitId: 's1', columnCount: MAX_COLS + 1 })).toBe(false);
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('cols', 2, MAX_COLS + 1) })).toBe(false);
        await Promise.resolve();
        expect(refused.map((r) => r.reason)).toEqual(['too many columns', 'sheet column count out of range']);
    });

    it('through a session: the cell edit is committed, nobody resyncs, the refusal is reported once (p10, b13)', async () => {
        const w = world(() => book(2, 10, 6));
        const refused: Refusal[] = [];
        const a = w.join('A', { onRefused: (r) => refused.push(r) });
        const b = w.join('B');
        await w.settle();
        void a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 'mine' } });
        void a.h.commands.executeCommand(RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's2', range: range(0, 9, 0, 5) });
        void a.h.commands.executeCommand(SetWorksheetColumnCountCommand.id, { unitId: 'wb', subUnitId: 's1', columnCount: 0 });
        await w.settle();
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        expect(JSON.stringify(await w.committed())).toContain('mine');
        expect(refused.map((r) => r.reason)).toEqual(['a sheet must keep at least one row', 'a sheet must keep at least one column']);
        expect(counts(a.h, 's2')).toEqual([10, 6]);
        expect(state(readBook(a.h))).toBe(state(readBook(b.h)));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-B1: structure records carry the sheet instance (REQ-AD87, REQ-AD71, REQ-AD72)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B1 / REQ-AD87 / REQ-AD71: a structure record in flight belongs to the sheet instance it ran on', () => {
    const STRUCTURE: Array<[string, string, Record<string, unknown>]> = [
        ['insert-row 2+1', 'sheet.mutation.insert-row', { range: range(2, 2, 0, 3) }],
        ['remove-rows 2+1', 'sheet.mutation.remove-rows', { range: range(2, 2, 0, 3) }],
        ['remove-col 0', 'sheet.mutation.remove-col', { range: range(0, 9, 0, 0) }],
        ['move-rows 1 to 5', 'sheet.mutation.move-rows', { sourceRange: range(1, 1, 0, 3), targetRange: range(5, 5, 0, 3) }],
    ];
    for (const [label, id, params] of STRUCTURE) {
        it(`an async insert-sheet, then an async ${label} on the new sheet: the operations take the model to what Univer shows`, async () => {
            const h = univer(book(1, 4, 4));
            const ed = editor(h);
            const before = cloneBook(ed.model);
            const inserted = h.commands.executeCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('x', 10, 4) });
            const changed = h.commands.executeCommand(id, { unitId: 'wb', subUnitId: 'x', ...params });
            expect([await inserted, await changed]).toEqual([true, true]);
            await reported();
            const ops = ed.flush();
            expect(rejected(before, ops)).toBe(null);
            expect(state(replay(before, ops))).toBe(state(readBook(h)));
            expect(state(ed.model)).toBe(state(readBook(h)));
        });
    }

    for (const rows of [10, 11, 12]) {
        it(`an async row insertion on s1, then s1 removed and inserted again (${rows} rows) in its gap: the old record does not land on the new sheet`, async () => {
            const h = univer(book(2, 10, 4));
            const ed = editor(h);
            const before = cloneBook(ed.model);
            const inserting = h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(5, 6, 0, 3) });
            h.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's1', subUnitName: 'Tab1' });
            h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 0, sheet: rawSheet('s1', rows, 4, 'new') });
            await inserting;
            await reported();
            const ops = ed.flush();
            expect(rejected(before, ops)).toBe(null);
            expect(state(replay(before, ops))).toBe(state(readBook(h)));
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-B2: a sheet removed and inserted again under its id while the removal is unreported (REQ-AD88)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B2 / REQ-AD88: a sheet id inserted again before its removal is reported', () => {
    for (const [removal, insertion] of [['async', 'async'], ['async', 'sync'], ['sync', 'async']] as const) {
        it(`${removal} removal, ${insertion} insertion: the new sheet's content is captured`, async () => {
            const h = univer(book(2, 10, 4));
            for (let r = 0; r < 10; r++) setCell(h, 's1', r, 0, `old${r}`);
            const ed = editor(h);
            const before = cloneBook(ed.model);
            const run = (mode: string, id: string, p: object) => (mode === 'async' ? h.commands.executeCommand(id, p) : h.commands.syncExecuteCommand(id, p));
            const removed = run(removal, 'sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's1', subUnitName: 'Tab1' });
            const inserted = run(insertion, 'sheet.mutation.insert-sheet', { unitId: 'wb', index: 0, sheet: rawSheet('s1', 8, 4, 'new') });
            expect([await removed, await inserted]).toEqual([true, true]);
            await reported();
            const ops = ed.flush();
            expect(ops.length).toBeGreaterThan(0);
            expect(rejected(before, ops)).toBe(null);
            expect(state(replay(before, ops))).toBe(state(readBook(h)));
            expect(readBook(h).sheets.get('s1')!.cells.get(0)!.get(0)!.c).toEqual({ v: 'new0', t: 1 });
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-B5: killers of the reviewer's surviving mutants (B01, B04, B13 = A91, B15, B16, B27, B47), in other words
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B5 / REQ-AD71 / REQ-AD72 / REQ-AD39: records in flight, scopes and options', () => {
    const UNNAMED = 'test.mutation.unnamed';
    const withUnnamed = (h: Headless) => h.commands.registerCommand({ id: UNNAMED, type: 2, handler: () => true });
    const kinds = (ops: readonly Op[]) => ops.map((o) => `${o.t}${'sheet' in o && o.sheet !== undefined ? `@${o.sheet}` : ''}`);

    it('B01: what capture emitted before a structure mutation whose report is outstanding is handed out at once', async () => {
        const h = univer(book(2, 10, 6));
        const ed = editor(h);
        h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) });
        const late = h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's2', range: range(2, 2, 0, 5) });
        expect(kinds(ed.flush()), 'the first insertion, before the second is reported').toEqual(['rows.insert@s1']);
        await late;
        await reported();
        expect(kinds(ed.flush())).toEqual(['rows.insert@s2']);
    });

    it('B04: an unnamed mutation on a sub unit the shadow never held as a sheet goes to the workbook scope', async () => {
        const h = univer(book(1, 4, 4));
        withUnnamed(h);
        const ed = editor(h);
        h.commands.syncExecuteCommand(UNNAMED, { unitId: 'wb', subUnitId: 'no-such-sheet' });
        await reported();
        let ops: Op[] = [];
        expect(attempt(() => (ops = ed.flush()))).toBe(null);
        expect(kinds(ops)).toEqual(['exclusive']);
    });

    it('B13 / A91: an unnamed mutation and a structure mutation in flight on one sheet, then a mark there: the unnamed one is still replicated', async () => {
        const h = univer(book(1, 10, 6));
        withUnnamed(h);
        const ed = editor(h);
        const e1 = h.commands.executeCommand(UNNAMED, { unitId: 'wb', subUnitId: 's1' });
        const s = h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(3, 3, 0, 5) });
        setCell(h, 's1', 0, 0, 'mark');
        await Promise.all([e1, s]);
        await reported();
        const ops = ed.flush();
        expect(kinds(ops).filter((k) => k.startsWith('exclusive'))).toEqual(['exclusive@s1']);
        expect(state(ed.model)).toBe(state(readBook(h)));
    });

    it('B15: an unnamed mutation in flight, a structure mutation in flight, then another unnamed one: both are replicated', async () => {
        const h = univer(book(2, 10, 6));
        withUnnamed(h);
        const ed = editor(h);
        const e1 = h.commands.executeCommand(UNNAMED, { unitId: 'wb', subUnitId: 's1' });
        const s = h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's2', range: range(3, 3, 0, 5) });
        h.commands.syncExecuteCommand(UNNAMED, { unitId: 'wb', subUnitId: 's2' });
        await Promise.all([e1, s]);
        await reported();
        const ops = ed.flush();
        expect(kinds(ops).filter((k) => k.startsWith('exclusive')).sort()).toEqual(['exclusive@s1', 'exclusive@s2']);
    });

    it('B16: a structure mutation reported on a sheet the shadow does not hold yet (its insertion unreported) is not applied twice', async () => {
        const h = univer(book(1, 4, 4));
        const ed = editor(h);
        const before = cloneBook(ed.model);
        const inserted = h.commands.executeCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: rawSheet('x', 8, 4) });
        h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 'x', range: range(2, 2, 0, 3) });
        await inserted;
        await reported();
        const ops = ed.flush();
        expect(rejected(before, ops)).toBe(null);
        expect(state(replay(before, ops))).toBe(state(readBook(h)));
    });

    it('B27: an unnamed mutation from a changeset, a collaboration write or a local-only one is not replicated', async () => {
        const h = univer(book(1, 4, 4));
        withUnnamed(h);
        const ed = editor(h);
        for (const options of [{ fromChangeset: true }, { fromCollab: true }, { onlyLocal: true }]) h.commands.syncExecuteCommand(UNNAMED, { unitId: 'wb', subUnitId: 's1' }, options);
        await reported();
        expect(ed.flush()).toEqual([]);
    });

    it('B47 / REQ-AD39: what apply writes reaches the listeners as a collaboration write', () => {
        const h = univer(book(1, 4, 4));
        const marks: boolean[] = [];
        h.commands.onCommandExecuted((info, options) => {
            if (info.id === 'sheet.mutation.set-range-values') marks.push(options?.fromCollab === true);
        });
        const ed = editor(h);
        ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 'remote', t: 1 } } } } }]);
        expect(marks.length).toBeGreaterThan(0);
        expect(marks.every(Boolean)).toBe(true);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-B7: a remote write of an anchor and, in the same operation, a style on the member the plugin promotes (REQ-AD94)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B7 / REQ-AD94 / REQ-AD81 / ASM-AD30: a member written with a style only is brought back to the model too', () => {
    // A2 = B1+1 is the anchor of G1, A3 and A4 its members; B7 is referred to only by the promoted formula
    const group = () => {
        const b = emptyBook();
        b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 8, columnCount: 6, cellData: { 0: { 1: { v: 1, t: 2 } }, 1: { 0: { f: '=B1+1', si: 'G1' }, 1: { v: 2, t: 2 } }, 2: { 0: { si: 'G1' }, 1: { v: 3, t: 2 } }, 3: { 0: { si: 'G1' }, 1: { v: 4, t: 2 } } } }));
        b.order.push('s1');
        return b;
    };
    const CASES: Array<[string, unknown, number]> = [
        ['a value in the anchor, a style on the first member', { v: 9, t: 2 }, 2],
        ['another formula in the anchor, a style on the first member', { f: '=B1+5' }, 2],
        ['the anchor cleared, a style on the first member', null, 2],
        ['a value in the anchor, a style on the last member', { v: 9, t: 2 }, 3],
    ];
    for (const [label, content, member] of CASES) {
        it(`${label}: applied without a mismatch, every replica holds the model, the engines agree with a fresh Univer`, async () => {
            const h = univer(group(), { formula: true });
            const ed = editor(h);
            expect(await engineSettled([h])).toBe(true);
            const op = { t: 'cells.set', sheet: 's1', cells: { 1: { 0: { c: content } }, [member]: { 0: { s: { bl: 1 } } } } } as unknown as Op;
            const model = replay(ed.model, [op]);
            expect(attempt(() => ed.apply([op]))).toBe(null);
            expect(state(readBook(h))).toBe(state(model));
            expect(await engineSettled([h])).toBe(true);
            expect(ed.flush()).toEqual([]);
            const f = univer(cloneBook(ed.model), { formula: true });
            expect(await engineSettled([h, f])).toBe(true);
            const shown = (x: Headless) => [1, 2, 3].map((r) => canon((wbOf(x).getSheetBySheetId('s1').getCell(r, 0)?.v ?? null) as never));
            expect(shown(h)).toEqual(shown(f));
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-A3: a value written into a shared-formula member (REQ-AD89, ASM-AD36, LIM-56)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-A3 / REQ-AD89 / ASM-AD36 / LIM-56: a value written into a member of a shared formula is sent', () => {
    const docOf = (cells: Record<number, Record<number, unknown>>) => {
        const b = emptyBook();
        b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 12, columnCount: 6, cellData: cells as never }));
        b.order.push('s1');
        return b;
    };
    const CASES: Array<[string, Record<number, Record<number, unknown>>, [number, number]]> = [
        ['an orphan member (no anchor: what LIM-AD20 leaves)', { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { si: 'q1' } } }, [1, 0]],
        ['a member of a group with an anchor', { 0: { 0: { v: 1, t: 2 } }, 1: { 1: { f: '=A1+1', si: 'q1' } }, 2: { 1: { si: 'q1' } } }, [2, 1]],
    ];
    for (const [label, cells, [r, c]] of CASES) {
        for (const value of [{ v: '12%' }, { v: 7 }, { p: null, v: 'x' }]) {
            it(`${label}, ${JSON.stringify(value)} by SetRangeValuesCommand: sent as a value; the other replica and a fresh Univer show what the author shows`, async () => {
                const a = univer(docOf(cells), { formula: true });
                const b = univer(docOf(cells), { formula: true });
                const ea = editor(a);
                const eb = editor(b);
                expect(await engineSettled([a, b])).toBe(true);
                expect(await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(r, c), value })).toBe(true);
                const ops = ea.flush();
                expect(ops.map((o) => o.t)).toEqual(['cells.set']);
                expect(attempt(() => eb.apply(ops))).toBe(null);
                const f = univer(cloneBook(ea.model), { formula: true });
                expect(await engineSettled([a, b, f])).toBe(true);
                const shown = (x: Headless) => canon([wbOf(x).getSheetBySheetId('s1').getCell(r, c)?.v ?? null, wbOf(x).getSheetBySheetId('s1').getCellRaw(r, c)?.si ?? null] as never);
                expect(shown(a)).toBe(shown(f));
                expect(shown(b)).toBe(shown(f));
                expect(state(ea.model)).toBe(state(eb.model));
                expect([...ea.flush(), ...eb.flush()]).toEqual([]);
            });
        }
    }

    it('a formula, or a style only, written into an orphan member: the member stays what the command made it', async () => {
        const a = univer(docOf({ 0: { 0: { v: 1, t: 2 } }, 1: { 0: { si: 'q1' } }, 2: { 0: { si: 'q1' } } }), { formula: true });
        const ea = editor(a);
        await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), value: { s: { bl: 1 } } });
        await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 0), value: { f: '=A1*3' } });
        const ops = ea.flush();
        expect(state(ea.model)).toBe(state(readBook(a)));
        expect(ea.model.sheets.get('s1')!.cells.get(1)!.get(0)!.c).toEqual({ si: 'q1' });
        expect(ops.length).toBe(1);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// QB2: a column insertion compares the new columns, not the whole sheet (REQ-AD95, ASM-AD40; the costs left: LIM-AD23, LIM-68)
// ---------------------------------------------------------------------------------------------------------------

describe('QB2 / REQ-AD95 / ASM-AD40 / LIM-AD23 / LIM-68: a column insertion compares the new columns, not the whole sheet', () => {
    // The cells below are written straight into Univer's cell matrix, outside any mutation, only to see which cells the
    // comparison after a column insertion reads: no honest edit writes a cell that way (ASM-AD40)
    it('whatever Univer holds in the new columns is captured; a cell elsewhere is not read again (the rest of the sheet only moved)', async () => {
        const h = univer(book(1, 10, 6));
        const ed = editor(h);
        setCell(h, 's1', 2, 1, 'left');
        setCell(h, 's1', 2, 3, 'right');
        ed.flush();
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 2, 3) })).toBe(true);
        const matrix = wbOf(h).getSheetBySheetId('s1').getCellMatrix();
        matrix.setValue(4, 2, { v: 'in a new column', t: 1 });
        matrix.setValue(5, 0, { v: 'elsewhere', t: 1 });
        await reported();
        const ops = ed.flush();
        expect(ops.map((o) => o.t)).toEqual(['cols.insert', 'cells.set']);
        expect(JSON.stringify(ops)).toContain('in a new column');
        expect(JSON.stringify(ops)).not.toContain('elsewhere');
        const cells = ed.model.sheets.get('s1')!.cells;
        expect([cells.get(2)?.get(1)?.c, cells.get(2)?.get(5)?.c, cells.get(4)?.get(2)?.c, cells.get(5)?.get(0)]).toEqual([{ v: 'left', t: 1 }, { v: 'right', t: 1 }, { v: 'in a new column', t: 1 }, undefined]);
    });

    // the same in a row that holds as many cells as columns were inserted, or more: such a row compares every new column
    // (REQ-AD108 compares only the places a row holds when it holds fewer). The test above, with two new columns and one
    // cell in the row, goes the other way since round 7 and no longer tells whether this branch compares anything
    // (mutant A214; the round-8 record, §17)
    it('a row holding as many cells as new columns: whatever Univer holds in the new columns is captured', async () => {
        const h = univer(book(1, 10, 6));
        const ed = editor(h);
        setCell(h, 's1', 4, 0, 'first');
        setCell(h, 's1', 4, 4, 'last');
        ed.flush();
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 2, 3) })).toBe(true);
        wbOf(h).getSheetBySheetId('s1').getCellMatrix().setValue(4, 3, { v: 'in a new column', t: 1 });
        await reported();
        const ops = ed.flush();
        expect(ops.map((o) => o.t)).toEqual(['cols.insert', 'cells.set']);
        expect(ed.model.sheets.get('s1')!.cells.get(4)?.get(3)?.c).toEqual({ v: 'in a new column', t: 1 });
    });

    it('the command: the copied styles reach the model by the command\'s own write, and Univer and the model agree', async () => {
        const h = univer(book(1, 10, 6));
        const ed = editor(h);
        h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 1, 1), value: { s: { bl: 1 } } });
        ed.flush();
        expect(await h.commands.executeCommand('sheet.command.insert-col', { unitId: 'wb', subUnitId: 's1', direction: 'right', range: range(0, 9, 2, 2), cellValue: { 3: { 2: { s: { bl: 1 } } } } })).toBe(true);
        await reported();
        const ops = ed.flush();
        expect(ops.map((o) => o.t)).toEqual(['cols.insert', 'cells.set']);
        expect(state(readBook(h))).toBe(state(ed.model));
    });
});
