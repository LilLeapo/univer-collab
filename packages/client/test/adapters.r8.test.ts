/**
 * The eighth adapter round's findings (reviews 2026-12-09 impl-r8-adapters-a / -b, triage 2026-12-09-r8-triage-adapters),
 * each made deterministic: every client, the author included, shows what a fresh Univer made from its model shows (04
 * §2.9, REQ-AD64, REQ-AD76; 10 LIM-1), and every client shows what every other client shows, whatever a limitation says
 * of a fresh Univer (REQ-AD111). Shown values are compared with `shownState` / `shownDiff` and the readers (testkit
 * `shown.ts`); the oracle itself is tested in testkit `shown.r8.test.ts`.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { IResourceManagerService, IUniverInstanceService, mergeWorksheetSnapshotWithDefault, UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { bookToJson, canon, cloneBook, emptyBook, extractBook, extractSheet, MAX_ROWS, normalizeBook } from '@univer-collab/ot';
import { engineSettled, type Headless, headless, headlessFromData } from '../../testkit/src/headless';
import { compareUnivers } from '../../testkit/src/engine-sim';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { readBook, UniverEditor } from '../src/index';

// ---------------------------------------------------------------------------------------------------------------
// harness (as adapters.r7.test.ts)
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
}

function editorOn(h: Headless, opts: UniverEditorOptions = {}): Side {
    const ed = track(new UniverEditor(h, { undo: 'never', ...opts }));
    return { h, ed };
}

/** The creator of a document as an application makes one: a Univer made from the raw workbook, the document loaded. */
function creator(data: Record<string, unknown>, opts: UniverEditorOptions = {}): Side & { doc: Book } {
    const h = track(headlessFromData(structuredClone(data) as never, { formula: true }));
    const side = editorOn(h, opts);
    const doc = normalizeBook(readBook(h));
    side.ed.load(cloneBook(doc));
    return { ...side, doc };
}

/** A joiner: a placeholder workbook loaded with the document. */
function joiner(doc: Book, opts: UniverEditorOptions = {}): Side {
    const h = track(headless(placeholder(), { formula: true }));
    const side = editorOn(h, opts);
    side.ed.load(cloneBook(doc));
    return side;
}

function fresh(model: Book): Headless {
    return track(headless(cloneBook(model), { formula: true }));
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

/** What `h` shows that a fresh Univer made from `model` does not (both at rest). */
async function againstFresh(h: Headless, model: Book): Promise<string[]> {
    const f = fresh(model);
    await settled(h, f);
    return shownDiff(shownState(f), shownState(h));
}

/**
 * The oracle of the property (REQ-AD111) over these sides: each against the others with no excuse, and against a fresh
 * Univer with only the outcomes a limitation names. Disposes the editors first (the readers add a sheet of probes).
 */
async function oracle(...sides: Side[]): Promise<{ failed: string[]; limited: string[] }> {
    await settled(...sides.map((s) => s.h));
    for (const s of sides) s.ed.dispose();
    const limited: string[] = [];
    const failed = await compareUnivers(sides.map((s) => s.h), limited);
    return { failed, limited };
}

const ws = (h: Headless, sheet: string) => h.instances.getUnit<any>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId(sheet);
const modelCell = (side: Side, sheet: string, r: number, c: number) => (side.ed.model.sheets.get(sheet)?.cells.get(r)?.get(c) as { c?: { v?: unknown; t?: unknown; f?: unknown } } | undefined)?.c;

// ---------------------------------------------------------------------------------------------------------------
// R8A-A1: rows hidden or shown, and the formulas that skip hidden rows
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-A1 / REQ-AD112 / ASM-AD51: a row hidden or shown is passed on to the engine however it comes', () => {
    // reviewer A's p01: SUBTOTAL(109), AGGREGATE(9,5) and SUBTOTAL(103) skip hidden rows; SUBTOTAL(9) does not
    const formulas = {
        0: { 0: { v: 1, t: 2 }, 1: { f: '=SUBTOTAL(109,A1:A5)' } },
        1: { 0: { v: 2, t: 2 }, 1: { f: '=SUBTOTAL(9,A1:A5)' } },
        2: { 0: { v: 3, t: 2 }, 1: { f: '=AGGREGATE(9,5,A1:A5)' } },
        3: { 0: { v: 4, t: 2 }, 1: { f: '=SUBTOTAL(103,A1:A5)' } },
        4: { 0: { v: 5, t: 2 }, 1: { f: '=B1*10' } },
    };
    const row = { unitId: 'wb', subUnitId: 's1', ranges: [range(1, 1, 0, 7)] };
    const ways: Record<string, (h: Headless, hide: boolean) => unknown> = {
        command: (h, hide) => h.commands.executeCommand(hide ? 'sheet.command.set-rows-hidden' : 'sheet.command.set-specific-rows-visible', row),
        'its own mutation': (h, hide) => h.commands.syncExecuteCommand(hide ? 'sheet.mutation.set-row-hidden' : 'sheet.mutation.set-row-visible', row),
        'the row data mutation': (h, hide) => h.commands.syncExecuteCommand('sheet.mutation.set-row-data', { unitId: 'wb', subUnitId: 's1', rowData: { 1: { hd: hide ? 1 : 0 } } }),
    };
    for (const [how, act] of Object.entries(ways)) {
        for (const then of ['hidden', 'hidden and shown again'] as const) {
            it(`by ${how}, ${then}: the author, a replica and a joiner show what a fresh Univer shows`, async () => {
                const d = docOf({ s1: { cellData: formulas } });
                const a = joiner(d);
                const b = joiner(d);
                await settled(a.h, b.h);
                await act(a.h, true);
                pass(a, b);
                await settled(a.h, b.h);
                if (then !== 'hidden') {
                    await act(a.h, false);
                    pass(a, b);
                    await settled(a.h, b.h);
                }
                expect(ws(b.h, 's1').getRowVisible(1), 'the replica holds the row as the author does').toBe(ws(a.h, 's1').getRowVisible(1));
                const shown = (h: Headless) => [0, 2, 3, 4].map((r) => ws(h, 's1').getCell(r, 1)?.v);
                expect(shown(a.h), 'the author').toEqual(then === 'hidden' ? [13, 13, 4, 130] : [15, 15, 5, 150]);
                const c = joiner(a.ed.model);
                const { failed } = await oracle(a, b, c);
                expect(failed).toEqual([]);
            });
        }
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-B10: the model's form of what it does not hold
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-B10 / REQ-AD103: the model holds no value for NaN and ±Infinity, 0 for -0, and keeps a formula whatever result it carries', () => {
    // reviewer B's p38: written by a mutation or a command on the author
    for (const [label, v] of [['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY], ['-0', -0]] as const) {
        for (const how of ['command', 'mutation'] as const) {
            it(`${label} by ${how}: the model's cell is ${label === '-0' ? '0' : 'no value'}, and the author shows what a fresh Univer shows`, async () => {
                const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 2: { 0: { f: '=ATAN2(-1,A1)' }, 1: { f: '=TYPE(A1)' } } } } });
                const a = joiner(d);
                await settled(a.h);
                if (how === 'command') await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v, t: 2 } });
                else a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v, t: 2 } } } });
                await tick();
                a.ed.flush();
                await settled(a.h);
                const cell = modelCell(a, 's1', 0, 0);
                if (label === '-0') expect(Object.is(cell?.v, 0), `the model holds ${String(cell?.v)}`).toBe(true);
                else expect(cell?.v, 'the model holds no value').toBeUndefined();
                expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
            });
        }
    }

    // reviewer B's p43 X20b: an undo or a paste that restores a formula with its cached result
    for (const [label, v] of [['-0', -0], ['NaN', Number.NaN]] as const) {
        it(`a mutation writes a formula cell carrying ${label} as its result: the model keeps the formula`, async () => {
            const d = docOf({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } } } } });
            const a = joiner(d);
            await settled(a.h);
            a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 1: { 0: { f: '=A1*0', v, t: 2 } } } });
            await tick();
            a.ed.flush();
            await settled(a.h);
            expect(modelCell(a, 's1', 1, 0)?.f).toBe('=A1*0');
            expect(ws(a.h, 's1').getCellRaw(1, 0)?.f).toBe('=A1*0');
            expect(await againstFresh(a.h, a.ed.model)).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-A3: every local path that brings cell values in
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-A3 / REQ-AD103 / ASM-AD52: a sheet inserted, or cells moved in, with -0, NaN or Infinity: the author holds the model\'s form', () => {
    const readers = { 1: { 0: { f: '=ATAN2(-1,A1)' } }, 2: { 0: { f: '=1/A1' } }, 3: { 0: { f: '=TYPE(A1)' } } };
    const ways: Record<string, (h: Headless, v: number) => unknown> = {
        // reviewer A's p02c: an application's own sheet insertion, and the command
        'a sheet inserted by mutation': (h, v) => h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: mergeWorksheetSnapshotWithDefault({ id: 'x1', name: 'Imported', rowCount: 6, columnCount: 4, cellData: { 0: { 0: { v, t: 2 } }, ...readers } } as never) }),
        'a sheet inserted by command': (h, v) => h.commands.executeCommand('sheet.command.insert-sheet', { unitId: 'wb', index: 1, sheet: mergeWorksheetSnapshotWithDefault({ id: 'x1', name: 'Imported', rowCount: 6, columnCount: 4, cellData: { 0: { 0: { v, t: 2 } }, ...readers } } as never) }),
        // an application's own move of a range, whose values it gives
        'a range moved by mutation': (h, v) => h.commands.syncExecuteCommand('sheet.mutation.move-range', { unitId: 'wb', from: { subUnitId: 's1', value: { 5: { 3: null } } }, to: { subUnitId: 'x1', value: { 0: { 0: { v, t: 2 } } } } }),
    };
    for (const [label, v] of [['-0', -0], ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY]] as const) {
        for (const [how, act] of Object.entries(ways)) {
            it(`${label}, ${how}: the author holds the model's form; author, replica and joiner show what a fresh Univer shows`, async () => {
                const sheets: Record<string, Record<string, unknown>> = { s1: { cellData: { 5: { 3: { v: 1, t: 2 } } } } };
                if (how.startsWith('a range')) sheets.x1 = { name: 'Imported', cellData: readers };
                const d = docOf(sheets);
                const a = joiner(d);
                const b = joiner(d);
                await settled(a.h, b.h);
                await act(a.h, v);
                pass(a, b);
                await settled(a.h, b.h);
                const held = ws(a.h, 'x1')?.getCellRaw(0, 0)?.v as unknown;
                expect(Object.is(held, -0) || (typeof held === 'number' && !Number.isFinite(held)), `the author holds ${String(held)}`).toBe(false);
                const c = joiner(a.ed.model);
                const { failed } = await oracle(a, b, c);
                expect(failed).toEqual([]);
            });
        }
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-A4: a load gives another unit back only what is its own
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-A4 / REQ-AD98 / ASM-AD53: a load in a Univer that holds another unit too', () => {
    const POINTS = 'SHEET_WORKSHEET_PROTECTION_POINT_PLUGIN';
    const hookOf = (h: Headless, name: string) => h.resources!.getAllResourceHooks().find((k) => k.pluginName === name)!;
    const parsed = (h: Headless, name: string, unit: string): Record<string, unknown> => {
        const json = hookOf(h, name).toJson(unit);
        return json ? (hookOf(h, name).parseJson(json) as Record<string, unknown>) : {};
    };

    it('reviewer A\'s p02a, since REQ-AD131: with another workbook the load is refused and every point stays; alone, the workbook\'s points go', async () => {
        // the hook loads what it is given as the whole model (sheets 1.6.3 `fromObject`): both workbooks' points in one
        const rule = (unit: string, sheet: string) => [{ unitId: unit, subUnitId: sheet, permissionId: `p-${unit}` }];
        const points = { name: POINTS, data: JSON.stringify({ wb: rule('wb', 's2'), other: rule('other', 't1') }) };
        const h = track(headlessFromData(structuredClone(rawBook({}, { s1: { cellData: { 0: { 0: { v: 1, t: 2 } } } }, s2: {} })) as never, { formula: true }));
        hookOf(h, POINTS).onLoad('wb', hookOf(h, POINTS).parseJson(JSON.stringify({ wb: rule('wb', 's2') })) as never);
        const a = editorOn(h);
        h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, rawBook({ id: 'other', name: 'Other' }, { t1: {} }) as never);
        hookOf(h, POINTS).onLoad('wb', hookOf(h, POINTS).parseJson(points.data) as never);
        h.instances.focusUnit('wb');
        expect(() => a.ed.load(cloneBook(normalizeBook(readBook(h)))), 'refused').toThrow(/one Univer per document/);
        expect(Object.keys(parsed(h, POINTS, 'wb')).sort(), 'every point as it was').toEqual(['other', 'wb']);
        const alone = track(headlessFromData(structuredClone(rawBook({}, { s1: { cellData: { 0: { 0: { v: 1, t: 2 } } } }, s2: {} })) as never, { formula: true }));
        hookOf(alone, POINTS).onLoad('wb', hookOf(alone, POINTS).parseJson(JSON.stringify({ wb: rule('wb', 's2') })) as never);
        const b = editorOn(alone);
        b.ed.load(cloneBook(normalizeBook(readBook(alone))));
        await settled(alone);
        expect(parsed(alone, POINTS, 'wb'), 'after the load, alone').toEqual({});
        const f = fresh(b.ed.model);
        await settled(f);
        expect(parsed(f, POINTS, 'wb'), 'a fresh Univer').toEqual({});
    });

    // hooks an application's plugin may register: the give-back is what keeps the other unit's state (A's M7); since
    // round 11 the other unit is a document (REQ-AD131), and the hook serves both
    for (const kind of ['every unit dropped by onUnLoad (as core\'s permission objects)', 'every unit at once in toJson, the whole replaced by onLoad (as the points)'] as const) {
        it(`a hook with ${kind}: the other unit keeps its state, this one has none`, async () => {
            const state = new Map<string, Record<string, unknown>>([['wb', { mine: 1 }], ['other', { theirs: 2 }]]);
            const whole = kind.startsWith('every unit at once');
            const h = track(headlessFromData(structuredClone(rawBook({}, { s1: {} })) as never, { formula: true }));
            h.univer.createUnit(UniverInstanceType.UNIVER_DOC, { id: 'other', body: { dataStream: 'x\r\n' }, documentStyle: {} } as never);
            h.instances.focusUnit('wb');
            const hook = h.univer.__getInjector().get(IResourceManagerService).registerPluginResource({
                pluginName: 'TEST_APP_PLUGIN',
                businesses: [UniverInstanceType.UNIVER_SHEET, UniverInstanceType.UNIVER_DOC],
                toJson: (unit: string) => JSON.stringify(whole ? Object.fromEntries(state) : (state.get(unit) ?? {})),
                parseJson: (json: string) => JSON.parse(json),
                onUnLoad: (unit: string) => (whole ? state.delete(unit) : state.clear()),
                onLoad: (unit: string, value: Record<string, unknown>) => {
                    if (!whole) return void state.set(unit, value);
                    state.clear();
                    for (const [k, v] of Object.entries(value)) state.set(k, v as Record<string, unknown>);
                },
            } as never);
            open.push(hook);
            const a = editorOn(h);
            a.ed.load(cloneBook(normalizeBook(readBook(h))));
            expect(state.get('other'), 'the other unit').toEqual({ theirs: 2 });
            expect(state.has('wb'), 'this workbook').toBe(false);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-A2, B1, B6: arrays whose ranges cross, and the engine's array state before a calculation
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-A2 / REQ-AD113 / ASM-AD54: creator, joiner and a fresh Univer compute the arrays alike after a load', () => {
    const shapes: Array<[string, Record<string, Record<string, unknown>>]> = [
        // reviewer A's p07: B1:B3 and A2:C2 cross at B2
        ['two arrays that cross', { s1: { cellData: { 0: { 1: { f: '=SEQUENCE(3,1)' } }, 1: { 0: { f: '=SEQUENCE(1,3)' } }, 5: { 0: { f: '=SUM(A1:C3)' } } } } }],
        // reviewer A's p02b: imported arrays with `ref`, from which the engine seeds its state before each calculation
        ['ref over a value in the way', { s1: { cellData: { 0: { 1: { f: '=SEQUENCE(3)', ref: 'B1:B3' } }, 1: { 1: { v: 5, t: 2 } } } } }],
        ['ref larger than the result, values below', { s1: { cellData: { 0: { 1: { f: '=SEQUENCE(2)', ref: 'B1:B4' } }, 2: { 1: { v: 7, t: 2 } }, 3: { 1: { v: 8, t: 2 } } } } }],
        ['ref with cached spill values', { s1: { cellData: { 0: { 1: { f: '=SEQUENCE(3)', ref: 'B1:B3', v: 1, t: 2 } }, 1: { 1: { v: 2, t: 2 } }, 2: { 1: { v: 3, t: 2 } } } } }],
        ['ref with a reader of the range', { s1: { cellData: { 0: { 1: { f: '=SEQUENCE(3)', ref: 'B1:B3' }, 3: { f: '=SUM(B1:B3)' } }, 1: { 1: { v: 5, t: 2 } } } } }],
    ];
    for (const [label, sheets] of shapes) {
        it(`${label}: the creator, a joiner and a fresh Univer show the same`, async () => {
            const c = creator(rawBook({}, sheets));
            const j = joiner(c.doc);
            const { failed, limited } = await oracle(c, j);
            expect(failed).toEqual([]);
            expect(limited, 'no limitation either').toEqual([]);
        });
    }

    // LIM-AD29's case, withdrawn: the creator's Univer held another workbook, and its engine computed the arrays before
    // the editor was made, so capture has seen no array state. Since round 11 the editor does not attach while the other
    // workbook is there (REQ-AD131); once it is gone, the engine's array state still holds the arrays of both
    for (const [label, sheets] of [shapes[0]!, shapes[1]!]) {
        it(`${label}, the creator's Univer having held another workbook: the creator, a joiner and a fresh Univer show the same`, async () => {
            const h = track(headlessFromData(structuredClone(rawBook({}, sheets)) as never, { formula: true }));
            h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, rawBook({ id: 'other', name: 'Other' }, { t1: { cellData: { 0: { 0: { f: '=SEQUENCE(2,2)' } } } } }) as never);
            h.instances.focusUnit('wb');
            await settled(h);
            expect(() => editorOn(h), 'refused while the other workbook is there').toThrow(/one Univer per document/);
            h.univer.__getInjector().get(IUniverInstanceService).disposeUnit('other');
            const c = editorOn(h);
            const doc = normalizeBook(readBook(h));
            c.ed.load(cloneBook(doc));
            const j = joiner(doc);
            const { failed, limited } = await oracle(c, j);
            expect(failed).toEqual([]);
            expect(limited).toEqual([]);
        });
    }

    it('two arrays that cross, then a rename by the creator: both still show what a fresh Univer shows', async () => {
        const c = creator(rawBook({}, shapes[0]![1]));
        const j = joiner(c.doc);
        await settled(c.h, j.h);
        await c.h.commands.executeCommand('sheet.command.set-worksheet-name', { unitId: 'wb', subUnitId: 's1', name: 'Renamed' });
        pass(c, j);
        const { failed, limited } = await oracle(c, j);
        expect(failed).toEqual([]);
        expect(limited).toEqual([]);
    });
});

describe('R8A-B1 / B6 / REQ-AD113: arrays that cross show on every client what a fresh Univer shows, whatever came before', () => {
    const empty = () => docOf({ s1: { rowCount: 10, columnCount: 6 } });
    const write = (h: Headless, r: number, c: number, value: Record<string, unknown>) => h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(r, c), value });

    it('B1: two clients write arrays that cross at the same time (reviewer B\'s p27): each shows both spilled', async () => {
        const a = joiner(empty());
        const b = joiner(empty());
        await settled(a.h, b.h);
        await write(a.h, 5, 0, { f: '=SEQUENCE(1,3)' });
        await write(b.h, 4, 1, { f: '=SEQUENCE(3,1)' });
        await settled(a.h, b.h);
        const fromA = a.ed.flush();
        const fromB = b.ed.flush();
        b.ed.apply(fromA);
        a.ed.apply(fromB);
        const { failed, limited } = await oracle(a, b, joiner(a.ed.model));
        expect(failed).toEqual([]);
        expect(limited).toEqual([]);
    });

    // reviewer B's p44: A = SEQUENCE(2,1) at A3, B = SEQUENCE(2,1) at A4 (crossing A at A4), then a plain 1 over A4
    for (const variant of ['the author writes the 1', 'the other client writes the 1', 'B written first', 'and a row removed after'] as const) {
        it(`B6: ${variant}: author and replica show #SPILL! at A3 and 1 at A4, as a fresh Univer`, async () => {
            const a = joiner(empty());
            const b = joiner(empty());
            await settled(a.h, b.h);
            const order: Array<[number, number]> = variant === 'B written first' ? [[3, 0], [2, 0]] : [[2, 0], [3, 0]];
            for (const [r, c] of order) {
                await write(a.h, r, c, { f: '=SEQUENCE(2,1)' });
                await settled(a.h);
            }
            pass(a, b);
            await settled(a.h, b.h);
            if (variant === 'the other client writes the 1') {
                await write(b.h, 3, 0, { v: 1, t: 2 });
                await settled(b.h);
                pass(b, a);
            } else {
                await write(a.h, 3, 0, { v: 1, t: 2 });
                await settled(a.h);
                pass(a, b);
            }
            await settled(a.h, b.h);
            if (variant === 'and a row removed after') {
                await a.h.commands.executeCommand('sheet.command.remove-row', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) });
                pass(a, b);
            }
            await settled(a.h, b.h);
            const shown = (h: Headless) => [ws(h, 's1').getCell(variant === 'and a row removed after' ? 1 : 2, 0)?.v, ws(h, 's1').getCell(variant === 'and a row removed after' ? 2 : 3, 0)?.v];
            expect(shown(a.h), 'the author').toEqual(['#SPILL!', 1]);
            expect(shown(b.h), 'the replica').toEqual(['#SPILL!', 1]);
            const { failed } = await oracle(a, b);
            expect(failed).toEqual([]);
        });
    }

    // experiment e03 (ASM-AD58): D3 = SEQUENCE(2,2) spills over D3:E4; C4 = SEQUENCE(2,2) over C4:D5 is blocked by the
    // formulas at C5 and D5; D4 lies in both. A write at C5 computes C4 alone, and the engine clears C4's whole range in
    // its array data, D3's spilled 3 at D4 with it
    it('ASM-AD58: a write in a blocked array\'s range: the spill of the array that crosses it stays, as a fresh Univer shows', async () => {
        const doc = docOf({ s1: { rowCount: 10, columnCount: 6, cellData: { 2: { 3: { f: '=SEQUENCE(2,2)' } }, 3: { 2: { f: '=SEQUENCE(2,2)' } }, 4: { 2: { f: '=1+1' }, 3: { f: '=2+2' } }, 8: { 0: { f: '=D4' } } } } });
        const a = joiner(doc);
        const b = joiner(doc);
        await settled(a.h, b.h);
        await write(a.h, 4, 2, { f: '=1+2' });
        await settled(a.h);
        pass(a, b);
        await settled(a.h, b.h);
        const shown = (h: Headless) => [ws(h, 's1').getCell(3, 3)?.v, ws(h, 's1').getCell(8, 0)?.v];
        expect(shown(a.h), 'the author').toEqual([3, 3]);
        expect(shown(b.h), 'the replica').toEqual([3, 3]);
        const { failed } = await oracle(a, b);
        expect(failed).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-B7: a cycle closed by an edit that the engine computes together with a follow-up
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-B7 / REQ-AD114 / ASM-AD56: an edit computed in the same calculation as a follow-up is followed up as any edit', () => {
    // B1 = C1 + 1 over the value 5 in C1 (B1 shows 6); A1 refers to itself, so that every calculation's end writes it
    // again (REQ-AD91) and the next calculation is a follow-up. The edit C1 = B1 + 1 closes the cycle B1 <-> C1; written
    // at once after a calculation's end (before the engine's 10 ms debounce), it is computed in the follow-up's calculation
    // (B's seed 951024 at 4 ms a step: one client showed 7 where the other and a fresh Univer show 0)
    it('the cycle closed at rest (the control): every client shows what a fresh Univer shows', async () => {
        const doc = docOf({ s1: { rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: '=A1+1' }, 1: { f: '=C1+1' }, 2: { v: 5, t: 2 } } } } });
        const a = joiner(doc);
        const b = joiner(doc);
        await settled(a.h, b.h);
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 2), value: { f: '=B1+1' } });
        await settled(a.h, b.h);
        pass(a, b);
        const { failed } = await oracle(a, b);
        expect(failed).toEqual([]);
    });

    for (const where of ['the author', 'a replica'] as const) {
        it(`the cycle closed by ${where}: every client shows what a fresh Univer shows`, async () => {
            const doc = docOf({ s1: { rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: '=A1+1' }, 1: { f: '=C1+1' }, 2: { v: 5, t: 2 } } } } });
            const a = joiner(doc);
            const b = joiner(doc);
            await settled(a.h, b.h);
            expect(ws(a.h, 's1').getCell(0, 1)?.v).toBe(6);
            const side = where === 'the author' ? a : b;
            // armed: at the next calculation's end (after the capture's own listener has written A1 again), close the cycle
            let armed = true;
            const sub = side.h.commands.onCommandExecuted((info) => {
                const p = info.params as { functionsExecutedState?: unknown } | undefined;
                if (!armed || info.id !== 'formula.mutation.set-formula-calculation-notification' || typeof p?.functionsExecutedState !== 'number') return;
                armed = false;
                if (where === 'the author') {
                    void side.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 2), value: { f: '=B1+1' } });
                } else {
                    // the remote edit, as the author's flush gives it (the replica's own edit flushed first, as a session does)
                    held = side.ed.flush();
                    side.ed.apply(pending);
                }
            });
            let pending: Op[] = [];
            let held: Op[] = [];
            if (where === 'a replica') {
                await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 2), value: { f: '=B1+1' } });
                pending = a.ed.flush();
            }
            // a calculation to end: an unrelated edit
            await side.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(5, 5), value: { v: 1 } });
            await settled(a.h, b.h);
            sub.dispose();
            expect(armed, 'the edit came at a calculation\'s end').toBe(false);
            if (where === 'the author') pass(a, b);
            else {
                a.ed.apply(held);
                pass(b, a);
            }
            const { failed } = await oracle(a, b);
            expect(failed).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-B3: inserting n rows costs what the sheet holds, not n
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-B3 / REQ-AD115: an insertion or removal of n rows costs the author and a replica what the sheet holds, not n', () => {
    const cpu = () => {
        const u = process.threadCpuUsage();
        return (u.user + u.system) / 1000;
    };
    const book = (b: Book) => {
        const j = bookToJson(b);
        delete (j as Record<string, unknown>).opaque;
        return canon(j);
    };
    const R = MAX_ROWS;
    // a cell at each end, a formula over the whole first column, row properties at each end
    const doc = () => docOf({ s1: { rowCount: R, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=SUM(A:A)' } }, [R - 1]: { 0: { v: 2, t: 2 } } }, rowData: { 0: { h: 30 }, [R - 1]: { h: 40 } } } });

    it('a replica applies three pairs of rows.remove / rows.insert of 1 048 574 rows at about the cost of a bare Univer, and right', async () => {
        const ops: Op[] = [];
        for (let k = 0; k < 3; k++) ops.push({ t: 'rows.remove', sheet: 's1', at: 1, n: R - 2 }, { t: 'rows.insert', sheet: 's1', at: 1, n: R - 2 });
        const bare = track(headless(doc(), { formula: true }));
        await settled(bare);
        let t = cpu();
        for (const op of ops) {
            const id = op.t === 'rows.insert' ? 'sheet.mutation.insert-row' : 'sheet.mutation.remove-rows';
            bare.commands.syncExecuteCommand(id, { unitId: 'wb', subUnitId: 's1', range: range(1, R - 2, 0, 5) });
        }
        const bareCost = cpu() - t;
        const b = joiner(doc());
        await settled(b.h);
        t = cpu();
        b.ed.apply(ops);
        const apply = cpu() - t;
        await settled(b.h);
        expect(book(readBook(b.h))).toBe(book(b.ed.model));
        expect(b.ed.flush()).toEqual([]);
        // before: apply 751 ms against 77 ms bare (B's p26, k = 3); the inserted rows were counted one by one
        if (process.env.R8_COST_LOG === '1') console.log(`B3 replica: apply ${apply.toFixed(0)} ms, bare ${bareCost.toFixed(0)} ms`);
        expect(apply - bareCost, `apply ${apply.toFixed(0)} ms, bare ${bareCost.toFixed(0)} ms`).toBeLessThan(150);
    });

    it('the author inserts 1 048 000 rows and hides ten of them: execute plus flush at about the cost of a bare Univer, and right', async () => {
        const small = docOf({ s1: { rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=SUBTOTAL(109,A:A)' } }, 3: { 1: { v: 2, t: 2 } } } } });
        const n = 1_048_000;
        const run = (h: Headless) => {
            h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(1, n, 0, 5) });
            h.commands.syncExecuteCommand('sheet.mutation.set-row-hidden', { unitId: 'wb', subUnitId: 's1', ranges: [range(5, 14, 0, 5)] });
        };
        const bare = track(headless(cloneBook(small), { formula: true }));
        await settled(bare);
        let t = cpu();
        run(bare);
        const bareCost = cpu() - t;
        const a = joiner(small);
        const b = joiner(small);
        await settled(a.h, b.h);
        t = cpu();
        run(a.h);
        const exec = cpu() - t;
        t = cpu();
        const ops = a.ed.flush();
        const flush = cpu() - t;
        b.ed.apply(ops);
        expect(ops.map((o) => o.t)).toEqual(['rows.insert', 'rows.set']);
        expect(book(readBook(a.h))).toBe(book(a.ed.model));
        expect(book(readBook(b.h))).toBe(book(a.ed.model));
        // before: execute 262 ms plus flush 303 ms against 31 ms bare for the insertion alone (B's p29)
        if (process.env.R8_COST_LOG === '1') console.log(`B3 author: execute ${exec.toFixed(0)} ms, flush ${flush.toFixed(0)} ms, bare ${bareCost.toFixed(0)} ms`);
        expect(exec + flush - bareCost, `execute ${exec.toFixed(0)} ms, flush ${flush.toFixed(0)} ms, bare ${bareCost.toFixed(0)} ms`).toBeLessThan(150);
        // the capture's own share, the settle of the flush, does not grow with n: 1 ms, and 64-68 ms when each inserted row is
        // visited (the record's mutant A268)
        expect(flush, 'flush').toBeLessThan(30);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// REQ-AD113 item 3 (experiment e03): the primary of an array set in a calculation, found in a blocked array's way
// ---------------------------------------------------------------------------------------------------------------

describe('REQ-AD113 / ASM-AD54 (experiment e03, B\'s seed 902014): an array whose primary lies in another array\'s range', () => {
    // C3 = SEQUENCE(2,2) spills over D3:D4, where D3 = SEQUENCE(2,2,10) is: whichever is computed as blocked, its primary
    // stays; computed again alone, the primary in the way would be found in the range of before and show #SPILL!
    const cells = { 2: { 2: { f: '=SEQUENCE(2,2)' }, 3: { f: '=SEQUENCE(2,2,10)' } }, 6: { 0: { f: '=SUM(C3:E4)' } } };
    it('loaded: the creator, a joiner and a fresh Univer show the same', async () => {
        const c = creator(rawBook({}, { s1: { cellData: cells } }));
        const j = joiner(c.doc);
        const { failed } = await oracle(c, j);
        expect(failed).toEqual([]);
    });
    for (const order of [[2, 3], [3, 2]] as const) {
        it(`written by the author, column ${order[0]} first: the author, a replica and a fresh Univer show the same`, async () => {
            const doc = docOf({ s1: { rowCount: 10, columnCount: 8, cellData: { 6: { 0: { f: '=SUM(C3:E4)' } } } } });
            const a = joiner(doc);
            const b = joiner(doc);
            await settled(a.h, b.h);
            for (const c of order) {
                await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, c), value: (cells[2] as Record<number, Record<string, unknown>>)[c]! });
                await settled(a.h, b.h);
                pass(a, b);
            }
            const { failed } = await oracle(a, b);
            expect(failed).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// R8A-B2 / ASM-AD55: a shared-formula member without a primary in a blocked array's way
// ---------------------------------------------------------------------------------------------------------------

describe('R8A-B2 / ASM-AD55: an orphan member of a shared formula in the way of an array', () => {
    for (const how of ['the array written by the author', 'the orphan made by removing its primary\'s row']) {
        it(`${how}: the author, a replica, a joiner and a fresh Univer show the same`, async () => {
            // (a) B3 a member whose group has no primary anywhere, A3 = SEQUENCE(1,3) written over it; (b) B2 the primary of
            // B2:B3, A3 = SEQUENCE(1,2) blocked by the member B3, then row 2 removed by an application's own mutation: the
            // member, now B2, has no primary, and the array, now A2, still runs into it. Readers of the orphan in both
            const base = how.startsWith('the array')
                ? { 1: { 1: { v: 1, t: 2 } }, 2: { 1: { si: 'g1' } }, 5: { 0: { f: '=TYPE(B3)' }, 1: { f: '=COUNTA(B3)' } } }
                : { 1: { 1: { f: '=A2+1', si: 'g1' } }, 2: { 0: { f: '=SEQUENCE(1,2)' }, 1: { si: 'g1' } }, 5: { 0: { f: '=TYPE(B2)' }, 1: { f: '=COUNTA(B2)' } } };
            const doc = docOf({ s1: { rowCount: 10, columnCount: 6, cellData: base } });
            const a = joiner(doc);
            const b = joiner(doc);
            await settled(a.h, b.h);
            if (how.startsWith('the array')) {
                await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 0), value: { f: '=SEQUENCE(1,3)' } });
            } else {
                a.h.commands.syncExecuteCommand('sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) });
            }
            await settled(a.h, b.h);
            pass(a, b);
            const c = joiner(a.ed.model);
            const { failed } = await oracle(a, b, c);
            expect(failed).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// reviewer A's QA1 / M2: an array state capture has not seen (the creator's engine computed before the editor came)
// ---------------------------------------------------------------------------------------------------------------

describe('QA1 / REQ-AD104 / REQ-AD113: the creator\'s engine computed the arrays before the editor was made', () => {
    const shapes: Array<[string, Record<number, Record<number, unknown>>]> = [
        ['two arrays that cross', { 0: { 1: { f: '=SEQUENCE(3,1)' } }, 1: { 0: { f: '=SEQUENCE(1,3)' } }, 5: { 0: { f: '=SUM(A1:C3)' } } }],
        ['ref over a value in the way', { 0: { 1: { f: '=SEQUENCE(3)', ref: 'B1:B3' } }, 1: { 1: { v: 5, t: 2 } } }],
        ['an array whose primary lies in another\'s range', { 2: { 2: { f: '=SEQUENCE(2,2)' }, 3: { f: '=SEQUENCE(2,2,10)' } }, 6: { 0: { f: '=SUM(C3:E4)' } } }],
    ];
    for (const [label, cellData] of shapes) {
        it(`${label}: the creator, a joiner and a fresh Univer show the same`, async () => {
            const h = track(headlessFromData(structuredClone(rawBook({}, { s1: { cellData } })) as never, { formula: true }));
            await settled(h);
            const c = editorOn(h);
            const doc = normalizeBook(readBook(h));
            c.ed.load(cloneBook(doc));
            const j = joiner(doc);
            const { failed, limited } = await oracle(c, j);
            expect(failed).toEqual([]);
            expect(limited).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// reviewer A's p02g: an imported array's ref, which no structure operation moves (a bare fresh Univer differs, LIM-AD32)
// ---------------------------------------------------------------------------------------------------------------

describe('REQ-AD113: an imported array with ref, then a row inserted above it (reviewer A\'s p02g)', () => {
    // the model keeps `ref` as content and no structure operation moves it (OT's extraction and structure); after the
    // insertion the array is at B2 and its ref still says B1:B3. A fresh Univer starts its array state from that ref
    // and shows nothing at B3, where the model holds 12; every client computes from no array state and shows the 12.
    // Known until round 9 (the round-8 record §8): the clients agreed, a fresh Univer differed. Since round 9 the oracle is
    // the stable result of the model (REQ-AD124, R9A-A2): it keeps the model's 12 (no write onto a cell that holds no
    // formula), as every client does; a bare Univer still differs (LIM-AD32)
    const cellData = { 0: { 0: { v: 10, t: 2 }, 1: { f: '=SEQUENCE(3)+A1', ref: 'B1:B3', v: 11, t: 2 } }, 1: { 1: { v: 12, t: 2 } }, 2: { 1: { v: 13, t: 2 } }, 5: { 1: { f: '=SUM(B1:B5)' } } };
    const run = async (who: 'creator' | 'joiner') => {
        const c = creator(rawBook({}, { s1: { rowCount: 10, columnCount: 4, cellData } }));
        const j = joiner(c.doc);
        await settled(c.h, j.h);
        const author = who === 'creator' ? c : j;
        await author.h.commands.executeCommand('sheet.command.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 3), direction: 0 });
        pass(author, who === 'creator' ? j : c);
        await settled(c.h, j.h);
        return oracle(c, j);
    };
    for (const who of ['creator', 'joiner'] as const) {
        it(`a row inserted by the ${who}: the clients show the same`, async () => {
            const { failed } = await run(who);
            expect(failed.filter((l) => /^c\d+~c\d+ /.test(l))).toEqual([]);
        });
        it(`a row inserted by the ${who}: each shows the stable result [REQ-AD124]`, async () => {
            const { failed } = await run(who);
            expect(failed).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// REQ-AD113 item 5: the spill a follow-up of the calculation from no state took away is put back (the simulation's seed
// 12259, the property's 71838, B's 921022)
// ---------------------------------------------------------------------------------------------------------------

describe('REQ-AD113 item 5 / ASM-AD58: a spill the follow-up of a calculation from no state took away is put back', () => {
    // the shape of the simulation's seed 12259: H4 = SEQUENCE(2,2) is blocked by H5; H5 = SEQUENCE(2,2) is the primary of
    // a shared formula whose members H6 and H7 block it; H6's array (H6:I7) is blocked by H7, whose array spills over
    // H7:I8; A13 reads I7, where H6's range and H7's spill cross. A fresh Univer shows H7's 2 at I7. The calculation
    // from no state shows it too; the engine copies the primary H5 (in H4's range, ASM-AD55), the capture drops that
    // copy and follows up, the engine computes H5's group again and H6's array alone, and clears H6:I7 in its array
    // data, I7 with it (ASM-AD58). Without the put-back every client showed nothing at I7 (on the adapters of round 7
    // they showed 2: a regression of the first round-8 fix)
    const doc = () =>
        docOf({
            s1: {
                rowCount: 16,
                columnCount: 12,
                cellData: { 3: { 7: { f: '=SEQUENCE(2,2)' } }, 4: { 7: { f: '=SEQUENCE(2,2)', si: 'S1' } }, 5: { 7: { si: 'S1' } }, 6: { 7: { si: 'S1' } }, 12: { 0: { f: '=I7' }, 1: { f: '=SUM(H7:I8)' } } },
            },
        });
    const events = {
        'loaded': async () => {},
        'a row inserted above by the other': async (a: Side, b: Side) => {
            await b.h.commands.executeCommand('sheet.command.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 1, 0, 11), direction: 0 });
            await settled(b.h);
            pass(b, a);
        },
        'a row removed above by the author': async (a: Side, b: Side) => {
            await a.h.commands.executeCommand('sheet.command.remove-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 11) });
            await settled(a.h);
            pass(a, b);
        },
        'a value written elsewhere': async (a: Side, b: Side) => {
            await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 5), value: { v: 1 } });
            await settled(a.h);
            pass(a, b);
        },
    } satisfies Record<string, (a: Side, b: Side) => Promise<void>>;
    for (const [name, event] of Object.entries(events)) {
        it(`${name}: every client shows what a fresh Univer shows`, async () => {
            const a = joiner(doc());
            const b = joiner(doc());
            await settled(a.h, b.h);
            await event(a, b);
            await settled(a.h, b.h);
            if (name === 'loaded' || name === 'a value written elsewhere') {
                const shown = (h: Headless) => [ws(h, 's1').getCell(6, 8)?.v, ws(h, 's1').getCell(12, 0)?.v];
                expect(shown(a.h), 'the author').toEqual([2, 2]);
                expect(shown(b.h), 'the other').toEqual([2, 2]);
            }
            const { failed } = await oracle(a, b);
            expect(failed).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// REQ-AD90 / ASM-AD60: a result the engine writes on a shared-formula member whose group has no primary in the sheet
// ---------------------------------------------------------------------------------------------------------------

describe('REQ-AD90 / ASM-AD60: a result on a member whose group has no primary is not taken, in an array\'s way or not', () => {
    // B's seed 630045 (sim.b.test.ts), under load: in a calculation from no state, one client's engine wrote `#SPILL!` as
    // the result of two members of a group whose primary had gone (the trace of the record §17: `prim=false
    // blocked=false`), on cells in no blocked array's range; the capture took them for formula results and that client
    // kept `#SPILL!` where the others and a fresh Univer show no value (or LIM-AD24's empty text). The engine's late
    // write is reproduced here as it came: a result mutation (`applyFormulaCalculationResult`) on the members, which
    // Univer executes (its own check of stale results, `isStaleFormulaResult`, compares the formula read with the cell's:
    // a member's is empty), the primary not among the formulas the run read (`sourceFormulaData`)
    const doc = () => docOf({ s1: { rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { si: 'S1' } }, 1: { 0: { v: 2, t: 2 }, 1: { si: 'S1' } }, 2: { 1: { f: '=SUM(B1:B2)' } } } } });
    for (const value of [{ v: '#SPILL!', t: 1 }, { v: 3, t: 2 }]) {
        it(`a late ${JSON.stringify(value.v)} on the members: every client shows what a fresh Univer shows`, async () => {
            const a = joiner(doc());
            const b = joiner(doc());
            await settled(a.h, b.h);
            a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 1: { ...value } }, 1: { 1: { ...value } } }, sourceFormulaData: { 0: { 1: { f: '', si: 'S1' } }, 1: { 1: { f: '', si: 'S1' } } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
            await settled(a.h, b.h);
            expect([ws(a.h, 's1').getCell(0, 1)?.v, ws(a.h, 's1').getCell(1, 1)?.v], 'the members').toEqual([undefined, undefined]);
            expect(pass(a, b), 'nothing replicated').toEqual([]);
            const { failed } = await oracle(a, b);
            expect(failed).toEqual([]);
        });
    }
});
