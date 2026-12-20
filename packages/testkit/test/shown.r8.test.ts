/**
 * 04 REQ-AD111 (R8A-A5, B4, B8, B9): the end-of-run oracle of the adapter property (testkit `shown.ts`,
 * `engine-sim.ts` `compareUnivers`) tested on its own. Two Univers that differ in one thing the oracle says it compares
 * are told apart; clients are compared with each other with no excuse (reviewer B's p39 and p40, made project tests);
 * since round 9 (REQ-AD124) each is compared with the stable result of its model, and no limitation excuses anything.
 */
import type { Headless } from '../src/headless';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { afterEach, describe, expect, it } from 'vitest';
import { calculateAll } from '../../client/src/univer/engine';
import { readBook } from '../../client/src/index';
import { compareUnivers } from '../src/engine-sim';
import { engineSettled, headlessFromData } from '../src/headless';
import { readersDiff, shownDiff, shownState, token } from '../src/shown';
import { stableFresh } from '../src/stable-oracle';

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

type Cells = Record<number, Record<number, unknown>>;
function data(sheets: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const order = Object.keys(sheets);
    const out: Record<string, unknown> = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order, styles: {}, sheets: {}, ...extra };
    for (const id of order) (out.sheets as Record<string, unknown>)[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: {}, ...sheets[id] };
    return out;
}
const start = (d: Record<string, unknown>): Headless => {
    const h = headlessFromData(d as never, { formula: true });
    open.push(h);
    return h;
};
const one = (cellData: Cells, sheet: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => data({ s1: { cellData, ...sheet } }, extra);
const ws = (h: Headless, sheet = 's1') => h.instances.getUnit<any>(h.unitId).getSheetBySheetId(sheet);
const write = (h: Headless, cellValue: Cells, sheet = 's1') => h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: sheet, cellValue });
/** A formula's result changed under the engine: what a client showing a wrong value looks like. */
const stale = (h: Headless, r: number, c: number, v: unknown, sheet = 's1') => void (ws(h, sheet).getCellMatrix().getValue(r, c).v = v);
/** A spilled value changed under the engine (its array state): a client showing a wrong spill. */
const staleSpill = (h: Headless, r: number, c: number, v: unknown) => {
    const cells = (h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaCellData(): any }).getArrayFormulaCellData();
    cells[h.unitId].s1[r][c] = { v, t: 2 };
};
const settle = async (...hs: Headless[]) => expect(await engineSettled(hs), 'the engines come to rest').toBe(true);

describe('REQ-AD111 / R8A-B8: the shown state tells apart a difference of each kind it compares', () => {
    const cases: Array<[string, () => [Record<string, unknown>, Record<string, unknown>], ((a: Headless, b: Headless) => void)?]> = [
        ['a number against the same number typed as a boolean (y02)', () => [one({ 0: { 0: { v: 1, t: 2 } } }), one({ 0: { 0: { v: 1, t: 3 } } })]],
        ['a number against a text', () => [one({ 0: { 0: { v: 1, t: 2 } } }), one({ 0: { 0: { v: '1', t: 1 } } })]],
        ['row counts (y03)', () => [one({}, { rowCount: 11 }), one({})]],
        ['column counts (y03)', () => [one({}, { columnCount: 7 }), one({})]],
        ['date systems (y04)', () => [one({}, {}, { dateSystem: 'date1904' }), one({})]],
        ['calculation settings (y05)', () => [one({}, {}, { calculationSettings: { iterativeCalculation: true } }), one({})]],
        ['sheet names', () => [one({}, { name: 'X' }), one({})]],
        ['sheet visibility', () => [data({ s1: {}, s2: { hidden: 1 } }), data({ s1: {}, s2: {} })]],
        ['sheet order', () => [data({ s1: {}, s2: {} }), { ...data({ s1: {}, s2: {} }), sheetOrder: ['s2', 's1'] }]],
        ['merges', () => [one({}, { mergeData: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 0 }] }), one({})]],
        ['the workbook name', () => [{ ...one({}), name: 'Other' }, one({})]],
        ['NaN against no value', () => [one({}), one({})], (a) => write(a, { 0: { 0: { v: Number.NaN, t: 2 } } })],
        ['Infinity against -Infinity', () => [one({}), one({})], (a, b) => {
            write(a, { 0: { 0: { v: Number.POSITIVE_INFINITY, t: 2 } } });
            write(b, { 0: { 0: { v: Number.NEGATIVE_INFINITY, t: 2 } } });
        }],
        ['an empty text against no value', () => [one({ 0: { 0: { v: '', t: 1 } } }), one({})]],
    ];
    for (const [label, make, after] of cases) {
        it(label, () => {
            const [x, y] = make();
            const a = start(x);
            const b = start(y);
            after?.(a, b);
            expect(shownDiff(shownState(a), shownState(b), 10).length, 'a difference is seen').toBeGreaterThan(0);
            expect(shownDiff(shownState(a), shownState(a), 10), 'none against itself').toEqual([]);
        });
    }

    it('tokens keep apart what Object.is keeps apart', () => {
        const values = [0, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1, '1', '', true, null];
        const tokens = values.map(token);
        // null is no value, like undefined; every other value has a token of its own
        expect(new Set(tokens).size).toBe(values.length);
        expect(token(undefined)).toBe(token(null));
    });

    it('the readers see -0 where the cell shows 0 (getCell reads -0 as 0)', async () => {
        const a = start(one({}));
        const b = start(one({}));
        write(a, { 0: { 0: { v: -0, t: 2 } } });
        write(b, { 0: { 0: { v: 0, t: 2 } } });
        await settle(a, b);
        const d = await readersDiff([a, b]);
        expect(d.some((x) => /s1!0,0 ATAN2\(-1,#\)/.test(x)), d.join('\n')).toBe(true);
    });
});

/** SEQUENCE(1,3) at A6 and SEQUENCE(3,1) at B5: their ranges cross at B6, neither primary in the other's range. */
const crossing: Cells = { 5: { 0: { f: '=SEQUENCE(1,3)' } }, 4: { 1: { f: '=SEQUENCE(3,1)' } } };

describe('REQ-AD111 / R8A-B4: the clients are compared with each other, cell by cell and by the readers, with no excuse', () => {
    it('a value that differs between two clients, each of which shows what a fresh Univer made from its own model shows', async () => {
        const a = start(one({ 0: { 0: { v: 1, t: 2 } } }));
        const b = start(one({ 0: { 0: { v: 1, t: 2 } } }));
        write(b, { 0: { 0: { v: 2, t: 2 } } });
        await settle(a, b);
        const limited: string[] = [];
        const out = await compareUnivers([a, b], limited);
        expect(out.some((x) => x.startsWith('c0~c1 shown s1!0,0: n:1|2 vs n:2|2')), out.join('\n')).toBe(true);
        expect(out.filter((x) => !x.startsWith('c0~c1')), 'each client shows what its fresh Univer shows').toEqual([]);
    });

    it('-0 on one client and 0 on the other: the readers tell them apart', async () => {
        const a = start(one({}));
        const b = start(one({}));
        write(a, { 0: { 0: { v: 0, t: 2 } } });
        write(b, { 0: { 0: { v: -0, t: 2 } } });
        await settle(a, b);
        const out = await compareUnivers([a, b]);
        expect(out.some((x) => /^c0~c1 readers h1 s1!0,0 ATAN2/.test(x)), out.join('\n')).toBe(true);
    });

    it('crossing arrays, each client blocking another one: a difference between the clients, and of the one that is not the stable result against it (the round-7 limitation of crossing arrays withdrawn)', async () => {
        // c0: a later full calculation (SEQUENCE(3,1) at B5 blocked); c1: B5 first, then A6 written, which its spill blocks
        const c0 = start(one(crossing));
        await settle(c0);
        calculateAll(c0);
        const c1 = start(one({ 4: { 1: { f: '=SEQUENCE(3,1)' } } }));
        await settle(c0, c1);
        write(c1, { 5: { 0: { f: '=SEQUENCE(1,3)' } } });
        await settle(c0, c1);
        expect([ws(c0).getCell(4, 1)?.v, ws(c1).getCell(5, 0)?.v], 'each blocks another one').toEqual(['#SPILL!', '#SPILL!']);
        const limited: string[] = [];
        const out = await compareUnivers([c0, c1], limited);
        expect(out.some((x) => x.startsWith('c0~c1 shown s1!')), out.join('\n')).toBe(true);
        // round 7 counted c0's outcome apart (the round-7 limitation of crossing arrays: what a later calculation shows); withdrawn in round 8:
        // nothing is excused. Since round 9 the oracle is the stable result of the model (REQ-AD124): A6 spills and B5 is
        // blocked there (what a later full calculation shows), which is c0's state; c1's #SPILL! at A6 is a failure against it
        expect(limited, limited.join('\n')).toEqual([]);
        expect(out.filter((x) => x.startsWith('c0 shown')), out.join('\n')).toEqual([]);
        expect(out.some((x) => x.startsWith('c1 shown s1!5,0')), out.join('\n')).toBe(true);
    });
});

describe('REQ-AD124 (round 9; R8A-B9 before it): no limitation excuses a difference; the stable result of the model is the oracle', () => {
    // (until round 8 LIM-AD24 and LIM-AD30 were counted apart by a classifier, `limitationOf`, and reviewer B's p40 made
    // sure it excused only the outcome it named, y08 to y11; since round 9 both say how the stable result differs from a
    // bare Univer, and nothing is counted apart)
    it('crossing arrays: the spill of a crossing array with a wrong value is a failure', async () => {
        const client = start(one(crossing));
        await settle(client);
        calculateAll(client);
        await settle(client);
        // A6's spill on C6, inside the crossing ranges, shows 7 where a later calculation shows 3
        expect(ws(client).getCell(5, 2)?.v).toBe(3);
        staleSpill(client, 5, 2, 7);
        expect(ws(client).getCell(5, 2)?.v).toBe(7);
        const out = await compareUnivers([client]);
        expect(out.some((x) => /^c0 shown s1!5,2: .*n:7\|2/.test(x)), out.join('\n')).toBe(true);
    });

    // SEQUENCE(3,1) in A1 blocked by the 5 in A2; A3 only a style; E5 and E6 read A3
    const blocked = (): Cells => ({ 0: { 0: { f: '=SEQUENCE(3,1)' } }, 1: { 0: { v: 5, t: 2 } }, 2: { 0: { s: { bl: 1 } } }, 4: { 4: { f: '=TYPE(A3)' } }, 5: { 4: { f: '=ISTEXT(A3)' } } });

    it('LIM-AD24: a bare Univer holds a typed empty text in the blocked range; the stable result holds none, and a value there or a reader of another value is a failure', async () => {
        const bare = start(one(blocked()));
        // the model, read before the bare Univer's first calculation (the engine's debounce): after it, the bare Univer
        // holds the typed empty text as a cell value, which a model read from it would hold too
        const model = readBook(bare);
        await settle(bare);
        expect(ws(bare).getCellRaw(2, 0), 'the bare Univer\'s first calculation').toMatchObject({ v: '', t: 1 });
        const { h: f } = await stableFresh(model);
        open.push(f);
        expect(ws(f).getCellRaw(2, 0)?.v, 'the stable result').toBeUndefined();
        // a client showing the stable result: no failure, nothing counted apart; a reader of the cell showing another value: a failure
        const limited: string[] = [];
        expect(await compareUnivers([f], limited)).toEqual([]);
        expect(limited).toEqual([]);
        stale(f, 4, 4, 7);
        expect((await compareUnivers([f])).some((x) => /^c0 shown s1!4,4: /.test(x))).toBe(true);
    });

    // reviewer B's round-7 seed 13278, made small (adapters.r7.test.ts "LIM-AD30")
    const lim30 = () => data({
        s1: { name: 'Gone', cellData: { 1: { 4: { f: '=ROWS(Q1!A1:A3)' } } } },
        s3: { name: 'Q1', cellData: { 0: { 0: { v: 3, t: 2 } }, 1: { 0: { f: '=SEQUENCE(3,1)' } }, 4: { 2: { f: '=SUM(A1:A3)' } } } },
    });

    it('LIM-AD30: a bare Univer\'s first calculation shows 3, the stable result 6; a client showing 6 is no failure, another value is', async () => {
        const h = start(lim30());
        await settle(h);
        expect(ws(h, 's3').getCell(4, 2)?.v, 'the bare first calculation').toBe(3);
        expect((await compareUnivers([h])).some((x) => /^c0 shown s3!4,2: /.test(x))).toBe(true);
        calculateAll(h);
        await settle(h);
        expect(ws(h, 's3').getCell(4, 2)?.v).toBe(6);
        const limited: string[] = [];
        expect(await compareUnivers([h], limited)).toEqual([]);
        expect(limited).toEqual([]);
        stale(h, 4, 2, 99, 's3');
        expect((await compareUnivers([h])).some((x) => /^c0 shown s3!4,2: /.test(x))).toBe(true);
    });
});

describe('QB5 / LIM-AD12 / ASM-AD59: what a protection rule set on one client hides is not a difference of the replicated state', () => {
    // protection rules are not replicated (04 LIM-AD12): a client that set a range rule (the testkit user's `protectRange`)
    // shows no value in the rule's cells through `getCell`, its view permission point being false (ASM-AD59); the other
    // clients and a fresh Univer show the values (reviewer B's seed 640060, p04b with protection). The oracle reads past
    // that mask, and still tells apart a value that differs under the rule
    const book = () => one({ 1: { 1: { v: 'over', t: 1 } }, 2: { 2: { v: 5, t: 2 }, 3: { f: '=C3*2' } }, 3: { 2: { f: '=SEQUENCE(2)' } } });
    const protect = (h: Headless) => h.commands.executeCommand('sheet.command.add-range-protection', { permissionId: 'r1234', rule: { unitId: h.unitId, subUnitId: 's1', ranges: [{ startRow: 1, endRow: 4, startColumn: 1, endColumn: 3 }], unitType: 3, description: 'range' } });
    it('a range rule set on one client: getCell hides the values under it there, the oracle sees no difference', async () => {
        const a = start(book());
        const b = start(book());
        await engineSettled([a, b]);
        await protect(a);
        await engineSettled([a, b]);
        const shown = (h: Headless) => [ws(h).getCell(1, 1)?.v, ws(h).getCell(2, 3)?.v, ws(h).getCell(4, 2)?.v];
        expect(shown(a), 'the mask (ASM-AD59)').toEqual([undefined, undefined, undefined]);
        expect(shown(b)).toEqual(['over', 10, 2]);
        expect(shownState(a).get('s1!1,1')).toBe('s:"over"|1');
        expect(shownState(a).get('s1!4,2')).toBe('n:2|2');
        expect(shownDiff(shownState(b), shownState(a))).toEqual([]);
        expect(await compareUnivers([a, b], [])).toEqual([]);
    });
    it('a range rule set on one client: a value that differs under it is still told apart', async () => {
        const a = start(book());
        const b = start(book());
        await engineSettled([a, b]);
        await protect(a);
        write(a, { 1: { 1: { v: 'under', t: 1 } } });
        await engineSettled([a, b]);
        expect(shownDiff(shownState(b), shownState(a))).toEqual(['s1!1,1: s:"over"|1 vs s:"under"|1']);
    });
});
