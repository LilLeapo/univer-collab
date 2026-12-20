/**
 * Round 25 of the Univer adapters (docs/reviews/2026-12-18-r25-triage-adapters.md), each shape as the reviewer checked it:
 * the author, another client, a joiner and a fresh Univer of the model show the same at rest, a peer's operations included.
 *
 *  - R25A-A1 (REQ-AD229, REQ-AD226, ASM-AD165): a chain of text members, each in its own INDIRECT range listed from the last
 *    member up, whose condition compares the member above with a plain copy of it (A's t01). Round 24 cleared a member the
 *    sheets plugin dropped a result on and told it to the engine: in the told calculation the next member's
 *    pre-calculation read the cleared cell next to its copy that still held the value, so one tell freed one link and the
 *    bound (four tells) left the fifth member cleared on the author and the peer. With the first member's condition false
 *    for good (E2 a value), the members below were cleared too, within the bound (x01 (a)). A dropped result on a member
 *    that shows a value now makes a run of the stable result due, and nothing is cleared or told;
 *  - R25A-A2 (REQ-AD229, REQ-AD123): `droppedResults` ran in the passes of a run too: a pass cleared a member, the next
 *    pass's pre-calculation read it, the run went to its fourth pass and kept a cleared member (every joiner of such a
 *    workbook; every client after an edit when the workbook holds an array). The passes leave what the plugin drops, as a
 *    fresh Univer's passes do;
 *  - REQ-AD229's other rules: no run while the procedure is stopped (a parked editor, REQ-AD200; A's t05), none for a
 *    dropped result on a member that shows nothing or on a plain member the plugin wrote, and a group that turns on RAND
 *    comes to rest (round 24's bound test, from a peer);
 *  - REQ-AD230 (found by B's round-24 v01 N3 with an array, on this round's fix before it): a run whose first pass carried
 *    the names of a sheet just removed (the engine's queued dirty data joins the pass, ASM-AD72) computed a text member's
 *    reference to the removed sheet as one to an empty sheet (ASM-AD39); the next pass's #REF! was dropped by the plugin
 *    and, the passes' drops left alone, the run kept the reference. The run begins again from no state after such a pass;
 *  - R25A-A4: killers of A's m06 (the first form of `copy` in `keepResultsOnFormulas`: `{f:'B1'}`, `{f:'='}` in a blocked
 *    array's way; A's t04);
 *  - REQ-AD219 since round 25: the adapters no longer take a text member's result away when its group's formula is written
 *    (`textMembers` is gone, the catalog's A868 retired): where the plugin drops the member's result, the run of REQ-AD229
 *    does it (three calculations where the clear took one);
 *  - after the first hand-back: P26A-A1 (lane A's t13: a head written in the same tick as an input its group reads, the
 *    clear left a text member empty), P26A-A2 (lane A's t14 s19: a text member rewritten with its own `si` was a head),
 *    LIM-AD77 (the fix's x01 (b): the engine's own), P26A-E1 (lane E's p02: a peer's or the host's identical rewrite of the
 *    group's formula cell over a chain of text members), P26A-A3 (lane A's t14 s101_full, s109, s116: heads and inputs in
 *    one tick over text members, the same clear);
 *  - the twelfth follow-up, lane F's gaps: P26A-F2 (lane F's f03: an edit at a calculation start of the run that began
 *    again after a peer removed a sheet; REQ-AD230, REQ-AD128) and P26A-F3 (lane F's f07: two text members in one row of
 *    a calculation's records, the first showing nothing; REQ-AD229).
 * The joiners run under the production default undo policy `'structure'` (since the third hand-back; a peer's `cells.set`
 * keeps Univer's undo stack as it does in production, REQ-AD57). Family 1 under undo (the coordinator's families at the
 * end of round 25): the host shapes of P26A-A1, P26A-A2, P26A-A3 and P26A-E1 again, B's host undoing, redoing and undoing
 * again, every step compared (`hostUndoRedo`): an undo or a redo of a head's write is a head's write too. P26A-E1's
 * scalars shape without an array is LIM-AD77's under undo (a chain frees one link a calculation), pinned in "LIM-AD77".
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { RedoCommand, UndoCommand } from '@univerjs/core';
import { RemoveSheetCommand, SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet, precheckOps, validateOps } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { CALCULATION_START, TRIGGER_CALCULATION } from '../src/univer/engine';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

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

function joiner(book: Book, name: string): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'structure', rest: 10 });
    open.push(ed);
    ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, name };
}

async function compareSides(sides: Side[], max = 6): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push(`(oracle: ${run.passes} passes, not converged)`);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

/**
 * At rest within a bound: a run that never ends (passes that make another run due) is no rest. Checked every 100 turns,
 * and given up past 60 calculation starts on the sides together (an edit and a run are 5 a side), so that such a
 * livelock fails the test in seconds rather than at its timeout.
 */
async function rest(...sides: Side[]): Promise<boolean> {
    let n = 0;
    const subs = sides.map((s) =>
        s.h.commands.onCommandExecuted((info) => {
            if (info.id === CALCULATION_START) n++;
        })
    );
    try {
        for (let i = 0; i < 50; i++) {
            if (await engineSettled(sides.map((s) => s.h), 100)) return true;
            if (n > 60) return false;
        }
        return false;
    } finally {
        for (const d of subs) d.dispose();
    }
}
const num = (v: number) => ({ v, t: 2 });
type Cells = Record<number, Record<number, unknown>>;
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v ?? null;
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const setCells = (s: Side, sheet: string, cells: Cells) => {
    const rows = Object.keys(cells).map(Number);
    const cols = Object.values(cells).flatMap((row) => Object.keys(row).map(Number));
    const range = { startRow: Math.min(...rows), endRow: Math.max(...rows), startColumn: Math.min(...cols), endColumn: Math.max(...cols) };
    return s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range, value: cells });
};
const cellsSet = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;

interface SheetSpec {
    id: string;
    name: string;
    rows?: number;
    cols?: number;
    cells: Cells;
}
function bookOf(sheets: SheetSpec[]): Book {
    const raw: Record<string, unknown> = {};
    for (const s of sheets) raw[s.id] = { id: s.id, name: s.name, rowCount: s.rows ?? 20, columnCount: s.cols ?? 12, cellData: s.cells };
    return extractBook({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: sheets.map((s) => s.id), sheets: raw } as never);
}

/** the host's commands on B (A applies B's operations), or a peer's operations applied on A and B */
type Step = { host: (b: Side) => unknown } | { peer: Op[] };

/** calculation starts on `h` from now (`count()`), until `off()` */
function starts(h: Headless): { count: () => number; off: () => void } {
    let n = 0;
    const sub = h.commands.onCommandExecuted((info) => {
        if (info.id === CALCULATION_START) n++;
    });
    return { count: () => n, off: () => sub.dispose() };
}

/**
 * A's flow: A and B load `model`; the step; then a joiner C loads what the clients hold. The differences at load (A, B)
 * and at rest after the step (A, B, C, each against the others and against a fresh Univer of the model); whether every
 * client came to rest.
 */
async function stepThenJoin(model: Book, step: Step): Promise<{ load: string[]; after: string[]; rested: boolean[]; sides: Side[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    const rested = [await rest(A, B)];
    const load = await compareSides([A, B]);
    if ('peer' in step) {
        expect([validateOps(step.peer), precheckOps(B.ed.model, step.peer)], 'the model accepts the peer\'s operations').toEqual([null, null]);
        for (const x of [A, B]) x.ed.apply(structuredClone(step.peer));
    } else {
        expect(await step.host(B)).toBe(true);
        rested.push(await rest(B));
        const ops = B.ed.flush();
        A.ed.apply(structuredClone(ops));
    }
    rested.push(await rest(A, B));
    const C = joiner(cloneBook(A.ed.model), 'C');
    rested.push(await rest(A, B, C));
    return { load, after: await compareSides([A, B, C]), rested, sides: [A, B, C] };
}

/**
 * Family 1 under undo (round 25, the coordinator's families): A and B load `model`; B's host runs `host`, then undoes,
 * redoes and undoes again (Univer's undo of B's own commands, under the production policy `'structure'`). After each step
 * the operations are handed out both ways until none is left (`handOut`), a joiner C loads A's model, and A, B and C are compared with
 * each other and with a fresh Univer of the model. The first step that differs or does not come to rest ('' for none).
 */
/**
 * Operations handed out both ways until two rounds in a row hand out none (a late report comes a turn later, REQ-AD151),
 * each side at rest in between. False when a side does not come to rest or the operations do not stop.
 */
async function handOut(A: Side, B: Side): Promise<boolean> {
    let quiet = 0;
    for (let i = 0; i < 10 && quiet < 2; i++) {
        if (!(await rest(A, B))) return false;
        await new Promise<void>((r) => setTimeout(r, 0));
        const ops = A.ed.flush();
        const back = B.ed.flush();
        quiet = ops.length || back.length ? 0 : quiet + 1;
        if (ops.length) B.ed.apply(structuredClone(ops));
        if (back.length) A.ed.apply(structuredClone(back));
    }
    return quiet >= 2 && (await rest(A, B));
}

async function hostUndoRedo(model: Book, host: (b: Side) => unknown): Promise<string> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    if (!(await rest(A, B))) return 'load: not at rest';
    const STEPS: Array<[string, () => unknown]> = [
        ['cmd', () => host(B)],
        ['undo', () => B.h.commands.executeCommand(UndoCommand.id)],
        ['redo', () => B.h.commands.executeCommand(RedoCommand.id)],
        ['undo2', () => B.h.commands.executeCommand(UndoCommand.id)],
    ];
    for (const [step, act] of STEPS) {
        if ((await act()) !== true) return `${step}: not executed`;
        if (!(await handOut(B, A))) return `${step}: not at rest`;
        const C = joiner(cloneBook(A.ed.model), 'C');
        if (!(await rest(A, B, C))) return `${step}: not at rest with a joiner`;
        const diffs = await compareSides([A, B, C], 3);
        if (diffs.length) return `${step}: ${diffs.join(' ; ')}`;
    }
    return '';
}

/**
 * A's t01 (Tab1): D2 a value `v0`; E(r) `=D(r)` for D2 and every member (E2 the value `e2` instead, when given); H(r) =
 * 100·r; members D3..D(2+L) `{f:'B1', si:'g'}`; the group's formula cell D15 `=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)` (D14 = 1,
 * E14 `=D14`: it computes a reference), so the member of row r computes CHOOSE(IF(N(D(r-1))=N(E(r-1)),1,2),H(r),5); F1..FL
 * `=INDIRECT("D…")` from the last member up (`forward`: from the first down). Tab2: A1 = 1, B1 `=A1*2` (a write of A1
 * computes a formula), and `=SEQUENCE(2)` with `array`.
 */
function chain(L: number, v0: number, o: { array?: boolean; forward?: boolean; e2?: number } = {}): Book {
    const t1: Cells = {};
    const put = (r: number, c: number, x: unknown) => ((t1[r] ??= {})[c] = x);
    put(1, 3, num(v0));
    for (let r = 1; r <= 1 + L; r++) put(r, 4, { f: `=D${r + 1}` });
    if (o.e2 !== undefined) put(1, 4, num(o.e2));
    for (let r = 2; r <= 1 + L; r++) {
        put(r, 3, { f: 'B1', si: 'g' });
        put(r, 7, num(100 * (r + 1)));
    }
    put(13, 3, num(1));
    put(13, 4, { f: '=D14' });
    put(14, 3, { f: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)', si: 'g' });
    put(14, 7, num(1500));
    for (let i = 0; i < L; i++) put(i, 5, { f: `=INDIRECT("D${o.forward ? 3 + i : 2 + L - i}")` });
    const t2: Cells = { 0: { 0: num(1) } };
    t2[0]![1] = { f: '=A1*2' };
    if (o.array) t2[0]![9] = { f: '=SEQUENCE(2)' };
    return bookOf([{ id: 's1', name: 'Tab1', rows: 20, cols: 12, cells: t1 }, { id: 's2', name: 'Tab2', rows: 20, cols: 12, cells: t2 }]);
}
const members = (h: Headless, L: number) => Array.from({ length: L }, (_, i) => shown(h, 's1', 2 + i, 3));
const refs = (L: number, from = 0) => Array.from({ length: L }, (_, i) => (i < from ? null : 100 * (i + 3)));
const D2 = (v: number): Cells => ({ 1: { 3: num(v) } });

describe('R25A-A1: a chain of text members, each in its own INDIRECT range, shows what a fresh Univer shows at rest, whatever its length (a run, no tells) [REQ-AD229, REQ-AD226, REQ-AD225, ASM-AD164, ASM-AD165]', () => {
    const CASES: Array<[string, number, { array?: boolean; forward?: boolean }]> = [
        ['3 members', 3, {}],
        ['4 members', 4, {}],
        ['5 members (four tells stopped short of the fifth)', 5, {}],
        ['6 members', 6, {}],
        ['9 members', 9, {}],
        ['5 members, INDIRECT from the first down (control)', 5, { forward: true }],
        ['4 members, an array in the workbook', 4, { array: true }],
        ['5 members, an array in the workbook', 5, { array: true }],
    ];
    for (const [what, L, o] of CASES) {
        for (const who of ['host', 'peer'] as const) {
            it(`A's t01: ${what}; ${who === 'host' ? "B's host writes D2 = 1 with Univer's command" : 'a peer writes D2 = 1'}: every member shows its reference everywhere`, async () => {
                const step: Step = who === 'host' ? { host: (b) => setCells(b, 's1', D2(1)) } : { peer: [cellsSet('s1', D2(1))] };
                const { load, after, rested, sides } = await stepThenJoin(chain(L, 0, o), step);
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(load).toEqual([]);
                expect(after).toEqual([]);
                expect(sides.map((s) => members(s.h, L)), 'D3..').toEqual([refs(L), refs(L), refs(L)]);
            }, 120_000);
        }
    }
    // E2 a value: the first member's result is 5 for good once D2 = 1, the plugin drops it, it shows nothing; the members below
    // compare it (nothing) with its copy (5) in the pre-calculation and keep the reference a fresh Univer's first pass gave
    for (const [L, array] of [[2, false], [3, false], [5, false], [3, true], [5, true]] as Array<[number, boolean]>) {
        for (const who of ['host', 'peer'] as const) {
            it(`x01 (a): ${L} members, E2 = 0 a value${array ? ', an array in the workbook' : ''}; ${who === 'host' ? "B's host writes D2 = 1" : 'a peer writes D2 = 1'}: the first member shows nothing, the others their reference`, async () => {
                const step: Step = who === 'host' ? { host: (b) => setCells(b, 's1', D2(1)) } : { peer: [cellsSet('s1', D2(1))] };
                const { load, after, rested, sides } = await stepThenJoin(chain(L, 0, { array, e2: 0 }), step);
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(load).toEqual([]);
                expect(after).toEqual([]);
                expect(sides.map((s) => members(s.h, L)), 'D3..').toEqual([refs(L, 1), refs(L, 1), refs(L, 1)]);
            }, 120_000);
        }
    }
    // the stable result leaves a member's reference under a record (x01 (a): D4 compares D3, nothing, with E3, 5): every
    // later calculation that computes a formula records it again (ASM-AD169) and a run follows (LIM-AD76, LIM-240); an edit
    // elsewhere and the host's writes back and forth still end on the same
    it("x01 (a): 3 members, E2 = 0; B's host writes D2 = 1, Tab2!A1 = 2, D2 = 0, D2 = 1, each at rest: the same as a fresh Univer each time [LIM-240, LIM-AD76, ASM-AD169]", async () => {
        const A = joiner(chain(3, 0, { e2: 0 }), 'A');
        const B = joiner(chain(3, 0, { e2: 0 }), 'B');
        expect(await rest(A, B)).toBe(true);
        const writes: Array<[string, Cells]> = [['s1', D2(1)], ['s2', { 0: { 0: num(2) } }], ['s1', D2(0)], ['s1', D2(1)]];
        for (const [sheet, cells] of writes) {
            expect(setCells(B, sheet, cells)).toBe(true);
            expect(await rest(B)).toBe(true);
            A.ed.apply(structuredClone(B.ed.flush()));
            expect(await rest(A, B)).toBe(true);
            expect(await compareSides([A, B]), `after ${sheet} ${JSON.stringify(cells)}`).toEqual([]);
        }
        expect(members(B.h, 3)).toEqual(refs(3, 1));
    }, 120_000);
});

describe("R25A-A2: the passes of a run leave the sheets plugin's drops as a fresh Univer's passes do (a load, a join) [REQ-AD229, REQ-AD123, REQ-AD117, REQ-AD225]", () => {
    for (const L of [3, 4, 5, 6]) {
        for (const array of [false, true]) {
            it(`A's t01 loaded with D2 = 1: ${L} members${array ? ', an array in the workbook' : ''}: the joiner shows every reference, as a fresh Univer`, async () => {
                const C = joiner(chain(L, 1, { array }), 'C');
                expect(await rest(C), 'at rest').toBe(true);
                expect(await compareSides([C])).toEqual([]);
                expect(members(C.h, L)).toEqual(refs(L));
            }, 120_000);
        }
    }
    // the run's second pass records D4 (its pre-calculation reads D3, which shows nothing, and its copy, 5) over the reference
    // the first pass wrote: the plugin keeps that, and so does the oracle
    for (const array of [false, true]) {
        it(`x01 (a) loaded with D2 = 1, E2 = 0: 3 members${array ? ', an array in the workbook' : ''}: a pass's record over an earlier pass's reference stays as in a fresh Univer`, async () => {
            const C = joiner(chain(3, 1, { array, e2: 0 }), 'C');
            expect(await rest(C), 'at rest').toBe(true);
            expect(await compareSides([C])).toEqual([]);
            expect(members(C.h, 3)).toEqual(refs(3, 1));
        }, 120_000);
    }
});

describe('REQ-AD229: a run for a dropped result on a shown value only, none while stopped, and rest with a volatile group [REQ-AD229, REQ-AD200, ASM-AD166, LIM-AD35]', () => {
    // Tab1 A3 = 1, C3 =A3, H1..H3 100/200/300; group g D1 =CHOOSE(IF(N($C$3)=5,1,2),H1,5); D3 `member`; E1 =INDIRECT("D3"):
    // D3's result is 5 before and after A3 = 2, the pre-calculation records it, the main loop too
    const scalar = (member: Record<string, unknown>): Book => {
        const t1: Cells = {};
        for (let r = 0; r < 3; r++) t1[r] = { 7: num(100 * (r + 1)) };
        t1[2]![0] = num(1);
        t1[2]![2] = { f: '=A3' };
        t1[0]![3] = { f: '=CHOOSE(IF(N($C$3)=5,1,2),H1,5)', si: 'g' };
        t1[2]![3] = member;
        t1[0]![4] = { f: '=INDIRECT("D3")' };
        return bookOf([{ id: 's1', name: 'Tab1', cells: t1 }]);
    };
    const NONE: Array<[string, Record<string, unknown>, unknown]> = [
        ["a text member that shows nothing ({f:'B1', si g})", { f: 'B1', si: 'g' }, null],
        ['a plain member the plugin writes ({si g})', { si: 'g' }, 5],
    ];
    for (const [what, member, d3] of NONE) {
        it(`${what}, its result 5 before and after; B's host writes A3 = 2: one calculation, no run, the same as a fresh Univer`, async () => {
            const A = joiner(scalar(member), 'A');
            const B = joiner(scalar(member), 'B');
            expect(await rest(A, B)).toBe(true);
            const n = starts(B.h);
            expect(setCells(B, 's1', { 2: { 0: num(2) } })).toBe(true);
            expect(await rest(B)).toBe(true);
            n.off();
            A.ed.apply(structuredClone(B.ed.flush()));
            expect(await rest(A, B)).toBe(true);
            expect(n.count(), 'calculations after the write').toBe(1);
            expect(await compareSides([A, B])).toEqual([]);
            expect([shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3)]).toEqual([d3, d3]);
        }, 120_000);
    }
    // every sheet of a result: on one sheet a text member that shows nothing and computes 5 before and after, on the other a
    // text member that shows its reference H3 until Tab1!A3 = 2 turns its group's result into 5; both dropped in one
    // calculation, each sheet first in turn
    for (const staleOn of ['s1', 's2'] as const) {
        it(`two sheets, the member that showed a reference on ${staleOn === 's1' ? 'Tab1' : 'Tab2'}; B's host writes Tab1!A3 = 2: the run comes, the same as a fresh Univer`, async () => {
            const sheet = (stale: boolean, first: boolean): Cells => {
                const t: Cells = {};
                for (let r = 0; r < 3; r++) t[r] = { 7: num(100 * (r + 1)) };
                if (first) t[2]![0] = num(1);
                if (stale) t[0]![3] = { f: `=CHOOSE(IF(${first ? '' : 'Tab1!'}$A$3=1,1,2),H1,5)`, si: 'p' };
                else {
                    t[2]![2] = { f: first ? '=A3' : '=Tab1!A3' };
                    t[0]![3] = { f: '=CHOOSE(IF(N($C$3)=5,1,2),H1,5)', si: 'q' };
                }
                t[2]![3] = { f: 'B1', si: stale ? 'p' : 'q' };
                return t;
            };
            const model = bookOf([
                { id: 's1', name: 'Tab1', cells: sheet(staleOn === 's1', true) },
                { id: 's2', name: 'Tab2', cells: sheet(staleOn === 's2', false) },
            ]);
            const { load, after, rested, sides } = await stepThenJoin(model, { host: (b) => setCells(b, 's1', { 2: { 0: num(2) } }) });
            expect(rested.every(Boolean), 'at rest').toBe(true);
            expect(load).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => [shown(s.h, 's1', 2, 3), shown(s.h, 's2', 2, 3)])).toEqual([[null, null], [null, null], [null, null]]);
        }, 120_000);
    }
    // A's t05: round 24's q01 on a parked editor (its only `onDirty` subscriber gone after a flush, REQ-AD200): the host's
    // write of A3 = 2 has the plugin drop the reference on D3's record; the parked editor asks for no calculation, and back
    // it shows the stable result
    it("A's t05: q01 on a parked editor; the host writes A3 = 2: no calculation asked for while parked, the stable result back", async () => {
        const t1: Cells = {};
        for (let r = 0; r < 3; r++) t1[r] = { 7: num(100 * (r + 1)) };
        t1[2]![0] = num(1);
        t1[2]![2] = { f: '=A3' };
        t1[0]![3] = { f: '=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5)', si: 'g' };
        t1[2]![3] = { f: 'B1', si: 'g' };
        t1[0]![4] = { f: '=INDIRECT("D3")' };
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
        open.push(ed);
        const sub = ed.onDirty(() => {});
        ed.load(bookOf([{ id: 's1', name: 'Tab1', cells: t1 }]));
        const A: Side = { h, ed, name: 'A' };
        expect(await rest(A)).toBe(true);
        ed.flush();
        sub();
        const asked: string[] = [];
        const watch = h.commands.onCommandExecuted((info) => {
            const p = info.params as { dirtyRanges?: unknown[]; forceCalculation?: boolean } | undefined;
            if (info.id === TRIGGER_CALCULATION && (p?.dirtyRanges?.length || p?.forceCalculation)) asked.push(JSON.stringify(p));
        });
        expect(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 0), value: { v: 2 } })).toBe(true);
        expect(await rest(A)).toBe(true);
        watch.dispose();
        expect(asked, 'calculations the parked editor asked for').toEqual([]);
        ed.onDirty(() => {});
        ed.flush();
        expect(await rest(A)).toBe(true);
        expect(await compareSides([A])).toEqual([]);
        expect(shown(h, 's1', 2, 3)).toBe(300);
    }, 120_000);
    // round 24's bound test, from a peer: 40 text members of a group whose formula turns on RAND; each calculation turns some
    // from a reference into 5. The write's calculation, then one run (the volatile function never converges: four passes)
    for (const who of ['host', 'peer'] as const) {
        it(`40 text members of {=CHOOSE(IF(RAND()<0.5,1,2),H1,5), si g}; ${who === 'host' ? "B's host writes H1" : "a peer's write of H1 applied"}: at rest, five calculations at most`, async () => {
            const t1: Cells = {};
            for (let r = 0; r < 41; r++) t1[r] = { 7: num(r + 1) };
            t1[0]![3] = { f: '=CHOOSE(IF(RAND()<0.5,1,2),H1,5)', si: 'g' };
            for (let r = 1; r < 41; r++) t1[r]![3] = { f: 'B1', si: 'g' };
            const B = joiner(bookOf([{ id: 's1', name: 'Tab1', rows: 60, cells: t1 }]), 'B');
            expect(await engineSettled([B.h], 3000), 'loaded').toBe(true);
            const n = starts(B.h);
            if (who === 'host') expect(setCells(B, 's1', { 0: { 7: num(2) } })).toBe(true);
            else B.ed.apply([cellsSet('s1', { 0: { 7: num(2) } })]);
            const settled = await engineSettled([B.h], 3000);
            n.off();
            expect(settled, `at rest (${n.count()} calculations)`).toBe(true);
            expect(n.count()).toBeLessThanOrEqual(5);
            expect(B.ed.flush().length, 'operations').toBe(who === 'host' ? 1 : 0);
        }, 120_000);
    }
    // P26A-F3 (lane F's f07; the twelfth follow-up): two text members in one row of a calculation's records, the first
    // showing nothing, the second showing a value the plugin drops. Tab1 row 2: g's member under
    // =CHOOSE(IF($A$3=$C$3,2,2),H1,5) (always the scalar 5: it shows nothing) and h's under =CHOOSE(IF($A$3=$C$3,1,2),H1,5)
    // (a reference while A3 = C3: it shows 200); C3 the value 1. A peer writes A3 = 2: h gives the scalar 5, which the
    // plugin drops on h's member, which kept 200; a fresh Univer shows nothing there, so a run is due (REQ-AD229). Every
    // record of a row is looked at (the mutant f11 looked at the first only: A and B kept 200). The control puts the member
    // that shows a value first in its row
    for (const showingFirst of [false, true]) {
        it(`P26A-F3: ${showingFirst ? 'control: the member that shows a value first in its row' : 'the member that shows nothing first in its row'}; a peer writes A3 = 2: h's member shows nothing on A, B and a joiner, as in a fresh Univer`, async () => {
            const t1: Cells = {};
            for (let r = 0; r < 3; r++) t1[r] = { 7: num(100 * (r + 1)) };
            t1[2]![0] = num(1);
            t1[2]![2] = num(1);
            const [cs, cr] = showingFirst ? [4, 3] : [3, 4];
            t1[0]![cs] = { f: '=CHOOSE(IF($A$3=$C$3,2,2),H1,5)', si: 'g' };
            t1[0]![cr] = { f: '=CHOOSE(IF($A$3=$C$3,1,2),H1,5)', si: 'h' };
            t1[1]![cs] = { f: 'B1', si: 'g' };
            t1[1]![cr] = { f: 'B1', si: 'h' };
            t1[2]![cs] = { si: 'g' };
            t1[2]![cr] = { si: 'h' };
            const model = bookOf([{ id: 's1', name: 'Tab1', cells: t1 }]);
            const { load, after, rested, sides } = await stepThenJoin(model, { peer: [cellsSet('s1', { 2: { 0: num(2) } })] });
            expect(load, 'at load').toEqual([]);
            expect(rested.every(Boolean), 'at rest').toBe(true);
            expect(after).toEqual([]);
            expect(sides.map((s) => [shown(s.h, 's1', 1, cs), shown(s.h, 's1', 1, cr)])).toEqual([[null, null], [null, null], [null, null]]);
        }, 120_000);
    }
});

describe('REQ-AD230: a run whose pass carried sheet names begins again from no state [REQ-AD230, REQ-AD229, REQ-AD93, ASM-AD39, ASM-AD72]', () => {
    // B's v01 N3: Tab3 D1 =Tab1!H1 (si g), E1 =Tab1!H2 (si h), text members D2, E2, plain members D3, E3; a peer removes Tab1:
    // the groups give #REF!, which the plugin drops on the text members (a fresh Univer shows nothing there), and writes on
    // the plain ones. The host's command has the formula plugin rewrite the formulas (`=#REF!`), and every side shows that
    const model = (array: boolean): Book => {
        const t3: Cells = {
            0: { 3: { f: '=Tab1!H1', si: 'g' }, 4: { f: '=Tab1!H2', si: 'h' } },
            1: { 3: { f: 'B1', si: 'g' }, 4: { f: 'B1', si: 'h' } },
            2: { 3: { si: 'g' }, 4: { si: 'h' } },
        };
        const t2: Cells = { 0: { 0: num(1) } };
        if (array) t2[14] = { 8: { f: '=SEQUENCE(2)' } };
        return bookOf([
            { id: 's1', name: 'Tab1', cells: { 0: { 7: num(7) }, 1: { 7: num(8) } } },
            { id: 's2', name: 'Tab 2', cells: t2 },
            { id: 's3', name: 'Tab3', cells: t3 },
        ]);
    };
    for (const array of [true, false]) {
        for (const who of ['host', 'peer'] as const) {
            it(`${who === 'host' ? "B's host removes Tab1 with Univer's command" : 'a peer removes Tab1'}${array ? ', an array in the workbook' : ''}: the text members show the same everywhere (nothing, after a peer's removal)`, async () => {
                const step: Step = who === 'host' ? { host: (b) => b.h.commands.executeCommand(RemoveSheetCommand.id, { unitId: 'wb', subUnitId: 's1' }) } : { peer: [{ t: 'sheet.remove', sheet: 's1', index: 0 } as unknown as Op] };
                const { load, after, rested, sides } = await stepThenJoin(model(array), step);
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(load).toEqual([]);
                expect(after).toEqual([]);
                const members = sides.map((s) => [shown(s.h, 's3', 1, 3), shown(s.h, 's3', 1, 4)]);
                expect(members, 'D2, E2').toEqual(who === 'peer' ? [[null, null], [null, null], [null, null]] : [members[2], members[2], members[2]]);
            }, 120_000);
        }
    }
    // P26A-F2 (lane F's f03; the twelfth follow-up): A's host writes a value on 'Tab 2' at the k-th calculation start after
    // a peer removed Tab1, an array in the workbook (the run runs): #1 the run's first pass, which carries the removed
    // sheet's names, so the run begins again (REQ-AD230), #2 the first pass of the run begun again, #3 the next. The write
    // makes the run void. While no pass of the run has ended (#1, #2), what the run took away comes back (REQ-AD128; REQ-AD230:
    // what it holds of before stays): Tab3's cells right after the write are what they were at load, the text members
    // included. At rest A, B, a joiner and a fresh Univer agree. Kills lane F's s04 (`again()` keeps the pass count), s12
    // (`abort()` puts nothing back after an again) and s13 (`again()` holds what the run holds of before anew)
    const TAB3: Array<[number, number]> = [[0, 3], [0, 4], [1, 3], [1, 4], [2, 3], [2, 4]];
    const tab3 = (s: Side) => TAB3.map(([r, c]) => shown(s.h, 's3', r, c));
    for (const k of [1, 2, 3]) {
        it(`P26A-F2: a peer removes Tab1 (an array in the workbook), A's host writes 'Tab 2' at calculation start #${k}: ${k <= 2 ? 'Tab3 right after the write as at load; ' : ''}the same everywhere at rest`, async () => {
            const A = joiner(model(true), 'A');
            const B = joiner(model(true), 'B');
            expect(await rest(A, B)).toBe(true);
            const atLoad = tab3(A);
            let n = 0;
            let right: unknown[] | undefined;
            const sub = A.h.commands.onCommandExecuted((info) => {
                if (info.id !== CALCULATION_START || ++n !== k) return;
                queueMicrotask(() => {
                    if (setCells(A, 's2', { 5: { 5: num(3) } })) right = tab3(A);
                });
            });
            for (const x of [A, B]) x.ed.apply([{ t: 'sheet.remove', sheet: 's1', index: 0 } as unknown as Op]);
            const rested = await handOut(A, B);
            sub.dispose();
            expect(rested, 'at rest').toBe(true);
            expect(right, `a write at calculation start #${k}`).toBeDefined();
            if (k <= 2) expect(right, `Tab3 right after the write at calculation start #${k}: as at load`).toEqual(atLoad);
            const C = joiner(cloneBook(A.ed.model), 'C');
            expect(await rest(A, B, C)).toBe(true);
            expect(await compareSides([A, B, C], 3)).toEqual([]);
        }, 120_000);
    }
});

describe("R25A-A4: killers of A's m06, the first form of `copy` (a cell whose `f` is a text, no `si`, in a blocked array's way; A's t04) [REQ-AD227, ASM-AD21, ASM-AD47]", () => {
    // Tab1 A1 = 1; P14 =SEQUENCE(2)+A1*0 spills into P15, which holds the blocker: the engine's copy of it, kept and typed by
    // the merge (`s:""|1`), shows while the array is blocked; B writes P14 = 9 and the array goes
    for (const [what, blocker] of [["{f:'B1'}", { f: 'B1' }], ["{f:'='}", { f: '=' }]] as const) {
        it(`A's t04: ${what} in P14's way, then B's host writes P14 = 9: the same as a fresh Univer at load and after`, async () => {
            const t1: Cells = { 0: { 0: num(1), 7: num(7) }, 13: { 15: { f: '=SEQUENCE(2)+A1*0' } }, 14: { 15: blocker } };
            const model = bookOf([{ id: 's1', name: 'Tab1', rows: 20, cols: 18, cells: t1 }]);
            const { load, after, rested } = await stepThenJoin(model, { host: (b) => setCells(b, 's1', { 13: { 15: num(9) } }) });
            expect(rested.every(Boolean), 'at rest').toBe(true);
            expect(load, 'at load, the array blocked: the typed blank of the copy').toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
});

describe("REQ-AD219 since round 25: a text member's result of the formula of before goes by REQ-AD229's run, not by a clear (P26A-A1) [REQ-AD219, REQ-AD229, REQ-AD125]", () => {
    // A's q07b of round 22 (`adapters.r22.test.ts`): D1 =H1 (g), D2 a text member, D3 a member. The member formula of D2 is a
    // reference (=H2): Univer writes 200 there. A peer rewrites D1 to a computed formula, whose result on D2 the plugin
    // drops while D2 shows 200: a run is due (REQ-AD229) and takes it away. Until round 25 REQ-AD219 cleared D2 before the
    // tell (one calculation); the clear, read by the pre-calculation of the same calculation, left a member empty that a
    // fresh Univer shows (P26A-A1, below), so it is gone: a run, at most an edit's five calculations
    for (const [what, d2] of [["{f:'B1', si g}", { f: 'B1', si: 'g' }], ["{f:'=', si g}", { f: '=', si: 'g' }]] as Array<[string, Record<string, unknown>]>) {
        it(`D2 ${what}, showing 200; a peer rewrites D1 =H1 to =H1*10: a run on the client that applies it, D2 shows nothing, as in a fresh Univer`, async () => {
            const cells: Cells = {};
            for (let r = 0; r < 3; r++) cells[r] = { 7: num(100 * (r + 1)) };
            cells[0]![3] = { f: '=H1', si: 'g' };
            cells[1]![3] = d2;
            cells[2]![3] = { si: 'g' };
            const A = joiner(bookOf([{ id: 's1', name: 'Tab1', cells }]), 'A');
            expect(await rest(A)).toBe(true);
            expect(shown(A.h, 's1', 1, 3), 'D2 at load').toBe(200);
            const n = starts(A.h);
            A.ed.apply([cellsSet('s1', { 0: { 3: { f: '=H1*10', si: 'g' } } })]);
            expect(await rest(A)).toBe(true);
            n.off();
            expect(n.count(), 'calculations after the apply: the edit and a run').toBeGreaterThan(1);
            expect(n.count()).toBeLessThanOrEqual(5);
            expect(shown(A.h, 's1', 1, 3), 'D2 after').toBe(null);
            expect(await compareSides([A])).toEqual([]);
        }, 120_000);
    }
});

describe("P26A-A1: a head written in the same tick as an input its group reads keeps a text member's value for the calculation (lane A's t13) [REQ-AD219, REQ-AD229, REQ-AD125, ASM-AD164, ASM-AD165, ASM-AD169]", () => {
    // Tab1: A3 = 1, C3 =A3, H1..H3 = 100/200/300; g: D1 =CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5), the text member D3
    // {f:'B1', si:'g'} (its result the reference H3: 300), E1 =INDIRECT("D3"). A3 = 2 and D1 written again with its si (a
    // head) in one tick: the engine's pre-calculation of E1's INDIRECT reads A3 new and C3 old and records a scalar for
    // D3, and the plugin drops the main loop's reference. Round 25 until then cleared D3 for the head (REQ-AD219): empty,
    // no run (REQ-AD229 looked at a member that shows a value), where a fresh Univer and a bare Univer show 300. Controls:
    // the head's formula changed (a scalar: nothing anywhere), D1 alone (no mixture), no E1
    const F = '=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5)';
    const book = (indirect: boolean): Book => {
        const cells: Cells = {};
        for (let r = 0; r < 3; r++) cells[r] = { 7: num(100 * (r + 1)) };
        cells[2]![0] = num(1);
        cells[2]![2] = { f: '=A3' };
        cells[0]![3] = { f: F, si: 'g' };
        cells[2]![3] = { f: 'B1', si: 'g' };
        if (indirect) cells[0]![4] = { f: '=INDIRECT("D3")' };
        return bookOf([{ id: 's1', name: 'Tab1', cells }]);
    };
    type How = 'two writes' | 'one write' | 'head changed' | 'no input' | 'no indirect';
    const headOf = (how: How) => (how === 'head changed' ? `${F}+0` : F);
    const host = (s: Side, how: How): boolean => {
        if (how === 'one write') return setCells(s, 's1', { 0: { 3: { f: headOf(how), si: 'g' } }, 2: { 0: num(2) } }) as boolean;
        if (how !== 'no input' && !setCells(s, 's1', { 2: { 0: num(2) } })) return false;
        return setCells(s, 's1', { 0: { 3: { f: headOf(how), si: 'g' } } }) as boolean;
    };
    const ops = (how: How): Op[] => {
        if (how === 'one write') return [cellsSet('s1', { 0: { 3: { f: headOf(how), si: 'g' } }, 2: { 0: num(2) } })];
        return [...(how === 'no input' ? [] : [cellsSet('s1', { 2: { 0: num(2) } })]), cellsSet('s1', { 0: { 3: { f: headOf(how), si: 'g' } } })];
    };
    for (const how of ['two writes', 'one write', 'head changed', 'no input', 'no indirect'] as const) {
        for (const who of ['host', 'peer'] as const) {
            it(`${how}, ${who === 'host' ? "B's host" : 'a peer'}: A, B, a joiner and a fresh Univer show the same at rest`, async () => {
                const model = book(how !== 'no indirect');
                const { after, rested, sides } = await stepThenJoin(model, who === 'host' ? { host: (b) => host(b, how) } : { peer: ops(how) });
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(after).toEqual([]);
                if (how === 'two writes' || how === 'one write') {
                    // what lane A saw: a bare Univer, given the host's writes, keeps D3's 300; so do the clients now
                    const bare = headless(cloneBook(model), { formula: true, unitId: 'wb', checkRuntime: false });
                    open.push(bare);
                    await engineSettled([bare], 4000);
                    host({ h: bare } as Side, how);
                    await engineSettled([bare], 4000);
                    expect([shown(bare, 's1', 2, 3), ...sides.map((s) => shown(s.h, 's1', 2, 3))]).toEqual([300, 300, 300, 300]);
                }
            }, 120_000);
        }
    }
    // family 1 under undo: the undo of the head's write is a head's write (D1 back to its formula), A3 left as written
    for (const how of ['two writes', 'one write'] as const) {
        it(`${how}, B's host, then undo, redo and undo again: A, B, a joiner and a fresh Univer show the same after each step`, async () => {
            expect(await hostUndoRedo(book(true), (b) => host(b, how))).toBe('');
        }, 120_000);
    }
});

/**
 * Lane A's q world (`.review-scratch/lane-a/fq-world.ts` `book`): Tab1 and Tab2 alike: H(r) = 100·r, G(r) = (r-1) % 3, A3 = 1,
 * C3 =A3; g: D1 =CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5), text members D3, D5, D7 {f:'B1', si:'g'} (results: references),
 * a member D9; F1..F4 read the members by INDIRECT and OFFSET; with `array`, =SEQUENCE(2) on Tab2.
 */
function qbook(array: boolean): Book {
    const sheets: SheetSpec[] = ['s1', 's2'].map((id, i) => {
        const cells: Cells = {};
        for (let r = 0; r < 12; r++) cells[r] = { 7: num(100 * (r + 1)), 6: num(r % 3) };
        cells[2]![0] = num(1);
        cells[2]![2] = { f: '=A3' };
        cells[0]![3] = { f: '=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5)', si: 'g' };
        for (const r of [2, 4, 6]) cells[r]![3] = { f: 'B1', si: 'g' };
        cells[8]![3] = { si: 'g' };
        cells[0]![5] = { f: '=INDIRECT("D3")' };
        cells[1]![5] = { f: '=OFFSET(D4,1,0)' };
        cells[2]![5] = { f: '=INDIRECT("D"&(ROW()+4))' };
        cells[3]![5] = { f: '=SUM(OFFSET(D1,0,0,3,1))' };
        if (id === 's2' && array) cells[14] = { 9: { f: '=SEQUENCE(2)' } };
        return { id, name: ['Tab1', 'Tab2'][i]!, rows: 24, cols: 14, cells };
    });
    return bookOf(sheets);
}

describe("P26A-A2: a text member written with its own si, in one tick with an input its group reads, is no head (lane A's t14 s19) [REQ-AD125, REQ-AD228, REQ-AD229, ASM-AD66, ASM-AD153, ASM-AD159, ASM-AD165]", () => {
    // lane A's q world (`fq-world.ts`): Tab1 and Tab2 alike: H(r) = 100·r, G(r) = (r-1) % 3, A3 = 1, C3 =A3; g: D1
    // =CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5), text members D3, D5, D7 {f:'B1', si:'g'} (results: references), a member
    // D9; F1..F4 read the members by INDIRECT and OFFSET; with `array`, =SEQUENCE(2) on Tab2. One tick: A3 = 0 and D5 written
    // again as {f:'B1', si:'g'}. Round 25 until then took D5 for a head (any non-empty `f`): every member was told, and at
    // 14:55 every text member cleared, before a calculation whose pre-calculation reads A3 new and C3 old: D3, D5, D7 empty
    // on the author, 300, 500, 700 on the peer, a joiner and a fresh Univer (and a bare Univer keeps D3 and D7)
    const INPUT: Cells = { 2: { 0: num(0) } };
    const D5: Cells = { 4: { 3: { f: 'B1', si: 'g' } } };
    const BOTH: Cells = { 2: { 0: num(0) }, 4: { 3: { f: 'B1', si: 'g' } } };
    const WAYS: Array<[string, Step]> = [
        ["B's host, two commands in one tick", { host: (b) => setCells(b, 's1', INPUT) && setCells(b, 's1', D5) }],
        ["B's host, one command naming both cells", { host: (b) => setCells(b, 's1', BOTH) }],
        ["a peer, two operations in one apply", { peer: [cellsSet('s1', INPUT), cellsSet('s1', D5)] }],
        ["a peer, one operation naming both cells", { peer: [cellsSet('s1', BOTH)] }],
    ];
    for (const array of [false, true]) {
        const world = array ? 'an array in the workbook' : 'no array';
        for (const [way, step] of WAYS) {
            it(`${way} (${world}): D3, D5, D7 show 300, 500, 700 on A, B and a joiner, as in a fresh Univer`, async () => {
                const { after, rested, sides } = await stepThenJoin(qbook(array), step);
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(after).toEqual([]);
                expect(sides.map((s) => [2, 4, 6].map((r) => shown(s.h, 's1', r, 3)))).toEqual([[300, 500, 700], [300, 500, 700], [300, 500, 700]]);
            }, 120_000);
        }
        // family 1 under undo: the undo writes D5 back as it was, a text member again (no head), and A3 back to 1
        for (const [way, step] of WAYS) {
            if (!('host' in step)) continue;
            const go = step.host;
            it(`${way} (${world}), then undo, redo and undo again: A, B, a joiner and a fresh Univer show the same after each step`, async () => {
                expect(await hostUndoRedo(qbook(array), go)).toBe('');
            }, 120_000);
        }
        it(`control (${world}): a plain member {si:'g'} written over D5 with the input: the same at rest`, async () => {
            const { after, rested } = await stepThenJoin(qbook(array), { host: (b) => setCells(b, 's1', { 2: { 0: num(0) }, 4: { 3: { si: 'g' } } }) });
            expect(rested.every(Boolean), 'at rest').toBe(true);
            expect(after).toEqual([]);
        }, 120_000);
    }
    it("the author's write of a text member alone tells the engine of no other member of its group (REQ-AD125's head is a formula cell)", async () => {
        const A = joiner(qbook(false), 'A');
        expect(await rest(A)).toBe(true);
        const told: string[] = [];
        const sub = A.h.commands.onCommandExecuted((info) => {
            if (info.id !== TRIGGER_CALCULATION) return;
            const ranges = ((info.params as { dirtyRanges?: Array<{ range: { startRow: number; endRow: number; startColumn: number; endColumn: number } }> })?.dirtyRanges ?? []).map((d) => d.range);
            for (const g of ranges) for (const r of [0, 2, 6, 8]) if (g.startRow <= r && r <= g.endRow && g.startColumn <= 3 && 3 <= g.endColumn) told.push(`D${r + 1}`);
        });
        expect(setCells(A, 's1', D5)).toBe(true);
        expect(await rest(A)).toBe(true);
        sub.dispose();
        expect(told).toEqual([]);
        expect(await compareSides([A])).toEqual([]);
    }, 120_000);
});

describe("LIM-AD77: a text member that shows nothing, whose result turns into a reference while the pre-calculation reads a mixture, stays empty until the next calculation that computes a formula (the fix's x01 (b); the engine's own) [LIM-AD77, LIM-241, REQ-AD229, ASM-AD169, ASM-AD165, ASM-AD164]", () => {
    // `probes/x01-variants.test.ts` (b): Tab1 A3 = 1, C3 =A3, H1..H3 = 100/200/300; g: D1 =CHOOSE(IF(N($C$3)=5,1,2),H1,5), the
    // text member D3 {f:'B1', si:'g'} (a scalar: nothing shown), E1 =INDIRECT("D3"); Tab2 A1 = 1, B1 =A1*2. A3 = 5: the
    // pre-calculation of E1 reads A3 new and C3 old, records 5 for D3, and the sheets plugin drops the main loop's 300. The
    // clients present and a bare Univer show nothing, a joiner and a fresh Univer 300; the next calculation that computes a
    // formula (Tab2!A1 = 2) heals every one of them. Fails when Univer computes it right: LIM-AD77 then goes
    const model = (): Book => {
        const t1: Cells = { 0: { 3: { f: '=CHOOSE(IF(N($C$3)=5,1,2),H1,5)', si: 'g' }, 4: { f: '=INDIRECT("D3")' } } };
        for (let r = 0; r < 3; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
        t1[2]![0] = num(1);
        t1[2]![2] = { f: '=A3' };
        t1[2]![3] = { f: 'B1', si: 'g' };
        return bookOf([
            { id: 's1', name: 'Tab1', cells: t1 },
            { id: 's2', name: 'Tab2', cells: { 0: { 0: num(1), 1: { f: '=A1*2' } } } },
        ]);
    };
    const A3: Cells = { 2: { 0: num(5) } };
    for (const who of ['host', 'peer'] as const) {
        it(`${who === 'host' ? "B's host" : 'a peer'} writes A3 = 5: A, B and a bare Univer show nothing on D3, a joiner 300; a write of Tab2!A1 heals all`, async () => {
            const m = model();
            const { after, sides } = await stepThenJoin(m, who === 'host' ? { host: (b) => setCells(b, 's1', A3) } : { peer: [cellsSet('s1', A3)] });
            const bare = headless(cloneBook(m), { formula: true, unitId: 'wb', checkRuntime: false });
            open.push(bare);
            await engineSettled([bare], 4000);
            setCells({ h: bare } as unknown as Side, 's1', A3);
            await engineSettled([bare], 4000);
            expect([...sides.map((s) => shown(s.h, 's1', 2, 3)), shown(bare, 's1', 2, 3)], 'A, B, the joiner, a bare Univer').toEqual([null, null, 300, null]);
            expect(after).toContain('stable~A s1!2,3: n:300|2 vs (nothing)');
            const [A, B, C] = sides as [Side, Side, Side];
            expect(setCells(B, 's2', { 0: { 0: num(2) } })).toBe(true);
            expect(await rest(B)).toBe(true);
            const ops = B.ed.flush();
            A.ed.apply(structuredClone(ops));
            C.ed.apply(structuredClone(ops));
            setCells({ h: bare } as unknown as Side, 's2', { 0: { 0: num(2) } });
            expect(await rest(A, B, C)).toBe(true);
            await engineSettled([bare], 4000);
            expect([...sides.map((s) => shown(s.h, 's1', 2, 3)), shown(bare, 's1', 2, 3)], 'healed').toEqual([300, 300, 300, 300]);
            expect(await compareSides([A, B, C])).toEqual([]);
        }, 120_000);
    }
    // a chain of text members (A's t01 world, `chain(6, 2)`, no array; P26A-E1's scalars shape under undo, found by the
    // family-1 undo set at the end of round 25): B's host rewrites the group's formula cell D15 to one that computes scalars
    // (every member shows nothing, as in a fresh Univer), then undoes. Each member's result turns into a reference while its
    // INDIRECT pre-calculation reads the member above it empty: A and B show the first member only; a joiner and a fresh
    // Univer show every reference, and so does a bare Univer given the same commands (it kept the values of before the
    // rewrite: its history differs). Each later calculation that computes a formula frees one link: five writes of Tab2!A1.
    // The same on the 14:55 code. Fails when it is fixed (REQ-AD229 also looking at members that show nothing, the
    // mutant A913, heals it at the undo; with an array in the workbook the run heals it)
    it("a chain of six text members, no array: B's host rewrites D15 to scalars and undoes: A and B show the first member only, a joiner every reference; each later calculation that computes a formula frees one link", async () => {
        const L = 6;
        const model = chain(L, 2);
        const first = (k: number) => refs(L).map((v, i) => (i < k ? v : null));
        const A = joiner(model, 'A');
        const B = joiner(model, 'B');
        expect(await rest(A, B)).toBe(true);
        expect(setCells(B, 's1', { 14: { 3: { f: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15*2,5)', si: 'g' } } })).toBe(true);
        expect(await handOut(B, A)).toBe(true);
        expect([members(A.h, L), members(B.h, L)], 'after the rewrite').toEqual([first(0), first(0)]);
        expect(await B.h.commands.executeCommand(UndoCommand.id)).toBe(true);
        expect(await handOut(B, A)).toBe(true);
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        expect([members(A.h, L), members(B.h, L), members(o, L)], 'after the undo: A, B, a fresh Univer').toEqual([first(1), first(1), refs(L)]);
        for (let i = 1; i <= 5; i++) {
            expect(setCells(B, 's2', { 0: { 0: num(2 + i) } })).toBe(true);
            expect(await handOut(B, A)).toBe(true);
            expect([members(A.h, L), members(B.h, L)], `after write ${i} of Tab2!A1`).toEqual([first(1 + i), first(1 + i)]);
        }
        const C = joiner(cloneBook(A.ed.model), 'C');
        expect(await rest(A, B, C)).toBe(true);
        expect(await compareSides([A, B, C])).toEqual([]);
    }, 120_000);
});

describe("P26A-E1: the group's formula cell of a chain of text members written again, with no input change, by a peer or the host (lane E's p02) [REQ-AD219, REQ-AD125, REQ-AD229, ASM-AD159, ASM-AD165]", () => {
    // A's t01 world (`chain`): one `cells.set` (or the host's SetRangeValuesCommand) writes D15 {f, si:'g'} again, the same
    // formula or another. At 14:55 the head's `textMembers` cleared every text member before the tell; in the calculation
    // each member's INDIRECT pre-calculation read the one above it cleared, recorded a scalar, and the plugin dropped the
    // main loop's reference: A and B showed the first member only, a joiner, a fresh and a bare Univer every reference
    // (lane E's fuzz n01, seed 5). Nothing is cleared now (REQ-AD219 since round 25)
    const GF2 = '=CHOOSE(IF(N(D14)=N(E14),1,2),H15*2,5)';
    const SHAPES: Array<[string, number, number, string]> = [
        ['the same formula, 6 members, D2 = 2 (n01 seed 5)', 6, 2, '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)'],
        ['the same formula, 3 members', 3, 2, '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)'],
        ['the same formula, 4 members', 4, 2, '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)'],
        ['the same formula, 6 members, D2 = 0', 6, 0, '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)'],
        ['another formula (H15*2: scalars), 6 members', 6, 2, GF2],
    ];
    for (const array of [false, true]) {
        for (const who of ['peer', 'host'] as const) {
            for (const [what, L, v0, gf] of SHAPES) {
                it(`${what}, ${who === 'peer' ? 'a peer' : "B's host"}${array ? ', an array in the workbook' : ''}: A, B and a joiner show what a fresh Univer shows`, async () => {
                    const cell: Cells = { 14: { 3: { f: gf, si: 'g' } } };
                    const { load, after, rested, sides } = await stepThenJoin(chain(L, v0, { array }), who === 'peer' ? { peer: [cellsSet('s1', cell)] } : { host: (b) => setCells(b, 's1', cell) });
                    expect(load, 'at load').toEqual([]);
                    expect(rested.every(Boolean), 'at rest').toBe(true);
                    expect(after).toEqual([]);
                    if (gf !== GF2) expect(sides.map((s) => members(s.h, L))).toEqual(sides.map(() => refs(L)));
                }, 120_000);
            }
        }
        // family 1 under undo: the undo writes D15 back as it was, a head again. The scalars shape without an array is
        // LIM-AD77's (the members show nothing before the undo, and the chain frees one link a calculation): "LIM-AD77" below
        for (const [what, L, v0, gf] of array ? [SHAPES[0]!, SHAPES[4]!] : [SHAPES[0]!]) {
            it(`${what}, B's host${array ? ', an array in the workbook' : ''}, then undo, redo and undo again: A, B, a joiner and a fresh Univer show the same after each step`, async () => {
                expect(await hostUndoRedo(chain(L, v0, { array }), (b) => setCells(b, 's1', { 14: { 3: { f: gf, si: 'g' } } }))).toBe('');
            }, 120_000);
        }
    }
});

describe("P26A-A3: lane A's t14 shapes s101_full, s109_peer_head_plus_input, s116_host_head_plus_input: heads and inputs in one tick over text members (P26A-A1's mechanism, other triggers) [REQ-AD219, REQ-AD125, REQ-AD228, REQ-AD229, ASM-AD165, ASM-AD169]", () => {
    // In lane A's q world (`qbook`). At 14:55 the heads' `textMembers` cleared the text members before a calculation whose
    // pre-calculation read a mixture; the plugin then dropped their references and they stayed empty on the author (and on
    // B where B applied the same head), with no run; the coordinator's rerun: all three fail on 14:55, pass under lane A's
    // n17 (no clear). Nothing is cleared now (REQ-AD219 since round 25)
    //  - s101_full (two host ticks on Tab2): tick 1 writes a second head D3 =CHOOSE(IF($A$3=$C$3,1,2),H1,5) and a text member
    //    D9 {f:'B1', si:'g'}; tick 2 writes F3 =INDIRECT("D3"), A3 = 0 and a bare {si:'g'} over D3 (Univer's merge keeps
    //    its f, ASM-AD36). At 14:55 A showed D5 empty, B and the oracle 300; in lane A's form, without any one of the
    //    tick-2 writes it agreed (here: without the input it agrees at 14:55, without the bare {si} it does not); the
    //    reader F3 is not needed (s101_no_reader, the coordinator's correction): an earlier tick writes a second head and a
    //    text member, one tick then writes A3 and a bare {si:'g'} over that head;
    //  - s109: a head rewrite D1 =CHOOSE(IF($A$3=$C$3,1,2),H1,5) and A3 = 0 in one tick (lane A: a peer's one op);
    //  - s116: A3 = 2 and a head rewrite D1 =CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,6) in one tick (lane A: the host's
    //    two commands). Each from the host and from a peer
    const H = (f: string) => ({ f, si: 'g' });
    const tick1: Cells = { 2: { 3: H('=CHOOSE(IF($A$3=$C$3,1,2),H1,5)') }, 8: { 3: { f: 'B1', si: 'g' } } };
    const s101 = (b: Side, reader: boolean, input: boolean, bare: boolean) => async () => {
        if (!setCells(b, 's2', { 2: { 3: tick1[2]![3] } }) || !setCells(b, 's2', { 8: { 3: tick1[8]![3] } })) return false;
        if (!(await rest(b))) return false;
        let ok = true;
        if (reader) ok = setCells(b, 's2', { 2: { 5: { f: '=INDIRECT("D3")' } } });
        if (input) ok = setCells(b, 's2', { 2: { 0: num(0) } }) && ok;
        if (bare) ok = setCells(b, 's2', { 2: { 3: { si: 'g' } } }) && ok;
        return ok;
    };
    const S101: Array<[string, boolean, boolean, boolean]> = [
        ['s101_full', true, true, true],
        // the coordinator's correction: the reader is not needed; the input and the bare {si} over the second head in one tick
        ['s101_no_reader (tick 2 without F3: A3 = 0 and the bare {si} over D3)', false, true, true],
        ['control s101_no_input (tick 2 without A3 = 0)', true, false, true],
        // lane A's control (A the host, B given each tick's operations): in this form (B the host, A given both ticks at
        // once) it failed at 14:55 as well, D5 empty on A and B
        ['s101_no_bare (tick 2 without the bare {si})', true, true, false],
    ];
    const s109: Cells = { 0: { 3: H('=CHOOSE(IF($A$3=$C$3,1,2),H1,5)') }, 2: { 0: num(0) } };
    const s116: Cells = { 2: { 0: num(2) }, 0: { 3: H('=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,6)') } };
    const ONE_TICK: Array<[string, Step]> = [
        ['s109_peer_head_plus_input: a peer, one operation naming the head D1 and A3 = 0', { peer: [cellsSet('s1', s109)] }],
        ["s109, B's host: two commands in one tick", { host: (b) => setCells(b, 's1', { 0: s109[0]! }) && setCells(b, 's1', { 2: s109[2]! }) }],
        ["s116_host_head_plus_input: B's host, A3 = 2 and the head D1 in two commands in one tick", { host: (b) => setCells(b, 's1', { 2: s116[2]! }) && setCells(b, 's1', { 0: s116[0]! }) }],
        ['s116, a peer: one operation naming both', { peer: [cellsSet('s1', s116)] }],
    ];
    for (const array of [false, true]) {
        const world = array ? 'an array in the workbook' : 'no array';
        for (const [name, reader, input, bare] of S101) {
            it(`${name}, B's host, two ticks on Tab2 (${world}): A, B and a joiner show what a fresh Univer shows`, async () => {
                const { load, after, rested } = await stepThenJoin(qbook(array), { host: (b) => s101(b, reader, input, bare)() });
                expect(load, 'at load').toEqual([]);
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(after).toEqual([]);
            }, 120_000);
        }
        for (const [name, step] of ONE_TICK) {
            it(`${name} (${world}): A, B and a joiner show what a fresh Univer shows`, async () => {
                const { load, after, rested } = await stepThenJoin(qbook(array), step);
                expect(load, 'at load').toEqual([]);
                expect(rested.every(Boolean), 'at rest').toBe(true);
                expect(after).toEqual([]);
            }, 120_000);
        }
        // family 1 under undo: the undo takes back the last command of the step (the bare {si} over the second head, or the
        // head D1), redo writes it again
        for (const [name, reader, input, bare] of S101.slice(0, 2)) {
            it(`${name}, B's host (${world}), then undo, redo and undo again: A, B, a joiner and a fresh Univer show the same after each step`, async () => {
                expect(await hostUndoRedo(qbook(array), (b) => s101(b, reader, input, bare)())).toBe('');
            }, 120_000);
        }
        for (const [name, step] of ONE_TICK) {
            if (!('host' in step)) continue;
            const go = step.host;
            it(`${name} (${world}), then undo, redo and undo again: A, B, a joiner and a fresh Univer show the same after each step`, async () => {
                expect(await hostUndoRedo(qbook(array), go)).toBe('');
            }, 120_000);
        }
    }
});
