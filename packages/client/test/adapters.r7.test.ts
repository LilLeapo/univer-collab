/**
 * The seventh adapter round's findings (reviews 2026-12-08 impl-r7-adapters-a / -b, triage 2026-12-09), each made
 * deterministic: every client, the author included, shows what a fresh Univer made from its model shows (04 §2.9,
 * REQ-AD64, REQ-AD76; 10 LIM-1), and what the model refuses is refused before Univer runs it (REQ-AD79, REQ-AD86).
 * The random search over the same failure models is `adapters.r7.property.test.ts` (REQ-AD96).
 *
 * Shown values are compared with `shownState` / `shownDiff` (testkit `shown.ts`), which keep `-0`, `NaN`, `±Infinity`
 * and the value's type apart (R7A-B8), and where the engine tells alike-looking cells apart, with readers
 * (`readersDiff`: `TYPE`, `ISBLANK`, `ATAN2(-1, x)`, …).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ResyncInfo, UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandType, IAuthzIoService, UniverInstanceType } from '@univerjs/core';
import { InsertSheetCommand, RemoveRowByRangeCommand, SetRangeValuesCommand, SetWorkbookNameCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { bookToJson, canon, cloneBook, emptyBook, extractBook, extractSheet, foldName, limitCheck, normalizeBook, tryApplyOps, validateOp } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, type Headless, headless, headlessFromData } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { readersDiff, shownDiff, shownState } from '../../testkit/src/shown';
import { keepBare, stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, Session, UniverEditor } from '../src/index';

// ---------------------------------------------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------------------------------------------

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // teardown of a Univer a test already disposed
        }
    }
});
function track<T extends { dispose(): void }>(x: T): T {
    open.push(x);
    return x;
}

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);

function state(b: Book): string {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
}

function rawBook(extra: Record<string, unknown>, sheets: Record<string, Record<string, unknown>>, order?: string[]): Record<string, unknown> {
    const sh: Record<string, unknown> = {};
    for (const [id, s] of Object.entries(sheets)) sh[id] = { id, name: id.toUpperCase(), rowCount: 20, columnCount: 8, ...s };
    return { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order ?? Object.keys(sheets), styles: {}, sheets: sh, ...extra };
}

const docOf = (sheets: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}): Book => normalizeBook(extractBook(rawBook(extra, sheets) as never));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

interface Side {
    h: Headless;
    ed: UniverEditor;
    refused: Array<{ reason: string }>;
}

function editorOn(h: Headless, opts: UniverEditorOptions = {}): Side {
    const refused: Array<{ reason: string }> = [];
    const ed = track(new UniverEditor(h, { undo: 'never', ...opts, onRefused: (r) => refused.push(r) }));
    return { h, ed, refused };
}

/** The creator of a document as an application makes one: a Univer made from the raw workbook, the document loaded. */
function creator(data: Record<string, unknown>, formula = true): Side & { doc: Book } {
    const h = track(headlessFromData(structuredClone(data) as never, { formula }));
    const side = editorOn(h);
    const doc = normalizeBook(readBook(h));
    side.ed.load(cloneBook(doc));
    return { ...side, doc };
}

/** A joiner: a placeholder workbook loaded with the document. */
function joiner(doc: Book, formula = true): Side {
    const h = track(headless(placeholder(), { formula }));
    const side = editorOn(h);
    side.ed.load(cloneBook(doc));
    return side;
}

function fresh(model: Book, formula = true): Headless {
    return track(headless(cloneBook(model), { formula }));
}

/** Every engine at rest, three times over with a timer turn between (as the reviewers' harness waits). */
async function settled(...hs: Headless[]): Promise<void> {
    for (let k = 0; k < 3; k++) {
        expect(await engineSettled(hs), 'the formula engines come to rest').toBe(true);
        await tick(15);
    }
}

function pass(from: Side, to: Side): Op[] {
    const ops = from.ed.flush();
    if (ops.length) to.ed.apply(ops);
    return ops;
}

/**
 * What `h` shows that a fresh Univer made from `model` does not (both at rest). `kept`: the fresh Univer keeps from its engine
 * what the editor keeps (testkit `keepBare`, 04 REQ-AD144, round 12), for a model with such formulas.
 */
async function againstFresh(h: Headless, model: Book, kept = false): Promise<string[]> {
    const f = fresh(model);
    if (kept) keepBare(f);
    await settled(h, f);
    return shownDiff(shownState(f), shownState(h));
}

const ws = (h: Headless, sheet: string) => h.instances.getUnit<any>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId(sheet);
const names = (h: Headless) => (h.instances.getUnit<any>(h.unitId).getSheets() as Array<{ getName(): string }>).map((s) => s.getName());

// ---------------------------------------------------------------------------------------------------------------
// R7A-A2, A3, B2, B3: the engine's state about sheet names
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A2/A3/B2/B3 / REQ-AD97 / ASM-AD41: after every change of sheet names, every engine resolves them as a fresh Univer does', () => {
    it('a load (a resync) that takes away a sheet only this Univer had: range functions over its name compute as a fresh Univer does (R7A-A2)', async () => {
        const s1 = { 0: { 0: { v: 1, t: 2 }, 1: { f: '=COUNTA(X!A1:D6)' }, 2: { f: "=COUNTA('X'!A1:D6)" }, 3: { f: '=SUM(X!A1:A3)' } }, 1: { 0: { v: 2, t: 2 }, 2: { f: '=X!A1' } } };
        const d = docOf({ s1: { cellData: s1 }, s2: {} });
        const a = joiner(d);
        await settled(a.h);
        await a.h.commands.executeCommand(InsertSheetCommand.id, { unitId: a.h.unitId, index: 0, sheet: { id: 'xx', name: 'X', rowCount: 10, columnCount: 5, cellData: { 0: { 0: { v: 6, t: 2 } }, 1: { 0: { v: 7, t: 2 } } } } });
        await settled(a.h);
        a.ed.flush();
        // the server refused it; the session loads the state it holds
        a.ed.load(cloneBook(d));
        // round 12: the ranges over X name a sheet the workbook no longer holds, so the editor keeps those formulas from the
        // engine (04 REQ-AD144 rule 3, which keeps some the engine computes, LIM-AD43 (2)): their cells show nothing, and so
        // does a fresh Univer that keeps them too. `=X!A1` (no range) is given to the engine: what this test is about
        expect(await againstFresh(a.h, a.ed.model, true)).toEqual([]);
        expect(shownState(a.h).get('s1!1,2'), 'the reference to the sheet taken away, computed').toBe('s:"#NAME?"|1');
    });

    it('a remote apply that removes the sheet named Plan and names another one Plan: the replica computes as a fresh Univer does (R7A-B2)', async () => {
        const d = docOf({
            s1: { name: 'Tab1', cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } } } },
            p1: { name: 'Plan', cellData: { 0: { 0: { v: 7, t: 2 } } } },
            y1: { name: 'Why', cellData: { 0: { 0: { v: 2, t: 2 } } } },
            q1: { name: 'Q1', cellData: { 0: { 0: { f: '=Plan!A1*2' }, 1: { f: '=SUM(Plan!A1:B1)' }, 2: { f: '=COUNTA(Plan!A1:C4)' } } } },
        });
        const a = joiner(d);
        await settled(a.h);
        a.ed.apply([{ t: 'sheet.remove', sheet: 'p1', index: 1 } as Op, { t: 'sheet.set', sheet: 'y1', props: { name: 'Plan' } } as Op]);
        await settled(a.h);
        a.ed.apply([{ t: 'cells.set', sheet: 'y1', cells: { 0: { 0: { c: { v: 9, t: 2 } } } } } as unknown as Op]);
        expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
    });

    it('a rename gives a formula\'s sheet name a sheet, then a write it reads, the engine not at rest between (R7A-B3)', async () => {
        const d = docOf({ y1: { name: 'Why', cellData: { 0: { 0: { v: 2, t: 2 } } } }, q1: { name: 'Q1', cellData: { 0: { 0: { f: '=Gone!A1*2' }, 1: { f: '=SUM(Gone!A1:B1)' } } } } });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: a.h.unitId, subUnitId: 'y1', name: 'Gone' });
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 'y1', range: at(0, 0), value: { v: 9 } });
        pass(a, b);
        expect(await againstFresh(a.h, a.ed.model), 'author').toEqual([]);
        expect(await againstFresh(b.h, b.ed.model), 'replica').toEqual([]);
    });

    it('a cycle over two sheets broken by renaming one away and restored by renaming it back (R7A-A3)', async () => {
        const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 1: { f: "=SUM('S3'!A1:B3)" } } } }, s3: { cellData: { 0: { 0: { v: 5, t: 2 }, 1: { v: 6, t: 2 } }, 2: { 0: { f: "='S1'!B2+1" } } } } });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        for (const name of ['X', 'S3']) {
            await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: a.h.unitId, subUnitId: 's3', name });
            pass(a, b);
        }
        expect(await againstFresh(a.h, a.ed.model), 'author').toEqual([]);
        expect(await againstFresh(b.h, b.ed.model), 'replica').toEqual([]);
        const c = joiner(a.ed.model);
        expect(await againstFresh(c.h, c.ed.model), 'joiner').toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-A10: the repairs of sheet names (reviewer A's mutants M1, M2) and a value written into a member (M6)
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A10 / REQ-AD65 / REQ-AD93: a name repaired by capture is computed with, after the engine computed the bad one', () => {
    const repaired = async (sheets: Record<string, Record<string, unknown>>, sheet: string, name: string) => {
        const d = docOf(sheets);
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        // an application's rename mutation (no command, so not refused: REQ-AD101); the engine computes the bad name first
        a.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: a.h.unitId, subUnitId: sheet, name });
        await settled(a.h);
        pass(a, b);
        return { a, b };
    };

    it('K-M1: a sheet renamed to a name another sheet has; a third sheet\'s formulas name that name', async () => {
        const { a, b } = await repaired({
            s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } } } },
            s2: { cellData: { 0: { 0: { v: 10, t: 2 } }, 1: { 0: { v: 20, t: 2 } } } },
            s3: { cellData: { 0: { 0: { f: "='S1'!A1" }, 1: { f: "=SUM('S1'!A1:A3)" }, 2: { f: "=COUNTA('S1'!A1:A3)" }, 3: { f: "='S2'!A1" } } } },
        }, 's2', 'S1');
        expect(names(a.h)).not.toEqual(['S1', 'S1', 'S3']);
        expect(await againstFresh(a.h, a.ed.model), 'author').toEqual([]);
        expect(await againstFresh(b.h, b.ed.model), 'replica').toEqual([]);
    });

    it('K-M2: a sheet renamed to an empty name becomes Sheet1, which a formula names', async () => {
        const { a, b } = await repaired({ s1: { cellData: { 0: { 0: { f: "='Sheet1'!A1" }, 1: { f: '=COUNTA(Sheet1!A1:A3)' }, 2: { f: "=SUM('Sheet1'!A1:A3)" } } } }, s2: { cellData: { 0: { 0: { v: 10, t: 2 } }, 1: { 0: { v: 20, t: 2 } } } } }, 's2', '');
        expect(names(a.h)).toEqual(['S1', 'Sheet1']);
        expect(await againstFresh(a.h, a.ed.model), 'author').toEqual([]);
        expect(await againstFresh(b.h, b.ed.model), 'replica').toEqual([]);
    });

    for (const how of ['command', 'mutation'] as const) {
        it(`K-M6 / REQ-AD89 (${how}): rich text without a value written into an orphan member replaces the member`, async () => {
            const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { si: 'q1' } } } } });
            const a = joiner(d);
            const b = joiner(d);
            await settled(a.h, b.h);
            const p = { id: 'd1', documentStyle: {}, body: { dataStream: 'rich\r\n', textRuns: [{ st: 0, ed: 3, ts: { bl: 1 } }], paragraphs: [{ startIndex: 4 }] } };
            if (how === 'command') await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(1, 0), value: { p } });
            else a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: a.h.unitId, subUnitId: 's1', cellValue: { 1: { 0: { p } } } });
            const ops = pass(a, b);
            expect(ops.map((o) => o.t)).toEqual(['cells.set']);
            expect(ws(a.h, 's1').getCellRaw(1, 0)?.si, 'the author holds no member').toBeUndefined();
            expect(a.ed.model.sheets.get('s1')!.cells.get(1)?.get(0)?.c?.si, 'nor the model').toBeUndefined();
            expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-A9: a load changes nothing outside its own workbook
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A9 / REQ-AD98 / ASM-AD42: a load leaves another unit\'s permission objects alone', () => {
    // since round 11 the other unit is a document (a Univer holds one workbook, REQ-AD131; a document unit, such as the
    // cell editor's, is no workbook)
    it('a document unit\'s permission object survives a load of the workbook', async () => {
        const d = docOf({ s1: {} });
        const a = joiner(d);
        a.h.univer.createUnit(UniverInstanceType.UNIVER_DOC, { id: 'other', body: { dataStream: 'x\r\n' }, documentStyle: {} } as never);
        const authz = a.h.univer.__getInjector().get(IAuthzIoService) as unknown as { create(x: unknown): Promise<string>; list(x: unknown): Promise<unknown[]>; _permissionMap?: Map<string, unknown> };
        const id = await authz.create({ objectType: 3, selectRangeObject: { unitID: 'other', name: 'other range', scope: undefined } });
        expect(authz._permissionMap?.has(id)).toBe(true);
        a.ed.load(cloneBook(d));
        expect(authz._permissionMap?.has(id), 'kept').toBe(true);
        expect((await authz.list({ unitID: 'other', objectIDs: [id], actions: [] })).length).toBe(1);
    });
    it('in a Univer that holds another workbook the load is refused (REQ-AD131): its permission object and the workbook stay as they were', async () => {
        const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } } } } });
        const a = joiner(d);
        a.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, rawBook({ id: 'other', name: 'Other' }, { t1: {} }) as never);
        const authz = a.h.univer.__getInjector().get(IAuthzIoService) as unknown as { create(x: unknown): Promise<string>; _permissionMap?: Map<string, unknown> };
        const id = await authz.create({ objectType: 3, selectRangeObject: { unitID: 'other', name: 'other range', scope: undefined } });
        const before = state(readBook(a.h));
        let code: unknown;
        try {
            a.ed.load(docOf({ s1: {} }));
        } catch (e) {
            code = (e as { code?: unknown }).code;
        }
        expect(code).toBe('shared-univer');
        expect(authz._permissionMap?.has(id), 'kept').toBe(true);
        expect(state(readBook(a.h)), 'the workbook as it was').toBe(before);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-A1: workbook-level settings the model does not carry
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A1 / REQ-AD99 / ASM-AD43 / 10 LIM-79: a load gives every replica, the creator included, the settings of a fresh workbook', () => {
    const CELLS = { 0: { 0: { f: '=DATE(2024,1,1)' }, 1: { v: 45292, t: 2 } }, 1: { 0: { f: '=YEAR(B1)' } }, 2: { 0: { f: '=TEXT(B1,"yyyy-mm-dd")' } }, 3: { 0: { f: '=A4+1' } } };
    for (const [label, extra] of [
        ['the 1904 date system', { dateSystem: 'date1904' }],
        ['iterative calculation', { calculationSettings: { iterativeCalculation: true, maxIterations: 7, maxChange: 0.001 } }],
    ] as const) {
        it(`an imported workbook with ${label}: the creator shows what a joiner and a fresh Univer show, also after an edit`, async () => {
            const c = creator(rawBook(extra, { s1: { cellData: structuredClone(CELLS) } }));
            const j = joiner(c.doc);
            await settled(c.h, j.h);
            expect(shownDiff(shownState(j.h), shownState(c.h)), 'after the load').toEqual([]);
            await c.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 1), value: { v: 40000 } });
            pass(c, j);
            await settled(c.h, j.h);
            expect(shownDiff(shownState(j.h), shownState(c.h)), 'after an edit').toEqual([]);
            expect(await againstFresh(c.h, c.ed.model), 'against a fresh Univer').toEqual([]);
        });
    }

    it('a local change of the calculation settings is refused before it runs and reported', async () => {
        const c = creator(rawBook({}, { s1: { cellData: structuredClone(CELLS) } }));
        await settled(c.h);
        let ok: unknown;
        try {
            ok = c.h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: 'wb', settings: { iterativeCalculation: true, maxIterations: 7, maxChange: 0.001 } });
        } catch {
            ok = false;
        }
        expect(ok).toBe(false);
        await tick();
        expect(c.refused.length).toBe(1);
        expect(c.h.instances.getUnit<any>('wb').getCalculationSettings()?.iterativeCalculation ?? false).toBe(false);
        expect(c.ed.flush()).toEqual([]);
        expect(await againstFresh(c.h, c.ed.model)).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-A5, A6, A7, B6, B7: what the model refuses is refused before Univer runs it
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A5/A6/A7/B6/B7 / REQ-AD100: every count, range end, size and name the model would refuse is refused before Univer runs it', () => {
    const mut = (h: Headless, id: string, params: object) => h.commands.syncExecuteCommand(id, { unitId: 'wb', ...params });
    const sheetRaw = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), rowCount: 5, columnCount: 4, cellData: {}, ...extra });
    const CASES: Array<[string, (h: Headless) => unknown]> = [
        ['a row count of 2.5', (h) => mut(h, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's2', rowCount: 2.5 })],
        ['a row count of NaN', (h) => mut(h, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's2', rowCount: Number.NaN })],
        ['a row count of Infinity', (h) => mut(h, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's2', rowCount: Number.POSITIVE_INFINITY })],
        ['a column count of "7"', (h) => mut(h, 'sheet.mutation.set-worksheet-column-count', { subUnitId: 's2', columnCount: '7' })],
        ['a sheet inserted with 2.5 rows', (h) => mut(h, 'sheet.mutation.insert-sheet', { index: 2, sheet: sheetRaw('x', { rowCount: 2.5 }) })],
        ['a sheet inserted with NaN columns', (h) => mut(h, 'sheet.mutation.insert-sheet', { index: 2, sheet: sheetRaw('x', { columnCount: Number.NaN }) })],
        ['rows removed up to 4.5', (h) => mut(h, 'sheet.mutation.remove-rows', { subUnitId: 's2', range: range(0, 4.5, 0, 3) })],
        ['rows inserted up to Infinity (Univer itself would never end)', (h) => mut(h, 'sheet.mutation.insert-row', { subUnitId: 's2', range: range(2, Number.POSITIVE_INFINITY, 0, 3) })],
        ['a workbook name that is a number, by command', (h) => h.commands.syncExecuteCommand(SetWorkbookNameCommand.id, { unitId: 'wb', name: 5 })],
        ['a sheet name that is a number, by mutation', (h) => mut(h, 'sheet.mutation.set-worksheet-name', { subUnitId: 's2', name: 5 })],
    ];
    // the code before REQ-AD100 let Univer run the insertion up to Infinity, which never ends: that case is left out
    // when the scratch configuration loads that code (UC_ORIG=1, the record's failing-first run)
    const ORIG = process.env.UC_ORIG === '1';
    for (const [label, run] of CASES) {
        for (const order of ['alone', 'with an edit before', 'with an edit after'] as const) {
            it.skipIf(ORIG && label.includes('never end'))(`${label}, ${order}: refused and reported; the other edit is sent; author and replica hold the model`, async () => {
                const a = creator(rawBook({}, { s1: { rowCount: 5, columnCount: 4 }, s2: { rowCount: 5, columnCount: 4, cellData: { 0: { 0: { v: 's2', t: 1 } } } } }), false);
                const b = joiner(a.doc, false);
                const edit = () => a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(3, 3), value: { v: 'kept' } });
                if (order === 'with an edit before') edit();
                let threw: unknown;
                try {
                    run(a.h);
                } catch (e) {
                    threw = e;
                }
                if (order === 'with an edit after') edit();
                await tick();
                const ops = a.ed.flush();
                b.ed.apply(ops);
                expect(a.refused.length, 'refused once').toBe(1);
                expect(ops.map((o) => o.t), 'nothing of the refused edit is sent').toEqual(order === 'alone' ? [] : ['cells.set']);
                expect(JSON.stringify(ops).includes('"kept"')).toBe(order !== 'alone');
                expect(state(readBook(a.h)), 'the author holds its model').toBe(state(a.ed.model));
                expect(state(readBook(b.h)), 'the replica holds what the author holds').toBe(state(readBook(a.h)));
                expect(shownDiff(shownState(b.h), shownState(a.h))).toEqual([]);
                void threw;
            });
        }
    }

    it('through a session: the refused edit is reported, the other edit is committed, nobody resyncs', async () => {
        const storage = new MemoryStorage();
        const clock = new FakeClock();
        const initial = () => docOf({ s1: { rowCount: 5, columnCount: 4 }, s2: { rowCount: 5, columnCount: 4 } });
        const hub = new Hub({ anonymousWriters: true, storage, create: initial, room: { clientId: (key: string) => key }, now: () => clock.t });
        const net = new Net(hub);
        const join = (name: string) => {
            const h = track(headless(placeholder(), { formula: false }));
            const side = editorOn(h);
            let n = 0;
            const session = new Session({ unit: 'doc', editor: side.ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
            const resyncs: ResyncInfo[] = [];
            session.on('resync', (i) => resyncs.push(i));
            session.start();
            track({ dispose: () => void session.close() });
            return { ...side, resyncs };
        };
        const a = join('A');
        const b = join('B');
        await net.settle();
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 1), value: { v: 'kept' } });
        a.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's2', rowCount: 2.5 });
        await tick();
        await net.settle();
        const committed = ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
        expect(JSON.stringify(committed).includes('"kept"')).toBe(true);
        expect(a.refused.length).toBe(1);
        expect(a.resyncs.length + b.resyncs.length).toBe(0);
        expect(state(readBook(b.h))).toBe(state(readBook(a.h)));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-A4: a refused edit did not happen anywhere
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A4 / REQ-AD101 / ASM-AD44: a command whose later mutation is refused leaves nothing of itself', () => {
    it('removing every row of the active sheet, which has a merge: refused, the merge kept, nothing sent', async () => {
        const merge = [range(0, 1, 1, 2)];
        const a = creator(rawBook({}, { s1: { rowCount: 5, columnCount: 4, mergeData: merge }, s2: { rowCount: 5, columnCount: 4 } }), false);
        const b = joiner(a.doc, false);
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's2', range: at(3, 3), value: { v: 'kept' } });
        a.h.commands.syncExecuteCommand(RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 4, 0, 3) });
        await tick();
        const ops = a.ed.flush();
        b.ed.apply(ops);
        expect(a.refused.length).toBe(1);
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        expect(ws(a.h, 's1').getMergeData().length, 'the merge is still there').toBe(1);
        expect(state(readBook(a.h))).toBe(state(a.ed.model));
        expect(state(readBook(b.h))).toBe(state(readBook(a.h)));
    });

    it('a rename to a name another sheet has, by command: refused before it runs; no formula is rewritten', async () => {
        const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } } } }, s2: { cellData: { 0: { 0: { f: "='S1'!A1+1" }, 1: { f: "=SUM('S2'!A1:A2)" } } } } });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        const ok = await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: a.h.unitId, subUnitId: 's2', name: 'S1' });
        expect(ok).toBe(false);
        const ops = pass(a, b);
        expect(ops).toEqual([]);
        expect(a.refused.length).toBe(1);
        expect(names(a.h)).toEqual(['S1', 'S2']);
        expect(ws(a.h, 's2').getCellRaw(0, 1)?.f).toBe("=SUM('S2'!A1:A2)");
        expect(state(readBook(a.h))).toBe(state(d));
        expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
    });

    it('the same rename by an application\'s mutation (no command): repaired as REQ-AD65 says, not refused', async () => {
        const d = docOf({ s1: {}, s2: {} });
        const a = joiner(d);
        a.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: a.h.unitId, subUnitId: 's2', name: 'S1' });
        a.ed.flush();
        expect(a.refused.length).toBe(0);
        expect(new Set(names(a.h).map(foldName)).size).toBe(2);
        expect(state(readBook(a.h))).toBe(state(a.ed.model));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The OT fix's R7T-B4: one sheet name is what the model's fold says, not what the engine's toLowerCase says
// ---------------------------------------------------------------------------------------------------------------

describe('R7T-B4 / 02 REQ-M49 / INV-M4 / REQ-AD65 / REQ-AD101: capture takes two sheet names for one exactly when the model does, whatever the engine lowercases', () => {
    // an engine of Unicode 16 lowercases U+1C89 to U+1C8A; the model's fold (Unicode 15.0) keeps them apart (10 LIM-84).
    // Emulated as the OT fix's `fold.test.ts` does; Univer itself runs on the emulated engine too
    const TJE = 'Ᲊ';
    const tje = 'ᲊ';
    const ORIG = String.prototype.toLowerCase;
    const unicode16 = function (this: string): string {
        return ORIG.call(this).replace(/Ᲊ/g, tje);
    };
    async function onUnicode16<T>(fn: () => Promise<T>): Promise<T> {
        // eslint-disable-next-line no-extend-native
        String.prototype.toLowerCase = unicode16;
        try {
            return await fn();
        } finally {
            // eslint-disable-next-line no-extend-native
            String.prototype.toLowerCase = ORIG;
        }
    }
    for (const how of ['command', 'mutation'] as const) {
        it(`a rename by ${how} to a name the model holds apart from another sheet's: not refused, not repaired, sent as it is`, async () => {
            await onUnicode16(async () => {
                const d = docOf({ s1: { name: TJE }, s2: { name: 'Two' } });
                const a = joiner(d);
                const b = joiner(d);
                await settled(a.h, b.h);
                if (how === 'command') expect(await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: a.h.unitId, subUnitId: 's2', name: tje })).toBe(true);
                else a.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: a.h.unitId, subUnitId: 's2', name: tje });
                const ops = pass(a, b);
                expect(a.refused, 'refused').toEqual([]);
                expect(ops).toEqual([{ t: 'sheet.set', sheet: 's2', props: { name: tje } }]);
                expect(names(a.h)).toEqual([TJE, tje]);
                expect(names(b.h)).toEqual([TJE, tje]);
            });
        });
    }

    it('names that differ in case only are still one name: refused by command, repaired by mutation', async () => {
        await onUnicode16(async () => {
            const d = docOf({ s1: { name: 'Plan' }, s2: { name: 'Two' } });
            const a = joiner(d);
            expect(await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: a.h.unitId, subUnitId: 's2', name: 'PLAN' })).toBe(false);
            a.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: a.h.unitId, subUnitId: 's2', name: 'PLAN' });
            a.ed.flush();
            expect(new Set(names(a.h).map(foldName)).size).toBe(2);
            expect(state(readBook(a.h))).toBe(state(a.ed.model));
        });
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-B4: structure mutations an application executes while the engine is busy
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-B4 / REQ-AD102 / ASM-AD45: a structure mutation no command follows is computed anew, the engine busy or not', () => {
    const book = () => rawBook({}, { s1: { rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 3, t: 2 }, 1: { v: 4, t: 2 } }, 2: { 1: { f: '=S2!B1*2' } } } }, s2: { rowCount: 10, columnCount: 6, cellData: { 0: { 1: { v: 5, t: 2 } } } } });
    const MUTATIONS: Array<[string, object]> = [
        ['sheet.mutation.insert-row', { range: range(1, 1, 0, 5) }],
        ['sheet.mutation.move-rows', { sourceRange: range(2, 2, 0, 5), targetRange: range(5, 5, 0, 5) }],
        ['sheet.mutation.insert-col', { range: range(0, 9, 2, 2) }],
    ];
    for (const [id, params] of MUTATIONS) {
        it(`${id.replace('sheet.mutation.', '')} under a shared-formula group, executed while the engine computes the group`, async () => {
            const c = creator(book());
            await settled(c.h);
            await c.h.commands.executeCommand('sheet.command.auto-fill', { unitId: 'wb', subUnitId: 's1', sourceRange: range(2, 2, 1, 1), targetRange: range(2, 2, 2, 3), applyType: 'COPY' });
            await tick();
            c.ed.flush();
            const pending = Promise.resolve(c.h.commands.executeCommand(id, { unitId: 'wb', subUnitId: 's1', ...params }));
            const write = Promise.resolve(c.h.commands.executeCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 7: { 0: { v: 'w', t: 1 } } } }));
            await Promise.all([pending, write]);
            await settled(c.h);
            c.ed.flush();
            expect(state(readBook(c.h))).toBe(state(c.ed.model));
            expect(await againstFresh(c.h, c.ed.model)).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-A8, B5: -0 and numbers the model does not hold
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-A8/B5 / REQ-AD103: the author holds the model\'s form of a number it does not hold: 0 for -0, no value for NaN and ±Infinity', () => {
    const readers = { 1: { 0: { f: '=ATAN2(-1,A1)' } }, 2: { 0: { f: '=1/A1' } }, 3: { 0: { f: '=A1*-1' } }, 4: { 0: { f: '=TYPE(A1)' } } };
    for (const [label, v] of [['-0', -0], ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY]] as const) {
        for (const how of ['command', 'mutation'] as const) {
            it(`${label} written by ${how}: the author shows what a replica and a fresh Univer show, readers included`, async () => {
                const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, ...readers } } });
                const a = joiner(d);
                const b = joiner(d);
                await settled(a.h, b.h);
                if (how === 'command') await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v, t: 2 } });
                else a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v, t: 2 } } } });
                pass(a, b);
                await settled(a.h, b.h);
                const held = ws(a.h, 's1').getCellRaw(0, 0)?.v as unknown;
                expect(Object.is(held, -0) || (typeof held === 'number' && !Number.isFinite(held)), `the author holds ${String(held)}`).toBe(false);
                expect(shownDiff(shownState(b.h), shownState(a.h)), 'against the replica').toEqual([]);
                expect(await againstFresh(a.h, a.ed.model), 'against a fresh Univer').toEqual([]);
                for (const x of open.splice(0).reverse()) if (x instanceof UniverEditor) x.dispose();
                expect(await readersDiff([b.h, a.h]), 'readers').toEqual([]);
            });
        }
    }

    // reviewer A's p02, its last case: the load compares a number JSON does not keep apart from the model's form
    for (const [label, v] of [['-0', -0], ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY]] as const) {
        it(`${label} held in the creator's raw workbook (an importer that builds the snapshot as objects): after the load the creator shows what a joiner and a fresh Univer show, readers included`, async () => {
            // as reviewer A's p02 does it: the number put on the cell object of the Univer made from the snapshot (Univer's
            // own reading of a snapshot keeps no -0), before the editor is made and the document loaded
            const h = track(headlessFromData(structuredClone(rawBook({}, { s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, ...readers } } })) as never, { formula: true }));
            (ws(h, 's1').getCellMatrix().getValue(0, 0) as { v: unknown }).v = v;
            const a = editorOn(h);
            const doc = normalizeBook(readBook(h));
            a.ed.load(cloneBook(doc));
            const b = joiner(doc);
            await settled(a.h, b.h);
            const held = ws(a.h, 's1').getCellRaw(0, 0)?.v as unknown;
            expect(Object.is(held, -0) || (typeof held === 'number' && !Number.isFinite(held)), `the creator holds ${String(held)}`).toBe(false);
            expect(shownDiff(shownState(b.h), shownState(a.h)), 'against the joiner').toEqual([]);
            expect(await againstFresh(a.h, a.ed.model), 'against a fresh Univer').toEqual([]);
            for (const x of open.splice(0).reverse()) if (x instanceof UniverEditor) x.dispose();
            expect(await readersDiff([b.h, a.h]), 'readers').toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// The engine's array state, its blanks and its copies
// ---------------------------------------------------------------------------------------------------------------

function arrayBook(blocker?: 'value' | 'formula'): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData: Record<number, Record<number, unknown>> = { 0: { 0: { v: 3, t: 2 }, 1: { v: 4, t: 2 } }, 3: { 0: { s: { bd: { l: { s: 2, cl: { rgb: '#000' } } } } } } };
    if (blocker) (cellData[2] ??= {})[1] = blocker === 'value' ? { v: 'x', t: 1 } : { f: '=SUM(A1:B1)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 5, cellData } as never));
    b.order.push('s1');
    return b;
}

describe('REQ-AD104 / ASM-AD46: the engine\'s array state is dropped where cells moved without the formula plugin, and at a load', () => {
    for (const blocked of [true, false]) {
        it(`an array blocked later${blocked ? '' : ' and unblocked'}, then a remote removal of its rows and a remote column in front: the author shows what a fresh Univer shows`, async () => {
            const doc = arrayBook();
            const a = joiner(doc);
            await settled(a.h);
            await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 0), value: { f: '=SEQUENCE(2,2)' } });
            await settled(a.h);
            await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(3, 1), value: { v: 'b' } });
            if (!blocked) {
                await settled(a.h);
                await a.h.commands.executeCommand('sheet.command.clear-selection-content', { unitId: 'wb', subUnitId: 's1', ranges: [at(3, 1)] });
            }
            a.ed.flush();
            a.ed.apply([{ t: 'rows.remove', sheet: 's1', at: 1, n: 2 } as Op]);
            a.ed.flush();
            await tick();
            a.ed.apply([{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 } as Op]);
            await settled(a.h);
            a.ed.flush();
            expect(state(readBook(a.h))).toBe(state(a.ed.model));
            expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
        });
    }

    // one workbook in the Univer, the array state known or not (LIM-AD29, 10 LIM-80: with other workbooks and none known, a load leaves it)
    it('a load replaces a workbook whose array lay where the loaded one has values: no #SPILL! from the old array', async () => {
        const a = joiner(arrayBook());
        await settled(a.h);
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(4, 0), value: { f: '=SEQUENCE(3,2)' } });
        await settled(a.h);
        const other = cloneBook(arrayBook());
        other.sheets.get('s1')!.cells.set(4, new Map([[0, { c: { f: '=SEQUENCE(1,1)' } }]]) as never);
        other.sheets.get('s1')!.cells.set(5, new Map([[1, { c: { v: 'here', t: 1 } }]]) as never);
        a.ed.load(cloneBook(other));
        expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
    });
});

describe('the coordinator\'s seed 9018 / REQ-AD105 / ASM-AD47: the engine\'s blank does not move with its cell', () => {
    for (const blocker of ['value', 'formula'] as const) {
        for (const when of ['blank', 'arrays'] as const) {
            it(`${blocker} blocker; a remote removal of the array's rows lands ${when === 'blank' ? 'once the engine set its blank' : 'when the engine sets its array state'}`, async () => {
                const doc = arrayBook(blocker);
                const h = track(headless(cloneBook(doc), { formula: true }));
                const a = editorOn(h);
                a.ed.load(cloneBook(doc));
                await settled(h);
                let fired = '';
                const sub = h.commands.onCommandExecuted((info, o) => {
                    if (fired) return;
                    const a4 = ws(h, 's1').getCellMatrix().getValue(3, 0);
                    if (!(a4 && a4.v === '' && (a4.t === undefined || a4.t === null))) return;
                    if (when === 'arrays' && !(info.id === 'formula.mutation.set-array-formula-data' && (o as { fromFormula?: boolean } | undefined)?.fromFormula)) return;
                    fired = info.id;
                    queueMicrotask(() => {
                        a.ed.apply([{ t: 'rows.remove', sheet: 's1', at: 1, n: 2 } as Op]);
                        a.ed.flush();
                    });
                });
                await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 0), value: { f: '=SEQUENCE(2,2)' } });
                a.ed.flush();
                await settled(h);
                sub.dispose();
                a.ed.apply([{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 } as Op]);
                await settled(h);
                a.ed.flush();
                expect(fired, 'the removal landed while the engine computed').not.toBe('');
                expect(state(readBook(h)), 'INV-C1: Univer read through the model is the model').toBe(state(a.ed.model));
                expect(await againstFresh(h, a.ed.model)).toEqual([]);
            });
        }
    }
});

describe('R7A-X1 / REQ-AD109 / REQ-AD91 / ASM-AD50: the members of a shared formula group that a rename makes circular', () => {
    it('show what a fresh Univer computes, on the author, a replica and a joiner (the property\'s seed 71716)', async () => {
        // C1:E1 one group whose primary reads `Tab2!C1`: no sheet is called Tab2 (#NAME?) until S1 itself is renamed so
        const d = docOf({
            s1: { name: 'S1', cellData: { 0: { 0: { v: 'x', t: 1 }, 1: { v: 'y', t: 1 }, 2: { f: '=Tab2!C1*2', si: 'g' }, 3: { si: 'g' }, 4: { si: 'g' } } } },
            s2: { name: 'S2', cellData: { 0: { 0: { v: 1, t: 2 } } } },
        });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        const look = (h: Headless) => [2, 3, 4].map((c) => ws(h, 's1').getCell(0, c)?.v);
        expect(look(a.h)).toEqual(['#NAME?', '#NAME?', '#NAME?']);
        await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's1', name: 'Tab2' });
        await settled(a.h, b.h);
        pass(a, b);
        const c = joiner(a.ed.model);
        const f = fresh(a.ed.model);
        await settled(a.h, b.h, c.h, f);
        expect(look(f), 'the fresh Univer').toEqual([0, 0, 0]);
        expect(shownDiff(shownState(f), shownState(a.h)), 'the author').toEqual([]);
        expect(shownDiff(shownState(f), shownState(b.h)), 'the replica').toEqual([]);
        expect(shownDiff(shownState(f), shownState(c.h)), 'the joiner').toEqual([]);
    });
});

describe('R7A-X2 / REQ-AD110 / ASM-AD49: the array state the formula plugin sets a few awaits after a drop', () => {
    it('a write that blocks an array and a removal of rows in one step, as mutations: the author shows #SPILL! as a fresh Univer does (the property\'s seed 71202 with R7_PACE)', async () => {
        // B5:C6 spilled by B5; B6 written (the plugin sets the array state with `executeCommand`), then row 4 removed
        // (dropArrays, REQ-AD104, synchronously): the array moves to B4, the value to B5, which blocks it
        const d = docOf({ s1: { cellData: { 4: { 1: { f: '=SEQUENCE(2,2)' } } } } });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 5: { 1: { v: 1 } } } });
        a.h.commands.syncExecuteCommand('sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: range(3, 3, 0, 6) });
        await settled(a.h, b.h);
        pass(a, b);
        const f = fresh(a.ed.model);
        await settled(a.h, b.h, f);
        expect(ws(f, 's1').getCell(3, 1)?.v, 'the fresh Univer').toBe('#SPILL!');
        expect(shownDiff(shownState(f), shownState(a.h)), 'the author').toEqual([]);
        expect(shownDiff(shownState(f), shownState(b.h)), 'the replica').toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Limitations pinned
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-B9 / LIM-AD24 (10 LIM-69): a cell with no value in a blocked array\'s range', () => {
    it('a fresh Univer holds a typed empty text there, the clients hold nothing; the readers that tell them apart differ, the others agree', async () => {
        const d = docOf({ s1: { cellData: { 0: { 0: { f: '=SEQUENCE(3,1)' } }, 1: { 0: { s: { bl: 1 } } }, 2: { 0: { v: 'x', t: 1 } }, 5: { 0: { si: 'q1' } } } } });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        const f = fresh(a.ed.model);
        await settled(a.h, b.h, f);
        expect(ws(f, 's1').getCellRaw(1, 0)?.v, 'the fresh Univer').toBe('');
        expect(ws(a.h, 's1').getCellRaw(1, 0)?.v, 'the author').toBeUndefined();
        expect(shownDiff(shownState(b.h), shownState(a.h)), 'the clients agree').toEqual([]);
        for (const x of open.splice(0).reverse()) if (x instanceof UniverEditor) x.dispose();
        const readers = await readersDiff([f, a.h]);
        // pinned: only the readers that tell an empty text from no value, only at that cell
        expect(readers.every((r) => / s1!1,0 /.test(r)), readers.join('\n')).toBe(true);
        expect(readers.map((r) => r.replace(/^h\d+ s1!1,0 ([^:]+):.*$/, '$1')).sort()).toEqual(['1/#', 'ATAN2(-1,#)', 'COUNTA(#)', 'ISTEXT(#)', 'TYPE(#)']);
    });

    it('reviewer B\'s p14: a style written on such a cell by the author; formulas that read it show the same on the author, a replica and a joiner', async () => {
        // SEQUENCE(2,2) in B4 blocked by the value in C5; B5 inside its range; E1:E6 read B5
        const readers = ['=TYPE(B5)', '=ISTEXT(B5)', '=COUNTA(B5)', '=ISBLANK(B5)', '=N(B5)', '=LEN(B5)'];
        const cellData: Record<number, Record<number, unknown>> = { 3: { 1: { f: '=SEQUENCE(2,2)' } }, 4: { 2: { v: 1, t: 2 } } };
        readers.forEach((f, i) => ((cellData[i] ??= {})[4] = { f }));
        const d = docOf({ s1: { cellData } });
        const a = joiner(d);
        const b = joiner(d);
        await settled(a.h, b.h);
        await a.h.commands.executeCommand('sheet.command.set-style', { unitId: 'wb', subUnitId: 's1', range: at(4, 1), style: { type: 'fs', value: 14 } });
        pass(a, b);
        await settled(a.h, b.h);
        const c = joiner(a.ed.model);
        await settled(a.h, b.h, c.h);
        const shown = (h: Headless) => readers.map((_, i) => ws(h, 's1').getCell(i, 4)?.v);
        expect(shown(b.h), 'the replica').toEqual(shown(a.h));
        expect(shown(c.h), 'the joiner').toEqual(shown(a.h));
        // since round 9 (REQ-AD124) the oracle is the stable result, which every client shows
        const { h: g } = await stableFresh(a.ed.model);
        expect(shownDiff(shownState(g), shownState(a.h)), 'the stable result').toEqual([]);
        g.dispose();
        // against a bare fresh Univer: until round 8 the readers of LIM-AD24 (an empty text against no value) differed;
        // in every pass of the stable result they read the blank the engine sets on the cell while it computes the blocked
        // array (ASM-AD55), as the bare Univer's first calculation does, so they show what it shows (only the cell differs)
        const f = fresh(a.ed.model);
        await settled(f);
        const differ = readers.filter((_, i) => !Object.is(shown(f)[i], shown(a.h)[i]));
        expect(differ).toEqual([]);
    });
});

describe('R7A-X3 / REQ-AD107: follow-ups that full calculations asked for by events keep pre-empting', () => {
    it('a formula in a blocked array\'s way, its follow-up merged four times in a row into the full calculation of a structure mutation: it shows what a fresh Univer shows', async () => {
        // the property's seed 90238 under R7_PACE=4 (4 of 6 runs alone): B4 =SEQUENCE(3,1) is
        // blocked by B5 =A1*2. Each calculation writes B5 a copy, which capture drops and follows up (REQ-AD106); the
        // follow-up's dirty calculation is merged into the full one a structure mutation asks for (REQ-AD102) before it
        // starts, and that one's end follows up again. The count of such follow-ups in a row was bounded at 4, the fifth end
        // followed nothing up, and B5 went on showing the value of before A1 changed
        const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 3: { 1: { f: '=SEQUENCE(3,1)' } }, 4: { 1: { f: '=A1*2' } } } }, s2: {} });
        const a = joiner(d);
        await settled(a.h);
        expect([ws(a.h, 's1').getCell(3, 1)?.v, ws(a.h, 's1').getCell(4, 1)?.v], 'B4 blocked, B5 computed').toEqual(['#SPILL!', 2]);
        // four in a row: the fifth end is the last calculation (probe x20)
        let left = 4;
        const sub = a.h.commands.onCommandExecuted((info) => {
            if (info.id !== 'formula.mutation.set-formula-calculation-notification') return;
            if (typeof (info.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState !== 'number') return;
            // after the end of a calculation, once capture has asked for its follow-up and before the engine's debounce
            // starts it: a structure mutation of another sheet, whose full calculation takes the follow-up in
            if (left-- > 0) queueMicrotask(() => a.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's2', range: range(0, 0, 0, 7) }));
        });
        a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 5, t: 2 } } } });
        await settled(a.h);
        sub.dispose();
        a.ed.flush();
        const f = fresh(readBook(a.h));
        await settled(f, a.h);
        expect(left, 'every structure mutation was executed').toBeLessThan(0);
        expect(ws(f, 's1').getCell(4, 1)?.v, 'a fresh Univer').toBe(10);
        expect(ws(a.h, 's1').getCell(4, 1)?.v, 'the client').toBe(10);
        expect(shownDiff(shownState(f), shownState(a.h), 20)).toEqual([]);
    });
});

describe('R7A-X4 / REQ-AD105 / REQ-AD90: the results of a calculation during which cells moved, written where an orphan member is now', () => {
    it('an array computed at D4 while column D goes and a member without a primary moves to D4: no value, no spill, as a fresh Univer', async () => {
        // the property's seed 90710 (mixed): D4 =SEQUENCE(3,1) is being computed when D4:E4 become a shared group with
        // D4 its primary and column D is removed by a mutation; E4's member moves to D4, without a primary. The engine
        // writes D4's result, and the array's spill, by the positions of when it computed: the member held a value and
        // D5:D6 showed the spill, which the full calculation at the end does not touch (no formula computes there).
        // The two mutations come a microtask after the start, as remote operations do: inside a listener of the start
        // they would come before the capture hears of it, and so before the calculation as the capture knows it
        const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 3: { 3: { f: '=SEQUENCE(3,1)' } }, 4: { 3: { v: 7, t: 2 } } } } });
        const a = joiner(d);
        await settled(a.h);
        let done = false;
        const sub = a.h.commands.onCommandExecuted((info) => {
            if (info.id !== 'formula.mutation.set-formula-calculation-start' || done) return;
            done = true;
            queueMicrotask(() => {
                a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 3: { 3: { f: '=A1*2', si: 'g1' }, 4: { si: 'g1' } } } });
                a.h.commands.syncExecuteCommand('sheet.mutation.remove-col', { unitId: 'wb', subUnitId: 's1', range: range(0, 19, 3, 3) });
            });
        });
        a.h.commands.syncExecuteCommand('formula.mutation.set-trigger-formula-calculation-start', { forceCalculation: true }, { onlyLocal: true });
        await settled(a.h);
        sub.dispose();
        expect(done, 'the calculation started').toBe(true);
        a.ed.flush();
        const f = fresh(readBook(a.h));
        await settled(f, a.h);
        expect(ws(a.h, 's1').getCellRaw(3, 3), 'the orphan member').toEqual({ si: 'g1' });
        expect(shownDiff(shownState(f), shownState(a.h), 20)).toEqual([]);
    });
});

describe('REQ-AD113 / ASM-AD54 (the round-7 limitation withdrawn in round 8): arrays whose ranges overlap', () => {
    it('a fresh Univer\'s first calculation spills both; a later full calculation shows #SPILL! on one; every client shows the stable result, which is the later one [REQ-AD124, LIM-126]', async () => {
        // B1:B3 and A2:C2 cross at B2; neither primary lies in the other's range
        const d = docOf({ s1: { cellData: { 0: { 1: { f: '=SEQUENCE(3,1)' } }, 1: { 0: { f: '=SEQUENCE(1,3)' } } } } });
        const f = fresh(d);
        await settled(f);
        const look = (h: Headless) => [ws(h, 's1').getCell(0, 1)?.v, ws(h, 's1').getCell(1, 0)?.v];
        const first = look(f);
        f.commands.syncExecuteCommand('formula.mutation.set-trigger-formula-calculation-start', { forceCalculation: true }, { onlyLocal: true });
        await settled(f);
        const later = look(f);
        const a = joiner(d);
        await settled(a.h);
        const client = look(a.h);
        // pinned: Univer 1.6.3's first calculation does not see the spill of the same calculation (ASM-AD48), a later one
        // sees the state before (ASM-AD54)
        expect(first.includes('#SPILL!'), `first ${JSON.stringify(first)}`).toBe(false);
        expect(later.includes('#SPILL!'), `later ${JSON.stringify(later)}`).toBe(true);
        // round 7 pinned the client to the later one (a limitation withdrawn in round 8); round 8 computed every full calculation from no array
        // state, as the first one (REQ-AD113, retired in round 9); since round 9 every client shows the stable result (REQ-AD124): the
        // first calculation and the second differ, the second and the third do not (ASM-AD67), so it is the later one, and a bare
        // Univer's first calculation differs from it (LIM-AD32)
        const { h: g, run } = await stableFresh(d);
        expect(look(g), 'the stable result').toEqual(later);
        expect(run).toEqual({ passes: 3, converged: true });
        g.dispose();
        expect(client).toEqual(later);
    });
});

describe('LIM-AD30 (10 LIM-81): a range that ROWS reads before an array in it spills, read again in the same calculation', () => {
    it('a fresh Univer\'s first calculation sums the range without the spill; any later full calculation, every client and the stable result with it', async () => {
        // the sim.univer round-7 group's seed 13278 at 300 runs, made small: Gone!E2 =ROWS(Q1!A1:A3) on the sheet before
        // Q1, where A2 =SEQUENCE(3,1) spills into A3:A4 and C5 =SUM(A1:A3) reads the same range
        const d = docOf({
            s1: { name: 'Gone', cellData: { 1: { 4: { f: '=ROWS(Q1!A1:A3)' } } } },
            s3: { name: 'Q1', cellData: { 0: { 0: { v: 3, t: 2 } }, 1: { 0: { f: '=SEQUENCE(3,1)' } }, 4: { 2: { f: '=SUM(A1:A3)' } } } },
        });
        const f = fresh(d);
        await settled(f);
        const look = (h: Headless) => [ws(h, 's3').getCell(4, 2)?.v, ws(h, 's3').getCell(2, 0)?.v, ws(h, 's1').getCell(1, 4)?.v];
        const first = look(f);
        const a = joiner(d);
        await settled(a.h);
        const client = look(a.h);
        f.commands.syncExecuteCommand('formula.mutation.set-trigger-formula-calculation-start', { forceCalculation: true }, { onlyLocal: true });
        await settled(f);
        const later = look(f);
        // pinned: Univer 1.6.3's ROWS over a plain reference does not depend on the cells (so it is computed before the
        // array), and the array it reads the range into is kept for the rest of the calculation, the spill not in it
        expect(first, 'first calculation').toEqual([3, 2, 3]);
        expect(later, 'a later full calculation').toEqual([6, 2, 3]);
        expect(client, 'a client').toEqual(later);
        // since round 9 the difference is one of the stable result from a bare Univer (LIM-AD30), counted by nothing
        const { h: g } = await stableFresh(readBook(f));
        expect(look(g), 'the stable result').toEqual(later);
        g.dispose();
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R7A-B1: inserting n columns costs what the rows hold, not rows x n
// ---------------------------------------------------------------------------------------------------------------

describe('R7A-B1 / REQ-AD108 / ASM-AD40: an insertion of n columns costs the author and a replica what the rows hold, not rows x n', () => {
    it('500 columns inserted in a sheet of 20 000 rows: flush and apply well under a second of thread CPU, and right', async () => {
        const cpu = () => {
            const u = process.threadCpuUsage();
            return (u.user + u.system) / 1000;
        };
        const rows = 20_000;
        const cellData: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < rows; r++) cellData[r] = { 0: { v: r, t: 2 }, 1: { v: `t${r}`, t: 1 } };
        const d = docOf({ s1: { rowCount: rows + 5, columnCount: 6, cellData } });
        const a = joiner(d, false);
        const b = joiner(d, false);
        a.h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: 'wb', subUnitId: 's1', range: range(0, rows + 4, 1, 500) });
        // a write into one of the new columns, which the comparison of the new columns finds
        a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 7: { 300: { v: 'new', t: 1 } } } });
        let t = cpu();
        const ops = a.ed.flush();
        const flush = cpu() - t;
        t = cpu();
        b.ed.apply(ops);
        const apply = cpu() - t;
        expect(ops.map((o) => o.t)).toEqual(['cols.insert', 'cells.set']);
        expect(state(readBook(a.h))).toBe(state(a.ed.model));
        expect(state(readBook(b.h))).toBe(state(readBook(a.h)));
        // rows x n is 10 million places: about 2.5 s each before (reviewer B's p01, 100 000 rows x 100)
        expect(flush + apply, `flush ${flush.toFixed(0)} ms, apply ${apply.toFixed(0)} ms`).toBeLessThan(1000);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The coordinator's A31: what capture emits is checked against the model before it goes out
// ---------------------------------------------------------------------------------------------------------------

describe('A31 / REQ-AD62 / REQ-AD27: an operation the model does not take never goes out; capture fails loudly instead', () => {
    it('an application\'s own mutation whose id the model does not take (300 characters): capture fails, nothing is sent', async () => {
        const d = docOf({ s1: {} });
        const a = joiner(d, false);
        const id = `app.mutation.${'x'.repeat(300)}`;
        a.h.commands.registerCommand({ id, type: CommandType.MUTATION, handler: () => true });
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 'kept' } });
        expect(a.h.commands.syncExecuteCommand(id, { unitId: 'wb', subUnitId: 's1', what: 1 })).toBe(true);
        await tick();
        let ops: Op[] = [];
        let failed: unknown;
        try {
            ops = a.ed.flush();
        } catch (e) {
            failed = e;
        }
        // never an operation the model (and so the server) refuses: every operation that goes out is valid where it lands
        expect(ops.map((op) => validateOp(op)).filter((why) => why !== null), JSON.stringify(ops).slice(0, 200)).toEqual([]);
        expect(tryApplyOps(a.ed.model, ops, limitCheck).ok, JSON.stringify(ops).slice(0, 200)).toBe(true);
        expect((failed as { code?: string } | undefined)?.code, 'capture fails loudly (REQ-AD27)').toBe('capture-failed');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The coordinator's A66 and A216: two mechanisms each, which one is needed where
// ---------------------------------------------------------------------------------------------------------------

describe('A66 / ASM-AD21 / REQ-AD80: a comparison of the whole sheet between the engine\'s blank and its result mutation', () => {
    // Since REQ-AD95 a column insertion compares only the new columns, so the r3 test that killed A66 no longer
    // compares the blank's cell. A row count set without an insertion compares the whole sheet (`all`): that comparison
    // takes the blank back first (`takeBackEngineBlanks`); `keepResultsOnFormulas` (A67) only sees the result mutation
    // that comes later, after the blank was read as a value.
    it('a row count set between the two steps sends the count, not the blank; the result changes nothing', async () => {
        const d = docOf({ s1: { rowCount: 10, columnCount: 5, cellData: { 3: { 1: { s: { bl: 1 } } } } } });
        const a = joiner(d, false);
        const cell = ws(a.h, 's1').getCellMatrix().getValue(3, 1) as Record<string, unknown>;
        // the engine's two steps by hand (ASM-AD21): the blank on the cell object, the copy written later
        cell.v = '';
        const write = { ...cell };
        a.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: 12 });
        const ops = a.ed.flush();
        expect(ops).toEqual([{ t: 'rows.insert', sheet: 's1', at: 10, n: 2 }]);
        a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 3: { 1: write } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
        expect(a.ed.flush()).toEqual([]);
        expect(state(readBook(a.h))).toBe(state(a.ed.model));
        expect(readBook(a.h).sheets.get('s1')!.cells.get(3)?.get(1)).toEqual({ s: { bl: 1 } });
    });
});

describe('A216 / REQ-AD78 / REQ-AD91: a style write that turns a formula\'s result into text', () => {
    // At rest the result comes back without `keepResults` as well: the engine computes a formula of another cell again,
    // and `circularAgain` writes a circular one again at the end of the calculation (REQ-AD91, x11). `keepResults`
    // gives it back at once, in the same write, so the author never shows the number as text in between (REQ-AD78).
    for (const formula of ['=B1*2', '=A1*2']) {
        it(`${formula}: the author shows the number at once, and at rest, as a replica and a fresh Univer do`, async () => {
            const d = docOf({ s1: { rowCount: 10, columnCount: 5, cellData: { 0: { 1: { f: formula } } } } });
            const a = joiner(d);
            const b = joiner(d);
            await settled(a.h, b.h);
            await a.h.commands.executeCommand('sheet.command.set-style', { unitId: 'wb', subUnitId: 's1', range: at(0, 1), style: { type: 'n', value: { pattern: '@' } } });
            const now = ws(a.h, 's1').getCellRaw(0, 1);
            expect([now?.v, now?.t], 'at once').toEqual([0, 2]);
            pass(a, b);
            await settled(a.h, b.h);
            expect(shownDiff(shownState(b.h), shownState(a.h))).toEqual([]);
            expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
        });
    }
});
