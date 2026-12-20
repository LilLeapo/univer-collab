/**
 * Regressions for the sixth-round review of the Univer adapters: the values Univer's formula engine shows. Every
 * replica, the author included, shows what a fresh Univer made from the model and computed by its own engine shows
 * (04 REQ-AD64, REQ-AD76; 10 LIM-1). Each test makes the event, lets the engines come to rest (`engineSettled`, not a
 * number of milliseconds), and compares the shown values (`getCell`, the array interceptor included) of the author, of
 * the replica, and of a fresh Univer made from the final model.
 *
 * Spec 04: REQ-AD84 and ASM-AD34 (the workbook resources dropped at load: R6A-A1, LIM-AD22), REQ-AD85 and ASM-AD35
 * (a full calculation at load: R6A-A2, LIM-AD18), REQ-AD93 and ASM-AD39 (a full calculation after a sheet is renamed,
 * inserted or removed: R6A-A4), REQ-AD90 (the cached results of orphan members: R6A-A5, B7), REQ-AD91 and ASM-AD37 (the
 * formula plugin's own rewrites told to the engine: R6A-A5; the formulas that refer to their own cell written again:
 * the simulation's seeds 12225, 9101, 12143), REQ-AD92 and ASM-AD38 (the engine's array state: R6A-A6, the former
 * LIM-AD15), REQ-AD78 and ASM-AD28 (a style that turns a formula's result into text: seed 12035), LIM-AD24 (what a
 * fresh Univer holds that no replica can: seed 12037). Spec 10: LIM-1, LIM-5, LIM-56, LIM-57, LIM-67, LIM-69.
 */
import type { Book, JsonObject, Op } from '@univer-collab/ot';
import { config as rxjsConfig } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { bookToJson, canon, cloneBook, emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { IResourceManagerService, UniverInstanceType } from '@univerjs/core';
import { IDefinedNamesService } from '@univerjs/engine-formula';
import { AutoFillCommand, MoveRangeCommand, RemoveRowByRangeCommand, RemoveSheetCommand, SetRangeValuesCommand, SetStyleCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { engineSettled, headless, headlessFromData, type Headless } from '../../testkit/src/headless';
import { readBook, UniverEditor } from '../src/index';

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
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const wbOf = (h: Headless) => h.instances.getUnit<any>(h.unitId);

function track(h: Headless): Headless {
    open.push(h);
    return h;
}
function editor(h: Headless): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never' });
    editors.push(ed);
    return ed;
}
interface Side {
    h: Headless;
    ed: UniverEditor;
}
function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}
/** A replica as an application makes one: a placeholder workbook with the formula plugin, loaded with the document (07). */
function replica(doc: Book): Side {
    const h = track(headless(placeholder(), { formula: true }));
    const ed = editor(h);
    ed.load(cloneBook(doc));
    return { h, ed };
}
/** A fresh Univer made from the model: what a joiner, or a reload, shows. */
const freshOf = (model: Book): Headless => track(headless(cloneBook(model), { formula: true }));
/** The operations of one side, applied by the other. */
function pass(from: Side, to: Side): Op[] {
    const ops = from.ed.flush();
    to.ed.apply(ops);
    return ops;
}
async function rest(...hs: Headless[]): Promise<void> {
    expect(await engineSettled(hs), 'the formula engines came to rest').toBe(true);
}
type Place = [sheet: string, r: number, c: number];
const shown = (h: Headless, places: readonly Place[]) => places.map(([s, r, c]) => canon((wbOf(h).getSheetBySheetId(s)?.getCell(r, c)?.v ?? null) as never));

/** After the event: author, replica and a fresh Univer made from the author's model show the same, and the models agree. */
async function agree(a: Side, b: Side, places: readonly Place[]): Promise<void> {
    await rest(a.h, b.h);
    expect(state(a.ed.model)).toBe(state(b.ed.model));
    const f = freshOf(a.ed.model);
    await rest(a.h, b.h, f);
    const want = shown(f, places);
    expect({ author: shown(a.h, places), replica: shown(b.h, places) }).toEqual({ author: want, replica: want });
    expect([...a.ed.flush(), ...b.ed.flush()]).toEqual([]);
}

function bookOf(sheets: Record<string, { name?: string; rows?: number; cols?: number; cells?: Record<number, Record<number, unknown>> }>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [id, s] of Object.entries(sheets)) {
        b.sheets.set(id, extractSheet({ name: s.name ?? id.toUpperCase(), rowCount: s.rows ?? 10, columnCount: s.cols ?? 6, cellData: (s.cells ?? {}) as never }));
        b.order.push(id);
    }
    return b;
}

// ---------------------------------------------------------------------------------------------------------------
// R6A-A1: workbook resources a raw workbook brings (REQ-AD84, ASM-AD34, LIM-AD22, LIM-67)
// ---------------------------------------------------------------------------------------------------------------

const RESOURCES = [
    { name: 'SHEET_DEFINED_NAME_PLUGIN', data: JSON.stringify({ n1: { id: 'n1', name: 'Rate', formulaOrRefString: 'S1!$A$1' } }) },
    { name: 'SHEET_RANGE_PROTECTION_PLUGIN', data: JSON.stringify({ s1: [{ id: 'r1', permissionId: 'p2', name: 'r', unitType: 3, unitId: 'wb', subUnitId: 's1', ranges: [range(0, 0, 0, 0)] }] }) },
    { name: 'SHEET_WORKSHEET_PROTECTION_PLUGIN', data: JSON.stringify({ wb: [{ permissionId: 'p1', name: 'S2', unitType: 2, unitId: 'wb', subUnitId: 's2' }] }) },
    { name: 'SHEET_WORKSHEET_PROTECTION_POINT_PLUGIN', data: JSON.stringify({ wb: [{ unitId: 'wb', subUnitId: 's2', permissionId: 'p3' }] }) },
    { name: 'SHEET_RANGE_THEME_MODEL_PLUGIN', data: JSON.stringify({ rangeThemeStyleRuleMap: { t1: { rangeInfo: { range: range(0, 2, 0, 2), unitId: 'wb', subUnitId: 's1' }, themeName: 'default-1' } }, rangeThemeStyleMapJson: {} }) },
    { name: 'SOME_PLUGIN_THIS_UNIVER_DOES_NOT_HAVE', data: '{"x":1}' },
];
function rawBook(extra: Record<string, unknown>, s1: Record<number, Record<number, unknown>>): JsonObject {
    return {
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1', 's2'], styles: {},
        sheets: { s1: { id: 's1', name: 'S1', rowCount: 12, columnCount: 6, cellData: s1 }, s2: { id: 's2', name: 'S2', rowCount: 4, columnCount: 4, cellData: {} } },
        ...extra,
    } as unknown as JsonObject;
}
/** What each resource hook of the sheets holds for the workbook, empty lists and maps left out (they hold nothing). */
function hooksOf(h: Headless): Record<string, unknown> {
    const prune = (x: unknown): unknown => {
        if (Array.isArray(x)) return x.length ? x.map(prune) : undefined;
        if (x && typeof x === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(x)) {
                const p = prune(v);
                if (p !== undefined) out[k] = p;
            }
            return Object.keys(out).length ? out : undefined;
        }
        return x;
    };
    const hooks = (h.univer.__getInjector().get(IResourceManagerService) as any).getAllResourceHooks() as any[];
    const out: Record<string, unknown> = {};
    for (const k of hooks) {
        if (!k.businesses.includes(UniverInstanceType.UNIVER_SHEET)) continue;
        const json = k.toJson(h.unitId);
        out[k.pluginName] = prune(json ? JSON.parse(json) : null) ?? null;
    }
    return out;
}

describe('R6A-A1 / REQ-AD84 / ASM-AD34 / LIM-67: load leaves the creator no workbook resource the model does not carry', () => {
    it('a defined name, protection rules and points, a range theme and an unknown plugin\'s data: dropped at load; the creator shows what a joiner shows, before and after an edit', async () => {
        const creator = track(headlessFromData(rawBook({ resources: RESOURCES }, { 0: { 0: { v: 21, t: 2 }, 1: { f: '=Rate*2' } } }), { formula: true }));
        const ed = editor(creator);
        await rest(creator);
        expect(shown(creator, [['s1', 0, 1]]), 'the defined name works in the raw workbook').toEqual(['42']);
        const doc = normalizeBook(readBook(creator));
        ed.load(doc);
        const a = { h: creator, ed };
        const b = replica(doc);
        await agree(a, b, [['s1', 0, 1]]);
        expect(shown(creator, [['s1', 0, 1]])).toEqual(['"#NAME?"']);
        // nothing of them is left: the names, the hooks' data, the snapshot's list
        const names = creator.univer.__getInjector().get(IDefinedNamesService).getDefinedNameMap('wb');
        expect(Object.keys(names ?? {})).toEqual([]);
        const fresh = freshOf(doc);
        expect(hooksOf(creator)).toEqual(hooksOf(fresh));
        expect(wbOf(creator).getSnapshot().resources ?? []).toEqual([]);
        // and after an edit of the cell the name referred to
        await creator.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 3 } });
        pass(a, b);
        await agree(a, b, [['s1', 0, 0], ['s1', 0, 1]]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-A2: load ends with a full calculation (REQ-AD85, ASM-AD35, LIM-AD18)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-A2 / REQ-AD85 / ASM-AD35 / LIM-AD18: every load ends with what a fresh Univer computes', () => {
    it('a sheet order with an id of no sheet: Univer\'s first calculation fails at creation; after load the creator shows the joiner\'s values', async () => {
        const own: unknown[] = [];
        rxjsConfig.onUnhandledError = (e: unknown) => {
            own.push(e);
        };
        try {
            const creator = track(headlessFromData(rawBook({ sheetOrder: ['s1', 's2', 'ghost'] }, { 0: { 0: { f: '=1+1' }, 1: { f: '=DATE(2024,1,1)' } }, 1: { 0: { v: 5, t: 2 }, 1: { f: '=A2*2' } } }), { formula: true }));
            const ed = editor(creator);
            await rest(creator);
            const doc = normalizeBook(readBook(creator));
            ed.load(doc);
            const a = { h: creator, ed };
            const b = replica(doc);
            const places: Place[] = [['s1', 0, 0], ['s1', 0, 1], ['s1', 1, 1]];
            await agree(a, b, places);
            expect(shown(creator, places)).toEqual(['2', '45292', '10']);
        } finally {
            rxjsConfig.onUnhandledError = null;
        }
        // Univer's own failure at creation (ASM-AD27), before any adapter code runs; nothing else is accepted
        expect(own.filter((e) => !(e instanceof TypeError))).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-A4: sheet names and the sheet list (REQ-AD93, ASM-AD39)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-A4 / REQ-AD93 / ASM-AD39: after a sheet is renamed, inserted or removed, locally or remotely, every engine computes the references anew', () => {
    const names = (a2?: unknown) => bookOf({ s1: { name: 'Tab1', cells: a2 ? { 1: { 0: a2 } } : {} }, s2: { name: 'Tab2' }, s3: { name: 'Tab3', cells: { 0: { 0: { v: 5, t: 2 } } } } });
    const refer = (s: Side, f: string) => s.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(1, 0), value: { f } });
    const exchange = (a: Side, b: Side) => {
        const oa = a.ed.flush();
        const ob = b.ed.flush();
        a.ed.apply(ob);
        b.ed.apply(oa);
    };

    it('one replica refers to Tab3 while the other renames it: both show the reference broken, as a fresh Univer does', async () => {
        const doc = names();
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await refer(b, '=Tab3!A1+1');
        await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: a.h.unitId, subUnitId: 's3', name: 'Plan' });
        await rest(a.h, b.h);
        exchange(a, b);
        await agree(a, b, [['s1', 1, 0]]);
    });

    it('one replica refers to Tab3 while the other removes it', async () => {
        const doc = names();
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await refer(b, '=Tab3!A1+1');
        await a.h.commands.executeCommand(RemoveSheetCommand.id, { unitId: a.h.unitId, subUnitId: 's3' });
        await rest(a.h, b.h);
        exchange(a, b);
        await agree(a, b, [['s1', 1, 0]]);
    });

    it('a formula refers to a sheet no sheet is named after; a sheet is renamed to that name: author and replica compute it', async () => {
        const doc = names({ f: '=Plan!A1+1' });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await b.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: b.h.unitId, subUnitId: 's3', name: 'Plan' });
        pass(b, a);
        await agree(a, b, [['s1', 1, 0]]);
        expect(shown(a.h, [['s1', 1, 0]])).toEqual(['6']);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-A5: shared formulas at the author (REQ-AD90, REQ-AD91, ASM-AD37, LIM-5, LIM-56)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-A5 / REQ-AD90 / REQ-AD91 / LIM-5 / LIM-56: the author of an edit to a shared formula shows what the others show', () => {
    // C7 = A2+1, filled down to C8:C9 by the author: C8 the primary of the group, C9 its member
    const group = () => bookOf({ s1: { rows: 12, cells: { 1: { 0: { v: 5, t: 2 }, 4: { v: 40, t: 2 } }, 6: { 2: { f: '=A2+1' } } } } });
    for (const [label, from] of [['an empty cell', at(1, 5)], ['a value', at(1, 4)]] as const) {
        for (const mover of ['author', 'replica'] as const) {
            it(`${label} moved onto the primary by the ${mover === 'author' ? 'one who filled' : 'other replica'}: the member shows no value anywhere`, async () => {
                const doc = group();
                const a = replica(doc);
                const b = replica(doc);
                await rest(a.h, b.h);
                await a.h.commands.executeCommand(AutoFillCommand.id, { unitId: a.h.unitId, subUnitId: 's1', sourceRange: at(6, 2), targetRange: range(7, 8, 2, 2), applyType: 'COPY' });
                pass(a, b);
                await rest(a.h, b.h);
                const [m, o] = mover === 'author' ? [a, b] : [b, a];
                await m.h.commands.executeCommand(MoveRangeCommand.id, { fromUnitId: m.h.unitId, fromSubUnitId: 's1', toUnitId: m.h.unitId, toSubUnitId: 's1', fromRange: from, toRange: at(7, 2) });
                pass(m, o);
                await agree(a, b, [['s1', 7, 2], ['s1', 8, 2]]);
            });
        }
    }

    it('a group whose two cells have formulas of their own; a value written into one: the formula the plugin gives the other is computed at the author', async () => {
        const doc = bookOf({ s1: { rows: 12, cols: 9, cells: { 0: { 0: { v: 1, t: 2 } }, 2: { 7: { f: '=IF(A1>1,"big","small")', si: 'q1' } }, 7: { 7: { f: '=INDIRECT("A1")', si: 'q1' } } } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(7, 7), value: { v: 2 } });
        pass(a, b);
        await agree(a, b, [['s1', 2, 7], ['s1', 7, 7]]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R6A-A6: the engine's array state at the author (REQ-AD92, ASM-AD38)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-A6 / REQ-AD92 / ASM-AD38: the array state the engine keeps holds only arrays whose primary holds a formula', () => {
    const arrays = (s1: Record<number, Record<number, unknown>>, s2: Record<number, Record<number, unknown>> = {}) => bookOf({ s1: { cells: s1 }, s2: { rows: 6, cols: 4, cells: s2 } });
    for (const blocked of [false, true]) {
        it(`an array${blocked ? ' blocked by a styled cell' : ''} moved to another sheet, a sum over its old place: the author shows the fresh values`, async () => {
            const doc = arrays({ 0: { 1: { v: 3.5, t: 2 } }, 3: { 2: { f: '=SEQUENCE(2,2)' }, ...(blocked ? { 3: { s: { bl: 1 } } } : {}) } }, { 0: { 1: { f: '=SUM(S1!A1:C5)' } } });
            const a = replica(doc);
            const b = replica(doc);
            await rest(a.h, b.h);
            await a.h.commands.executeCommand(MoveRangeCommand.id, { fromUnitId: a.h.unitId, fromSubUnitId: 's1', toUnitId: a.h.unitId, toSubUnitId: 's2', fromRange: range(2, 3, 1, 2), toRange: range(2, 3, 2, 3) });
            pass(a, b);
            await agree(a, b, [['s1', 3, 2], ['s1', 3, 3], ['s1', 4, 2], ['s1', 4, 3], ['s2', 0, 1], ['s2', 3, 3], ['s2', 3, 4]]);
        });
    }

    it('an array filled across, then values written over the copies and its spill: the author shows the fresh values', async () => {
        const doc = arrays({ 6: { 2: { f: '=SEQUENCE(2,2)' } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await a.h.commands.executeCommand(AutoFillCommand.id, { unitId: a.h.unitId, subUnitId: 's1', sourceRange: at(6, 2), targetRange: range(6, 6, 3, 5), applyType: 'COPY' });
        await rest(a.h);
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's1', value: { 6: { 3: { v: 'b' }, 4: { v: 1 }, 5: { v: '007' } }, 7: { 3: { f: '=SUM(A1:B2)' }, 4: { v: '' }, 5: { v: 'TRUE' } } } });
        pass(a, b);
        await agree(a, b, [['s1', 6, 2], ['s1', 6, 3], ['s1', 6, 4], ['s1', 7, 2], ['s1', 7, 3], ['s1', 7, 4]]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The simulation's seed 12035 (R6A-B5): a number format that turns a formula's result into text
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B5 seed 12035 / REQ-AD78 / ASM-AD28: a style written onto a formula cell leaves its result as the engine computed it', () => {
    // a text format turns the cached result 0 into "0" (sheets 1.6.3 `getCellType`); the engine computes most formulas
    // again and writes 0 back, but never one that refers to its own cell (x14, x16), and a fresh Univer shows 0
    for (const [label, formula] of [['a formula that refers to its own cell', '=B1*2'], ['a formula that refers to another cell', '=A1*2']] as const) {
        for (const by of ['author', 'replica'] as const) {
            it(`${label}, a text format set by the ${by === 'author' ? 'author (SetStyleCommand)' : 'author and applied by the replica'}: every Univer shows the number`, async () => {
                const doc = bookOf({ s1: { cells: { 0: { 1: { f: formula } } } } });
                const a = replica(doc);
                const b = replica(doc);
                await rest(a.h, b.h);
                await a.h.commands.executeCommand(SetStyleCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(0, 1), style: { type: 'n', value: { pattern: '@' } } });
                pass(a, b);
                await agree(a, b, [['s1', 0, 1]]);
                expect(shown(by === 'author' ? a.h : b.h, [['s1', 0, 1]])).toEqual(['0']);
            });
        }
    }
});

// ---------------------------------------------------------------------------------------------------------------
// The simulation's seed 12037 (R6A-B5): what a fresh Univer holds that no replica can (LIM-AD24, LIM-69)
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B5 seed 12037 / LIM-AD24 / LIM-69: an empty text a fresh Univer puts on a styled cell inside a blocked array', () => {
    it('pinned: a fresh Univer made from the model holds "" there; replicas that reached the model by load and edits hold nothing, alike', async () => {
        // SEQUENCE in B4 is blocked by the value in C5; B5, inside its range, has a style and nothing else
        // E1 and E2 ask whether B5 is blank and whether it is text
        const doc = bookOf({ s1: { cells: { 0: { 4: { f: '=ISBLANK(B5)' } }, 1: { 4: { f: '=ISTEXT(B5)' } }, 3: { 1: { f: '=SEQUENCE(2,2)' } }, 4: { 2: { v: 1, t: 2 } } } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await a.h.commands.executeCommand(SetStyleCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(4, 1), style: { type: 'fs', value: 14 } });
        pass(a, b);
        await rest(a.h, b.h);
        const f = freshOf(a.ed.model);
        const again = replica(a.ed.model);
        await rest(a.h, b.h, f, again.h);
        expect(state(a.ed.model)).toBe(state(b.ed.model));
        const place: Place[] = [['s1', 4, 1]];
        // B4 shows #SPILL! everywhere; at B5 the fresh Univer alone holds an empty text (it shows as nothing, as no value does)
        expect(shown(f, [['s1', 3, 1]])).toEqual(shown(a.h, [['s1', 3, 1]]));
        expect({ author: shown(a.h, place), replica: shown(b.h, place), loaded: shown(again.h, place), fresh: shown(f, place) }).toEqual({ author: ['null'], replica: ['null'], loaded: ['null'], fresh: ['""'] });
        // what formulas that read B5 show: the same everywhere (ISBLANK true, ISTEXT false): the empty text the fresh Univer
        // holds is seen neither on the screen nor through these two
        const asks: Place[] = [['s1', 0, 4], ['s1', 1, 4]];
        expect({ author: shown(a.h, asks), replica: shown(b.h, asks), loaded: shown(again.h, asks), fresh: shown(f, asks) }).toMatchInlineSnapshot(`
          {
            "author": [
              "1",
              "0",
            ],
            "fresh": [
              "1",
              "0",
            ],
            "loaded": [
              "1",
              "0",
            ],
            "replica": [
              "1",
              "0",
            ],
          }
        `);
        // the loaded replica ended its load with a full calculation (REQ-AD85): that does not make it either (x15)
        expect([...a.ed.flush(), ...b.ed.flush(), ...again.ed.flush()]).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The simulation's seed 12051 (R6A-B5): the primary of a shared formula removed with its row
// ---------------------------------------------------------------------------------------------------------------

describe('R6A-B5 seed 12051 / REQ-AD90 / LIM-5: the row of a shared formula\'s primary removed, locally or remotely', () => {
    for (const how of ['the removal mutation (an application\'s)', 'RemoveRowByRangeCommand'] as const) {
        it(`by ${how}: the members left without a primary show no value anywhere, as in a fresh Univer`, async () => {
            const doc = bookOf({ s1: { cells: { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 1: { 0: { v: 3, t: 2 }, 2: { f: '=SUM(A1:B2)' } } } } });
            const a = replica(doc);
            const b = replica(doc);
            await rest(a.h, b.h);
            await a.h.commands.executeCommand(AutoFillCommand.id, { unitId: a.h.unitId, subUnitId: 's1', sourceRange: at(1, 2), targetRange: range(2, 4, 2, 2), applyType: 'NO_FORMAT' });
            pass(a, b);
            await rest(a.h, b.h);
            expect(shown(a.h, [['s1', 2, 2]])).not.toEqual(['null']);
            // the fill made C3 the primary of the group (C4, C5 its members); C3's row goes
            expect(wbOf(a.h).getSheetBySheetId('s1').getCellRaw(2, 2)?.f).toBeTruthy();
            if (how === 'RemoveRowByRangeCommand') await a.h.commands.executeCommand(RemoveRowByRangeCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: range(2, 2, 0, 5) });
            else a.h.commands.syncExecuteCommand('sheet.mutation.remove-rows', { unitId: a.h.unitId, subUnitId: 's1', range: range(2, 2, 0, 5) });
            pass(a, b);
            await agree(a, b, [['s1', 1, 2], ['s1', 2, 2], ['s1', 3, 2]]);
        });
    }

    it('by the removal mutation while the engine computes the group: its results, written afterwards where the cells were, do not land on the orphans', async () => {
        const doc = bookOf({ s1: { cells: { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 1: { 0: { v: 3, t: 2 }, 2: { f: '=SUM(A1:B2)' } } } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        // the row of the primary goes the moment the calculation of the fill starts: the engine computes the old cells
        let armed = true;
        const off = a.h.commands.onCommandExecuted((info) => {
            if (!armed || info.id !== 'formula.mutation.set-formula-calculation-start') return;
            armed = false;
            queueMicrotask(() => a.h.commands.syncExecuteCommand('sheet.mutation.remove-rows', { unitId: a.h.unitId, subUnitId: 's1', range: range(2, 2, 0, 5) }));
        });
        await a.h.commands.executeCommand(AutoFillCommand.id, { unitId: a.h.unitId, subUnitId: 's1', sourceRange: at(1, 2), targetRange: range(2, 4, 2, 2), applyType: 'NO_FORMAT' });
        await rest(a.h);
        off.dispose();
        expect(armed).toBe(false);
        pass(a, b);
        await agree(a, b, [['s1', 1, 2], ['s1', 2, 2], ['s1', 3, 2]]);
    });
});

describe('R6A-B5 seed 12225 / REQ-AD91 / ASM-AD35: a formula that refers to its own cell is computed again at the end of each calculation', () => {
    it('inside the spill of an array, then a column removed before both: author, replica and a joiner show what a fresh Univer shows', async () => {
        // SEQUENCE(1,2) in C2 spills into D2; =SUM(B1:D2) written into D2 refers to D2 itself (x16: Univer computes such a
        // formula when it is new and never again, not even in a full calculation); then column A goes, by a removal mutation
        const doc = bookOf({ s1: { cells: { 1: { 2: { f: '=SEQUENCE(1,2)' } } } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(1, 3), value: { f: '=SUM(B1:D2)' } });
        pass(a, b);
        await rest(a.h, b.h);
        a.h.commands.syncExecuteCommand('sheet.mutation.remove-col', { unitId: a.h.unitId, subUnitId: 's1', range: range(0, 9, 0, 0) });
        pass(a, b);
        await rest(a.h, b.h);
        const f = freshOf(a.ed.model);
        // a replica that joins now: its load writes the formula, which is new to its engine
        const joiner = replica(a.ed.model);
        await rest(a.h, b.h, f, joiner.h);
        expect(state(a.ed.model)).toBe(state(b.ed.model));
        const places: Place[] = [['s1', 1, 1], ['s1', 1, 2]];
        const want = shown(f, places);
        // before the fix: author and replica ['"#SPILL!"', '"#SPILL!"'], joiner and fresh ['"#SPILL!"', '""']
        expect(want).toEqual(['"#SPILL!"', '""']);
        expect({ author: shown(a.h, places), replica: shown(b.h, places), joiner: shown(joiner.h, places) }).toEqual({ author: want, replica: want, joiner: want });
        expect([...a.ed.flush(), ...b.ed.flush(), ...joiner.ed.flush()]).toEqual([]);
    });

    it('a shared formula whose cells refer to their own: its primary is written again with its group, which stays as it is (the simulation\'s seeds 9101, 12143)', async () => {
        const doc = bookOf({ s1: { cells: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 }, 1: { f: '=SUM(A1:B2)' } } } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        // B2 filled down to B5: one group, B2 its primary; every cell of it refers to its own
        await a.h.commands.executeCommand(AutoFillCommand.id, { unitId: a.h.unitId, subUnitId: 's1', sourceRange: at(1, 1), targetRange: range(2, 4, 1, 1), applyType: 'NO_FORMAT' });
        pass(a, b);
        await rest(a.h, b.h);
        expect(wbOf(a.h).getSheetBySheetId('s1').getCellRaw(2, 1)?.si).toBeTruthy();
        await b.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: b.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 7 } });
        pass(b, a);
        await rest(a.h, b.h);
        // the group in Univer is the group of the model, at both
        expect(state(readBook(a.h))).toBe(state(a.ed.model));
        expect(state(readBook(b.h))).toBe(state(b.ed.model));
        await agree(a, b, [['s1', 1, 1], ['s1', 2, 1], ['s1', 3, 1], ['s1', 4, 1]]);
    });

    it('an input of the formula changed afterwards: the formula is computed on it, as in a fresh Univer; nothing is sent for it', async () => {
        // =B1*2+A1 in B1 refers to B1; A1 changes later, by the author and then by the replica
        const doc = bookOf({ s1: { cells: { 0: { 1: { f: '=B1*2+A1' } } } } });
        const a = replica(doc);
        const b = replica(doc);
        await rest(a.h, b.h);
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 3 } });
        expect(pass(a, b).map((o) => o.t)).toEqual(['cells.set']);
        await rest(a.h, b.h);
        await b.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: b.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 5 } });
        expect(pass(b, a).map((o) => o.t)).toEqual(['cells.set']);
        await agree(a, b, [['s1', 0, 1]]);
    });
});

