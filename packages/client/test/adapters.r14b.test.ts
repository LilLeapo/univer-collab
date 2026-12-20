/**
 * Round 14 of the Univer adapters, reviewer B's findings (R14A-B1 to B7) and doubt QB2: `killing` uses no JavaScript stack
 * in proportion to a formula's nesting, and throws nothing (R14A-B1); its scan is linear and bounded (R14A-B2, R14A-B3,
 * REQ-AD164); a variable of `LET` or `LAMBDA` that is not one name is kept (R14A-B4); `onDirty` counts each call
 * (R14A-B5, REQ-AD165); the reasons of `lateRisk`, `muted`, the window of `metAnother` and the load's full calculation
 * (R14A-B7); the procedure sees the end of a calculation inside which capture fails (QB2, REQ-AD166). Some tests are
 * controls, or killers of mutants that pass on the code of before the round as well; the record of the round
 * (docs/reviews/2026-12-13-r14-triage-adapters.md) says which fail there and how.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { AdapterError } from '../src/univer/handle';
import type { Headless } from '../../testkit/src/headless';
import type { Calc, Client } from '../../testkit/src/engine-sim';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { Session, UniverEditor } from '../src/index';
import { heldSheets, isNumber, killing, lastScan, MAX_SCAN_STEPS } from '../src/univer/kept';
import { metAnother } from '../../testkit/src/engine-sim';
import { engineSettled, headless } from '../../testkit/src/headless';
import { letPlaceFormulas, scanKilling, scanSettles } from '../../testkit/src/killer-scan';
import { FakeClock, Net } from '../../testkit/src/net';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';

/** Unhandled rejections (the engine's exception lands there when it stops). */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push(String((e as Error)?.message ?? e)));

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed with the test's own
        }
    }
});

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const S = heldSheets(['Tab1', 'Tab2']);

/** Thread CPU of `f`, ms (not wall-clock: what another process does on the machine counts little). */
function cpu(f: () => void): number {
    const a = process.threadCpuUsage();
    f();
    const b = process.threadCpuUsage();
    return (b.user + b.system - a.user - a.system) / 1000;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`, F2 `=SUM(A1:A6)`; 20 rows, 8 columns. Tab2 (s2): the same values. */
function doc(extra: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A6)' };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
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

/** A client: a placeholder Univer, `setup` (the host's own, before the editor attaches), the editor, the load of `book`. */
function joiner(book: Book, setup?: (h: Headless) => void, opts: ConstructorParameters<typeof UniverEditor>[1] = {}): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    setup?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed };
}

function sheetOf(h: Headless, sheet = 's1'): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}
const raw = (h: Headless, r: number, c: number, sheet = 's1'): any => sheetOf(h, sheet)?.getCellMatrix().getValue(r, c);
const shown = (s: Side, r: number, c: number, sheet = 's1'): unknown => sheetOf(s.h, sheet)?.getCell(r, c)?.v ?? null;
/** A mutation the application executes by itself (no command). */
const lone = (s: Side, id: string, params: Record<string, unknown>, options?: object) => s.h.commands.syncExecuteCommand(id, { unitId: s.h.unitId, ...params }, options as never);
const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));

/** What a flush gives: the operations, or the failure's code and message. */
function flushed(s: Side): { ops?: Op[]; code?: string; message?: string } {
    try {
        return { ops: s.ed.flush() };
    } catch (e) {
        return { code: (e as AdapterError).code, message: String((e as Error).message) };
    }
}

function pass(from: Side, ...to: Side[]): number {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops.length;
}

/** The sides against each other (digests and what they show) and each against the stable result of the first's model. */
async function compareSides(sides: Side[]): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    const { h: o } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    for (const [i, s] of sides.entries()) out.push(...shownDiff(shownState(o), shownState(s.h), 8).map((d) => `stable~${i} ${d}`));
    return out;
}

/**
 * Two host listeners on one of Univer's lists, the second of which takes both away on its first call for which `when`
 * holds: Univer then skips the two listeners after them (ASM-AD93, ASM-AD104), capture's two when they were put on
 * before the editor attached (as adapters.r13.test.ts and adapters.r14.test.ts).
 */
function twoGone(h: Headless, list: 'before' | 'collab', when: (info: { id: string; params?: any }, options: any) => boolean): { fired: number } {
    const st = { fired: 0 };
    const on = (cb: (info: any, options: any) => void) => (list === 'before' ? h.commands.beforeCommandExecuted(cb) : h.commands.onMutationExecutedForCollab(cb));
    const first = on(() => {});
    const second = on((info, options) => {
        if (st.fired || !when(info, options)) return;
        st.fired++;
        first.dispose();
        second.dispose();
    });
    return st;
}

const SET_VALUES = 'sheet.mutation.set-range-values';
const CALCULATION_START = 'formula.mutation.set-formula-calculation-start';
const CALCULATION_NOTIFICATION = 'formula.mutation.set-formula-calculation-notification';
const TRIGGER = 'formula.mutation.set-trigger-formula-calculation-start';
const isEnd = (i: { id: string; params?: any }) => i.id === CALCULATION_NOTIFICATION && typeof i.params?.functionsExecutedState === 'number';

/** A formula nested `n` deep in each of the forms of reviewer B's p01, c02 and the author's probe (`b1-quick`). */
const NESTED: Record<string, (n: number) => string> = {
    'parentheses (B\'s p01)': (n) => `=Tab1!A1+${'('.repeat(n)}1${')'.repeat(n)}`,
    'SUM( (B\'s p01)': (n) => `=${'SUM('.repeat(n)}Tab2!A1${')'.repeat(n)}`,
    'IF(1, (B\'s c02)': (n) => `=Tab1!A1+${'IF(1,'.repeat(n)}1${',2)'.repeat(n)}`,
    'CELL( (B\'s c02)': (n) => `=${'CELL("address",'.repeat(n)}A1${')'.repeat(n)}`,
    'LET(': (n) => `=${'LET(x,1,'.repeat(n)}x${')'.repeat(n)}`,
    'LET( as the value bound': (n) => `=${'LET(x,'.repeat(n)}1${',x)'.repeat(n)}`,
    'LAMBDA( invoked': (n) => `=${'LAMBDA(x,'.repeat(n)}x${')(1)'.repeat(n)}`,
    'LOOKUP of parentheses': (n) => `=LOOKUP(2,${'('.repeat(n)}A1:A3${')'.repeat(n)},5)`,
};

// ---------------------------------------------------------------------------------------------------------------
// R14A-B1, B2, B3: `killing` throws nothing, uses no stack in proportion to the nesting, and is linear and bounded
// ---------------------------------------------------------------------------------------------------------------

describe('R14A-B1: a formula nested thousands deep: `killing` throws nothing, and the formula goes to the engine [REQ-AD164, REQ-AD144, LIM-AD43, LIM-192]', () => {
    for (const [what, make] of Object.entries(NESTED).slice(0, 2)) {
        // round 15 (R15A-B2, REQ-AD170): nested calls this deep are kept (the engine's own stack does not take them, LIM-AD54);
        // parentheses still go to the engine. Six steps a character: one walk more (shapes 7 and 8), still linear
        it(`${what}, 4 000 to 100 000 deep (B's p01: round 13 threw "Maximum call stack size exceeded" from 4 000 on): throws nothing, a step or a few for each character; parentheses not kept, nested calls kept (round 15)`, () => {
            for (const n of [4000, 8000, 20000, 100000]) {
                const f = make(n);
                let kept: unknown;
                expect(() => void (kept = killing(f, S)), `depth ${n}`).not.toThrow();
                const scan = lastScan();
                expect([n, kept, scan.over], `depth ${n}`).toEqual([n, what.startsWith('SUM('), false]);
                expect(scan.steps, `depth ${n}: steps`).toBeLessThanOrEqual(6 * f.length);
            }
        });
    }

    it('lists left open at the end of the text are read as closed there, as round 13 read them (a control)', () => {
        expect(['=LOOKUP(2,A1:A3,5', '=SUM(1,SWITCH()', '=SUM((LET(x,x,1', '=IF(1,Nope!A1:A3'].filter((f) => !killing(f, S))).toEqual([]);
        expect(['=SUM(1,2', '=(((Tab2!A1'].filter((f) => killing(f, S))).toEqual([]);
    });

    it('anything thrown during the scan makes the formula one taken away, never an exception out of `killing` (a `sheets` that throws)', () => {
        const sheets = new Set<string>();
        sheets.has = () => {
            throw new Error('unreadable');
        };
        let kept: unknown;
        expect(() => void (kept = killing('=SUM(Tab2!A1:A3)', sheets))).not.toThrow();
        expect([kept, lastScan().over]).toEqual([true, false]);
        // the next scan reads anew
        expect(killing('=SUM(Tab2!A1:A3)', S)).toBe(false);
    });

    /** A session over an editor whose room holds `book`; the host types into it in `typing` of the turns. */
    async function world(book: Book, turns: number, typing: (turn: number) => number | undefined) {
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => cloneBook(book), room: { clientId: (key: string) => key }, now: () => clock.t });
        const net = new Net(hub);
        const h = headless(placeholder(), { formula: true });
        open.push(h);
        const told: string[] = [];
        const ed = new UniverEditor(h, { undo: 'never', stuck: 600, onStuck: (e) => void told.push(e.code) });
        open.push(ed);
        let k = 0;
        const session = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, newKey: () => `A#${k++}`, firstSeq: () => 0 });
        const resyncs: string[] = [];
        const errors: string[] = [];
        session.on('resync', (i) => void resyncs.push(String((i as { reason?: string }).reason)));
        session.on('error', (e) => void errors.push((e as { code: string }).code));
        session.start();
        const typed: number[] = [];
        for (let i = 0; i < turns; i++) {
            await net.settle();
            clock.advance(300);
            await pause(20);
            const row = typing(i);
            if (row === undefined) continue;
            const v = 5000 + i;
            expect(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(row, 4), value: { v, t: 2 } })).toBe(true);
            typed.push(v);
        }
        const room = async (): Promise<string[]> => ((await hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops).map((op) => JSON.stringify(op));
        // until every value typed is in the room, at most 100 turns more
        for (let i = 0; i < 100; i++) {
            await net.settle();
            clock.advance(1000);
            await pause(10);
            const ops = await room();
            if (typed.every((v) => ops.some((t) => t.includes(String(v))))) break;
        }
        const lost = session.close();
        const ops = await room();
        return { h, ed, told, resyncs, errors, typed, lost, inRoom: (v: number) => ops.filter((t) => t.includes(String(v))).length };
    }

    /** B's p02 and p08c: Tab1 A1 1, B1 a formula nested `n` deep that reads A1, A3 `=A1+1`; 200 rows. */
    function nestedBook(n: number): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 200, columnCount: 8, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: NESTED['parentheses (B\'s p01)']!(n) } }, 2: { 0: { f: '=A1+1' } } } } as never));
        b.order.push('s1');
        return b;
    }

    it('B\'s p02: a room whose document holds a formula nested 6 000 deep: the session loads it once, the engine computes it, no reload (round 13: a reload every few hundred milliseconds, without end)', async () => {
        const w = await world(nestedBook(6000), 40, () => undefined);
        expect([w.resyncs, w.errors], 'no reload, no error').toEqual([[], []]);
        expect([raw(w.h, 0, 1)?.v, raw(w.h, 2, 0)?.v], 'B1 (the nested formula) and A3 computed').toEqual([2, 2]);
    }, 120_000);

    it('B\'s p08c: values typed while the document holds it land in the room exactly once, nothing discarded or uncertain (round 13: of 37 typed, none in the room)', async () => {
        const w = await world(nestedBook(6000), 60, (i) => (i % 4 === 3 ? 10 + i : undefined));
        expect(w.typed.length).toBe(15);
        expect(w.typed.map((v) => w.inRoom(v)), 'each value typed in the room once').toEqual(w.typed.map(() => 1));
        expect([w.resyncs, w.errors, w.lost.discarded.length, w.lost.uncertain.length], 'no reload, no error, nothing given back').toEqual([[], [], 0, 0]);
    }, 120_000);
});

describe('R14A-B2: a long run of digits followed by a name: the number test is linear [REQ-AD164]', () => {
    /** Round 13's test of a number (`isNumber` gives what it gives, R14A-B2). */
    const OLD = /^(?:\d+\.?\d*|\.\d+)(?:E\d*)?$/i;

    it('`isNumber` takes what round 13\'s expression takes, every text of up to six characters of `019.eE+x` and some longer', () => {
        const alphabet = [...'019.eE+x'];
        const differ: string[] = [];
        let texts = [''];
        let n = 0;
        for (let len = 0; len <= 6; len++) {
            for (const t of texts) {
                n++;
                if (isNumber(t) !== OLD.test(t)) differ.push(t);
            }
            if (len < 6) texts = texts.flatMap((t) => alphabet.map((ch) => t + ch));
        }
        for (const t of ['1'.repeat(300), `${'1'.repeat(300)}x`, `${'9'.repeat(200)}.${'0'.repeat(200)}E${'1'.repeat(50)}`, `.${'5'.repeat(100)}e`, '١٢٣', '１２', '1e1e1']) {
            n++;
            if (isNumber(t) !== OLD.test(t)) differ.push(t);
        }
        expect(n).toBe(299_593 + 7);
        expect(differ).toEqual([]);
    });

    it('B\'s p07: 1 000 to 80 000 digits and a letter: two steps for each character; 80 000 under 400 ms of thread CPU (round 13: 3 464 ms)', () => {
        for (const n of [1000, 10000, 80000]) {
            const f = `=Tab1!A1+${'1'.repeat(n)}x`;
            expect(killing(f, S)).toBe(false);
            const scan = lastScan();
            expect([scan.over, scan.steps <= 2 * f.length + 16], `${n} digits: ${scan.steps} steps`).toEqual([false, true]);
        }
        const f = `=Tab1!A1+${'1'.repeat(80000)}x`;
        expect(cpu(() => void killing(f, S)), 'thread CPU, ms').toBeLessThan(400);
    });
});

describe('R14A-B3: the walks after the reading are linear in the nesting; a scan over its bound counts as taken away [REQ-AD164, LIM-AD43]', () => {
    for (const [what, make] of Object.entries(NESTED)) {
        // round 15: six steps a character (one walk more, shapes 7 and 8); a deep nesting of calls ends its scan early (kept)
        it(`${what}: twice as deep, at most 2.05 times the steps; never more than 6 steps a character`, () => {
            let last = 0;
            for (const n of [500, 1000, 2000, 4000, 8000]) {
                killing(make(n), S);
                const { steps, over } = lastScan();
                expect([over, steps <= 6 * make(n).length], `depth ${n}: ${steps} steps`).toEqual([false, true]);
                if (last > 0) expect(steps / last, `depth ${n} against ${n / 2}`).toBeLessThanOrEqual(2.05);
                last = steps;
            }
        });
    }

    it('B\'s c02, SUM( nested 3 500 deep (round 13 quadratic: 70 ms of thread CPU at 2 000): under 50 ms', () => {
        const f = NESTED['SUM( (B\'s p01)']!(3500);
        expect(cpu(() => void killing(f, S)), 'thread CPU, ms').toBeLessThan(50);
    });

    it('a formula whose scan would take more than `MAX_SCAN_STEPS` steps is kept, and says so; one of Excel\'s length (8 192) of the costliest form is far under the bound', () => {
        expect(MAX_SCAN_STEPS).toBe(2 ** 21);
        // longer than the bound: kept before it is read
        expect(killing(`=Tab1!A1+${'1+'.repeat(MAX_SCAN_STEPS / 2 + 1)}1`, S)).toBe(true);
        expect(lastScan()).toEqual({ steps: 0, over: true });
        // within the length, over the steps: kept as the steps go over (round 15: parentheses, as nested calls this deep are
        // kept by their depth before, REQ-AD170)
        expect(killing(NESTED['parentheses (B\'s p01)']!(200000), S)).toBe(true);
        const scan = lastScan();
        expect([scan.over, scan.steps > MAX_SCAN_STEPS, scan.steps <= MAX_SCAN_STEPS + 16]).toEqual([true, true, true]);
        // a formula of the shapes that is not over: kept by its shape, not over
        expect(killing('=LOOKUP(2,A1:A3,5)', S)).toBe(true);
        expect(lastScan().over).toBe(false);
        for (const make of Object.values(NESTED)) {
            let n = 1;
            while (make(n + 1).length <= 8192) n++;
            killing(make(n), S);
            // round 15: a 40th of the bound (one walk more, shapes 7 and 8; round 14 measured under a 50th)
            expect(lastScan().steps, make(n).slice(0, 30)).toBeLessThan(MAX_SCAN_STEPS / 40);
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R14A-B4: a variable of `LET` or `LAMBDA` that is not one name
// ---------------------------------------------------------------------------------------------------------------

describe('R14A-B4: a variable of `LET` or `LAMBDA` that is not one name is kept from the engine [REQ-AD144, LIM-AD43]', () => {
    // B's q01: the engine never ends each of these (the last, already kept in round 13 for its even count)
    const NEVER = ['=LET(A1:A3*2,2,2)', '=LET(MAX(2:3,2,2),2,2)', '=LET(MAX(2,3),2,2)', '=LET(ROW(2,"",B1:B3),2,2)', '=LET(ROW(2),2,2)', '=LET(UNIQUE(tab2!a1:a3,2,2),2,2)', '=LET(A1:A3*2,2,A1)', '=AREAS(LET(A1:A3*2,2,2),0)', '=HSTACK(2,LET(A1:A3*2,2,2))', '=LET(IF(Tab2!A1:A3#,2,2),2,2)', '=LET(A1:A3*2,2,2,2,2)'];
    // what the engine ends of B's q01, and is kept now all the same (over-removal, LIM-AD43 (2))
    const ENDS_KEPT = ['=LET(A1*2,2,2)', '=LET(A1:A3,2,2)', '=LET(IF(1,2,3),2,2)', '=LET(SUM(A1:A3),2,2)', '=LET(B1:B3,2,2)', '=LET(2:3,2,2)', '=LET(x*2,2,2)', '=LET(-x,2,2)', '=LET(x+1,2,2)', '=LET(MAX(2:3,2,2),3,4)'];
    // a parameter of `LAMBDA` that is not one name, invoked or not
    const LAMBDA_KEPT = ['=LAMBDA(A1:A3*2,2)(2)', '=LAMBDA(x,MAX(2,3),x)(1,2)', '=LAMBDA(2,2)', '=SUM(LAMBDA(x,1,x)(1,2))'];
    // one name in each place: not kept
    const NAMES = ['=LET(x,2,2)', '=LET(A1,2,2)', '=LET((x),2,x)', '=LET( x ,2,x)', '=LET(Tab2!A1,2,2)', '=LET(x,1,y,2,x+y)', '=LAMBDA(x,x)(2)', '=LAMBDA(x,(y),x+y)(1,2)', '=LET(x,2)'];

    it('B\'s never-ending forms are kept (round 13 gave them to the engine); what the engine ends with a variable not a name is kept too; one name in each place is not', () => {
        expect(NEVER.filter((f) => !killing(f, S)), 'never ending, not kept').toEqual([]);
        expect(ENDS_KEPT.filter((f) => !killing(f, S)), 'kept all the same').toEqual([]);
        expect(LAMBDA_KEPT.filter((f) => !killing(f, S)), 'parameters, not kept').toEqual([]);
        expect(NAMES.filter((f) => killing(f, S)), 'names, kept').toEqual([]);
    });

    it('the bare engine never ends some of them; it ends the control (ASM-AD115)', async () => {
        expect(await scanSettles(['=LET(A1:A3*2,2,2)'], 300)).toBe(false);
        expect(await scanSettles(['=LET(MAX(2,3),2,2)'], 300)).toBe(false);
        expect(await scanSettles(['=LET(x,2,2)', '=LET(A1,2,2)'], 300)).toBe(true);
    });

    it('B\'s q01, an editor whose workbook holds `=LET(A1:A3*2,2,2)` tells of no stuck engine, and computes the rest (round 13: `engine-stuck`)', async () => {
        const told: string[] = [];
        const a = joiner(doc({ 9: { 0: { f: '=LET(A1:A3*2,2,2)' } } }), undefined, { stuck: 300, onStuck: (e) => void told.push(e.code) });
        expect(await rest(a)).toBe(true);
        await pause(900);
        expect([told, shown(a, 9, 0), shown(a, 0, 5)]).toEqual([[], null, 2]);
        expect(lone(a, SET_VALUES, { subUnitId: 's1', cellValue: { 0: { 0: { v: 7, t: 2 } } } })).toBe(true);
        expect(await rest(a)).toBe(true);
        expect(shown(a, 0, 5), 'F1 = A1+1').toBe(8);
    });

    it('the scan of the places is the size REQ-AD144 gives, and holds reviewer B\'s q04 forms', () => {
        const formulas = letPlaceFormulas();
        expect(formulas.length).toBe(3162);
        expect(formulas).toEqual(expect.arrayContaining(['=LET(MAX(2:3,2,2),2,2)', '=LET(UNIQUE(tab2!a1:a3,2,2),5,x)', '=SUM(LET(A1:A3*2,2,2))', '=LAMBDA(x,A1:A3*2,x)(1,2)', '=LET(x,1,ROW(2),5,x)', '=LAMBDA(,2)(x)']));
    });

    it('the scan: each place of a variable (names, references, ranges, operations, calls, literals, parentheses, nothing) in `LET` and `LAMBDA`, bound to values whose tokens are the place\'s: no formula the engine never ends that `killing` does not keep', async () => {
        const formulas = letPlaceFormulas();
        expect(formulas.length).toBe(3162);
        const r = await scanKilling(formulas, 250);
        console.log(`R14A-B4 variable-place scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length} ${JSON.stringify(r.hung.slice(0, 20))}`);
        expect(r.hung).toEqual([]);
    }, 900_000);
});

// ---------------------------------------------------------------------------------------------------------------
// R14A-B5: each call of `onDirty` is a subscription of its own
// ---------------------------------------------------------------------------------------------------------------

describe('R14A-B5: one function given to `onDirty` twice is two subscriptions; the place is given up with the last [REQ-AD165, REQ-AD147, REQ-AD138]', () => {
    function side(): Side {
        const h = headless(placeholder(), { formula: true, checkRuntime: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        return { h, ed };
    }
    /** Whether another editor can start a session in this runtime now (B's g01). */
    function another(): string {
        let b: Side | undefined;
        try {
            b = side();
            b.ed.onDirty(() => {});
            b.ed.load(cloneBook(doc()));
            return 'attached';
        } catch (e) {
            return `refused: ${(e as AdapterError).code}`;
        } finally {
            b?.ed.dispose();
        }
    }

    it('B\'s g01: the same function twice, one unsubscribed (twice over): the editor keeps the place and computes; the other unsubscribed: it gives the place up', async () => {
        const a = side();
        let called = 0;
        const f = () => void called++;
        const off1 = a.ed.onDirty(f);
        const off2 = a.ed.onDirty(f);
        a.ed.load(cloneBook(doc()));
        off1();
        off1();
        expect(another(), 'the place held for the second subscription').toBe('refused: shared-runtime');
        // the editor that holds the place computes, and the subscription left is called
        const before = called;
        expect(lone(a, SET_VALUES, { subUnitId: 's1', cellValue: { 0: { 0: { v: 7, t: 2 } } } })).toBe(true);
        expect(await rest(a)).toBe(true);
        expect([shown(a, 0, 5), called > before]).toEqual([8, true]);
        off2();
        expect(another(), 'the place given up with the last').toBe('attached');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R14A-B7: the reasons of `lateRisk` no test had, `muted`, the window of `metAnother`, the load's full calculation
// ---------------------------------------------------------------------------------------------------------------

describe('R14A-B7: the reasons of `lateRisk` round 14 left without a test: capture fails with each, never silently [REQ-AD150, REQ-AD161]', () => {
    it('B\'s L07: rows inserted while the engine calculates, both before-listeners skipped: capture fails with its reason', async () => {
        const shots: Array<{ fired: number }> = [];
        const a = joiner(doc(), (h) => void shots.push(twoGone(h, 'before', (i) => i.id === 'sheet.mutation.insert-row')));
        expect(await rest(a)).toBe(true);
        let inserted: unknown;
        // after capture's report of the calculation's start (`computing`): a host listener put on after the editor attached
        open.push(a.h.commands.onMutationExecutedForCollab((info) => {
            if (info.id !== CALCULATION_START || inserted !== undefined) return;
            inserted = lone(a, 'sheet.mutation.insert-row', { subUnitId: 's1', range: range(15, 15, 0, 7) });
        }));
        expect(lone(a, SET_VALUES, { subUnitId: 's1', cellValue: { 0: { 0: { v: 7, t: 2 } } } })).toBe(true);
        expect(await rest(a)).toBe(true);
        const f = flushed(a);
        expect([inserted, shots[0]!.fired, f.code], f.message).toEqual([true, 1, 'capture-failed']);
        expect(f.message).toMatch(/moved cells while the engine calculated/);
    });

    it('B\'s L09: the engine\'s write that sets more than a result on a formula cell (a formula), both before-listeners skipped: capture fails with its reason', async () => {
        const shots: Array<{ fired: number }> = [];
        const a = joiner(doc(), (h) => void shots.push(twoGone(h, 'before', (i, o) => i.id === SET_VALUES && !!o?.applyFormulaCalculationResult && i.params?.cellValue?.[0]?.[5]?.v === 99)));
        expect(await rest(a)).toBe(true);
        expect(lone(a, SET_VALUES, { subUnitId: 's1', cellValue: { 0: { 5: { v: 99, t: 2, f: '=B1+1' } } } }, { onlyLocal: true, fromFormula: true, applyFormulaCalculationResult: true })).toBe(true);
        const f = flushed(a);
        expect([shots[0]!.fired, f.code], f.message ?? JSON.stringify(f.ops)).toEqual([1, 'capture-failed']);
        expect(f.message).toMatch(/more than results onto formulas/);
    });
});

describe('R14A-B7: capture\'s own quiet write, both of its listeners on one list skipped: nothing captured twice or lost (`muted` in `unheard` and `awaitReport`) [REQ-AD103, REQ-AD150, REQ-AD151]', () => {
    for (const list of ['before', 'collab'] as const) {
        it(`Infinity written into A1, its write-back in the model's form (\`signedZeros\`) skipped by capture's ${list === 'before' ? 'before-listeners' : 'report listeners'}: the clients agree`, async () => {
            let armed = false;
            const shots: Array<{ fired: number }> = [];
            const a = joiner(doc(), (h) => void shots.push(twoGone(h, list, (i, o) => armed && i.id === SET_VALUES && !!o?.fromCollab && i.params?.cellValue?.[0]?.[0] !== undefined)));
            const b = joiner(doc());
            expect(await rest(a, b)).toBe(true);
            armed = true;
            expect(lone(a, SET_VALUES, { subUnitId: 's1', cellValue: { 0: { 0: { v: Number.POSITIVE_INFINITY, t: 2 } } } })).toBe(true);
            expect(shots[0]!.fired, 'the write-back, capture\'s listeners skipped').toBe(1);
            expect(raw(a.h, 0, 0)?.v ?? null, 'A1 in the model\'s form').toBeNull();
            for (let i = 0; i < 10; i++) await Promise.resolve();
            const f = flushed(a);
            expect(f.code, f.message).toBeUndefined();
            b.ed.apply(f.ops!);
            expect(await rest(a, b)).toBe(true);
            expect(pass(a, b), 'nothing more').toBe(0);
            expect([shown(a, 0, 5), shown(b, 0, 5)], 'F1 = A1+1 over no value').toEqual([1, 1]);
            expect(await compareSides([a, b])).toEqual([]);
        });
    }
});

describe('R14A-B7: the window of `metAnother` (the run alone of the simulation), both ends included [LIM-AD41]', () => {
    /** A client of the simulation with these calculations, whose last run took `passes` of them. */
    const client = (calcs: Calc[], passes?: number): Client => ({
        h: undefined as never,
        inner: { capture: { stable: { done: passes === undefined ? [] : [{ passes, converged: true }] } } } as never,
        calcs,
    });

    it('the last run is its last `passes` calculations: another\'s calculation that touches it at either end meets it; one before or after it does not', () => {
        // the run: the calculations from 10 to 40 (the one at 0 is no part of it)
        const c = client([{ at: 0, end: 5 }, { at: 10, end: 20 }, { at: 30, end: 40 }], 2);
        const meets = (calcs: Calc[]) => metAnother(c, [c, client(calcs)]);
        expect(meets([{ at: 41, end: 50 }]), 'after the run').toBe(false);
        expect(meets([{ at: 0, end: 9 }]), 'before the run (during the calculation before it)').toBe(false);
        expect(meets([{ at: 40, end: 50 }]), 'starting as the run ends').toBe(true);
        expect(meets([{ at: 0, end: 10 }]), 'ending as the run starts').toBe(true);
        expect(meets([{ at: 21, end: 29 }]), 'between two passes').toBe(true);
        expect(meets([{ at: 5 }]), 'not ended').toBe(true);
        expect(meets([]), 'no calculation').toBe(false);
        // the client itself is not another
        expect(metAnother(c, [c])).toBe(false);
        // no run of the procedure: all its calculations are the window
        expect(metAnother(client([{ at: 0, end: 5 }, { at: 10, end: 20 }]), [client([{ at: 1, end: 2 }])])).toBe(true);
        expect(metAnother(client([]), [client([{ at: 1, end: 2 }])])).toBe(false);
    });
});

describe('R14A-B7: after a load, what it changed that the formula plugin does not pass on is computed at once, not at the next rest [REQ-AD85, REQ-AD93]', () => {
    // B's E02 (the full calculation at the load's end taken out) survives this: the load's rename asks for a full
    // calculation of its own (REQ-AD93); the record lists the shapes tried
    it('a load that renames a sheet to the name a formula reads: computed at once', async () => {
        const book = (name: string): Book => {
            const b = doc({ 3: { 4: { f: '=Tab3!A1+1' } } });
            b.sheets.get('s2')!.props.name = name;
            return b;
        };
        const h = headless(book('Old'), { formula: true });
        open.push(h);
        expect(await engineSettled([h])).toBe(true);
        expect(typeof raw(h, 3, 4)?.v, 'E4 no number before: no sheet Tab3').not.toBe('number');
        // a rest far off: what is computed by the next settle is the load's own
        const ed = new UniverEditor(h, { undo: 'any', rest: 600_000 });
        open.push(ed);
        ed.load(cloneBook(book('Tab3')));
        expect(sheetOf(h, 's2').getName()).toBe('Tab3');
        // the editor is not settled (its run is due, far off): the turns of the event loop, at most 3 000
        for (let i = 0; i < 3000 && raw(h, 3, 4)?.v !== 2; i++) await new Promise<void>((r) => setTimeout(r, 0));
        expect(raw(h, 3, 4)?.v, 'E4 = Tab3!A1 + 1').toBe(2);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// QB2: capture failing inside the end of a calculation; the procedure sees the end all the same
// ---------------------------------------------------------------------------------------------------------------

describe('QB2: capture fails inside the end of a calculation (a host listener throws on the full calculation it asks for there): the procedure sees the end, no false verdict [REQ-AD166, REQ-AD155, REQ-AD145]', () => {
    it('a sheet inserted: the calculation carries its name, and at its end capture asks for a full calculation, which the host refuses once', async () => {
        let armed = false;
        let inEnd = false;
        let thrown = 0;
        const told: string[] = [];
        const a = joiner(doc(), (h) => {
            // before capture's report listeners: the end of a calculation is being reported
            h.commands.onMutationExecutedForCollab((i) => {
                if (isEnd(i)) inEnd = true;
            });
            h.commands.beforeCommandExecuted((i) => {
                if (!armed || !inEnd || thrown > 0 || i.id !== TRIGGER || !(i.params as { forceCalculation?: unknown } | undefined)?.forceCalculation) return;
                thrown++;
                throw new Error('host listener failed');
            });
        }, { stuck: 300, onStuck: (e) => void told.push(e.code) });
        // after capture's: the end reported
        open.push(a.h.commands.onMutationExecutedForCollab((i) => {
            if (isEnd(i)) inEnd = false;
        }));
        expect(await rest(a)).toBe(true);
        armed = true;
        const config = JSON.parse(JSON.stringify(sheetOf(a.h, 's2').getConfig()));
        expect(lone(a, 'sheet.mutation.insert-sheet', { index: 2, sheet: { ...config, id: 's3', name: 'Tab3', cellData: {} } })).toBe(true);
        expect(await rest(a)).toBe(true);
        expect(thrown, 'the host threw inside the end').toBe(1);
        await pause(900);
        const st = a.ed.capture.stable as unknown as { computing: boolean };
        expect([told, st.computing], 'no verdict: the engine ended its calculation').toEqual([[], false]);
        const f = flushed(a);
        expect([f.code, /host listener failed/.test(f.message ?? '')], f.message).toEqual(['capture-failed', true]);
    });
});
