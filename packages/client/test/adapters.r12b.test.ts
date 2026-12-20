/**
 * Round 12 of the Univer adapters, reviewer B (the triage record `2026-12-12-r12-triage-adapters`, §15 on): the formulas
 * the engine never ends kept from it (R12A-B5, REQ-AD144); a calculation that never ends detected, reported and waited
 * for no more (REQ-AD145); the quiet time never shorter than the engine's debounce (R12A-B7, REQ-AD146); an editor that
 * gave the runtime's place up starts no calculation and is settled (R12A-B1, R12A-B2, REQ-AD147); `volatileReach` reads
 * as the engine reads (R12A-B3); the killers of reviewer B's surviving mutants (R12A-B8). Each test of a finding was
 * written to fail on the code of round 12 as reviewed (`UC_ORIG=client` or `UC_ORIG=all`, the fix's own config); the
 * failing lines are quoted in the record.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType } from '@univerjs/core';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { RemoveColCommand, RemoveRowCommand, RemoveSheetCommand, SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { AdapterError, UniverEditor } from '../src/index';
import { engineSettled, headless, workbookData } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { volatileReach } from '../../testkit/src/volatile';
import { heldSheets, killing } from '../src/univer/kept';
import { bringsRuns, ENGINE_DEBOUNCE_MS, needsRuns, Stable } from '../src/univer/stable';
import { CALCULATION_START, SET_ARRAYS } from '../src/univer/engine';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // a Univer disposed with the test's own
        }
    }
});

const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1: A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`, F2 `=SUM(A1:A3)`, F3 `=D3+1` (a reader of D3), F4 `=ISBLANK(D3)`; Tab2 the same values. */
function doc(extra: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A3)' };
    d[2]![5] = { f: '=D3+1' };
    d[3]![5] = { f: '=ISBLANK(D3)' };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 8, cellData: d } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d2[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

interface Side {
    h: Headless;
    ed: UniverEditor;
}

function joiner(book: Book, opts: ConstructorParameters<typeof UniverEditor>[1] = {}): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed };
}

const cell = (s: Side, r: number, c: number, sheet = 's1'): string => {
    const ws = s.h.instances.getUnit<any>(s.h.unitId, UniverInstanceType.UNIVER_SHEET).getSheetBySheetId(sheet);
    const x = ws.getCellMatrix().getValue(r, c);
    return x === null || x === undefined ? '-' : `${x.v ?? '-'}${x.f ? ` (${x.f})` : ''}`;
};
const write = (s: Side, r: number, c: number, value: unknown) => {
    s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(r, c), value });
    return s.ed.flush();
};
/** What each side shows against the oracle made from its model (REQ-AD124), at rest. */
async function againstOracle(...sides: Side[]): Promise<string[]> {
    const out: string[] = [];
    for (const [i, s] of sides.entries()) {
        const { h: o } = await stableFresh(cloneBook(s.ed.model));
        open.push(o);
        out.push(...shownDiff(shownState(o), shownState(s.h), 8).map((x) => `side ${i}: ${x}`));
    }
    return out;
}

/** Every unhandled rejection of the test process (the engine's exception reaches none when it is kept from it). */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push(String((e as Error)?.message ?? e)));

const TYPED = [
    '=LOOKUP(2,A1:A6,5)',
    '=LOOKUP(2,A1:A6,"x")',
    '=LOOKUP(2,A1:A3,SUM(B1:B3))',
    '=SWITCH()',
    '=TRANSPOSE(Nope!A1:A3)',
    '=LOOKUP(2,A1:A3,)',
    '=LOOKUP(2,A1:A3,#N/A)',
    '=LOOKUP(2,A1:A3,{1,2,3})',
    '=LOOKUP(2,A:A,2)',
    '=LOOKUP(2,A1:A3,B1:B3*1)',
    '=LOOKUP(2,A1:A3,-B1:B3)',
    '=LOOKUP(2,A1:A3,B1:B3 B2:B3)',
    '=LOOKUP(2,A1:A3,(B1:B3,C1:C3))',
    '=1+lookup(2,a1:a3,5)',
    '=_xlfn.SWITCH()',
    '=switch ()',
    // found by the scans x06, x07 of this round (beyond reviewer B's x02)
    '=LOOKUP(2,A1,5)',
    '=LOOKUP(2,A1:A3,myName)',
    '=LOOKUP(2,A1:A3,INDIRECT("zzz"))',
    '=CEILING(A1:A3,Nope!B:B)',
    '=AVERAGEIF(A1:A3,nope!B1:B3)',
    '=TRANSPOSE(INDIRECT("Nope!A1:A3"))',
    '=DROP("","")',
    '=DROP(A1*1,0)',
];

describe('R12A-B5: the formulas the engine never ends are kept from it; the clients come to rest on the stable result [REQ-AD144, ASM-AD96, ASM-AD97, LIM-AD43]', () => {
    for (const f of TYPED) {
        it(`typed ${f}: both clients and a joiner come to rest, follow a later edit, show nothing in its cell, and agree with the oracle`, async () => {
            rejections.length = 0;
            const A = joiner(doc());
            const B = joiner(doc());
            expect(await engineSettled([A.h, B.h])).toBe(true);
            B.ed.apply(write(A, 2, 3, { f }));
            expect(await engineSettled([A.h, B.h], 4000), 'both at rest after the formula').toBe(true);
            B.ed.apply(write(A, 0, 0, { v: 99, t: 2 }));
            expect(await engineSettled([A.h, B.h], 4000), 'both at rest after A1 := 99').toBe(true);
            // the kept cell shows no value, and reads as an empty cell (LIM-AD43)
            expect([cell(A, 0, 5), cell(B, 0, 5), cell(A, 2, 3), cell(B, 2, 3), cell(A, 2, 5), cell(B, 2, 5)]).toEqual([
                '100 (=A1+1)', '100 (=A1+1)', `- (${f})`, `- (${f})`, '1 (=D3+1)', '1 (=D3+1)',
            ]);
            const C = joiner(cloneBook(A.ed.model));
            expect(await engineSettled([C.h], 4000), 'a joiner at rest').toBe(true);
            expect(await againstOracle(A, B, C)).toEqual([]);
            expect(rejections.filter((x) => /getRangeData|isError|reading '0'/.test(x))).toEqual([]);
        });
    }

    for (const [what, run, kept] of [
        ['the column of the result vector', (s: Side) => s.h.commands.executeCommand(RemoveColCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: { startRow: 0, endRow: 9, startColumn: 1, endColumn: 1 } }), [2, 2]],
        ['the rows of the result vector', (s: Side) => s.h.commands.executeCommand(RemoveRowCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: { startRow: 6, endRow: 7, startColumn: 0, endColumn: 7 } }), [2, 3]],
        ['the sheet of the result vector', (s: Side) => s.h.commands.executeCommand(RemoveSheetCommand.id, { unitId: s.h.unitId, subUnitId: 's2' }), [2, 3]],
    ] as const) {
        it(`a removal of ${what} (Univer writes #REF! for it): both clients and a joiner come to rest, follow a later edit and agree with the oracle`, async () => {
            rejections.length = 0;
            const lookup = what.includes('sheet') ? '=LOOKUP(2,A1:A3,Tab2!B1:B3)' : what.includes('rows') ? '=LOOKUP(2,A1:A2,A7:A8)' : '=LOOKUP(3,A1:A6,B1:B6)';
            const base = doc({ 2: { 3: { f: lookup } }, 6: { 0: { v: 7, t: 2 } }, 7: { 0: { v: 8, t: 2 } } });
            const A = joiner(base);
            const B = joiner(base);
            expect(await engineSettled([A.h, B.h])).toBe(true);
            expect(await run(A)).toBe(true);
            B.ed.apply(A.ed.flush());
            expect(await engineSettled([A.h, B.h], 4000), 'both at rest after the removal').toBe(true);
            const f = (A.h.instances.getUnit<any>(A.h.unitId, UniverInstanceType.UNIVER_SHEET).getSheetBySheetId('s1').getCellMatrix().getValue(kept[0], kept[1]) as { f?: string }).f;
            expect(f).toMatch(/#REF!/);
            B.ed.apply(write(A, 0, 0, { v: 99, t: 2 }));
            expect(await engineSettled([A.h, B.h], 4000), 'both at rest after A1 := 99').toBe(true);
            expect([cell(A, 0, what.includes('column') ? 4 : 5), cell(B, 0, what.includes('column') ? 4 : 5)]).toEqual(['100 (=A1+1)', '100 (=A1+1)']);
            const C = joiner(cloneBook(A.ed.model));
            expect(await engineSettled([C.h], 4000), 'a joiner at rest').toBe(true);
            expect(await againstOracle(A, B, C)).toEqual([]);
            expect(rejections.filter((x) => /getRangeData/.test(x))).toEqual([]);
        });
    }

    it('the shapes, on the text: kept are the ones the engine never ends (scans x06, x07); formulas it computes are not [REQ-AD144, ASM-AD97]', () => {
        const sheets = heldSheets(['Tab1', 'Tab2', 'My Tab']);
        // each of these the engine never ends (x06, x07: a bare Univer), or may never end, by what a call returns
        const kills = [
            ...TYPED, '=LOOKUP(3,A1:A6,#REF!)', '=LOOKUP(2,Tab2!A1:A3,Tab2!#REF!)', '=IF(TRUE,LOOKUP(2,A1:A3,5),0)', '=lookup (2, A1:A3, TRUE)', '=LOOKUP(2,OFFSET(A1,0,0,3),5)',
            '=LOOKUP(2,A1,5)', '=LOOKUP(2,A1:A3,myName)', '=LOOKUP(2,A1:A3,Nope!B1)', '=LOOKUP(2,A1:A3,[Other]Tab2!B1:B3)', '=LOOKUP(2,A1:A3,B1048577)', '=LOOKUP(2,A1:A3,XFE1)',
            '=LOOKUP(2,A1:A3,Table1[Col])', '=LOOKUP(2,A1:A3,INDEX(B1:C3,0,5))', '=LOOKUP(2,A1:A3,B1:B3:C1)', '=LOOKUP(2,A1:A3,B1:B3 B1:B3)', '=LOOKUP(2,A1:A3,INDIRECT("zzz"))',
            '=LOOKUP(2,A1:A3,OFFSET(B1,-5,0))', '=LOOKUP(2,INDIRECT("A1:A3"),5)', '=LOOKUP(2,A1:A3,IF(TRUE,5,B1:B3))',
            '=SUM(TRANSPOSE(nope!A1:B2))', '=TRANSPOSE(Nope!A:A)', '=TRANSPOSE(Nope!1:2)', '=TRANSPOSE(Nope!A1:Nope!A3)', '=TRANSPOSE(Nope!A1:INDEX(A1:A3,2))', '=CEILING(A1:A3,Nope!B:B)',
            '=AGGREGATE(2,Nope!A1:A3,B1:B3)', '=ARRAYTOTEXT(Nope!A1:A3)', '=AVERAGEIF(A1:A3,Nope!B1:B3)', "=UNIQUE('Gone tab'!A1:A3)", '=TOCOL([Book]Nope!A1:A3)', '=TRANSPOSE(INDIRECT("Nope!A1:A3"))',
            '=DROP("","")', '=DROP(1,0)', '=DROP("x",0,0)', '=DROP(TRUE,FALSE)', '=DROP(1,0.5)', '=DROP(1+1,0)', '=DROP(A1*1,0)', '=DROP(SUM(A1:A3),0)', '=DROP(-1,"")', '=DROP(1,,0)', '=DROP("x","0")', '=DROP("x",A9)',
            '=_xlfn.DROP(1,0)',
        ];
        for (const f of kills) expect(killing(f, sheets), f).toBe(true);
        // each of these the engine ends (x06, x07)
        const ends = [
            '=LOOKUP(2,A1:A3,B1:B3)', '=LOOKUP(2,A1:A3)', '=LOOKUP(2,{1,2,3},{4,5,6})', '=LOOKUP(2,1/(A1:A3<>""),B1:B3)', '=LOOKUP(2,A1:A3,(B1:B3))', '=LOOKUP(2,A1:A3,B:B)', '=LOOKUP(2,A1:A3,2:2)',
            '=LOOKUP(2,A1:A3,$B$1:$B$3)', '=LOOKUP(2,A1:A3,B1:B30)', '=LOOKUP(2,A1:A3,tab2!B1:B3)', "=LOOKUP(2,A1:A3,'My Tab'!B1:B3)", '=LOOKUP(2,A1:A3,B3)', '=LOOKUP(2,A1:A3,XFD1:XFD3)',
            '=LOOKUP(2,A1:A3 A1:A3,5)', '=LOOKUP(2,(A1:A3,A1:A3),5)', '=LOOKUP(2,{1,2},5)', '=LOOKUP(2,"x",5)',
            '=VLOOKUP(2,A1:B3,2)', '=HLOOKUP(2,A1:C2,2)', '=XLOOKUP(2,A1:A3,B1:B3)', '="LOOKUP(2,A1:A3,5)"', '=SWITCH(1,1,2)', '=SWITCH(,)', '=SWITCH( )', '=_xlfn.SWITCH( )',
            '=TRANSPOSE(Tab2!A1:A3)', '=TRANSPOSE(TAB2!A1:A3)', "=TRANSPOSE('my tab'!A1:A3)", '=TRANSPOSE(tab1!A1:B2)', '=TRANSPOSE(A1:B2)', '=SUM(A1:A3)', 'LOOKUP(2,A1:A3,5)',
            '=Nope!A1+1', '=TRANSPOSE(Nope!A1)', '=SUM(Nope!A1)', '=CEILING(A1,Nope!B1)', "='Gone'!B2+1", '=TRANSPOSE(OFFSET(Nope!A1,0,0,3))', '=TRANSPOSE(INDIRECT("A1:A3"))', '=TRANSPOSE(INDIRECT("Tab2!A1:A3"))',
            '=TRANSPOSE(Tab1:Tab2!A1:A3)', '="Nope!A1:A3"',
            '=DROP(A1,0)', '=DROP(A1:A3,"")', '=DROP({1,2},"")', '=DROP("x",1)', '=DROP(1,1)', '=DROP("",1)', '=DROP(,)', '=DROP(#N/A,1)', '=DROP(1,"x")', '=DROP(A1:C3,1,1)',
            '=TAKE(1,0)', '=TAKE("","")', '=EXPAND("","")', '=CHOOSEROWS("","")',
        ];
        for (const f of ends) expect(killing(f, sheets), f).toBe(false);
        // the sheet's name as the engine matches it: `toLocaleLowerCase`
        expect(killing('=TRANSPOSE(STRASSE!A1:A3)', heldSheets(['Straße']))).toBe(true);
        expect(killing('=TRANSPOSE(straße!A1:A3)', heldSheets(['STRAßE']))).toBe(false);
    });
});

/** LIM-AD34's pinned shape: a program writes `{si}` members above a `TRANSPOSE` primary; no rule of REQ-AD144 keeps it. */
function stuckDoc(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData = { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 5: { 2: { si: 'g1' } }, 6: { 2: { f: '=TRANSPOSE(A1:C3)', si: 'g1' } }, 9: { 0: { f: '=A1+1' } } };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData } as never));
    b.order.push('s1');
    return b;
}

/** Wait (on timers, at most `ms`) until `ok`; how long it took. */
async function until(ok: () => boolean, ms: number): Promise<number> {
    const t0 = Date.now();
    while (!ok() && Date.now() - t0 < ms) await pause(5);
    return Date.now() - t0;
}

describe('R12A-B5 (b): a calculation that never ends is detected within the bound, reported to the host and the session, and waited for no more [REQ-AD145, ASM-AD99, LIM-AD44, LIM-165, LIM-128]', () => {
    it('LIM-AD34\'s shape: engine-stuck within the bound and its second look; settled; onStuck once; capture does not fail (round 13, R13A-B4): the flush hands out the edit of before the verdict and every edit after it; a load changes nothing of it, the engine stays stuck', async () => {
        const told: AdapterError[] = [];
        const A = joiner(placeholder(), { stuck: 300, onStuck: (e) => void told.push(e) });
        open.push({ dispose: A.ed.onDirty(() => undefined) });
        const t0 = Date.now();
        A.ed.load(stuckDoc());
        // an edit while the engine computes for ever: captured
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 1), value: { v: 7, t: 2 } });
        expect(A.ed.settled, 'it waits for the engine').toBe(false);
        await until(() => A.ed.settled, 5000);
        const took = Date.now() - t0;
        expect(A.ed.settled, 'settled once stuck').toBe(true);
        expect(took, 'not before the bound').toBeGreaterThanOrEqual(300);
        expect(took, 'within the bound, its second look and the timers').toBeLessThan(300 + 50 + 1000);
        await pause(0);
        expect(told.map((e) => e.code)).toEqual(['engine-stuck']);
        expect(A.ed.capture.stable.stuck?.code).toBe('engine-stuck');
        // until round 13 the flush threw the verdict with the edit in its `captured`, and the session loaded the workbook again
        expect(JSON.stringify(A.ed.flush()), 'the edit of before the verdict, handed out').toContain('"v":7');
        await pause(400);
        expect(told.length, 'told once').toBe(1);
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 1), value: { v: 8, t: 2 } });
        expect(JSON.stringify(A.ed.flush()), 'edits go on being captured and sent').toContain('"v":8');
        expect(A.ed.settled, 'and the editor waits for nothing').toBe(true);
        // a load (a session's, for any reason) changes nothing of it
        A.ed.load(stuckDoc());
        expect(A.ed.flush()).toEqual([]);
        expect(A.ed.capture.stable.stuck?.code).toBe('engine-stuck');
        await pause(400);
        expect(told.length, 'no second report while it gives no sign').toBe(1);
    });

    it('a live engine is not stuck: a run of many passes with a short bound comes to its end, nothing reported', async () => {
        const told: AdapterError[] = [];
        const A = joiner(doc({ 4: { 3: { f: '=SUMIF(A1:A6,">1",B1)' } } }), { stuck: 200, onStuck: (e) => void told.push(e) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        for (let i = 0; i < 5; i++) {
            A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 10 + i, t: 2 } });
            A.ed.flush();
            expect(await engineSettled([A.h], 4000)).toBe(true);
        }
        await pause(500);
        expect(told).toEqual([]);
        expect(A.ed.capture.stable.stuck).toBeUndefined();
        expect(cell(A, 0, 5)).toBe('15 (=A1+1)');
    });
});

describe('R12A-B7: the quiet time is never shorter than the engine\'s debounce [REQ-AD146, ASM-AD98]', () => {
    it('`rest` below the debounce is taken as the debounce; above it, as given', () => {
        const h = headless(doc(), { formula: true });
        open.push(h);
        const host = { quietly: (fn: () => void) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: () => {} };
        for (const [rest, quiet] of [[0, ENGINE_DEBOUNCE_MS], [5, ENGINE_DEBOUNCE_MS], [ENGINE_DEBOUNCE_MS, ENGINE_DEBOUNCE_MS], [11, 11], [50, 50]] as const) {
            const st = new Stable(h, host, { rest });
            open.push(st);
            expect(st.quiet, `rest ${rest}`).toBe(quiet);
        }
        expect(ENGINE_DEBOUNCE_MS).toBe(10);
    });
});

/** Tab1: A1:A3 1..3, B1 2, B2 5, B3 'x', C1 `=B1+1`, D1 `=AVERAGEIF(A1:A3,">1",B1)`, E1 `=SUMIF(A1:A3,">1",A1:A3)` (a run after every edit). */
function leaky(extra = 0): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData: Record<number, Record<number, unknown>> = {
        0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 }, 2: { f: '=B1+1' }, 3: { f: '=AVERAGEIF(A1:A3,">1",B1)' }, 4: { f: '=SUMIF(A1:A3,">1",A1:A3)' } },
        1: { 0: { v: 2, t: 2 }, 1: { v: 5, t: 2 } },
        2: { 0: { v: 3, t: 2 }, 1: { v: 'x', t: 1 } },
        6: { 0: { v: extra, t: 2 } },
    };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData } as never));
    b.order.push('s1');
    return b;
}

/** An editor in its own Univer that holds the runtime's place (REQ-AD138), loaded by a session that subscribed first. */
function checkedSide(book: Book, opts: ConstructorParameters<typeof UniverEditor>[1] = {}): Side & { off: () => void } {
    const h = headless(placeholder(), { formula: true, checkRuntime: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    const off = ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, off };
}

function starts(h: Headless): { n: number } {
    const c = { n: 0 };
    const sub = h.commands.onCommandExecuted((info) => {
        if (info.id === CALCULATION_START) c.n++;
    });
    open.push(sub);
    return c;
}

describe('R12A-B1, R12A-B2: an editor that ended, or gave the runtime\'s place up, starts no calculation and is settled [REQ-AD147, REQ-AD139, REQ-AD138]', () => {
    // `dispose` too: reviewer B's m05 (4), the behaviour of its E04 (`settled` without `disposed`), which is equivalent
    // since the end halts the procedure for good (`Stable.end`; the record, R12A-B8)
    for (const how of ['disposeUnit', 'univer.dispose', 'dispose'] as const) {
        it(`R12A-B1 (p03): a run is due, then ${how}: the editor is settled, and starts nothing`, async () => {
            const A = joiner(doc({ 0: { 3: { f: '=SEQUENCE(2,2)' } } }));
            expect(await engineSettled([A.h])).toBe(true);
            // a formula: an edit that makes a run due (a value no formula reads makes none, REQ-AD211)
            write(A, 5, 0, { f: '=777' });
            expect(A.ed.settled, 'a run is due').toBe(false);
            if (how === 'disposeUnit') A.h.instances.disposeUnit(A.h.unitId);
            else if (how === 'univer.dispose') A.h.univer.dispose();
            else A.ed.dispose();
            expect(A.ed.settled).toBe(true);
            await pause(300);
            expect(A.ed.settled).toBe(true);
        });
    }

    for (const when of ['due', 'going on'] as const) {
        it(`R12A-B2 (p04): the last session ends with a run ${when}: no calculation while another editor holds the place; a new session brings it to rest`, async () => {
            // a quiet time long enough that the engine's own calculation of the edit ends before the run is due
            const A = checkedSide(leaky(), { rest: 400 });
            expect(await engineSettled([A.h])).toBe(true);
            A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(6, 0), value: { v: 77, t: 2 } });
            A.ed.flush();
            await pause(150);
            expect(A.ed.settled, 'a run is due').toBe(false);
            const calc = starts(A.h);
            if (when === 'going on') {
                await until(() => calc.n > 0, 5000);
                expect(calc.n, 'a run began').toBeGreaterThan(0);
            }
            A.off();
            expect(A.ed.settled, 'settled once it gave the place up').toBe(true);
            // a calculation the engine had already been asked for (a pass triggered, its start debounced: ASM-AD98) still
            // runs: the engine's queue takes no cancel. After it, none
            expect(await engineSettled([A.h], 4000)).toBe(true);
            await pause(4 * ENGINE_DEBOUNCE_MS);
            const n0 = calc.n;
            const B = checkedSide(leaky(5));
            expect(await engineSettled([B.h], 4000)).toBe(true);
            await pause(600);
            expect(calc.n - n0, 'calculations of A while B holds the place').toBe(0);
            // B's session ends and B is disposed; A's next session takes the place again: a run, and the stable result
            B.off();
            B.ed.dispose();
            const off = A.ed.onDirty(() => {});
            open.push({ dispose: off });
            expect(A.ed.settled, 'a run is due again').toBe(false);
            expect(await engineSettled([A.h], 4000)).toBe(true);
            const { h: o } = await stableFresh(cloneBook(A.ed.model));
            open.push(o);
            expect(shownDiff(shownState(o), shownState(A.h), 8)).toEqual([]);
        });
    }
});

describe('R12A-B3 (v01): `volatileReach` reads as the engine reads the functions it does not follow [LIM-AD35, ASM-AD84]', () => {
    const book = (f: string, volatileAt: [number, number]): Book => {
        const b = emptyBook();
        b.props.name = 'Book';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 4; r++) d[r] = { 0: { v: r + 1, t: 2 }, 2: { v: r * 10, t: 2 } };
        (d[volatileAt[0]] ??= {})[volatileAt[1]] = { f: '=RAND()' };
        d[0]![4] = { f };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 6, cellData: d } as never));
        b.order.push('s1');
        return b;
    };
    for (const [f, at_] of [
        ['=SUMIF(A1:A4,">0",C1)', [1, 2]],
        ['=AVERAGEIF(A1:A4,">0",C1)', [3, 2]],
        ['=LOOKUP(10,A1:A4,C1:C2)', [2, 2]],
        ['=GETPIVOTDATA("x",C1)', [3, 2]],
        ['=SUM(OFFSET(A1,0,2))', [0, 2]],
    ] as const) {
        it(`${f} with a volatile cell where the engine reads, not where the formula says: reached`, async () => {
            const model = book(f, [at_[0], at_[1]]);
            const h = headless(model, { formula: true });
            open.push(h);
            expect(await engineSettled([h])).toBe(true);
            expect([...volatileReach(model, [h])]).toContain('s1!0,4');
        });
    }
    it('a formula reading only cells no volatile value reaches is not reached', async () => {
        const model = book('=SUMIF(A1:A4,">0",C1)', [6, 2]);
        const h = headless(model, { formula: true });
        open.push(h);
        expect(await engineSettled([h])).toBe(true);
        expect([...volatileReach(model, [h])]).not.toContain('s1!0,4');
    });
    // the property's volatile group at reviewer B's seed 12201349 (R12A-B4): `{f: '=A1*2', ref: 'D4:D6'}` with A1 reached
    // and `12` of its own at D5; a reader of D5 computed in a calculation that computes D4 after it reads blank, before it
    // `12` (ASM-AD100, probe x08-ref-seed of the round-12 fix); the engine's array state at rest no longer holds the range (REQ-AD133)
    // T08 (not built by reviewer B): the strays below a reached array, as `adapters.r11.test.ts` pins the ones right of it
    // (seed 13030): the array state set by hand, a vertical spill of random height with a value left below its range
    it('T08: a spilled value below a reached array, outside every array range, and its reader: reached', async () => {
        const b = emptyBook();
        const d: Record<number, Record<number, unknown>> = { 1: { 2: { f: '=SEQUENCE(RANDBETWEEN(1,3),1,100)' } }, 0: { 0: { f: '=C4*2' } } };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 6, cellData: d } as never));
        b.order.push('s1');
        const h = headless(cloneBook(b), { formula: true });
        open.push(h);
        expect(await engineSettled([h])).toBe(true);
        const range = { [h.unitId]: { s1: { 1: { 2: { startRow: 1, endRow: 2, startColumn: 2, endColumn: 2 } } } } };
        const cells = { [h.unitId]: { s1: { 1: { 2: { v: 100, t: 2 } }, 2: { 2: { v: 101, t: 2 } }, 3: { 2: { v: 102, t: 2 } } } } };
        h.commands.syncExecuteCommand(SET_ARRAYS, { arrayFormulaRange: range, arrayFormulaCellData: cells });
        expect(shownState(h).get('s1!3,2'), 'C4 shows the value left').toBe('n:102|2');
        const reach = volatileReach(b, [h]);
        expect(['s1!1,2', 's1!2,2', 's1!3,2', 's1!0,0'].filter((k) => !reach.has(k)), 'C4 and its reader A1 are reached').toEqual([]);
        expect(reach.has('s1!4,2')).toBe(false);
    });

    it('a cell inside the `ref` of an array whose anchor is reached, and its readers: reached [ASM-AD100]', async () => {
        const b = emptyBook();
        const d: Record<number, Record<number, unknown>> = { 0: { 0: { f: '=RAND()' } }, 3: { 3: { f: '=A1*2', ref: 'D4:D6' } }, 4: { 3: { v: 12, t: 2 } }, 7: { 0: { f: '=ISBLANK(D5)' }, 1: { f: '=A8+1' }, 2: { f: '=E1' } } };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: d } as never));
        b.order.push('s1');
        const h = headless(b, { formula: true });
        open.push(h);
        expect(await engineSettled([h])).toBe(true);
        const watched = ['s1!3,3', 's1!4,3', 's1!5,3', 's1!7,0', 's1!7,1', 's1!7,2'];
        expect([...volatileReach(b, [h])].filter((k) => watched.includes(k)).sort()).toEqual(['s1!3,3', 's1!4,3', 's1!5,3', 's1!7,0', 's1!7,1']);
        // an anchor not reached: its `ref` is not
        const quiet = cloneBook(b);
        quiet.sheets.get('s1')!.cells.get(0)!.set(0, { c: { v: 1, t: 2 } } as never);
        expect([...volatileReach(quiet, [h])].filter((k) => watched.includes(k))).toEqual([]);
    });
});

describe('R12A-B8: the killers of reviewer B\'s surviving mutants [REQ-AD134, REQ-AD139, REQ-AD131, REQ-AD138, REQ-AD141]', () => {
    it('B02: GETPIVOTDATA brings runs (the engine does not follow what it reads)', () => {
        expect(bringsRuns({ f: '=GETPIVOTDATA("Sales",A1)' })).toBe(true);
        expect(bringsRuns({ f: '=_xlfn.getpivotdata ("Sales",A1)' })).toBe(true);
        const h = headless(doc({ 5: { 3: { f: '=GETPIVOTDATA("Sales",A1)' } } }), { formula: false });
        open.push(h);
        expect(needsRuns(h)).toBe(true);
    });

    it('B18: a run due on a handle whose workbook is gone, no editor: its timer throws nothing', async () => {
        const thrown: string[] = [];
        const swallow = (e: unknown) => void thrown.push(String((e as Error)?.message ?? e));
        process.on('uncaughtException', swallow);
        try {
            const h = headless(doc(), { formula: true });
            open.push(h);
            expect(await engineSettled([h])).toBe(true);
            const host = { quietly: (fn: () => void) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: () => {} };
            const st = new Stable(h, host, { rest: 20 });
            open.push(st);
            st.need();
            h.instances.disposeUnit(h.unitId);
            await pause(200);
            expect(thrown).toEqual([]);
        } finally {
            process.off('uncaughtException', swallow);
        }
    });

    it('C03: the stop of REQ-AD131 tells the session (onDirty); the next flush throws shared-univer', async () => {
        const A = joiner(doc());
        expect(await engineSettled([A.h])).toBe(true);
        let told = 0;
        const off = A.ed.onDirty(() => void told++);
        open.push({ dispose: off });
        const other = emptyBook();
        other.sheets.set('o1', extractSheet({ name: 'Other', rowCount: 4, columnCount: 4 }));
        other.order.push('o1');
        A.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(other, 'wbB') as never);
        await pause(20);
        expect(told, 'the session told').toBeGreaterThan(0);
        expect(() => A.ed.flush()).toThrow(expect.objectContaining({ code: 'shared-univer' }));
    });

    it('E01: an editor that ended loads nothing: its load throws its end, even while another editor holds the place', () => {
        const A = checkedSide(doc());
        A.off();
        A.ed.dispose();
        const B = checkedSide(doc());
        expect(() => A.ed.load(cloneBook(doc()))).toThrow(expect.objectContaining({ code: 'disposed' }));
        B.off();
    });

    it('E02: one of two subscribers leaving keeps the place; the last one frees it', () => {
        const h = headless(placeholder(), { formula: true, checkRuntime: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        const off1 = ed.onDirty(() => {});
        const off2 = ed.onDirty(() => {});
        ed.load(cloneBook(doc()));
        off1();
        expect(() => checkedSide(doc()), 'the place still held').toThrow(expect.objectContaining({ code: 'shared-runtime' }));
        off2();
        const B = checkedSide(doc());
        B.off();
    });

    it('R02: an editor that does not hold the place gives nothing up when it ends', () => {
        const A = checkedSide(doc());
        A.off();
        const B = checkedSide(doc());
        A.ed.dispose();
        expect(() => checkedSide(doc()), 'B still holds the place').toThrow(expect.objectContaining({ code: 'shared-runtime' }));
        B.off();
    });

    // C08 (not built by reviewer B; its text is gone with A's REQ-AD139, the end compares the unit itself): the end of
    // another workbook of the Univer is not the editor's
    it('C08: another workbook of the Univer disposed: the editor stays stopped (shared-univer), not ended; a load takes it up again', async () => {
        const A = joiner(doc());
        expect(await engineSettled([A.h])).toBe(true);
        const other = emptyBook();
        other.sheets.set('o1', extractSheet({ name: 'Other', rowCount: 4, columnCount: 4 }));
        other.order.push('o1');
        A.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(other, 'wbB') as never);
        await pause(10);
        A.h.instances.disposeUnit('wbB');
        await pause(10);
        expect(A.ed.ended, 'not ended').toBeUndefined();
        expect(() => A.ed.flush()).toThrow(expect.objectContaining({ code: 'shared-univer' }));
        A.ed.load(cloneBook(doc({ 0: { 0: { v: 5, t: 2 } } })));
        expect(await engineSettled([A.h])).toBe(true);
        expect([cell(A, 0, 0), String(A.ed.ended)]).toEqual(['5', 'undefined']);
    });

    // C01, C04 (not built by reviewer B): the stop settles what was captured, and settling repairs what the model cannot
    // read (`repairSheets`: a sheet named "" takes the name the model reads) with a command of its own, whose listener asks
    // `alone` again while the other workbook is still there: without `halting` the stop begins again inside itself
    // (every sheet hidden, the other repair, cannot be made: Univer's own controller throws at the last hidden sheet)
    for (const named of ['']) {
        it(`C01, C04: a stop whose settling repairs the workbook (a sheet named "${named}" by a mutation) does not stop again inside it: the flush throws shared-univer with the edit`, async () => {
            const A = joiner(doc());
            expect(await engineSettled([A.h])).toBe(true);
            A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: A.h.unitId, subUnitId: 's1', name: named });
            const other = emptyBook();
            other.sheets.set('o1', extractSheet({ name: 'Other', rowCount: 4, columnCount: 4 }));
            other.order.push('o1');
            A.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(other, 'wbB') as never);
            await pause(20);
            let thrown: AdapterError | undefined;
            try {
                A.ed.flush();
            } catch (e) {
                thrown = e as AdapterError;
            }
            expect([thrown?.code, thrown?.message.slice(0, 40)]).toEqual(['shared-univer', expect.any(String)]);
            expect((thrown as unknown as { captured?: unknown[] })?.captured?.length, 'the edit is handed over with the stop').toBeGreaterThan(0);
        });
    }
});

describe('R12A-B5: the members of a kept primary, and a long calculation that is no stuck engine [REQ-AD144, REQ-AD145]', () => {
    it('a killing formula filled down (a shared group): primary and members kept; both clients and a joiner come to rest and agree with the oracle', async () => {
        rejections.length = 0;
        const base = doc({ 2: { 3: { f: '=LOOKUP(2,A1:A6,5)', si: 'k1' } }, 3: { 3: { si: 'k1' } }, 4: { 3: { si: 'k1' } } });
        const A = joiner(base);
        const B = joiner(base);
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        B.ed.apply(write(A, 0, 0, { v: 99, t: 2 }));
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([cell(A, 0, 5), cell(B, 0, 5), cell(A, 2, 5), cell(A, 3, 3), cell(B, 4, 3)]).toEqual(['100 (=A1+1)', '100 (=A1+1)', '1 (=D3+1)', '-', '-']);
        const C = joiner(cloneBook(A.ed.model));
        expect(await engineSettled([C.h], 4000)).toBe(true);
        expect(await againstOracle(A, B, C)).toEqual([]);
        expect(rejections.filter((x) => /getRangeData/.test(x))).toEqual([]);
    });

    it('a computed group whose primary a removal makes kept: its members lose their results with it; both clients and a joiner agree with the oracle', async () => {
        rejections.length = 0;
        const base = doc({ 2: { 3: { f: '=LOOKUP(2,A1:A6,B1:B6)', si: 'k1' } }, 3: { 3: { si: 'k1' } }, 4: { 3: { si: 'k1' } } });
        const A = joiner(base);
        const B = joiner(base);
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect(cell(A, 3, 3), 'a member computed').not.toBe('-');
        expect(await A.h.commands.executeCommand(RemoveColCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: { startRow: 0, endRow: 9, startColumn: 1, endColumn: 1 } })).toBe(true);
        B.ed.apply(A.ed.flush());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        // (Univer writes each member's own formula as it rewrites the group: kept as a formula of the shapes)
        expect([cell(A, 3, 2), cell(B, 4, 2)].map((x) => x.split(' ')[0]), 'the members show nothing').toEqual(['-', '-']);
        const C = joiner(cloneBook(A.ed.model));
        expect(await engineSettled([C.h], 4000)).toBe(true);
        expect(await againstOracle(A, B, C)).toEqual([]);
    });

    it('a remote operation makes a computed group\'s primary kept, its members untouched: they lose their results with it; both agree with the oracle', async () => {
        const base = doc({ 2: { 3: { f: '=LOOKUP(2,A1:A6,B1:B6)', si: 'k1' } }, 3: { 3: { si: 'k1' } }, 4: { 3: { si: 'k1' } } });
        const A = joiner(base);
        const B = joiner(base);
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect(cell(A, 3, 3), 'a member computed').not.toBe('-');
        const op = { t: 'cells.set', sheet: 's1', cells: { 2: { 3: { c: { f: '=LOOKUP(2,A1:A6,5)', si: 'k1' } } } } };
        A.ed.apply([op as never]);
        B.ed.apply([op as never]);
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([cell(A, 3, 3), cell(B, 4, 3)], 'the members show nothing').toEqual(['-', '-']);
        expect(await againstOracle(A, B)).toEqual([]);
    });

    it('the two looks of REQ-AD145: silence for the bound makes the engine suspect; a sign before the second look clears it; silence through both is stuck', async () => {
        const h = headless(doc(), { formula: false });
        open.push(h);
        const stuck: AdapterError[] = [];
        const host = { quietly: (fn: () => void) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: () => {}, stuck: (e: AdapterError) => void stuck.push(e) };
        const st = new Stable(h, host, { stuck: 200 });
        open.push(st);
        st.sign();
        st.calculationStart();
        // the first look is due at 200 ms, before this pause ends; the second one 50 ms after the first, after it
        await pause(225);
        st.sign();
        await pause(100);
        expect(stuck, 'a sign between the two looks: not stuck').toEqual([]);
        st.calculationEnd({ functionsExecutedState: 0 });
        st.sign();
        st.calculationStart();
        await until(() => stuck.length > 0, 2000);
        expect(stuck.map((e) => e.code), 'silence through both looks').toEqual(['engine-stuck']);
        expect(st.settled).toBe(true);
        // a sign after it: the engine is no longer stuck, a run is due (what it computed meanwhile is no stable result)
        st.sign();
        expect(st.stuck).toBeUndefined();
        expect(st.settled).toBe(false);
        st.dispose();
    });

    it('a calculation whose steps of 500 formulas outlast the bound gives its signs between them: not stuck (the second look)', async () => {
        const told: AdapterError[] = [];
        const b = emptyBook();
        b.props.name = 'Big';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 600; r++) d[r] = { 0: { v: r, t: 2 }, 1: { v: 2 * r, t: 2 } };
        for (let r = 0; r < 2000; r++) (d[r] ??= {})[2] = { f: `=SUMPRODUCT($A$1:$A$600,$B$1:$B$600)+${r}` };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 2000, columnCount: 4, cellData: d } as never));
        b.order.push('s1');
        const A = joiner(placeholder(), { stuck: 50, onStuck: (e) => void told.push(e) });
        const t0 = Date.now();
        A.ed.load(b);
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const took = Date.now() - t0;
        expect(took, 'the calculation outlasts the bound many times').toBeGreaterThan(200);
        expect(told).toEqual([]);
        expect(A.ed.capture.stable.stuck).toBeUndefined();
    }, 120_000);
});

/**
 * `fn` in a microtask of the turn of the next calculation start of `s`: after the editor's listener took the kept formulas
 * off, before the engine's listener reads the workbook (ASM-AD96: `executeCommand` awaits the handler between the two).
 * What Univer shows at D3 then, before `fn`, is recorded (`hidden`).
 */
function inStartTurn(s: Side, fn: () => void, depth = 1): { ran: boolean; hidden?: string; error?: unknown } {
    const st: { ran: boolean; hidden?: string; error?: unknown } = { ran: false };
    const later = (n: number): void =>
        queueMicrotask(() => {
            if (n > 1) return later(n - 1);
            try {
                fn();
            } catch (e) {
                st.error = e;
            }
        });
    open.push(
        s.h.commands.beforeCommandExecuted((info) => {
            if (info.id !== CALCULATION_START || st.ran) return;
            st.ran = true;
            st.hidden = cell(s, 2, 3);
            later(depth);
        })
    );
    return st;
}

describe('R12A-B5: what reads or writes the workbook in the turn of a calculation start finds the kept formulas in their cells [REQ-AD148, REQ-AD144, ASM-AD96, LIM-AD43, LIM-164]', () => {
    const KEPT = '=LOOKUP(2,A1:A6,5)';
    const typed = { v: 7, t: 2, f: null, si: null };

    it('a flush in the turn: no operation for a kept cell that was touched and did not change', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
        const B = joiner(doc({ 2: { 3: { f: KEPT } } }));
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        let ops: unknown[] = [];
        const turn = inStartTurn(A, () => void (ops = A.ed.flush()));
        // the same formula typed again (touched, unchanged), not flushed: the calculation it brings flushes in its turn
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2, 3), value: { f: KEPT } });
        expect(await engineSettled([A.h, B.h], 4000), 'both at rest').toBe(true);
        expect([turn.ran, turn.hidden, turn.error], 'the turn came, D3 holds its formula in it (round 13: only the engine\'s own scan sees it taken off, REQ-AD148)').toEqual([true, `- (${KEPT})`, undefined]);
        expect(ops, 'the flush of the turn').toEqual([]);
        B.ed.apply(A.ed.flush());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([cell(A, 2, 3), cell(B, 2, 3)]).toEqual([`- (${KEPT})`, `- (${KEPT})`]);
        expect(await againstOracle(A, B)).toEqual([]);
    });

    it('remote operations applied in the turn: a kept cell they replace holds what they wrote', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
        const B = joiner(doc({ 2: { 3: { f: KEPT } } }));
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        const fromB = write(B, 2, 3, typed);
        const turn = inStartTurn(A, () => A.ed.apply(fromB));
        const fromA = write(A, 0, 0, { v: 99, t: 2 });
        expect(await engineSettled([A.h, B.h], 4000), 'both at rest').toBe(true);
        expect([turn.ran, turn.hidden, turn.error]).toEqual([true, `- (${KEPT})`, undefined]);
        B.ed.apply(fromA);
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([cell(A, 2, 3), cell(B, 2, 3)]).toEqual(['7', '7']);
        expect(A.ed.flush(), 'nothing left to flush').toEqual([]);
        expect(A.ed.digest()).toBe(B.ed.digest());
        expect(await againstOracle(A, B)).toEqual([]);
    });

    // the remote operation writes another formula the engine never ends into the kept cell: the apply's own check (a flush,
    // inside `unkept`) reads the cell after the mutation's report; taken off again at that report, it read the cell as
    // emptied, and the apply failed with `apply-mismatch` (A451)
    it('remote operations applied in the turn that write another kept formula: the apply checks the cell with its formula', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
        const B = joiner(doc({ 2: { 3: { f: KEPT } } }));
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        const fromB = write(B, 2, 3, { f: '=SWITCH()' });
        const turn = inStartTurn(A, () => A.ed.apply(fromB));
        const fromA = write(A, 0, 0, { v: 99, t: 2 });
        const rest = await engineSettled([A.h, B.h], 4000);
        expect([turn.ran, turn.hidden, String(turn.error ?? 'none')]).toEqual([true, `- (${KEPT})`, 'none']);
        expect(rest, 'both at rest').toBe(true);
        B.ed.apply(fromA);
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([cell(A, 2, 3), cell(B, 2, 3)]).toEqual(['- (=SWITCH())', '- (=SWITCH())']);
        expect(A.ed.flush(), 'nothing left to flush').toEqual([]);
        expect(A.ed.digest()).toBe(B.ed.digest());
        expect(await againstOracle(A, B)).toEqual([]);
    });

    it('a load in the turn: the kept cell holds what the loaded book holds', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const turn = inStartTurn(A, () => A.ed.load(doc({ 2: { 3: { f: '=1+1' } } })));
        write(A, 0, 0, { v: 99, t: 2 });
        expect(await engineSettled([A.h], 4000), 'at rest').toBe(true);
        expect([turn.ran, turn.hidden, turn.error]).toEqual([true, `- (${KEPT})`, undefined]);
        expect([cell(A, 2, 3), cell(A, 0, 0)]).toEqual(['2 (=1+1)', '1']);
        expect(await againstOracle(A)).toEqual([]);
    });

    it('an edit of the host in the turn: the kept cell it replaces holds what was typed, and the flush hands it over', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
        const B = joiner(doc({ 2: { 3: { f: KEPT } } }));
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        const turn = inStartTurn(A, () => A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2, 3), value: typed }));
        B.ed.apply(write(A, 0, 0, { v: 99, t: 2 }));
        expect(await engineSettled([A.h, B.h], 4000), 'both at rest').toBe(true);
        expect([turn.ran, turn.hidden, turn.error]).toEqual([true, `- (${KEPT})`, undefined]);
        B.ed.apply(A.ed.flush());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([cell(A, 2, 3), cell(B, 2, 3)]).toEqual(['7', '7']);
        expect(await againstOracle(A, B)).toEqual([]);
    });

    for (const [what, depth, run] of [
        // a microtask of a microtask: still before the engine reads (ASM-AD96); its own report takes the formula off again
        ['an edit of the host two microtasks into the turn', 2, (s: Side) => s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(2, 3), value: typed })],
        // a mutation the host executes without awaiting it: its report comes after the engine read; the microtask after
        // its handler takes the formula off again
        ['a mutation the host executes without awaiting it, in the turn', 1, (s: Side) => void s.h.commands.executeCommand('sheet.mutation.set-range-values', { unitId: s.h.unitId, subUnitId: 's1', cellValue: { 2: { 3: typed } } })],
    ] as const) {
        it(`${what}: the engine does not read the kept formula; the cell holds what was written`, async () => {
            const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
            const B = joiner(doc({ 2: { 3: { f: KEPT } } }));
            expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
            const turn = inStartTurn(A, () => run(A), depth);
            // another kept formula, which the write does not replace: the engine must not read it in this calculation either
            B.ed.apply(write(A, 4, 3, { f: '=SWITCH()' }));
            expect(await engineSettled([A.h, B.h], 4000), 'both at rest').toBe(true);
            expect([turn.ran, turn.hidden, turn.error]).toEqual([true, `- (${KEPT})`, undefined]);
            B.ed.apply(A.ed.flush());
            expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
            expect([cell(A, 2, 3), cell(B, 2, 3), cell(A, 4, 3)]).toEqual(['7', '7', '- (=SWITCH())']);
            expect(await againstOracle(A, B)).toEqual([]);
        });
    }

    // the editor ends in the turn (the host's `dispose`): the formula keys are in their cells throughout (round 13: only the
    // engine's own read misses them, REQ-AD148); after its end the editor takes nothing off (REQ-AD139), so the engine's
    // next read, the one of this very calculation, reads the formula, and that Univer's engine stops (LIM-AD47)
    it('the editor disposed in the turn: the kept formula is in its cell; after the end nothing is taken off (LIM-AD47)', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const formulas = A.h.univer.__getInjector().get(FormulaDataModel);
        const turn = inStartTurn(A, () => A.ed.dispose());
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 99, t: 2 } });
        await pause(30);
        expect([turn.ran, turn.hidden, turn.error]).toEqual([true, `- (${KEPT})`, undefined]);
        expect([String(A.ed.ended?.code), cell(A, 2, 3)]).toEqual(['disposed', `- (${KEPT})`]);
        // the engine's methods are its own again: what reads the formulas reads this one
        expect([Object.prototype.hasOwnProperty.call(formulas, 'getFormulaData'), (formulas.getFormulaData() as any)?.[A.h.unitId]?.s1?.[2]?.[3]?.f]).toEqual([false, KEPT]);
        expect(await engineSettled([A.h], 600), 'the engine read the formula after the end and stopped').toBe(false);
    });
});

// reviewer B's QB3 (p07, p07b; the fix's x09, x10): Univer 1.6.3 does not take `{ ref }` alone for a cell (`isICellData`),
// so its command makes a matrix with the row "ref"; its dirty-range controller throws on a row key that is no number or a
// row that is null, in the trigger's flush, and the engine of that Univer never computes again (no calculation starts, so
// REQ-AD145 sees nothing). Refused before it runs, the mutation never reaches the engine
describe('QB3: cell values Univer\'s own controller throws on are refused; the engine keeps computing [REQ-AD149, ASM-AD101, LIM-AD44, LIM-165]', () => {
    for (const [what, run] of [
        ['`{ ref }` alone given to the command for D1 (Univer takes it for a matrix with the row "ref")', (s: Side) => s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(0, 3), value: { ref: 'D1:D3' } })],
        ['the mutation with a row that is null', (s: Side) => s.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: s.h.unitId, subUnitId: 's1', cellValue: { 0: null } })],
        ['the mutation with a row key that is no number', (s: Side) => s.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: s.h.unitId, subUnitId: 's1', cellValue: { x: { 0: { v: 1, t: 2 } } } })],
    ] as const) {
        it(`${what}: refused and reported, nothing captured; a later edit computes, both clients at rest on the stable result`, async () => {
            const refused: string[] = [];
            const A = joiner(doc({ 0: { 3: { f: '=A1+1' } } }), { onRefused: (r) => void refused.push(r.reason) });
            const B = joiner(doc({ 0: { 3: { f: '=A1+1' } } }));
            expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
            let ran: unknown = 'threw';
            try {
                ran = run(A);
            } catch {
                // the refusal's exception (REQ-AD101)
            }
            await pause(0);
            const captured = A.ed.flush();
            B.ed.apply(write(A, 0, 0, { v: 41, t: 2 }));
            // first what it would do: without the refusal the engine of A never computes again
            expect(await engineSettled([A.h, B.h], 4000), 'both at rest').toBe(true);
            expect([cell(A, 0, 3), cell(B, 0, 3), cell(A, 0, 5)]).toEqual(['42 (=A1+1)', '42 (=A1+1)', '42 (=A1+1)']);
            expect(await againstOracle(A, B)).toEqual([]);
            expect(ran === 'threw' || ran === false, 'the write did not run').toBe(true);
            expect(refused).toEqual(['cell values must be rows of cells by row index']);
            expect(captured, 'nothing captured').toEqual([]);
        });
    }
});
