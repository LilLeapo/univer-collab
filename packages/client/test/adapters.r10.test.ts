/**
 * Round 10 of the Univer adapters (04 §2.9; the triage record `2026-12-10-r10-triage-adapters`): the stable result at rest
 * whatever else the client's Univer holds (R10A-A1, REQ-AD127), an interrupted run leaves no formula without its value and
 * the quiet time follows the runs (R10A-B1, REQ-AD128, REQ-AD129), an imported dynamic array after an edit (R10A-A2,
 * REQ-AD130), volatile functions (R10A-A3, LIM-AD35), a workbook that stops the engine of the whole Univer (R10A-A4,
 * LIM-AD34). Each was written to fail on the code of round 10 as reviewed (`UC_ORIG=client`, the fix's own config); the
 * failing lines are quoted in the record.
 */
import type { Book } from '@univer-collab/ot';
import type { UniverEditorOptions } from '../src/index';
import type { StableHost } from '../src/univer/stable';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType } from '@univerjs/core';
import { deserializeRangeWithSheet } from '@univerjs/engine-formula';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { readBook, UniverEditor } from '../src/index';
import { TRIGGER_CALCULATION } from '../src/univer/engine';
import { MAX_PASSES, REST_MS, refRange, reseedRefs, Stable } from '../src/univer/stable';
import { engineSettled, headless, headlessFromData, workbookData } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { seeded } from '../../testkit/src/rng';
import { modelOf, randomWrites, SHAPES } from '../../testkit/src/stable-shapes';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) x.dispose();
});

const START = 'formula.mutation.set-formula-calculation-start';
const NOTIFICATION = 'formula.mutation.set-formula-calculation-notification';
const f = (x: string) => ({ f: x });
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** A client that holds `doc` alone: a placeholder Univer with an editor, loaded (07's join path). */
function joiner(doc: Book, name: string, opts: UniverEditorOptions = {}): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed, name };
}

/**
 * A full calculation no edit asked for, as the host's `FFormula.executeCalculation` makes it (engine-formula 1.6.3
 * `facade.js:91-96`, ASM-AD82): what REQ-AD127 still covers since a Univer holds one document (REQ-AD131).
 */
function force(s: Side): void {
    s.h.commands.executeCommand(TRIGGER_CALCULATION, { commands: [], forceCalculation: true }, { onlyLocal: true });
}

/** Every engine idle and every editor settled, on two turns in a row (each editor is looked at by its own handle). */
async function rest(...sides: Side[]): Promise<void> {
    expect(await engineSettled(sides.map((s) => s.h)), 'every engine and editor comes to rest').toBe(true);
}

const runs = (s: Side) => s.ed.capture.stable.done.map((r) => `${r.passes}${r.converged ? '' : '!'}`);

async function oracleOf(model: Book): Promise<{ shown: Map<string, string>; passes: number; converged: boolean }> {
    const { h, run } = await stableFresh(cloneBook(model));
    try {
        return { shown: shownState(h), ...run };
    } finally {
        h.dispose();
    }
}

/** Each workbook on client 1 (whose host forces calculations) against the same workbook on client 2 (none) and its stable result. */
async function compare(pairs: ReadonlyArray<[Side, Side]>, when: string): Promise<string[]> {
    const bad: string[] = [];
    for (const [one, two] of pairs) {
        if (digestBook(one.ed.model) !== digestBook(two.ed.model)) bad.push(`${when} ${one.name}: models differ`);
        const d = shownDiff(shownState(one.h), shownState(two.h), 6);
        if (d.length) bad.push(`${when} ${one.name} vs ${two.name}: ${JSON.stringify(d)}`);
        const o = await oracleOf(one.ed.model);
        const e = shownDiff(o.shown, shownState(one.h), 6);
        if (e.length) bad.push(`${when} ${one.name} vs its stable result: ${JSON.stringify(e)}`);
    }
    return bad;
}

/** A local edit of `s`, flushed (nobody else holds the workbook). */
function editLocal(s: Side, r: number, c: number, v: number): void {
    s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(r, c), value: { v } });
    s.ed.flush();
}

/** A local edit of `from`, sent to `to` (the replica of the same workbook on the other client). */
function editAndSend(from: Side, to: Side, r: number, c: number, v: number): void {
    from.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: from.h.unitId, subUnitId: 's1', range: at(r, c), value: { v } });
    const ops = from.ed.flush();
    if (ops.length) to.ed.apply(ops);
}

// an array that reads a cell of its own range: every pass adds to it (LIM-AD31: drift, never converges)
const DRIFT = modelOf([['s2', 3, 3, f('=SEQUENCE(2,2,E4)')], ['s1', 6, 3, f('=SUM(Tab2!D4:E5)')]]);
const DRIFT2 = modelOf([['s1', 5, 4, f('=SEQUENCE(2,1,E7)')], ['s1', 7, 4, f('=E6*2')]]);
// R9A-B3: a fresh Univer's first and second calculations differ; three passes
const CONVERGING = modelOf(SHAPES['B3 minimal (p05)']!);
// an array whose `ref` covers a cell that holds a value: period 2 before round 10 (LIM-AD31 (2)), converges since (REQ-AD130)
const REF = modelOf([['s1', 0, 0, { f: '=SEQUENCE(2)', ref: 'A1:A2' }], ['s1', 7, 0, f('=A1+A2')]]);
const PLAIN = modelOf([['s1', 4, 4, f('=A1*2+B2')], ['s1', 5, 4, f('=SUM(A1:C4)')]]);
/** A random workbook (`stable-shapes`), seed 9119: period 2 under the round-10 passes (the fix's experiment x03, 7 of 300). */
function period2(): Book {
    const rng = seeded(9119);
    return modelOf(randomWrites(rng, rng.int(4, 14)));
}

// R10A-A1 put several workbooks in one Univer, each with its own editor; since round 11 a Univer holds one document
// (REQ-AD131, R11A-A4: the editor refuses or stops, `adapters.r11.test.ts`). What REQ-AD127 still covers is a calculation
// no edit of the document asked for in a Univer of its own: the host's forced calculation (ASM-AD82). The three tests
// below are the round-10 ones with the second workbook's calculations replaced by the host's.
describe('R10A-A1, since REQ-AD131: a calculation no edit asked for leaves the stable result [REQ-AD127, ASM-AD74, ASM-AD78, ASM-AD82, REQ-AD124]', () => {
    it('two workbooks that drift, the host forcing calculations at rest and between edits (local and remote): the same as a client without them, and the stable result', async () => {
        const a1 = joiner(DRIFT, 'A@1');
        const b1 = joiner(DRIFT2, 'B@1');
        const a2 = joiner(DRIFT, 'A@2');
        const b2 = joiner(DRIFT2, 'B@2');
        const all = [a1, b1, a2, b2];
        const pairs: Array<[Side, Side]> = [[a1, a2], [b1, b2]];
        await rest(...all);
        const bad = await compare(pairs, 'loaded');
        force(a1);
        force(b1);
        await rest(...all);
        bad.push(...(await compare(pairs, 'forced at rest')));
        // at once: a local edit of A on client 1, a remote one of B (made on client 2)
        editAndSend(a1, a2, 6, 5, 1);
        editAndSend(b2, b1, 6, 5, 2);
        await rest(...all);
        force(a1);
        await rest(...all);
        bad.push(...(await compare(pairs, 'at once')));
        // in turn, faster than a run, the host forcing between them
        for (let k = 0; k < 4; k++) {
            editAndSend(k % 2 ? a2 : a1, k % 2 ? a1 : a2, 7, 5, 10 + k);
            await pause(20);
            force(b1);
            editAndSend(k % 2 ? b1 : b2, k % 2 ? b2 : b1, 7, 5, 20 + k);
            await pause(30);
            force(a1);
        }
        await rest(...all);
        force(a1);
        force(b1);
        await rest(...all);
        bad.push(...(await compare(pairs, 'in turn')));
        // B loaded again on client 1 (another document opened in its place, then back)
        b1.ed.load(cloneBook(PLAIN));
        await rest(...all);
        b1.ed.load(cloneBook(b2.ed.model));
        await rest(...all);
        force(b1);
        await rest(...all);
        bad.push(...(await compare(pairs, 'B reloaded')));
        expect(bad).toEqual([]);
        expect(a1.ed.capture.stable.restored, 'the end of A\'s run was put back after the host\'s calculations').toBeGreaterThan(0);
        expect(b1.ed.capture.stable.restored).toBeGreaterThan(0);
    });
    it('drift, period 2, converging in three passes and a plain workbook, each forced by its host: the same as alone, and its stable result', async () => {
        const P2 = period2();
        const a1 = joiner(DRIFT, 'A@1');
        const b1 = joiner(P2, 'B@1');
        const c1 = joiner(CONVERGING, 'C@1');
        const d1 = joiner(PLAIN, 'D@1');
        const a2 = joiner(DRIFT, 'A@2');
        const b2 = joiner(P2, 'B@2');
        const c2 = joiner(CONVERGING, 'C@2');
        const d2 = joiner(PLAIN, 'D@2');
        const all = [a1, b1, c1, d1, a2, b2, c2, d2];
        const ones = [a1, b1, c1, d1];
        const pairs: Array<[Side, Side]> = [[a1, a2], [b1, b2], [c1, c2], [d1, d2]];
        await rest(...all);
        expect([runs(a1), runs(b1), runs(c1)], 'drift, period 2, three passes').toEqual([['4!'], ['4!'], ['3']]);
        ones.forEach(force);
        await rest(...all);
        const bad = await compare(pairs, 'loaded');
        editAndSend(a1, a2, 6, 4, 3);
        editAndSend(b2, b1, 6, 4, 4);
        editAndSend(c1, c2, 6, 4, 5);
        // the plain workbook's own edit changes what its formulas show: what the run of its load left is no longer kept
        editAndSend(d1, d2, 0, 0, 40);
        await rest(...all);
        ones.forEach(force);
        await rest(...all);
        bad.push(...(await compare(pairs, 'at once')));
        for (let k = 0; k < 3; k++) {
            editAndSend(c2, c1, 7, 3, k);
            await pause(25);
            force(c1);
            editAndSend(a1, a2, 7, 3, k);
            await pause(25);
            editAndSend(b1, b2, 7, 3, k);
            editAndSend(d2, d1, 1, 1, 50 + k);
            force(d1);
        }
        await rest(...all);
        ones.forEach(force);
        await rest(...all);
        bad.push(...(await compare(pairs, 'in turn')));
        expect(bad).toEqual([]);
        expect(c1.ed.capture.stable.restored, 'a workbook at its fixed point is left as it is').toBe(0);
        const ws = d1.h.instances.getUnit<any>(d1.h.unitId).getSheetBySheetId('s1');
        expect(ws.getCell(4, 4)?.v, 'the plain workbook shows its own edits (A1 = 40, B2 = 52)').toBe(132);
    });
    it('the host\'s calculation does not keep the workbook from rest: after the put-back, no calculation starts for three quiet times (QB6)', async () => {
        const a1 = joiner(DRIFT, 'A@1');
        await rest(a1);
        // a formula written into F7: an edit that makes a run due (a value no formula reads makes none, REQ-AD211)
        a1.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: a1.h.unitId, subUnitId: 's1', range: at(6, 5), value: { f: '=1+1' } });
        a1.ed.flush();
        await rest(a1);
        expect(runs(a1)).toEqual(['4!', '4!']);
        force(a1);
        await rest(a1);
        expect(a1.ed.capture.stable.restored).toBe(1);
        let starts = 0;
        const sub = a1.h.commands.onCommandExecuted((info) => {
            if (info.id === START) starts++;
        });
        open.push({ dispose: () => sub.dispose() });
        await pause(3 * a1.ed.capture.stable.quiet);
        expect(starts, 'a calculation started at rest').toBe(0);
        expect(a1.ed.settled).toBe(true);
        expect(runs(a1), 'no run after the host\'s calculation').toEqual(['4!', '4!']);
    });
});

describe('R10A-A4, since REQ-AD131: a workbook that stops the engine no longer shares a Univer with a document [LIM-AD34, LIM-128, ASM-AD69]', () => {
    it('another document\'s editor in the Univer where it comes stops at once and is settled; in a Univer of its own the document comes to rest', async () => {
        const stopper = (): Book => {
            const b = emptyBook();
            b.props.name = 'Stopper';
            b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 20, columnCount: 8, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 5: { 2: { si: 'g1' } }, 6: { 2: { f: '=TRANSPOSE(A1:C3)', si: 'g1' } } } } as never));
            b.order.push('s1');
            return b;
        };
        const thrown: string[] = [];
        const swallow = (e: unknown) => void thrown.push(String((e as Error)?.message ?? e));
        process.on('unhandledRejection', swallow);
        process.on('uncaughtException', swallow);
        try {
            const alone = joiner(PLAIN, 'alone');
            expect(await engineSettled([alone.h])).toBe(true);
            const shared = joiner(PLAIN, 'shared');
            shared.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, structuredClone(workbookData(stopper(), 'wbL')) as never);
            shared.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: shared.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 9 } });
            let code: unknown;
            try {
                shared.ed.flush();
            } catch (e) {
                code = (e as { code?: unknown }).code;
            }
            expect(code, 'synchronisation stopped (REQ-AD131)').toBe('shared-univer');
            expect(shared.ed.settled, 'nothing due or running: the editor waits for no engine').toBe(true);
            expect(await engineSettled([alone.h])).toBe(true);
        } finally {
            process.off('unhandledRejection', swallow);
            process.off('uncaughtException', swallow);
        }
    });
});

/** `model` and a sheet of `n` formulas `=A{r}+1`: a pass long enough for an edit to come in the middle of it. */
function withFiller(model: Book, n: number): Book {
    const b = cloneBook(model);
    const cellData: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < n; r++) cellData[r] = { 0: { v: r, t: 2 }, 1: { f: `=A${r + 1}+1` } };
    b.sheets.set('s9', extractSheet({ name: 'Filler', rowCount: n + 2, columnCount: 4, cellData } as never));
    b.order.push('s9');
    return b;
}

describe('R10A-B1: an interrupted run leaves no formula without its value [REQ-AD128, ASM-AD73, LIM-AD33]', () => {
    const F = 3000;
    // an array that spills (F1:F3 of s3), B3's arrays, and the filler
    const model = withFiller(modelOf([['s3', 0, 5, f('=SEQUENCE(3,1)')], ...SHAPES['B3 minimal (p05)']!]), F);
    for (const how of ['a local edit', 'a remote operation']) {
        it(`${how} during the first pass: the formula cells and the spilled values show what they showed before the run, at once; at rest the stable result`, async () => {
            const j = joiner(model, 'j');
            await rest(j);
            const filler = j.h.instances.getUnit<any>(j.h.unitId).getSheetBySheetId('s9');
            const s3 = j.h.instances.getUnit<any>(j.h.unitId).getSheetBySheetId('s3');
            const valued = () => {
                let n = 0;
                for (let r = 0; r < F; r++) if (filler.getCellMatrix().getValue(r, 1)?.v !== undefined) n++;
                return n;
            };
            const seen: Array<Record<string, unknown>> = [];
            let fired = 0;
            const sub = j.h.commands.onMutationExecutedForCollab((info) => {
                if (info.id !== START || fired > 0 || !j.ed.capture.stable.passing) return;
                fired++;
                setTimeout(() => {
                    const before = valued();
                    if (how === 'a local edit') j.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: j.h.unitId, subUnitId: 's1', range: at(6, 5), value: { v: 8 } });
                    else j.ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 6: { 5: { c: { v: 8, t: 2 } } } } } as never]);
                    seen.push({ before, after: valued(), spilled: [1, 2].map((r) => s3.getCell(r, 5)?.v), passing: j.ed.capture.stable.passing });
                }, 5);
            });
            open.push({ dispose: () => sub.dispose() });
            // an edit: the workbook holds arrays, a run is due (Tab2!C1, which TRANSPOSE reads, REQ-AD211)
            j.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: j.h.unitId, subUnitId: 's2', range: at(0, 2), value: { v: 7 } });
            j.ed.flush();
            await rest(j);
            expect(fired, 'a pass started').toBe(1);
            expect(seen[0]!.before, 'the run had taken the results away').toBeLessThan(F / 2);
            expect(seen[0], 'right after the edit').toEqual({ before: seen[0]!.before, after: F, spilled: [2, 3], passing: false });
            expect(j.ed.capture.stable.interrupted).toBeGreaterThan(0);
            j.ed.flush();
            const o = await oracleOf(j.ed.model);
            expect(shownDiff(o.shown, shownState(j.h))).toEqual([]);
        });
    }
    it('edits faster than a run: at most the first meets formulas without values, and at the end the stable result (B\'s f01, 2 000 formulas, 100 ms) [REQ-AD129]', async () => {
        const n = 2000;
        const doc = withFiller(modelOf([['s3', 0, 5, f('=SEQUENCE(3,1)')]]), n);
        const j = joiner(doc, 'j');
        await rest(j);
        const filler = j.h.instances.getUnit<any>(j.h.unitId).getSheetBySheetId('s9');
        const valued = () => {
            let k = 0;
            for (let r = 0; r < n; r++) if (filler.getCellMatrix().getValue(r, 1)?.v !== undefined) k++;
            return k;
        };
        const atKey: number[] = [];
        for (let k = 0; k < 10; k++) {
            atKey.push(valued());
            j.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: j.h.unitId, subUnitId: 's9', range: at(3 + k, 0), value: { v: 5000 + k } });
            await pause(100);
        }
        await rest(j);
        j.ed.flush();
        expect(atKey.filter((v) => v < n / 2).length, `valued at each edit ${JSON.stringify(atKey)}`).toBeLessThanOrEqual(1);
        expect(valued()).toBe(n);
        const o = await oracleOf(j.ed.model);
        expect(shownDiff(o.shown, shownState(j.h))).toEqual([]);
    });
});

describe('R10A-B1: the quiet time follows the runs [REQ-AD129, REQ-AD116]', () => {
    /** A procedure on a Univer without the formula engine, driven by hand: the passes are the calls below. */
    function driven(opts: { rest?: number } = {}) {
        const h = headless(modelOf(SHAPES.plain!));
        open.push(h);
        const on: boolean[] = [];
        const host: StableHost = { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: (x) => void on.push(x) };
        const s = new Stable(h, host, opts);
        open.push(s);
        const started = async () => {
            for (let i = 0; i < 400 && on[on.length - 1] !== true; i++) await pause(5);
            expect(on[on.length - 1], 'a run started').toBe(true);
        };
        /** two passes that show the same: the run comes to its end, `ms` after it began */
        const complete = async (ms: number) => {
            await started();
            s.calculationStart();
            await pause(ms);
            s.calculationEnd({ functionsExecutedState: 3 });
            s.calculationStart();
            s.calculationEnd({ functionsExecutedState: 3 });
            expect(s.settled).toBe(true);
        };
        return { s, on, started, complete };
    }
    it('before any run, REST_MS; after a run, at least twice what it took; every interrupted run doubles it, every run that ends halves it again, never above the cap', async () => {
        const { s, started, complete } = driven();
        expect(s.quiet).toBe(REST_MS);
        await complete(80);
        const base = s.quiet;
        expect(base).toBeGreaterThanOrEqual(160);
        s.need();
        await started();
        s.edit();
        expect(s.interrupted).toBe(1);
        expect(s.quiet).toBe(base * 2);
        s.need();
        await started();
        s.need();
        expect(s.quiet).toBe(base * 4);
        await complete(0);
        // one interruption made up by the run that ended: doubled once
        const inner = s as unknown as { lastRunMs: number; backoff: number };
        const b = Math.max(REST_MS, 2 * inner.lastRunMs);
        expect(s.quiet).toBe(b * 2);
        // the cap (R11A-B6, REQ-AD135; literal numbers, not the constants, B's M29): 60 s, or twice the base when longer
        inner.backoff = 6;
        inner.lastRunMs = 100;
        expect(s.quiet, 'base 200 ms, six doublings').toBe(12_800);
        inner.lastRunMs = 3000;
        expect(s.quiet, 'base 6 s: the cap').toBe(60_000);
        inner.lastRunMs = 40_000;
        expect(s.quiet, 'base 80 s: twice the base').toBe(160_000);
        inner.backoff = 0;
        expect(s.quiet, 'no interruption: the base').toBe(80_000);
    });
    it('the `rest` option fixes it', async () => {
        const { s, started, complete } = driven({ rest: 30 });
        expect(s.quiet).toBe(30);
        await complete(60);
        expect(s.quiet).toBe(30);
        s.need();
        await started();
        s.edit();
        expect(s.quiet).toBe(30);
    });
});

/** The raw data of an imported workbook: `C1 =A1:A3*10` with `ref` C1:C3 and the cached spill values (an xlsx import). */
function imported(a2: number, c2 = 20): Record<string, unknown> {
    const cellData = {
        0: { 0: { v: 1, t: 2 }, 2: { f: '=A1:A3*10', ref: 'C1:C3', v: 10, t: 2 } },
        1: { 0: { v: a2, t: 2 }, 2: { v: c2, t: 2 } },
        2: { 0: { v: 3, t: 2 }, 2: { v: 30, t: 2 } },
        5: { 2: { f: '=SUM(C1:C3)' } },
    };
    return { id: 'wb', name: 'Imported', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {}, sheets: { s1: { id: 's1', name: 'Sheet1', rowCount: 20, columnCount: 8, cellData } } };
}
const column3 = (s: { h: Headless }) => [0, 1, 2, 5].map((r) => s.h.instances.getUnit<any>(s.h.unitId).getSheetBySheetId('s1').getCell(r, 2)?.v);

describe('R10A-A2: an imported dynamic array with its cached spill values [REQ-AD130, ASM-AD76, ASM-AD77, LIM-AD36, LIM-142, LIM-AD32]', () => {
    it('after an edit of a cell it reads, the author, a replica and the stable result show the new spill (as a bare Univer does), in two passes', async () => {
        const h = headlessFromData(structuredClone(imported(2)) as never, { formula: true });
        open.push(h);
        const author: Side = { h, ed: new UniverEditor(h, { undo: 'any' }), name: 'author' };
        open.push(author.ed);
        author.ed.load(readBook(h));
        const replica = joiner(author.ed.model, 'replica');
        await rest(author, replica);
        expect(column3(author), 'the caches equal the result').toEqual([10, 20, 30, 60]);
        author.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), value: { v: 7 } });
        replica.ed.apply(author.ed.flush());
        await rest(author, replica);
        // what a user of a bare Univer sees after the same edit of the imported workbook
        const bare = headlessFromData(structuredClone(imported(2)) as never, { formula: true });
        open.push(bare);
        expect(await engineSettled([bare])).toBe(true);
        bare.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), value: { v: 7 } });
        expect(await engineSettled([bare])).toBe(true);
        const o = await oracleOf(author.ed.model);
        expect({ author: column3(author), replica: column3(replica), bare: column3({ h: bare }), runs: runs(author).slice(-1), oracle: `${o.passes}${o.converged ? '' : '!'}` })
            .toEqual({ author: [10, 70, 30, 110], replica: [10, 70, 30, 110], bare: [10, 70, 30, 110], runs: ['2'], oracle: '2' });
        expect(shownDiff(o.shown, shownState(author.h))).toEqual([]);
    });
    it('a value the model holds inside the `ref` range is read as a cache: the array spills over it (pinned, LIM-AD36)', async () => {
        const h = headlessFromData(structuredClone(imported(2, 99)) as never, { formula: true });
        open.push(h);
        const author: Side = { h, ed: new UniverEditor(h, { undo: 'any' }), name: 'author' };
        open.push(author.ed);
        author.ed.load(readBook(h));
        const replica = joiner(author.ed.model, 'replica');
        await rest(author, replica);
        const o = await oracleOf(author.ed.model);
        expect({ author: column3(author), replica: column3(replica), oracle: o.converged }).toEqual({ author: [10, 20, 30, 60], replica: [10, 20, 30, 60], oracle: true });
        expect(author.ed.model.sheets.get('s1')!.cells.get(1)!.get(2)!.c, 'the model keeps its value').toEqual({ v: 99, t: 2 });
    });
    it('the `ref` that covered a value (LIM-AD31 (2) of round 9) converges: the spill, in two passes', async () => {
        const j = joiner(REF, 'j');
        await rest(j);
        const ws = j.h.instances.getUnit<any>(j.h.unitId).getSheetBySheetId('s1');
        expect({ runs: runs(j), shown: [ws.getCell(0, 0)?.v, ws.getCell(1, 0)?.v, ws.getCell(7, 0)?.v] }).toEqual({ runs: ['2'], shown: [1, 2, 3] });
    });
    it('the `ref` read as the engine reads it, and the reseed drops only spilled values on cells without a formula inside a `ref` range of this workbook', () => {
        expect(['C1:C3', '$C$1:$C$3', 'Sheet1!C1:C3', "'My sheet'!B2", 'c1:c3', 'A:A', ''].map((x) => JSON.stringify(refRange(x) ?? null)))
            .toEqual(['{"r0":0,"c0":2,"r1":2,"c1":2}', '{"r0":0,"c0":2,"r1":2,"c1":2}', '{"r0":0,"c0":2,"r1":2,"c1":2}', '{"r0":1,"c0":1,"r1":1,"c1":1}', '{"r0":0,"c0":2,"r1":2,"c1":2}', 'null', 'null']);
        // the same as the engine's own reader, odd forms too: a reversed range, a sheet name with `!` in it, a unit
        // qualifier (one with `!` in it, one with no sheet), R1C1 (read as letters and digits), whole rows and columns,
        // half ranges, leading zeros, wide columns
        const odd = ['C3:A1', "'a!b'!C1:C3", '[book]Sheet1!B2:D4', '[bo!ok]Sheet1!B2:D4', '[book]B2', "'dir/[book]Sheet1'!B2", 'R1C1', '1:3', 'A:C', 'A1:', ':B2', 'C01:C03', 'XFD1', 'AAA10:b2', '$A1:B$2', ' A1', 'A1 ', '=A1'];
        const engine = (x: string) => {
            const { range } = deserializeRangeWithSheet(x);
            return [range.startRow, range.startColumn, range.endRow, range.endColumn].every(Number.isFinite) ? { r0: range.startRow, c0: range.startColumn, r1: range.endRow, c1: range.endColumn } : null;
        };
        expect(odd.map((x) => [x, refRange(x) ?? null])).toEqual(odd.map((x) => [x, engine(x)]));
        const h = headlessFromData(structuredClone(imported(2)) as never);
        open.push(h);
        const ws = h.instances.getUnit<any>('wb').getSheetBySheetId('s1');
        // a formula inside the range (C3), and a cell outside it (C4)
        ws.getCellMatrix().setValue(2, 2, { f: '=1' });
        // a member whose group has its primary here (F1, primary G4) seeds from its `ref`; one whose group has none (E1)
        // does not (e-formula 4615-4626): E2 is kept, F2 dropped
        ws.getCellMatrix().setValue(0, 4, { si: 'lone', ref: 'E1:E2' });
        ws.getCellMatrix().setValue(0, 5, { si: 'grp', ref: 'F1:F2' });
        ws.getCellMatrix().setValue(3, 6, { f: '=1', si: 'grp' });
        const known = {
            arrayFormulaRange: { wb: { s1: { 0: { 2: { startRow: 0, endRow: 2, startColumn: 2, endColumn: 2 } } } }, other: { x: { 1: 1 } } },
            arrayFormulaCellData: { wb: { s1: { 0: { 2: { v: 10 } }, 1: { 2: { v: 70 }, 4: { v: 7 }, 5: { v: 8 } }, 2: { 2: { v: 30 } }, 3: { 2: { v: 5 } } } }, other: { x: { 1: 1 } } },
        };
        const set: unknown[] = [];
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'formula.mutation.set-array-formula-data') set.push(info.params);
        });
        open.push({ dispose: () => sub.dispose() });
        expect(reseedRefs(h, known as never)).toBe(true);
        expect(JSON.parse(JSON.stringify(set))).toEqual([{
            arrayFormulaRange: { other: { x: { 1: 1 } }, wb: known.arrayFormulaRange.wb },
            arrayFormulaCellData: { other: { x: { 1: 1 } }, wb: { s1: { 0: { 2: { v: 10 } }, 1: { 4: { v: 7 } }, 2: { 2: { v: 30 } }, 3: { 2: { v: 5 } } } } },
        }]);
        expect(known.arrayFormulaCellData.wb.s1[1], 'the state handed in is not changed').toEqual({ 2: { v: 70 }, 4: { v: 7 }, 5: { v: 8 } });
    });
});

describe('R10A-A3: volatile functions [LIM-AD35, LIM-141, ASM-AD75, REQ-AD120]', () => {
    // E1 RAND, E2 RANDBETWEEN, E3 NOW: volatile; E4, E5 read E1 (their values do not change); F1 TODAY; F2 plain
    const VOLATILE = modelOf([['s1', 0, 4, f('=RAND()')], ['s1', 1, 4, f('=RANDBETWEEN(1,1000000)')], ['s1', 2, 4, f('=NOW()')], ['s1', 3, 4, f('=IF(E1>=0,5,6)')], ['s1', 4, 4, f('=E1*0')], ['s1', 0, 5, f('=TODAY()')], ['s1', 1, 5, f('=A1+1')]]);
    const volatileCells = new Set(['s1!0,4', 's1!1,4', 's1!2,4']);
    it('each client shows values of its own only on the cells that hold a volatile function; every other cell is the same on every client and in the stable result; a run is bounded by MAX_PASSES', async () => {
        const a = joiner(VOLATILE, 'a');
        const b = joiner(VOLATILE, 'b');
        await rest(a, b);
        const o = await oracleOf(VOLATILE);
        const cellsOf = (d: string[]) => d.map((x) => x.split(':')[0]!);
        const ab = cellsOf(shownDiff(shownState(a.h), shownState(b.h), 64));
        const ao = cellsOf(shownDiff(shownState(a.h), o.shown, 64));
        expect(ab.filter((c) => !volatileCells.has(c)), 'clients differ only where a volatile function is').toEqual([]);
        expect(ao.filter((c) => !volatileCells.has(c))).toEqual([]);
        expect(ab, 'RAND differs between two clients').toContain('s1!0,4');
        expect({ a: runs(a), b: runs(b), oracle: `${o.passes}${o.converged ? '' : '!'}` }, 'never two passes alike: the bound').toEqual({ a: [`${MAX_PASSES}!`], b: [`${MAX_PASSES}!`], oracle: `${MAX_PASSES}!` });
    });
    it('TODAY alone converges (the same value in every pass of a day)', async () => {
        const j = joiner(modelOf([['s1', 0, 5, f('=TODAY()')], ['s1', 1, 5, f('=F1+1')]]), 'j');
        await rest(j);
        expect(runs(j)).toEqual(['2']);
    });
    it('at rest a volatile value changes with the workbook\'s own edits, not with a calculation the host forced [REQ-AD127, ASM-AD82]', async () => {
        const a = joiner(VOLATILE, 'A');
        await rest(a);
        const ws = a.h.instances.getUnit<any>('wb').getSheetBySheetId('s1');
        const before = [ws.getCell(0, 4)?.v, ws.getCell(1, 4)?.v];
        force(a);
        await rest(a);
        force(a);
        await rest(a);
        expect([ws.getCell(0, 4)?.v, ws.getCell(1, 4)?.v], 'after two calculations the host forced').toEqual(before);
        editLocal(a, 6, 5, 1);
        await rest(a);
        expect([ws.getCell(0, 4)?.v, ws.getCell(1, 4)?.v], 'after an edit of its own').not.toEqual(before);
    });
});
