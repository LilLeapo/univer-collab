/**
 * Round 25 of the Univer adapters, reviewer B's findings (docs/reviews/2026-12-18-r25-triage-adapters.md): the author (A,
 * whose host runs Univer's commands), a client that applies A's operations (B), a joiner (C) and a fresh Univer of the
 * model show the same at rest, in a workbook with no array formula (where the engine's run at rest covers nothing:
 * REQ-AD122) and in one with an array. Each shape as B's probes built it (`.review-scratch/r25-adapters-b/p01` to `p07`,
 * `m01`):
 *  - R25A-B1 (REQ-AD228, ASM-AD170): a member moved onto its group's last formula cell keeps the `si` and has no `f`; the
 *    group lost a formula cell, and the members, which the engine computes by the last one, were not told (`groupsLeft`
 *    compared the `si` only). Also on the other paths a cell keeps its `si` and loses its formula by: a peer's member written
 *    over it, the host's `{f: null}` or `{f: 'B1'}` over it;
 *  - R25A-B2 (REQ-AD228, REQ-AD125, ASM-AD170): the undo of a formula cell's move to another sheet writes it back with its
 *    `f` and `si` by the `move-range` alone; the members of the sheet it came back to were not told (on its own sheet the
 *    formula plugin's own write of the cell, a head, tells them);
 *  - R25A-B3 (REQ-AD224): a value written over a cell whose `f` is a text, without `f: null`: Univer keeps the `f`, the
 *    model holds no value on formula content; the author showed the value;
 *  - R25A-B4 (REQ-AD125, REQ-AD228): a bare `{si}` written over a formula cell: Univer's merge keeps the `f`, the cell is a
 *    formula cell of the group, which no head named;
 *  - R25A-B5: B's p07 (both sides of a move lose a group's formula cell: B's r25m01, r25m03, r25m04), p06 (a peer's eight
 *    writes, a parked editor's calculations: B's r25m06, r25m10 on this round's code), and a reduced form of B's no-array
 *    fuzz `m01` with its shrunk seeds;
 *  - REQ-AD228 on a `move-range` whose `from` side writes a group's formula cell in (the host's own MoveRangeMutation: a
 *    command's undo has the formula plugin's own write of the cell too): the fix's A921, A922;
 *  - after the first hand-back: R25A-B3's remaining loss (FOLLOWUP-C item 1: the value a write names wins over a text
 *    `f`, ASM-AD171), P26A-F1 (lane F's f02: a write that changes none of v, t, f, si changes no cached result), P26A-C1
 *    (lane C's p01: the adapters' own `dropBeyond` takes a group's last formula cell away; with the formula property batch's
 *    F2, a lone row count shrink that cuts one of a group's two formula cells) and P26A-C2 (lane C's p02: the undo of a
 *    move to another sheet writes the formula of before back over a peer's head of the same group);
 *  - P26A-E2 (lane E's p07, REQ-AD231): the host renames a sheet to the name it has; the full calculation of a rename ran on
 *    the author alone, and a formula written that reads a text member computed by its empty cell on the other clients;
 *  - the twelfth follow-up, lane F's P26A-F4: `groupsChanged` with a group that both leaves and joins (lane F's g08, on the
 *    function as P26A-C2 rewrote it). Lane F's c04 (no `textMembers` for the joined groups of a move) targets a line
 *    P26A-A1 removed; the joined groups of a move are told as the left ones are (R25A-B2, P26A-C2 above).
 * The editors run under the production default undo policy `'structure'` (a peer's `cells.set` keeps Univer's undo
 * stack, REQ-AD57; FOLLOWUP-P26C2): under `'any'` a remote operation clears it, and an undo after one undoes nothing.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { RedoCommand, UndoCommand } from '@univerjs/core';
import { AutoFillCommand, ClearSelectionContentCommand, ClearSelectionFormatCommand, DeleteRangeMoveLeftCommand, DeleteRangeMoveUpCommand, InsertColCommand, InsertRangeMoveDownCommand, InsertRangeMoveRightCommand, InsertRowCommand, MoveRangeCommand, MoveRangeMutation, MoveRowsCommand, RemoveColCommand, RemoveRowCommand, ReorderRangeCommand, SetBorderBasicCommand, SetRangeValuesCommand, SetStyleCommand, SetWorksheetColumnCountCommand, SetWorksheetNameCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import { afterEach, describe, expect, it } from 'vitest';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { CALCULATION_START, groupsChanged } from '../src/univer/engine';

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

function joiner(book: Book, name: string, undo: 'structure' | 'any' = 'structure'): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo, rest: 8 });
    open.push(ed);
    ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, name };
}

/** A parked editor (REQ-AD200): subscribed before its load, the subscriber gone after it; its procedure is stopped. */
async function parked(book: Book, name: string): Promise<Side> {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', rest: 8 });
    open.push(ed);
    const off = ed.onDirty(() => {});
    ed.load(cloneBook(book));
    await rest({ h });
    ed.flush();
    off();
    return { h, ed, name };
}

async function compareSides(sides: Side[], max = 4): Promise<string[]> {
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

const rest = (...sides: Array<{ h: Headless }>): Promise<boolean> => engineSettled(sides.map((s) => s.h), 4000);
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops;
}
/** Flushed both ways until two rounds in a row hand out nothing (a late report comes a turn later, REQ-AD151). */
async function settle(A: Side, B: Side): Promise<void> {
    let quiet = 0;
    for (let i = 0; i < 10 && quiet < 2; i++) {
        const ops = pass(A, B);
        await rest(A, B);
        await turn();
        await turn();
        const back = pass(B, A);
        quiet = ops.length || back.length ? 0 : quiet + 1;
        if (ops.length || back.length) await rest(A, B);
    }
}
/** At rest: a joiner C from A's model, and A, B, C compared with each other and with a fresh Univer of the model. */
async function check(A: Side, B: Side): Promise<string[]> {
    await settle(A, B);
    const C = joiner(A.ed.model, 'C');
    await rest(A, B, C);
    return (await compareSides([A, B, C], 3)).filter((d) => !d.startsWith('(oracle:'));
}

type Cells = Record<number, Record<number, unknown>>;
/** B's `book3`: Tab1, 'Tab 2', Tab3 (24 x 14) with values; with `array`, `=SEQUENCE(2)` on 'Tab 2' (14,8). */
function world(array: boolean): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = { v: ((r * 5 + c * 3 + i) % 9) + 1, t: 2 };
        if (array && id === 's2') (d[14] ??= {})[8] = { f: '=SEQUENCE(2)' };
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: 24, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
async function pair(array: boolean, undo: 'structure' | 'any' = 'structure'): Promise<{ A: Side; B: Side }> {
    const A = joiner(world(array), 'A', undo);
    const B = joiner(world(array), 'B', undo);
    await rest(A, B);
    return { A, B };
}
const op = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;
/** A peer's `cells.set`, applied on A and B. */
async function peer(A: Side, B: Side, sheet: string, cells: Cells): Promise<void> {
    pass(A, B);
    for (const s of [A, B]) s.ed.apply(structuredClone([op(sheet, cells)]));
    await settle(A, B);
}
const ex = (s: Side, id: string, params?: Record<string, unknown>) => s.h.commands.executeCommand(id, params ? { unitId: 'wb', ...params } : undefined);
const rng = (r0: number, c0: number, r1 = r0, c1 = c0) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const put = (s: Side, sheet: string, r: number, c: number, cell: unknown) => ex(s, SetRangeValuesCommand.id, { subUnitId: sheet, range: rng(r, c), value: { [r]: { [c]: cell } } });
const mv = (fr: number, fc: number, tr: number, tc: number, from = 's2', to = 's2', h = 0) => ({ subUnitId: from, fromSubUnitId: from, toSubUnitId: to, fromRange: rng(fr, fc, fr + h, fc), toRange: rng(tr, tc, tr + h, tc) });
const F1 = '=Tab1!$B$2*10';
const F2 = '=Tab1!$B$3*1000';
const WORLDS: Array<[string, boolean]> = [
    ['no array', false],
    ['an array in the workbook', true],
];

/** The steps of a command on A, its undo, redo and undo again, each compared at rest: the first step that differs. */
async function steps(A: Side, B: Side, cmd: () => Promise<unknown>): Promise<string> {
    const all: Array<[string, () => Promise<unknown>]> = [['cmd', cmd], ['undo', () => ex(A, UndoCommand.id)], ['redo', () => ex(A, RedoCommand.id)], ['undo2', () => ex(A, UndoCommand.id)]];
    for (const [step, go] of all) {
        await go();
        const diffs = await check(A, B);
        if (diffs.length) return `${step}: ${diffs.join(' ; ')}`;
    }
    return '';
}

describe('R25A-B1: a member moved onto a formula cell of its own group, and a formula cell that keeps its si and loses its formula on the other paths [REQ-AD228, REQ-AD125, ASM-AD170, ASM-AD153, ASM-AD66, LIM-AD75]', () => {
    // B's p01: g on 'Tab 2' with P1 (2,2), P2 (9,2), its last formula cell, members (5,5), (12,3), (13,3), a text member (7,7);
    // h with (3,2) and a member (6,5)
    const G = { 2: { 2: { f: F1, si: 'g' } }, 9: { 2: { f: F2, si: 'g' } }, 5: { 5: { si: 'g' } }, 12: { 3: { si: 'g' } }, 13: { 3: { si: 'g' } }, 7: { 7: { f: 'B1', si: 'g' } }, 3: { 2: { f: F1, si: 'h' } }, 6: { 5: { si: 'h' } } };
    const CASES: Array<[string, (A: Side, B: Side) => Promise<unknown>]> = [
        ["B's p01: the host moves member (5,5) onto P2 with MoveRange", (A) => ex(A, MoveRangeCommand.id, mv(5, 5, 9, 2))],
        ["B's p01: the host moves member (5,5) onto P1", (A) => ex(A, MoveRangeCommand.id, mv(5, 5, 2, 2))],
        ["B's p01: the host moves the text member (7,7) onto P2", (A) => ex(A, MoveRangeCommand.id, mv(7, 7, 9, 2))],
        ["B's p01: the host moves the members (12,3)..(13,3) onto (9,2)..(10,2)", (A) => ex(A, MoveRangeCommand.id, mv(12, 3, 9, 2, 's2', 's2', 1))],
        ["B's p01 control: the host moves h's member (6,5) onto P2", (A) => ex(A, MoveRangeCommand.id, mv(6, 5, 9, 2))],
        ["B's p01 control: the host moves a value (2,4) onto P2", (A) => ex(A, MoveRangeCommand.id, mv(2, 4, 9, 2))],
        ["B's p01 control: the host moves P1 onto P2", (A) => ex(A, MoveRangeCommand.id, mv(2, 2, 9, 2))],
        // the same change of P2 by other paths: the `si` kept, the formula gone
        ['a peer writes a member {si: g} over P2', async (A, B) => {
            for (const s of [A, B]) s.ed.apply(structuredClone([op('s2', { 9: { 2: { si: 'g' } } })]));
        }],
        ["the host writes {f: null} over P2 (Univer's merge keeps the si)", (A) => put(A, 's2', 9, 2, { f: null })],
        ["the host writes {f: 'B1'} over P2 (a text member now)", (A) => put(A, 's2', 9, 2, { f: 'B1' })],
    ];
    for (const [where, array] of WORLDS) {
        for (const [name, go] of CASES) {
            it(`${name} (${where}): A, B, a joiner and a fresh Univer agree after it, its undo, redo and undo`, async () => {
                const { A, B } = await pair(array);
                await peer(A, B, 's2', G);
                expect(await steps(A, B, () => go(A, B))).toBe('');
            }, 120_000);
        }
    }
});

describe("R25A-B2: the undo of a formula cell's move to another sheet tells the members of the sheet it comes back to [REQ-AD228, REQ-AD125, ASM-AD170, ASM-AD153]", () => {
    // B's p02: g on 'Tab 2' with P1 (2,2), P2 (9,2), members (5,5), (12,3); Tab3 holds a group with the same si ('same'),
    // another si ('other') or none
    const CASES: Array<[string, Record<string, unknown>]> = [
        ['P2 to Tab3 (9,3)', mv(9, 2, 9, 3, 's2', 's3')],
        ['P1 to Tab3 (2,3)', mv(2, 2, 2, 3, 's2', 's3')],
        ['P2 onto Tab3 (9,2)', mv(9, 2, 9, 2, 's2', 's3')],
        ['control: P2 to (9,6) on its own sheet', mv(9, 2, 9, 6)],
    ];
    for (const [where, array] of WORLDS) {
        for (const three of ['same', 'other', 'none'] as const) {
            for (const [name, cmd] of CASES) {
                it(`B's p02, Tab3 ${three}: the host moves ${name}, undoes, redoes, undoes (${where}): every step agrees`, async () => {
                    const { A, B } = await pair(array);
                    await peer(A, B, 's2', { 2: { 2: { f: F1, si: 'g' } }, 9: { 2: { f: F2, si: 'g' } }, 5: { 5: { si: 'g' } }, 12: { 3: { si: 'g' } } });
                    if (three !== 'none') {
                        const id = three === 'same' ? 'g' : 'k';
                        await peer(A, B, 's3', { 2: { 2: { f: F1, si: id } }, 9: { 2: { f: F2, si: id } }, 5: { 5: { si: id } }, 12: { 3: { si: id } } });
                    }
                    expect(await steps(A, B, () => ex(A, MoveRangeCommand.id, cmd))).toBe('');
                }, 120_000);
            }
        }
    }
});

describe('R25A-B3: a value written over a cell whose f is a text, without f: null, shows what the model holds [REQ-AD224, ASM-AD36, ASM-AD153, ASM-AD159]', () => {
    // B's p03: Tab3 (3,3) made `{f:'B1'}`, `{f:'='}`, `{si:'zz'}` (no formula cell of zz) or `{f:'B1', si:'zz'}` by the host or by a
    // peer, then the host writes a value over it
    const FIRSTS: Array<[string, Record<string, unknown>]> = [
        ['{f: B1}', { f: 'B1' }],
        ['{f: "="}', { f: '=' }],
        ['{si: zz}', { si: 'zz' }],
        ['{f: B1, si: zz}', { f: 'B1', si: 'zz' }],
    ];
    const SECONDS: Array<[string, Record<string, unknown>]> = [
        ['{v: 5, t: 2}', { v: 5, t: 2 }],
        ['{v: "x", t: 1}', { v: 'x', t: 1 }],
        ['{v: 5}', { v: 5 }],
        ['{v: 5, t: 2, si: null}', { v: 5, t: 2, si: null }],
        ['control {v: 5, t: 2, f: null}', { v: 5, t: 2, f: null }],
        ['control {v: 5, t: 2, f: null, si: null} (the facade)', { v: 5, t: 2, f: null, si: null }],
    ];
    const RUNS: Array<[string, 'host' | 'peer', boolean]> = [
        ['the host wrote it, no array', 'host', false],
        ['a peer wrote it, no array', 'peer', false],
        ['the host wrote it, an array in the workbook', 'host', true],
    ];
    for (const [where, first, array] of RUNS) {
        for (const [fname, cell] of FIRSTS) {
            for (const [sname, value] of SECONDS) {
                it(`B's p03: Tab3 (3,3) ${fname} (${where}); the host writes ${sname} over it: A shows what B, a joiner and a fresh Univer show`, async () => {
                    const { A, B } = await pair(array);
                    if (first === 'peer') await peer(A, B, 's3', { 3: { 3: cell } });
                    else {
                        await put(A, 's3', 3, 3, cell);
                        expect(await check(A, B)).toEqual([]);
                    }
                    await put(A, 's3', 3, 3, value);
                    expect(await check(A, B)).toEqual([]);
                }, 120_000);
            }
        }
    }
});

describe('R25A-B4: a bare {si} written over a formula cell makes it a formula cell of the group, told as a head [REQ-AD125, REQ-AD228, ASM-AD36, ASM-AD153]', () => {
    const Q = '=Tab1!$C$4*100';
    // B's p04; the group g has members (5,4), (12,2)
    const SHAPES: Array<[string, Cells, [number, number], Record<string, unknown>]> = [
        ['g has members only; {si: g} over a plain formula cell (2,7)', { 5: { 4: { si: 'g' } }, 12: { 2: { si: 'g' } }, 2: { 7: { f: Q } } }, [2, 7], { si: 'g' }],
        ["g has members only; {si: g} over h's formula cell (2,7), h with a member", { 5: { 4: { si: 'g' } }, 12: { 2: { si: 'g' } }, 2: { 7: { f: Q, si: 'h' } }, 6: { 5: { si: 'h' } } }, [2, 7], { si: 'g' }],
        ['g has P1 (2,2); {si: g} over a plain formula cell (9,7) after it', { 2: { 2: { f: F1, si: 'g' } }, 5: { 4: { si: 'g' } }, 12: { 2: { si: 'g' } }, 9: { 7: { f: F2 } } }, [9, 7], { si: 'g' }],
        ["control: {si: g} over h's text member {f: B1, si: h}", { 5: { 4: { si: 'g' } }, 12: { 2: { si: 'g' } }, 2: { 7: { f: 'B1', si: 'h' } } }, [2, 7], { si: 'g' }],
        ['control: {f, si: g} over the plain formula cell (the head named)', { 5: { 4: { si: 'g' } }, 12: { 2: { si: 'g' } }, 2: { 7: { f: Q } } }, [2, 7], { f: Q, si: 'g' }],
    ];
    for (const [where, array] of WORLDS) {
        for (const [name, cells, [r, c], write] of SHAPES) {
            it(`B's p04: ${name} (${where}): the same everywhere`, async () => {
                const { A, B } = await pair(array);
                await peer(A, B, 's2', cells);
                await put(A, 's2', r, c, write);
                expect(await check(A, B)).toEqual([]);
            }, 120_000);
        }
    }
});

describe("R25A-B5: both sides of a move lose a group's last formula cell (B's p07: B's r25m01, r25m03, r25m04) [REQ-AD228, ASM-AD170]", () => {
    const CASES: Array<[string, Record<string, unknown>]> = [
        ["same sheet: g's (9,2) onto h's last formula cell (10,2)", mv(9, 2, 10, 2)],
        ["across sheets: g's (9,2) of 'Tab 2' onto k's last formula cell (9,2) of Tab3", mv(9, 2, 9, 2, 's2', 's3')],
        ["across sheets: k's (9,2) of Tab3 onto g's last formula cell (9,2) of 'Tab 2'", mv(9, 2, 9, 2, 's3', 's2')],
    ];
    for (const [name, cmd] of CASES) {
        it(`${name}, no array: the host's MoveRange, undo, redo and undo agree everywhere`, async () => {
            const { A, B } = await pair(false);
            await peer(A, B, 's2', { 2: { 2: { f: F1, si: 'g' } }, 9: { 2: { f: F2, si: 'g' } }, 5: { 5: { si: 'g' } }, 12: { 3: { si: 'g' } }, 3: { 2: { f: F1, si: 'h' } }, 10: { 2: { f: F2, si: 'h' } }, 6: { 6: { si: 'h' } }, 14: { 3: { si: 'h' } } });
            await peer(A, B, 's3', { 2: { 2: { f: F1, si: 'k' } }, 9: { 2: { f: F2, si: 'k' } }, 5: { 5: { si: 'k' } }, 12: { 3: { si: 'k' } } });
            expect(await steps(A, B, () => ex(A, MoveRangeCommand.id, cmd))).toBe('');
        }, 120_000);
    }
});

describe("REQ-AD228: a `move-range` whose `from` side writes a group's formula cell in, the host's own mutation (the round-25 fix's A921, A922) [REQ-AD228, REQ-AD125, ASM-AD170]", () => {
    // Univer's undo of a move puts the cells its target held back on the mutation's `from` side; the formula plugin's own
    // undo writes them as `{f, si}` too (a head), so a command's undo does not show whether the `from` side is read after the
    // move (`probes/x04-samesheet-undo.test.ts`, X04_CASE=value). The host's own `MoveRangeMutation` has no such write
    for (const [where, array] of WORLDS) {
        for (const [name, other] of [['its own sheet', 's2'], ['Tab3', 's3']] as const) {
            it(`the host moves a value from ${name} onto P2 by command, then puts it back by a MoveRangeMutation (${where})`, async () => {
                const { A, B } = await pair(array);
                await peer(A, B, 's2', { 2: { 2: { f: F1, si: 'g' } }, 9: { 2: { f: F2, si: 'g' } }, 5: { 5: { si: 'g' } }, 12: { 3: { si: 'g' } } });
                await ex(A, MoveRangeCommand.id, mv(2, 4, 9, 2, other, 's2'));
                expect(await check(A, B)).toEqual([]);
                await ex(A, MoveRangeMutation.id, { from: { subUnitId: 's2', value: { 9: { 2: { f: F2, si: 'g' } } } }, to: { subUnitId: other, value: { 2: { 4: { v: 6, t: 2 } } } } });
                expect(await check(A, B)).toEqual([]);
            }, 120_000);
        }
    }
});

describe("R25A-B5: a peer's writes and a parked editor (B's p06: B's r25m06, r25m10 on this round's code) [REQ-AD229, REQ-AD200, ASM-AD165]", () => {
    // the q01 world of round 24: the text member D3 of a group whose formula reads A3 and C3 (=A3), E1 =INDIRECT("D3")
    function q01(): Book {
        const b = emptyBook();
        b.props.name = 'B';
        const t1: Cells = {};
        for (let r = 0; r < 3; r++) t1[r] = { 7: { v: 100 * (r + 1), t: 2 } };
        t1[2]![0] = { v: 1, t: 2 };
        t1[2]![2] = { f: '=A3' };
        t1[0]![3] = { f: '=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5)', si: 'g' };
        t1[2]![3] = { f: 'B1', si: 'g' };
        t1[0]![4] = { f: '=INDIRECT("D3")' };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 14, cellData: t1 } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 20, columnCount: 14, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
        b.order.push('s1', 's2');
        return b;
    }
    const a3 = (v: number) => op('s1', { 2: { 0: { v, t: 2 } } });
    it('a peer writes A3 = 2, 1, 2, 1, 2, 1, 2, 1: A and B show what a fresh Univer shows after each', async () => {
        const A = joiner(q01(), 'A');
        const B = joiner(q01(), 'B');
        await rest(A, B);
        const bad: string[] = [];
        for (const v of [2, 1, 2, 1, 2, 1, 2, 1]) {
            for (const s of [A, B]) s.ed.apply(structuredClone([a3(v)]));
            await settle(A, B);
            const diffs = (await compareSides([A, B], 3)).filter((d) => !d.startsWith('(oracle:'));
            if (diffs.length) bad.push(`A3 = ${v}: ${diffs.join(' ; ')}`);
        }
        expect(bad).toEqual([]);
    }, 120_000);
    it('a parked editor: a peer writes A3 = 2, 1, 2: one calculation for each, none asked for by capture', async () => {
        const A = await parked(q01(), 'A');
        let n = 0;
        const sub = A.h.commands.onCommandExecuted((info) => {
            if (info.id === CALCULATION_START) n++;
        });
        const counts: number[] = [];
        for (const v of [2, 1, 2]) {
            const before = n;
            A.ed.apply(structuredClone([a3(v)]));
            await rest(A);
            await turn();
            counts.push(n - before);
        }
        sub.dispose();
        expect(counts).toEqual([1, 1, 1]);
    }, 120_000);
});

describe("R25A-B5: groups that lose and gain formula cells, no array (B's m01, reduced: B's shrunk seeds, then whole seeds) [REQ-AD228, REQ-AD224, REQ-AD125, ASM-AD170]", () => {
    // B's generator, drawn the same way (so that a seed gives B's world and actions), without the peer's structure operations
    function draw(seed: number) {
        let a = seed >>> 0;
        const next = () => {
            a = (a + 0x6d2b79f5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
    }
    type Draw = ReturnType<typeof draw>;
    type Act = Record<string, any>;
    const ROWS = [2, 3, 5, 7, 9, 12];
    const COLS = [2, 3, 5, 7];
    const FORMULAS = ['=Tab1!B2*10', '=SUM(Tab1!B2:C4)', '=Tab1!$B$3+1', '=OFFSET(Tab1!$D12,2,1)', '=#REF!', '=Tab1!A8', '=IF(Tab1!B2>3,Tab1!C5,7)', '=Tab1!C3*100'];
    const ROW = (x: number) => ({ startRow: x, endRow: x, startColumn: 0, endColumn: 13, rangeType: 1 });
    const COL = (x: number) => ({ startRow: 0, endRow: 23, startColumn: x, endColumn: x, rangeType: 2 });
    /** the starting shape: g and h with two formula cells each, members and maybe a text member, on 'Tab 2' and Tab3 */
    function start(r: Draw): Op[] {
        const formula = () => r.pick(FORMULAS);
        return ['s2', 's3'].map((sh) => {
            const cells: Cells = {};
            for (const g of ['g', 'h']) {
                const base = g === 'g' ? 0 : 1;
                (cells[2 + base] ??= {})[2] = { f: formula(), si: g };
                (cells[9 + base] ??= {})[2] = { f: formula(), si: g };
                (cells[5 + base] ??= {})[5] = { si: g };
                (cells[12 - base] ??= {})[3] = { si: g };
                if (r.next() < 0.5) (cells[7 + base] ??= {})[7] = { f: 'B1', si: g };
            }
            return op(sh, cells);
        });
    }
    function act(r: Draw): Act {
        const sheet = () => r.pick(['s2', 's3']);
        const gid = () => r.pick(['g', 'h']);
        const formula = () => r.pick(FORMULAS);
        const content = (): Record<string, unknown> => {
            const k = r.next();
            if (k < 0.35) return { f: formula(), si: gid() };
            if (k < 0.55) return { si: gid() };
            if (k < 0.62) return { f: r.pick(['B1', '=', 'x']), si: gid() };
            if (k < 0.72) return { f: formula() };
            if (k < 0.86) return { v: 3, t: 2 };
            return { v: 'x', t: 1 };
        };
        const roll = r.next();
        if (roll < 0.22) {
            const sh = sheet();
            const cells: Record<number, Record<number, { c: Record<string, unknown> | null }>> = {};
            const n = 1 + r.int(3);
            for (let i = 0; i < n; i++) (cells[r.pick(ROWS)] ??= {})[r.pick(COLS)] = { c: r.next() < 0.1 ? null : content() };
            return { k: 'peer', op: { t: 'cells.set', sheet: sh, cells } };
        }
        if (roll < 0.42) {
            const cell = r.pick<Record<string, unknown>>([
                { f: formula() }, { f: formula(), si: null }, { f: 'B1' }, { f: '=' }, { f: null }, { si: null }, { si: '' }, { v: 5, t: 2 }, { v: 5, t: 2, f: null, si: null }, { f: formula(), si: gid() }, { si: gid() }, { f: null, si: null, v: null },
            ]);
            return { k: 'put', sheet: sheet(), row: r.pick(ROWS), col: r.pick(COLS), cell };
        }
        if (roll < 0.62) {
            const kind = r.next();
            const row = r.pick(ROWS);
            const col = r.pick(COLS);
            if (kind < 0.5) {
                const from = sheet();
                const to = r.next() < 0.3 ? sheet() : from;
                const h = r.next() < 0.3 ? r.int(8) : 0;
                const w = r.next() < 0.2 ? r.int(4) : 0;
                return { k: 'mv', from, to, r0: row, c0: col, r1: row + h, c1: col + w, tr: r.pick(ROWS) + r.int(2), tc: r.pick([...COLS, 8, 9]) };
            }
            if (kind < 0.62) return { k: r.pick(['insd', 'insr', 'delu', 'dell']), sheet: sheet(), row, col };
            if (kind < 0.8) return { k: 'clear', sheet: sheet(), row, col, h: r.int(8) };
            const r0 = r.pick([2, 3, 5]);
            return { k: 'reorder', sheet: sheet(), r0, r1: r0 + 3 + r.int(5), c0: r.pick([2, 3]) };
        }
        if (roll < 0.72) return { k: 'struct', id: r.pick(['s1', 's2', 's3']), kind: r.int(5), at: r.int(10) };
        if (roll < 0.85) return { k: r.next() < 0.6 ? 'undo' : 'redo' };
        return { k: 'put', sheet: sheet(), row: r.pick(ROWS), col: r.pick(COLS), cell: { f: formula() } };
    }
    async function perform(A: Side, B: Side, a: Act): Promise<void> {
        if (a.k === 'peer') {
            pass(A, B);
            for (const s of [A, B]) s.ed.apply(structuredClone([a.op as Op]));
        } else if (a.k === 'put') await put(A, a.sheet, a.row, a.col, a.cell);
        else if (a.k === 'mv') await ex(A, MoveRangeCommand.id, { subUnitId: a.from, fromSubUnitId: a.from, toSubUnitId: a.to, fromRange: rng(a.r0, a.c0, a.r1, a.c1), toRange: rng(a.tr, a.tc, a.tr + (a.r1 - a.r0), a.tc + (a.c1 - a.c0)) });
        else if (a.k === 'insd' || a.k === 'insr' || a.k === 'delu' || a.k === 'dell') {
            const id = a.k === 'insd' ? InsertRangeMoveDownCommand.id : a.k === 'insr' ? InsertRangeMoveRightCommand.id : a.k === 'delu' ? DeleteRangeMoveUpCommand.id : DeleteRangeMoveLeftCommand.id;
            await ex(A, id, { subUnitId: a.sheet, range: rng(a.row, a.col) });
        } else if (a.k === 'clear') await ex(A, ClearSelectionContentCommand.id, { subUnitId: a.sheet, ranges: [rng(a.row, a.col, a.row + a.h, a.col)] });
        else if (a.k === 'reorder') await ex(A, ReorderRangeCommand.id, { subUnitId: a.sheet, range: rng(a.r0, a.c0, a.r1, a.c0 + 1), order: { [a.r0]: a.r1, [a.r1]: a.r0 } });
        else if (a.k === 'struct') {
            const { id, kind, at } = a;
            if (kind === 0) await ex(A, InsertRowCommand.id, { subUnitId: id, range: ROW(at), direction: 0, cellValue: {} });
            else if (kind === 1) await ex(A, RemoveRowCommand.id, { subUnitId: id, range: ROW(at) });
            else if (kind === 2) await ex(A, InsertColCommand.id, { subUnitId: id, range: COL(at % 8), direction: 1, cellValue: {} });
            else if (kind === 3) await ex(A, RemoveColCommand.id, { subUnitId: id, range: COL(at % 8) });
            else await ex(A, MoveRowsCommand.id, { subUnitId: id, range: ROW(at), fromRange: ROW(at), toRange: ROW(Math.max(0, at - 2)) });
        } else await ex(A, a.k === 'undo' ? UndoCommand.id : RedoCommand.id);
    }
    /** B's world of `seed`, then `acts` (or `steps` drawn after it); the first step that differs at rest, or the end with a joiner */
    async function replay(seed: number, acts?: Act[], count = 30): Promise<string> {
        const r = draw(seed);
        const { A, B } = await pair(false);
        for (const o of start(r)) for (const s of [A, B]) s.ed.apply(structuredClone([o]));
        await settle(A, B);
        const n = acts ? acts.length : count;
        for (let i = 0; i < n; i++) {
            const a = acts ? acts[i]! : act(r);
            try {
                await perform(A, B, a);
            } catch {
                // a command the host's Univer refuses (a merged cell, a sheet gone): no defect
            }
            await settle(A, B);
            const diffs = (await compareSides([A, B], 3)).filter((d) => !d.startsWith('(oracle:'));
            if (diffs.length) return `seed ${seed} step ${i} ${JSON.stringify(a).slice(0, 160)}: ${diffs.join(' ; ')}`;
        }
        const diffs = await check(A, B);
        return diffs.length ? `seed ${seed} at the end with a joiner: ${diffs.join(' ; ')}` : '';
    }
    const mvAct = (from: string, to: string, r0: number, c0: number, r1: number, c1: number, tr: number, tc: number): Act => ({ k: 'mv', from, to, r0, c0, r1, c1, tr, tc });
    const putAct = (sheet: string, row: number, col: number, cell: Record<string, unknown>): Act => ({ k: 'put', sheet, row, col, cell });
    const peerAct = (sheet: string, cells: Cells): Act => ({ k: 'peer', op: op(sheet, cells) });
    // B's section 4 E: the shrunk actions of every failing seed (fails-m3, fails-m4), after the seed's world
    const SHRUNK: Array<[number, string, Act[]]> = [
        [149, 'R25A-B1', [mvAct('s2', 's3', 7, 5, 7, 5, 5, 8), mvAct('s3', 's3', 12, 3, 12, 3, 9, 2)]],
        [1124, 'R25A-B1', [peerAct('s2', { 9: { 2: { si: 'g' }, 5: { v: 3, t: 2 } }, 12: { 2: { f: '=Tab1!A8', si: 'g' } } }), mvAct('s2', 's2', 9, 2, 9, 2, 12, 2)]],
        [1152, 'R25A-B1', [mvAct('s3', 's3', 9, 2, 9, 2, 4, 5), putAct('s2', 12, 2, { f: '=Tab1!C3*100', si: 'g' }), mvAct('s2', 's2', 5, 5, 5, 8, 12, 2)]],
        [1072, 'R25A-B2', [peerAct('s3', { 2: { 3: { f: '=SUM(Tab1!B2:C4)', si: 'h' } } }), putAct('s3', 2, 3, { f: 'B1' }), mvAct('s2', 's3', 3, 5, 3, 5, 3, 2), { k: 'undo' }]],
        [123, 'R25A-B3', [putAct('s3', 3, 3, { f: 'B1' }), putAct('s3', 3, 3, { v: 5, t: 2 })]],
        [1090, 'R25A-B3', [putAct('s2', 5, 3, { f: '=' }), putAct('s2', 5, 3, { v: 5, t: 2 })]],
        [1120, 'R25A-B3', [putAct('s3', 2, 5, { f: '=' }), putAct('s3', 2, 5, { v: 5, t: 2 })]],
        [1295, 'R25A-B3', [putAct('s2', 5, 7, { f: '=' }), putAct('s2', 5, 7, { v: 5, t: 2 })]],
        [1350, 'R25A-B3', [putAct('s3', 3, 2, { f: 'B1' }), putAct('s3', 3, 2, { v: 5, t: 2 })]],
        [1353, 'R25A-B3', [putAct('s2', 3, 2, { f: 'B1' }), putAct('s2', 3, 2, { v: 5, t: 2 })]],
        [1165, 'R25A-B4', [{ k: 'struct', id: 's2', kind: 3, at: 2 }, peerAct('s2', { 2: { 7: { f: '=#REF!', si: 'h' } }, 3: { 2: { f: '=', si: 'h' } } }), putAct('s2', 2, 7, { si: 'g' })]],
        [1201, 'R25A-B4', [{ k: 'delu', sheet: 's2', row: 5, col: 5 }, mvAct('s3', 's2', 5, 2, 10, 2, 13, 7), putAct('s2', 9, 2, { si: 'g' })]],
        [1245, 'R25A-B4', [{ k: 'struct', id: 's2', kind: 1, at: 3 }, peerAct('s2', { 5: { 7: { f: '=Tab1!$B$3+1', si: 'g' } }, 9: { 3: { f: '=Tab1!C3*100' } } }), mvAct('s2', 's2', 9, 2, 9, 2, 10, 5), putAct('s2', 9, 3, { si: 'h' })]],
        [1331, 'R25A-B4', [{ k: 'delu', sheet: 's2', row: 7, col: 5 }, peerAct('s3', { 3: { 5: { v: 'x', t: 1 } }, 5: { 2: { f: '=Tab1!$B$3+1', si: 'h' } }, 9: { 3: { si: 'g' } } }), putAct('s3', 3, 2, { si: 'g' })]],
    ];
    for (const [seed, finding, acts] of SHRUNK) {
        it(`B's seed ${seed} shrunk (${finding}, ${acts.length} actions): every step agrees, and a joiner at the end`, async () => {
            expect(await replay(seed, acts)).toBe('');
        }, 120_000);
    }
    // whole seeds of B's no-array batches, 30 drawn steps each: 123 and 149 failed in B's batch 100..199
    for (const seed of [101, 102, 123, 149]) {
        it(`B's seed ${seed}, 30 drawn steps: every step agrees, and a joiner at the end`, async () => {
            expect(await replay(seed)).toBe('');
        }, 300_000);
    }
});

describe("R25A-B3's remaining loss: a value the host writes over a cell whose f is a text but no formula takes the formula's place, as the facade's write (the coordinator's ruling, FOLLOWUP-C item 1) [REQ-AD224, REQ-AD150, REQ-AD227, ASM-AD36, ASM-AD144, ASM-AD171]", () => {
    // Tab3 (3,3) made {f:'B1'}, {f:'='} or {f:'B1', si:'g'} (with g's formula cell Tab3 (2,2) `=Tab1!B2`: a reference, so the
    // text member shows a result, ASM-AD159), by the host or by a peer; then the host writes {v:5}, {v:5,t:2} or
    // {v:5,t:2,si:null} over it with the raw SetRangeValuesCommand. The keys the write names win: the cell leaves its `f` and
    // `si`, the model holds the value, A, B, a joiner and a fresh Univer show 5; the undo brings the text `f` back (Univer's
    // undo holds the whole cell of before, ASM-AD144), the redo the value. Until then the value was taken away (R25A-B3),
    // except for the member of g and the bare {si: zz} (a control): a value written over them loses them their `si` without
    // `valueWins` (ASM-AD36)
    const G = '=Tab1!B2';
    const FIRSTS: Array<[string, Cells]> = [
        ['{f: B1}', { 3: { 3: { f: 'B1' } } }],
        ['{f: "="}', { 3: { 3: { f: '=' } } }],
        ["{f: B1, si: g}, g's formula cell (2,2) =Tab1!B2", { 2: { 2: { f: G, si: 'g' } }, 3: { 3: { f: 'B1', si: 'g' } } }],
        ['{f: B1, si: zz} (zz has no formula cell)', { 3: { 3: { f: 'B1', si: 'zz' } } }],
        ['a bare {si: zz} (zz has no formula cell)', { 3: { 3: { si: 'zz' } } }],
    ];
    const SECONDS: Array<[string, Record<string, unknown>]> = [
        ['{v: 5}', { v: 5 }],
        ['{v: 5, t: 2}', { v: 5, t: 2 }],
        ['{v: 5, t: 2, si: null}', { v: 5, t: 2, si: null }],
    ];
    const held = (s: Side, r: number, c: number) => (s.ed.model.sheets.get('s3')?.cells.get(r)?.get(c)?.c ?? null) as Record<string, unknown> | null;
    const shown = (s: Side, r: number, c: number) => s.h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId('s3')?.getCell(r, c)?.v ?? null;
    async function first(A: Side, B: Side, who: 'host' | 'peer', cells: Cells): Promise<void> {
        if (who === 'peer') return peer(A, B, 's3', cells);
        for (const [r, row] of Object.entries(cells)) for (const [c, cell] of Object.entries(row)) await put(A, 's3', Number(r), Number(c), cell);
    }
    for (const [wname, array] of WORLDS) {
        for (const who of ['host', 'peer'] as const) {
            for (const [fname, cells] of FIRSTS) {
                for (const [sname, value] of SECONDS) {
                    it(`Tab3 (3,3) ${fname} (${who === 'host' ? 'the host wrote it' : 'a peer wrote it'}, ${wname}); the host writes ${sname} over it: the model holds 5, every side shows 5; undo, redo`, async () => {
                        const { A, B } = await pair(array);
                        await first(A, B, who, cells);
                        expect(await check(A, B)).toEqual([]);
                        const before = held(A, 3, 3);
                        await put(A, 's3', 3, 3, value);
                        expect(await check(A, B), 'the write').toEqual([]);
                        const m = held(A, 3, 3);
                        expect([m?.v, m && 'f' in m, m && 'si' in m], 'the model: the value, no f, no si').toEqual([5, false, false]);
                        expect([shown(A, 3, 3), shown(B, 3, 3)]).toEqual([5, 5]);
                        await ex(A, UndoCommand.id);
                        expect(await check(A, B), 'the undo').toEqual([]);
                        expect(held(A, 3, 3), 'the undo brings the text f back').toEqual(before);
                        await ex(A, RedoCommand.id);
                        expect(await check(A, B), 'the redo').toEqual([]);
                        expect(held(A, 3, 3)?.v).toBe(5);
                    }, 120_000);
                }
            }
        }
        it(`control: Tab3 (3,3) {f: B1} (the host wrote it, ${wname}); the host writes {f: =Tab1!$B$2*10, v: 5, t: 2} over it: the f the write names wins`, async () => {
            const { A, B } = await pair(array);
            await put(A, 's3', 3, 3, { f: 'B1' });
            expect(await check(A, B)).toEqual([]);
            await put(A, 's3', 3, 3, { f: F1, v: 5, t: 2 });
            expect(await check(A, B)).toEqual([]);
            expect(held(A, 3, 3)?.f, 'the model holds the formula the write named').toBe(F1);
        }, 120_000);
        it(`control: Tab3 (3,3) {f: B1} (the host wrote it, ${wname}); the host writes {f: B2, v: 5, t: 2} over it: the text f the write names wins (formula content, no value), every side shows the same`, async () => {
            const { A, B } = await pair(array);
            await put(A, 's3', 3, 3, { f: 'B1' });
            expect(await check(A, B)).toEqual([]);
            await put(A, 's3', 3, 3, { f: 'B2', v: 5, t: 2 });
            expect(await check(A, B)).toEqual([]);
            expect(held(A, 3, 3), 'the model holds the text f the write named').toEqual({ f: 'B2' });
        }, 120_000);
        it(`control: Tab3 (3,3) the formula =Tab1!$B$2*10 (the host wrote it, ${wname}); the host writes {v: 5, t: 2} over it: the value takes the formula's place as in a bare Univer (its formula plugin; \`valueWins\` leaves formula text), every side shows 5`, async () => {
            const { A, B } = await pair(array);
            await put(A, 's3', 3, 3, { f: F1 });
            expect(await check(A, B)).toEqual([]);
            await put(A, 's3', 3, 3, { v: 5, t: 2 });
            expect(await check(A, B)).toEqual([]);
            const bare = headless(cloneBook(world(array)), { formula: true, unitId: 'wb', checkRuntime: false });
            open.push(bare);
            await rest({ h: bare });
            for (const cell of [{ f: F1 }, { v: 5, t: 2 }]) {
                await put({ h: bare } as unknown as Side, 's3', 3, 3, cell);
                await rest({ h: bare });
            }
            const raw = bare.instances.getUnit<Workbook>('wb')?.getSheetBySheetId('s3')?.getCellMatrix().getValue(3, 3);
            expect([held(A, 3, 3)?.v, held(A, 3, 3)?.f ?? null, shown(A, 3, 3), shown(B, 3, 3), raw?.v, raw?.f ?? null], 'the model, A, B, a bare Univer').toEqual([5, null, 5, 5, 5, null]);
        }, 120_000);
    }
});

describe("P26A-F1: a write that changes none of v, t, f, si changes no cached result: style commands on a group's cells, their undo and redo (lane F's f02) [REQ-AD224, REQ-AD150, ASM-AD110, ASM-AD144]", () => {
    // Lane F's f02 (`GF='=Tab1!B2'`): 'Tab 2' g: (2,2) =Tab1!B2 {si g} (a reference: the text member shows a result,
    // ASM-AD159), members (5,5), (12,3), (13,3), the text member (7,7) {f:'B1', si:'g'}; here also a plain formula (3,8) and a
    // value (1,0). The round-25 B3 fix judged every cell a local write named, whatever its keys: a style on a member took its
    // result away on the author, and the formula plugin tells the engine nothing of a style command's write (ASM-AD110), so
    // nothing put it back until the next calculation. The undo of a style names the whole cell of before (ASM-AD144): it
    // changes no value key either. Format painter and auto-fill are in @univerjs/sheets-ui, which this copy does not install;
    // their writes are `set-range-values` with styles, the raw `{s}` write here
    const G: Cells = { 2: { 2: { f: '=Tab1!B2', si: 'g' } }, 3: { 8: { f: F1 } }, 5: { 5: { si: 'g' } }, 7: { 7: { f: 'B1', si: 'g' } }, 12: { 3: { si: 'g' } }, 13: { 3: { si: 'g' } } };
    const bold = (r0: number, c0: number, r1 = r0, c1 = c0) => (A: Side) => ex(A, SetStyleCommand.id, { subUnitId: 's2', range: rng(r0, c0, r1, c1), style: { type: 'bl', value: 1 } });
    // SetBorderBasicCommand sets the border manager's type and runs SetBorderCommand, whose write Univer's formula plugin does not
    // tell (ASM-AD110); SetBorderCommand alone reads the manager's type (none here: it returns false, lane F's f02 item ran nothing)
    const border = (r: number, c: number) => (A: Side) => ex(A, SetBorderBasicCommand.id, { subUnitId: 's2', ranges: [rng(r, c)], value: { type: 'all', style: 1, color: '#000000' } });
    const raw = (r: number, c: number) => (A: Side) => ex(A, SetRangeValuesCommand.id, { subUnitId: 's2', range: rng(r, c), value: { [r]: { [c]: { s: { bl: 1 } } } } });
    const clear = (r: number, c: number) => async (A: Side) => {
        await bold(r, c)(A);
        return ex(A, ClearSelectionFormatCommand.id, { subUnitId: 's2', ranges: [rng(r, c)] });
    };
    // auto-fill of formats names the cell's own f, si, t, v again (sheets `_getFillCells`, ONLY_FORMAT): it changes none
    const fill = (r: number, c: number) => async (A: Side) => {
        await bold(r, c)(A);
        const ok = await ex(A, AutoFillCommand.id, { subUnitId: 's2', sourceRange: rng(r, c), targetRange: rng(r, c, r + 1, c), applyType: 'ONLY_FORMAT' });
        expect(A.h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId('s2')?.getCell(r + 1, c)?.s, 'the fill wrote a style').toBeTruthy();
        return ok;
    };
    const CELLS: Array<[number, number]> = [[1, 0], [2, 2], [3, 8], [4, 5], [5, 5], [6, 7], [7, 7], [12, 3], [13, 3]];
    const keys = (s: Side) =>
        CELLS.map(([r, c]) => {
            const x = s.ed.model.sheets.get('s2')?.cells.get(r)?.get(c)?.c as Record<string, unknown> | undefined;
            return x ? { v: x.v, t: x.t, f: x.f, si: x.si } : null;
        });
    const CASES: Array<[string, (A: Side) => Promise<unknown>]> = [
        ['SetStyleCommand bold on a member (5,5)', bold(5, 5)],
        ['SetStyleCommand bold on a block of members (12,3)..(13,3)', bold(12, 3, 13, 3)],
        ["SetStyleCommand bold on g's formula cell (2,2)", bold(2, 2)],
        ['SetStyleCommand background on a member (5,5)', (A) => ex(A, SetStyleCommand.id, { subUnitId: 's2', range: rng(5, 5), style: { type: 'bg', value: { rgb: '#ff0000' } } })],
        ['SetBorderBasicCommand (SetBorderCommand) on a member (5,5)', border(5, 5)],
        ['SetRangeValuesCommand {s} on a member (5,5), raw', raw(5, 5)],
        ['ClearSelectionFormatCommand on a bold member (5,5)', clear(5, 5)],
        ['SetStyleCommand bold on the text member (7,7)', bold(7, 7)],
        ['SetRangeValuesCommand {s} on the text member (7,7), raw', raw(7, 7)],
        ['ClearSelectionFormatCommand on the bold text member (7,7)', clear(7, 7)],
        ['SetBorderBasicCommand (SetBorderCommand) on the text member (7,7)', border(7, 7)],
        ['SetStyleCommand bold on a plain formula (3,8)', bold(3, 8)],
        ['ClearSelectionFormatCommand on a bold plain formula (3,8)', clear(3, 8)],
        ['SetStyleCommand bold on a value (1,0)', bold(1, 0)],
        ['SetStyleCommand bold on a block over all of them (1,0)..(13,8)', bold(1, 0, 13, 8)],
        ['AutoFillCommand ONLY_FORMAT from a bold value (4,5) onto a member (5,5)', fill(4, 5)],
        ['AutoFillCommand ONLY_FORMAT from a bold value (6,7) onto the text member (7,7)', fill(6, 7)],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [name, go] of CASES) {
            it(`${name} (${wname}): the model's value keys stay; A, B, a joiner and a fresh Univer show the same after it, its undo, redo and undo again`, async () => {
                const { A, B } = await pair(array);
                await peer(A, B, 's2', G);
                expect(await check(A, B)).toEqual([]);
                const before = keys(A);
                const cmd = async () => {
                    expect(await go(A), 'the command ran').toBe(true);
                    await settle(A, B);
                    expect(keys(A), "the model's v, t, f, si of the cells").toEqual(before);
                };
                expect(await steps(A, B, cmd)).toBe('');
            }, 120_000);
        }
    }
});

describe("P26A-C1: a row or column count shrink that puts a group's last formula cell beyond the count tells the group's members (the adapters' own `dropBeyond`; lane C's p01) [REQ-AD228, REQ-AD61, REQ-AD168, ASM-AD153, ASM-AD66]", () => {
    // 'Tab 2' g: P1 (3,3) `=Tab1!$B$2*10`, members (4,3), (4,4), (8,6), P2 (9,2) `=Tab1!$B$3*1000` (the engine computes the
    // members by P2, the last). The host's SetWorksheetRowCountCommand to 9 or 8 rows (P2 beyond; at 8 the member (8,6) too):
    // the adapters drop what lies beyond the counts with their own quiet write (`dropBeyond`, REQ-AD61), which capture
    // does not hear, so REQ-AD228 did not tell the members: the author kept what P2 computed, B (applying the emitted
    // `rows.remove`), a joiner and a fresh Univer computed them by P1. The same with SetWorksheetColumnCountCommand and P2
    // at (10,12). A peer's `rows.remove` is the control
    const G: Cells = { 3: { 3: { f: F1, si: 'g' } }, 4: { 3: { si: 'g' }, 4: { si: 'g' } }, 8: { 6: { si: 'g' } }, 9: { 2: { f: F2, si: 'g' } } };
    const GC: Cells = { 3: { 3: { f: F1, si: 'g' } }, 4: { 3: { si: 'g' }, 4: { si: 'g' } }, 8: { 6: { si: 'g' } }, 10: { 12: { f: F2, si: 'g' } } };
    for (const [wname, array] of WORLDS) {
        for (const rowCount of [9, 8]) {
            it(`SetWorksheetRowCountCommand to ${rowCount} rows (${wname}): A, B, a joiner and a fresh Univer show the same after it, its undo, redo and undo again`, async () => {
                const { A, B } = await pair(array);
                await peer(A, B, 's2', G);
                expect(await check(A, B)).toEqual([]);
                expect(await steps(A, B, async () => expect(await ex(A, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount }), 'the command ran').toBe(true))).toBe('');
            }, 120_000);
        }
        it(`SetWorksheetColumnCountCommand to 12 columns, P2 at (10,12) (${wname}): the same after it, its undo, redo and undo again`, async () => {
            const { A, B } = await pair(array);
            await peer(A, B, 's2', GC);
            expect(await check(A, B)).toEqual([]);
            expect(await steps(A, B, async () => expect(await ex(A, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 12 }), 'the command ran').toBe(true))).toBe('');
        }, 120_000);
        it(`control: a peer's rows.remove of rows 10 to 24 (${wname}): the same at rest`, async () => {
            const { A, B } = await pair(array);
            await peer(A, B, 's2', G);
            pass(A, B);
            for (const s of [A, B]) s.ed.apply(structuredClone([{ t: 'rows.remove', sheet: 's2', at: 9, n: 15 } as unknown as Op]));
            expect(await check(A, B)).toEqual([]);
        }, 120_000);
    }
    // the formula property batch's F2 (FOLLOWUP-ADFORM-F2, `.review-scratch/props-adform/findings/F2-*.test.ts`): Tab1
    // (12 x 8) g1 with two formula cells, D1 `=H1*10` and D8 `=H1+1` (the last: the engine computes the members D2, D3 by
    // it, `#NAME?`), H1..H3 = 1, 2, 4. A count of 3 rows cuts D8: the author's members kept the cut cell's `#NAME?` (a bare
    // Univer the same), B (applying `rows.remove`) and a fresh Univer computed them by D1: 20 and 40. The lone mutation,
    // as the batch ran it, and Univer's command with its undo and redo
    function f2book(array: boolean): Book {
        const cells: Cells = { 0: { 3: { f: '=H1*10', si: 'g1' }, 7: { v: 1, t: 2 } }, 1: { 3: { si: 'g1' }, 7: { v: 2, t: 2 } }, 2: { 3: { si: 'g1' }, 7: { v: 4, t: 2 } }, 7: { 3: { f: '=H1+1', si: 'g1' } } };
        if (array) cells[0]![5] = { f: '=SEQUENCE(2)' };
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData: cells } as never));
        b.order.push('s1');
        return b;
    }
    const members = (x: Side) => [1, 2].map((r) => x.h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId('s1')?.getCell(r, 3)?.v ?? null);
    for (const [wname, array] of WORLDS) {
        it(`F2: a lone set-worksheet-row-count to 3 rows cuts D8, one of g1's two formula cells (${wname}): A, B, a joiner and a fresh Univer show the same at rest; the members 20 and 40`, async () => {
            const A = joiner(f2book(array), 'A');
            const B = joiner(f2book(array), 'B');
            await rest(A, B);
            expect(await check(A, B)).toEqual([]);
            A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: 3 });
            expect(await check(A, B)).toEqual([]);
            expect([members(A), members(B)]).toEqual([[20, 40], [20, 40]]);
        }, 120_000);
        it(`F2: SetWorksheetRowCountCommand to 3 rows cuts D8 (${wname}): the same after it, its undo, redo and undo again`, async () => {
            const A = joiner(f2book(array), 'A');
            const B = joiner(f2book(array), 'B');
            await rest(A, B);
            expect(await check(A, B)).toEqual([]);
            expect(await steps(A, B, async () => expect(await ex(A, SetWorksheetRowCountCommand.id, { subUnitId: 's1', rowCount: 3 }), 'the command ran').toBe(true))).toBe('');
        }, 120_000);
    }
});

describe("P26A-C2: a formula cell that stays in its group and whose formula text a move changes, on either side, its undo and redo included, counts as a head (lane C's p02; undo policy 'structure') [REQ-AD228, REQ-AD125, ASM-AD170, ASM-AD153, ASM-AD66, REQ-AD57]", () => {
    // 'Tab 2' g: P1 (2,2) `=Tab1!$B$2*10`, P2 (9,2) `=Tab1!$B$3*1000` (the last: the engine computes the members by it),
    // members (5,5), (12,3). The host moves P2 to Tab3 (9,3); a peer writes a new head {f: F3, si: g} on (9,2) (`cells.set`
    // keeps the host's undo stack under 'structure'); the host undoes: the undo's `move-range` writes {f: F2, si: g} back
    // over the head. The cell is a formula cell of g before and after, so `groupsChanged` (the `si` only) saw nothing, and
    // the members kept what F3 computed on A; B (applying A's emitted head), a joiner and a fresh Univer computed F2. The
    // controls agree on the old code: the same formula text, a plain formula, a value, the move on its own sheet, no peer
    // op, and the policy 'any' (the peer's op clears the stack: the undo undoes nothing)
    const F3 = '=Tab1!$B$4*5';
    const G: Cells = { 2: { 2: { f: F1, si: 'g' } }, 9: { 2: { f: F2, si: 'g' } }, 5: { 5: { si: 'g' } }, 12: { 3: { si: 'g' } } };
    const held = (x: Side, sheet: string, r: number, c: number) => (x.ed.model.sheets.get(sheet)?.cells.get(r)?.get(c)?.c ?? null) as Record<string, unknown> | null;
    const CASES: Array<[string, Record<string, unknown>, Record<string, unknown> | null, boolean]> = [
        ['P2 to Tab3 (9,3), a peer head {f: =Tab1!$B$4*5, si: g} on (9,2), undo', mv(9, 2, 9, 3, 's2', 's3'), { f: F3, si: 'g' }, false],
        ['P2 to Tab3 (9,3), the same peer head, undo, redo, undo', mv(9, 2, 9, 3, 's2', 's3'), { f: F3, si: 'g' }, true],
        ['control: the peer head has the formula text of P2', mv(9, 2, 9, 3, 's2', 's3'), { f: F2, si: 'g' }, false],
        ['control: the peer writes a plain formula (no si)', mv(9, 2, 9, 3, 's2', 's3'), { f: F3 }, false],
        ['control: the peer writes a value', mv(9, 2, 9, 3, 's2', 's3'), { v: 5, t: 2 }, false],
        ['control: the move stays on Tab 2 (to (9,7))', mv(9, 2, 9, 7), { f: F3, si: 'g' }, false],
        ['control: no peer op', mv(9, 2, 9, 3, 's2', 's3'), null, false],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [name, cmd, over, again] of CASES) {
            it(`${name} (${wname}): A, B, a joiner and a fresh Univer show the same at each step; the undo writes P2 back`, async () => {
                const { A, B } = await pair(array, 'structure');
                await peer(A, B, 's2', G);
                expect(await check(A, B)).toEqual([]);
                const all: Array<[string, () => Promise<unknown>]> = [['cmd', () => ex(A, MoveRangeCommand.id, cmd)]];
                if (over) all.push(['peer', () => peer(A, B, 's2', { 9: { 2: over } })]);
                all.push(['undo', () => ex(A, UndoCommand.id)]);
                if (again) all.push(['redo', () => ex(A, RedoCommand.id)], ['undo2', () => ex(A, UndoCommand.id)]);
                let first = '';
                for (const [step, go] of all) {
                    await go();
                    const diffs = await check(A, B);
                    if (diffs.length && !first) first = `${step}: ${diffs.join(' ; ')}`;
                }
                expect(first).toBe('');
                expect(held(A, 's2', 9, 2), 'the undo wrote P2 back (the stack was kept)').toEqual({ f: F2, si: 'g' });
            }, 300_000);
        }
        it(`the to side: the host moves Tab3's formula cell {f: =Tab1!$B$4*5, si: g} (2,2) onto P2 (9,2) of 'Tab 2' (${wname}): the same after it, its undo, redo and undo again`, async () => {
            const { A, B } = await pair(array, 'structure');
            await peer(A, B, 's2', G);
            await peer(A, B, 's3', { 2: { 2: { f: F3, si: 'g' } }, 5: { 5: { si: 'g' } } });
            expect(await check(A, B)).toEqual([]);
            expect(await steps(A, B, () => ex(A, MoveRangeCommand.id, mv(2, 2, 9, 2, 's3', 's2')))).toBe('');
        }, 300_000);
        it(`control, undo policy 'any': P2 to Tab3, the peer head, undo (${wname}): the peer's op cleared the stack, the undo undoes nothing, every side agrees`, async () => {
            const { A, B } = await pair(array, 'any');
            await peer(A, B, 's2', G);
            await ex(A, MoveRangeCommand.id, mv(9, 2, 9, 3, 's2', 's3'));
            expect(await check(A, B)).toEqual([]);
            await peer(A, B, 's2', { 9: { 2: { f: F3, si: 'g' } } });
            await ex(A, UndoCommand.id);
            expect(await check(A, B)).toEqual([]);
            expect(held(A, 's2', 9, 2)).toEqual({ f: F3, si: 'g' });
        }, 300_000);
    }
});

describe("P26A-E2: a sheet given the name it has brings no full calculation, and a formula written that reads a text member tells the member, on every client (lane E's p07; undo policy 'structure') [REQ-AD93, REQ-AD231, LIM-AD73, ASM-AD159, REQ-AD57]", () => {
    // lane E's world: Tab1 H1..H20 = 100, 200, ..., D2 a text member {f: 'B1', si: g} of g, whose formula cell is D15
    // `=H15*2` (the engine computes D2 as 400, the plugin drops the result: D2 shows nothing, LIM-AD73); Tab2 A1 = 1, B1
    // `=A1*2` (with `array`, `=SEQUENCE(2)` on J1); Tab3 readers of D2: a group h, formula cell (6,2) `=Tab1!D2+1`, members
    // (4,2) {si: h}, (5,2) {f: 'B1', si: h}, (8,2) {f: 'x', si: h} ('group'), or plain formulas `=Tab1!D2+1` on (4,2), (5,2)
    // ('plain'). The host renames Tab1 to Tab1 with Univer's command: the model holds no change and no `sheet.set` goes out;
    // the formula plugin writes every formula that names Tab1 again (h as plain formulas, a `cells.set` that B applies). A
    // ran the full calculation of a rename (REQ-AD93), which computes D2 and its readers together: 401, as a joiner and a
    // fresh Univer; B computed the cells it was given, which read D2's empty cell: 1, as a bare Univer. Now no full
    // calculation for a rename that changes no name (what every client sees), the plugin's writes of that call leave out
    // the cells they leave as they are, and a formula written that reads a text member tells the member (REQ-AD231): A, B,
    // a joiner and a fresh Univer show 401. The controls agreed on the old code: a rename to another name (B renames too),
    // a peer's rename, a change of case alone, plain readers, the array.
    // 'stale' (the mechanism's own case, present clients compared): Tab3 (4,2) `=Tab1!D2+Tab2!A1`; a peer writes Tab2!A1 = 5,
    // the reader is computed again by its other input and reads D2's empty cell on A and B alike (5; a fresh Univer 405:
    // LIM-AD73's remaining path, no formula written); then the host's rename to the same name. The old full calculation
    // brought A alone to 405; without the plugin's unchanged cells left out, the reader written again told D2 on A alone
    function e2book(array: boolean, readers: 'plain' | 'group' | 'stale' | 'k'): Book {
        const t1: Cells = {};
        for (let r = 0; r < 20; r++) (t1[r] ??= {})[7] = { v: 100 * (r + 1), t: 2 };
        t1[1]![3] = { f: 'B1', si: 'g' };
        t1[14]![3] = { f: '=H15*2', si: 'g' };
        const t3: Cells = readers === 'plain'
            ? { 4: { 2: { f: '=Tab1!D2+1' } }, 5: { 2: { f: '=Tab1!D2+1' } } }
            : readers === 'stale'
                ? { 4: { 2: { f: '=Tab1!D2+Tab2!A1' } } }
                : readers === 'k'
                    ? { 6: { 2: { f: '=Tab1!D1+1', si: 'k' } } }
                    : { 6: { 2: { f: '=Tab1!D2+1', si: 'h' } }, 4: { 2: { si: 'h' } }, 5: { 2: { f: 'B1', si: 'h' } }, 8: { 2: { f: 'x', si: 'h' } } };
        const t2: Cells = { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1*2' } } };
        if (array) t2[0]![9] = { f: '=SEQUENCE(2)' };
        const b = emptyBook();
        b.props.name = 'Book';
        for (const [id, name, cells] of [['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]] as const) {
            b.sheets.set(id, extractSheet({ name, rowCount: 24, columnCount: 14, cellData: cells } as never));
            b.order.push(id);
        }
        return b;
    }
    const present = (d: string) => d.startsWith('A~B') || d === 'digests differ' || d.endsWith('Univer is not its model');
    const rename = (name: string) => (A: Side) => ex(A, SetWorksheetNameCommand.id, { subUnitId: 's1', name });
    const name1 = (x: Side) => x.ed.model.sheets.get('s1')?.props.name;
    const tab3 = (x: Side, rows: number[]) => rows.map((r) => x.h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId('s3')?.getCell(r, 2)?.v ?? null);
    type Case = [string, 'plain' | 'group' | 'stale', (A: Side, B: Side) => Promise<unknown>, boolean, string, number[] | null];
    const CASES: Case[] = [
        ['group readers; the host renames Tab1 to Tab1', 'group', rename('Tab1'), true, 'Tab1', [401, 401, 401, 401]],
        ['plain readers; the host renames Tab1 to Tab1', 'plain', rename('Tab1'), true, 'Tab1', [401, 401]],
        ['control: group readers; the host renames Tab1 to Zed', 'group', rename('Zed'), true, 'Zed', null],
        ['control: group readers; the host renames Tab1 to tab1 (a change of case alone)', 'group', rename('tab1'), true, 'tab1', null],
        ["control: group readers; a peer renames Tab1 to Zed (`sheet.set`)", 'group', async (A, B) => {
            pass(A, B);
            for (const s of [A, B]) s.ed.apply(structuredClone([{ t: 'sheet.set', sheet: 's1', props: { name: 'Zed' } } as unknown as Op]));
        }, false, 'Zed', null],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [name, readers, act, host, after, shows] of CASES) {
            it(`${name} (${wname}): A, B, a joiner and a fresh Univer show the same at rest after it${host ? ', its undo and its redo' : ''}`, async () => {
                const A = joiner(e2book(array, readers), 'A', 'structure');
                const B = joiner(e2book(array, readers), 'B', 'structure');
                await rest(A, B);
                expect(await check(A, B)).toEqual([]);
                const all: Array<[string, () => Promise<unknown>]> = [['act', () => act(A, B)]];
                if (host) all.push(['undo', () => ex(A, UndoCommand.id)], ['redo', () => ex(A, RedoCommand.id)]);
                let first = '';
                for (const [step, go] of all) {
                    await go();
                    const diffs = await check(A, B);
                    if (diffs.length && !first) first = `${step}: ${diffs.join(' ; ')}`;
                    if (step === 'act' && shows) expect([tab3(A, readers === 'group' ? [4, 5, 6, 8] : [4, 5]), tab3(B, readers === 'group' ? [4, 5, 6, 8] : [4, 5])], 'after the rename').toEqual([shows, shows]);
                }
                expect(first).toBe('');
                expect([name1(A), name1(B)]).toEqual([after, after]);
            }, 300_000);
        }
        // REQ-AD231 on its other paths: a peer's formula that reads D2, a peer's member whose group's formula, moved by its
        // offset, reads D2 (group k, formula cell (6,2) `=Tab1!D1+1`; the member (7,2) computes `=Tab1!D2+1`), and the host's
        // move of a reader. The engine computes the written cell alone, by D2's empty cell, where a fresh Univer computes D2
        // with it (LIM-AD73)
        const OTHER: Array<[string, 'plain' | 'k', (A: Side, B: Side) => Promise<unknown>, [number, number, unknown]]> = [
            ["a peer writes Tab3 (9,2) `=Tab1!D2*2`", 'plain', (A, B) => peer(A, B, 's3', { 9: { 2: { f: '=Tab1!D2*2' } } }), [9, 2, 800]],
            ["a peer writes the member (7,2) {si: k} of k, whose formula cell (6,2) is `=Tab1!D1+1`", 'k', (A, B) => peer(A, B, 's3', { 7: { 2: { si: 'k' } } }), [7, 2, 401]],
            ['the host moves the reader Tab3 (4,2) to (10,2) with MoveRange', 'plain', (A) => ex(A, MoveRangeCommand.id, { subUnitId: 's3', fromSubUnitId: 's3', toSubUnitId: 's3', fromRange: rng(4, 2), toRange: rng(10, 2) }), [10, 2, 401]],
        ];
        for (const [name, readers, act, [r, c, v]] of OTHER) {
            it(`REQ-AD231: ${name} (${wname}): A, B, a joiner and a fresh Univer show the same at rest`, async () => {
                const A = joiner(e2book(array, readers), 'A', 'structure');
                const B = joiner(e2book(array, readers), 'B', 'structure');
                await rest(A, B);
                expect(await check(A, B)).toEqual([]);
                await act(A, B);
                expect(await check(A, B)).toEqual([]);
                expect([A, B].map((x) => x.h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId('s3')?.getCell(r, c)?.v ?? null)).toEqual([v, v]);
            }, 300_000);
        }
        it(`stale: a reader computed again by its other input reads the text member's empty cell on A and B alike; the host renames Tab1 to Tab1 (${wname}): A and B still show the same, after its undo and redo too`, async () => {
            const A = joiner(e2book(array, 'stale'), 'A', 'structure');
            const B = joiner(e2book(array, 'stale'), 'B', 'structure');
            await rest(A, B);
            expect(await check(A, B)).toEqual([]);
            await peer(A, B, 's2', { 0: { 0: { v: 5, t: 2 } } });
            const before = (await check(A, B)).filter(present);
            expect(before, 'the peer write: present clients alike').toEqual([]);
            const stale = tab3(A, [4]);
            let first = '';
            for (const [step, go] of [['rename', rename('Tab1')], ['undo', (x: Side) => ex(x, UndoCommand.id)], ['redo', (x: Side) => ex(x, RedoCommand.id)]] as const) {
                await go(A);
                const diffs = (await check(A, B)).filter(present);
                if (diffs.length && !first) first = `${step}: ${diffs.join(' ; ')}`;
            }
            expect(first).toBe('');
            expect([tab3(A, [4]), tab3(B, [4])]).toEqual([stale, stale]);
        }, 300_000);
        it(`stale: the host writes the reader's formula again unchanged (${wname}): no other client hears of it, the member is not told on the author alone; A and B still show the same`, async () => {
            const A = joiner(e2book(array, 'stale'), 'A', 'structure');
            const B = joiner(e2book(array, 'stale'), 'B', 'structure');
            await rest(A, B);
            await peer(A, B, 's2', { 0: { 0: { v: 5, t: 2 } } });
            expect((await check(A, B)).filter(present)).toEqual([]);
            await put(A, 's3', 4, 2, { f: '=Tab1!D2+Tab2!A1' });
            expect(A.ed.flush(), 'no operation goes out').toEqual([]);
            expect((await check(A, B)).filter(present)).toEqual([]);
        }, 300_000);
    }
});

describe("REQ-AD228's groupsChanged: a group that both leaves and joins, and the other cases of its contract (lane F's g08; P26A-F4) [REQ-AD228, REQ-AD125]", () => {
    // `groupsChanged(before, now)` over the formula cells (`{si, f}`) of the cells a write or a move names: a cell that stops
    // being a formula cell of g puts g in `left`; one that becomes one, or stays one with another formula text, puts g in
    // `joined`; both, when both happen in one write or move (a formula cell moved within its sheet, a write naming two
    // cells). Lane F's g08 (a group in `left` is taken out of `joined`) is the same as nothing for the callers now: they tell
    // `left` and `joined` alike since `textMembers` is gone (P26A-A1); the contract is held here
    const F = (si: string, f = '=A1') => ({ si, f });
    it('a formula cell of g moved within its sheet: g is in left and in joined', () => {
        const r = groupsChanged(new Map([['6,2', F('g')]]), new Map([['1,2', F('g')]]));
        expect([[...r.left], [...r.joined]]).toEqual([['g'], ['g']]);
    });
    it('two cells of one write: one leaves g, another joins it', () => {
        const r = groupsChanged(new Map([['6,2', F('g')], ['9,7', F('h')]]), new Map([['9,7', F('g')]]));
        expect([[...r.left].sort(), [...r.joined].sort()]).toEqual([['g', 'h'], ['g']]);
    });
    it('a cell that stays with its formula is in neither; one that changes group is left for the old and joined for the new; one whose formula text changes joins; nothing read before; nothing now', () => {
        const none = new Set<string>();
        expect(groupsChanged(new Map([['1,1', F('g')]]), new Map([['1,1', F('g')]]))).toEqual({ left: none, joined: none });
        expect(groupsChanged(new Map([['1,1', F('g')]]), new Map([['1,1', F('h')]]))).toEqual({ left: new Set(['g']), joined: new Set(['h']) });
        expect(groupsChanged(new Map([['1,1', F('g')]]), new Map([['1,1', F('g', '=A2')]]))).toEqual({ left: none, joined: new Set(['g']) });
        expect(groupsChanged(undefined, new Map([['1,1', F('g')]]))).toEqual({ left: none, joined: new Set(['g']) });
        expect(groupsChanged(new Map([['1,1', F('g')]]), new Map())).toEqual({ left: new Set(['g']), joined: none });
    });
});
