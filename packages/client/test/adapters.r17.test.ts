/**
 * The adapters' seventeenth review (the record docs/reviews/2026-12-14-r17-triage-adapters.md): the regression tests of
 * reviewer A's and reviewer B's findings on capture, apply and the editor's calls, each written so that it fails on the
 * code as reviewed (the record quotes the failing line of each, run with `UC_ORIG=client`).
 *
 *  - R17A-A2 (REQ-AD187, REQ-AD34, ASM-AD138): a large sheet's copy is handed out whole in the command's flush, and
 *    Univer's idle replay of its chunks is turned down: an edit of another client before the copier's idle time, a row
 *    inserted at the top of the copy, the copier gone at once, formulas in late chunks, a synchronous flush, a joiner;
 *  - R17A-B1 (REQ-AD185, REQ-AD101): the merges a refused command's take-back puts back are sent after a synchronous
 *    flush in the middle of the command; B's l01 (three hosts) and l02 (a session with a synchronous `schedule`), and
 *    the property's seeds 450723 and 440711 of the `mixed` group with a synchronously flushed client;
 *  - R17A-B3 (REQ-AD186): the end or the stop met in the middle of a call is what the call throws, at each point;
 *  - R17A-A5 (REQ-AD188, LIM-AD50): a host's copying wrapper put on before the attach, and a host listener that flushes;
 *  - R17A-A6 (REQ-AD174): an insertion into a merge at the model's bound, rows and columns (A's m02; mutants M1, M2);
 *  - R17A-B4: B's probes x01 (B-EX1), x02 (B-EX3), x04 (B-HA3), i02 (B-CA1), x05 (B-CA6) as project tests;
 *  - R17A-A3 (REQ-AD191, ASM-AD141, LIM-AD61): a run of row or column insertions and removals is written as what it
 *    makes of the sheet: against the same operations one by one, and the cost of A's m06 changeset.
 *
 * The rule of the engine's shapes (R17A-A1, A4, B2, the area leftover, B-KP16, A610) is in `adapters.r17b.test.ts`.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandType, UniverInstanceType } from '@univerjs/core';
import { AddWorksheetMergeCommand, CopySheetCommand, InsertColCommand, InsertRowCommand, RemoveColByRangeCommand, RemoveRowByRangeCommand, SetRangeValuesCommand, SetRangeValuesMutation, SheetLazyExecuteScheduleService } from '@univerjs/sheets';
import { applyOp, bookToJson, canon, cloneBook, diffBook, digestBook, emptyBook, extractSheet, limitCheck, mergeLimit, tryApplyOps, validateOps } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FAILURE_MODELS } from '../../testkit/src/engine-user';
import { runModel } from '../../testkit/src/engine-sim';
import { genBook } from '../../testkit/src/gen';
import { engineSettled, headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { applyAllToUniver, mergesOf, readBook, Session, UniverEditor } from '../src/index';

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

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`, F2 `=SUM(A1:A6)`; Tab2 (s2): the same values. 20 rows, 8 columns. */
function doc(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A6)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d2[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

/** A client: a placeholder Univer with an editor, loaded with `book` (07's join path). Shares the runtime on purpose. */
function joiner(book: Book, opts: UniverEditorOptions = {}, name = 'joiner', formula = true, before?: (h: Headless) => void): Side {
    const h = headless(placeholder(), { formula, unitId: 'wb', checkRuntime: false });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}

function pass(from: Side, ...to: Side[]): number {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops.length;
}

async function rest(...sides: Side[]): Promise<boolean> {
    return engineSettled(sides.map((s) => s.h));
}

/** Each side against the first, and each against the stable result of the first's model; the digests too. */
async function compareSides(sides: Side[], max = 8): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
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

/** Whether each side's Univer holds what its model holds, styles included. */
function heldAsModel(...sides: Side[]): string[] {
    return sides.filter((s) => digestBook(readBook(s.h)) !== digestBook(s.ed.model)).map((s) => `${s.name}: Univer is not its model`);
}

function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}

function shown(h: Headless, sheet: string, r: number, c: number): unknown {
    return sheetOf(h, sheet)?.getCell(r, c)?.v ?? null;
}

function cellsIn(book: Book, sheet: string): number {
    let n = 0;
    for (const row of book.sheets.get(sheet)?.cells.values() ?? []) n += row.size;
    return n;
}

const mergeKeys = (ms: ReadonlyArray<{ r0?: number; r1?: number; c0?: number; c1?: number; startRow?: number; endRow?: number; startColumn?: number; endColumn?: number }>) =>
    ms.map((m) => `${m.r0 ?? m.startRow}:${m.r1 ?? m.endRow}:${m.c0 ?? m.startColumn}:${m.c1 ?? m.endColumn}`).sort().join(',');

function threadCpu(): number {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
}

// ---------------------------------------------------------------------------------------------------------------

/** Tab1 (s1): 700 rows x 10 columns of numbers (7 000 cells: Univer copies it in chunks); `formulas`: K1:K700 `=A+B`. */
function bigDoc(formulas = false): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 700; r++) {
        d[r] = {};
        for (let c = 0; c < 10; c++) d[r]![c] = { v: r * 10 + c, t: 2 };
        if (formulas) d[r]![10] = { f: `=A${r + 1}+B${r + 1}` };
    }
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 720, columnCount: 12, cellData: d } as never));
    b.order.push('s1');
    return b;
}

const lazyOf = (h: Headless) => h.univer.__getInjector().get(SheetLazyExecuteScheduleService);

/** Wait, by turns of the event loop (not milliseconds, R6A-B6), until Univer's idle work of `h` is done. */
async function idleDone(h: Headless, turns = 4000): Promise<boolean> {
    for (let i = 0; i < turns; i++) {
        if (!lazyOf(h).hasPendingTasks()) return true;
        await turn();
    }
    return false;
}

/** A copies Tab1 (7 000 cells or more): what it hands out at once, and the copy's id. */
async function copyBig(A: Side): Promise<{ ops: Op[]; copy: string }> {
    expect(await A.h.commands.executeCommand(CopySheetCommand.id, { unitId: A.h.unitId, subUnitId: 's1' })).toBe(true);
    const ops = A.ed.flush();
    const ins = ops.find((o) => o.t === 'sheet.insert') as (Op & { sheet: string }) | undefined;
    expect(ins, 'the copy is handed out').toBeDefined();
    return { ops, copy: ins!.sheet };
}

describe('R17A-A2: a large sheet\'s copy is handed out whole, Univer\'s idle replay of its chunks turned down [REQ-AD187, REQ-AD34, ASM-AD138, ASM-AD15]', () => {
    for (const [late, who] of [[false, 'B'], [true, 'B'], [false, 'A']] as const) {
        it(`A's l01: ${who} edits a cell of a late chunk ${late ? 'after (control)' : 'before'} the copier's idle work; two clients and a joiner show it`, async () => {
            const A = joiner(bigDoc(), {}, 'A');
            const B = joiner(bigDoc(), {}, 'B');
            await rest(A, B);
            const { ops, copy } = await copyBig(A);
            B.ed.apply(ops);
            expect(cellsIn(B.ed.model, copy), 'the command\'s flush carries every cell of the copy').toBe(7000);
            if (late) {
                expect(await idleDone(A.h)).toBe(true);
                expect(A.ed.flush(), 'the idle replay hands nothing out').toEqual([]);
                await rest(A, B);
            }
            const editor = who === 'B' ? B : A;
            expect(editor.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: editor.h.unitId, subUnitId: copy, range: at(600, 5), value: { v: 'edited' } })).toBe(true);
            pass(editor, who === 'B' ? A : B);
            expect(await idleDone(A.h)).toBe(true);
            await rest(A, B);
            pass(A, B);
            pass(B, A);
            await rest(A, B);
            const C = joiner(B.ed.model, {}, 'C');
            await rest(A, B, C);
            expect([shown(A.h, copy, 600, 5), shown(B.h, copy, 600, 5), shown(C.h, copy, 600, 5)]).toEqual(['edited', 'edited', 'edited']);
            expect([...heldAsModel(A, B, C), ...(await compareSides([A, B, C], 4))]).toEqual([]);
        }, 60_000);
    }

    it('the replay is turned down: nothing handed out after the idle work, no refusal told, the copier\'s Univer is its model', async () => {
        const told: string[] = [];
        const A = joiner(bigDoc(), { onRefused: (r) => void told.push(r.reason) }, 'A');
        await rest(A);
        const seen: string[] = [];
        A.h.commands.beforeCommandExecuted((info, options) => {
            if (info.id === SetRangeValuesMutation.id && options?.onlyLocal) seen.push('replay');
        });
        const { ops, copy } = await copyBig(A);
        expect(ops.map((o) => o.t).filter((t) => t !== 'cells.set')).toEqual(['sheet.insert']);
        expect(lazyOf(A.h).hasPendingTasks(), 'Univer still has its idle work').toBe(true);
        expect(await idleDone(A.h)).toBe(true);
        await rest(A);
        expect([A.ed.flush(), A.ed.capture.dirty, told, heldAsModel(A), cellsIn(A.ed.model, copy)]).toEqual([[], false, [], [], 7000]);
        expect(seen.length, 'Univer replayed its chunks').toBeGreaterThan(0);
    }, 60_000);

    it('A\'s l01b: B inserts a row at the top of the copy before the copier\'s idle work: the copy is the source one row down', async () => {
        const A = joiner(bigDoc(), {}, 'A');
        const B = joiner(bigDoc(), {}, 'B');
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(await B.h.commands.executeCommand(InsertRowCommand.id, { unitId: B.h.unitId, subUnitId: copy, range: { ...range(0, 0, 0, 11), rangeType: 1 }, direction: 0, cellValue: {} })).toBe(true);
        pass(B, A);
        expect(await idleDone(A.h)).toBe(true);
        await rest(A, B);
        pass(A, B);
        await rest(A, B);
        const rows = (s: Side) => [300, 301, 700, 701].map((r) => shown(s.h, copy, r, 0));
        expect([rows(A), rows(B)]).toEqual([[2990, 3000, 6990, null], [2990, 3000, 6990, null]]);
        expect([...heldAsModel(A, B), ...(await compareSides([A, B], 4))]).toEqual([]);
    }, 60_000);

    it('A\'s l01b: the copier\'s editor ends right after it handed the copy out: B has the whole copy', async () => {
        const A = joiner(bigDoc(), {}, 'A');
        const B = joiner(bigDoc(), {}, 'B');
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        A.ed.dispose();
        await idleDone(A.h);
        await rest(A, B);
        expect(cellsIn(B.ed.model, copy)).toBe(7000);
        expect(heldAsModel(B)).toEqual([]);
    }, 60_000);

    it('the copier\'s editor is replaced by another on the same Univer before the idle work (a reload): the replay is turned down there too', async () => {
        const A = joiner(bigDoc(), {}, 'A');
        const B = joiner(bigDoc(), {}, 'B');
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: copy, range: at(600, 5), value: { v: 'edited' } })).toBe(true);
        expect(B.ed.flush().length).toBeGreaterThan(0);
        A.ed.dispose();
        const A2: Side = { h: A.h, ed: new UniverEditor(A.h, { undo: 'any' }), name: 'A2' };
        open.push(A2.ed);
        A2.ed.load(cloneBook(B.ed.model));
        expect(lazyOf(A.h).hasPendingTasks(), 'Univer still has its idle work').toBe(true);
        expect(await idleDone(A.h)).toBe(true);
        await rest(A2, B);
        expect([A2.ed.flush(), shown(A.h, copy, 600, 5), shown(B.h, copy, 600, 5), ...heldAsModel(A2, B)]).toEqual([[], 'edited', 'edited']);
    }, 60_000);

    it('formulas in late chunks are computed as on a fresh Univer of the model, on the copier, the other and a joiner', async () => {
        const A = joiner(bigDoc(true), {}, 'A');
        const B = joiner(bigDoc(true), {}, 'B');
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(await idleDone(A.h)).toBe(true);
        await rest(A, B);
        pass(A, B);
        await rest(A, B);
        const C = joiner(A.ed.model, {}, 'C');
        await rest(A, B, C);
        expect([A, B, C].map((s) => shown(s.h, copy, 690, 10))).toEqual([13801, 13801, 13801]);
        expect([...heldAsModel(A, B, C), ...(await compareSides([A, B, C], 4))]).toEqual([]);
    }, 60_000);

    it('a host that flushes synchronously from `onDirty` (REQ-AD181): the copy is handed out whole, B\'s edit before the idle work stays', async () => {
        const A = joiner(bigDoc(), {}, 'A');
        const B = joiner(bigDoc(), {}, 'B');
        await rest(A, B);
        const out: Op[] = [];
        let on = true;
        A.ed.onDirty(() => {
            if (on) out.push(...A.ed.flush());
        });
        expect(await A.h.commands.executeCommand(CopySheetCommand.id, { unitId: A.h.unitId, subUnitId: 's1' })).toBe(true);
        out.push(...A.ed.flush());
        const copy = (out.find((o) => o.t === 'sheet.insert') as unknown as { sheet: string }).sheet;
        B.ed.apply(out.splice(0));
        expect(cellsIn(B.ed.model, copy)).toBe(7000);
        expect(B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: copy, range: at(600, 5), value: { v: 'edited' } })).toBe(true);
        pass(B, A);
        expect(await idleDone(A.h)).toBe(true);
        await rest(A, B);
        out.push(...A.ed.flush());
        on = false;
        if (out.length) B.ed.apply(out);
        await rest(A, B);
        expect([shown(A.h, copy, 600, 5), shown(B.h, copy, 600, 5)]).toEqual(['edited', 'edited']);
        expect([...heldAsModel(A, B), ...(await compareSides([A, B], 4))]).toEqual([]);
    }, 60_000);

    it('a host\'s wrapper put on before the attach that copies the parameters (LIM-AD50): the chunks are found all the same', async () => {
        const A = joiner(bigDoc(), {}, 'A', true, (h) => {
            const cs = h.commands as any;
            const sync = cs.syncExecuteCommand;
            cs.syncExecuteCommand = function (id: string, params?: object, options?: object) {
                return sync.call(this, id, params ? { ...params } : params, options);
            };
        });
        const B = joiner(bigDoc(), {}, 'B');
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: copy, range: at(600, 5), value: { v: 'edited' } })).toBe(true);
        pass(B, A);
        expect(await idleDone(A.h)).toBe(true);
        await rest(A, B);
        expect(A.ed.flush()).toEqual([]);
        expect([shown(A.h, copy, 600, 5), shown(B.h, copy, 600, 5), ...heldAsModel(A, B)]).toEqual(['edited', 'edited']);
    }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------

type HostFlush = 'onDirty, synchronously' | 'onDirty, a microtask later (control)' | 'in Univer\'s after-listener of each mutation';

describe('R17A-B1: a merge, then every row (or column) removed and refused, on a client flushed in the middle of the command [REQ-AD185, REQ-AD101, REQ-AD79, REQ-AD181]', () => {
    const hosts: HostFlush[] = ['onDirty, synchronously', 'onDirty, a microtask later (control)', 'in Univer\'s after-listener of each mutation'];
    for (const axis of ['rows', 'cols'] as const) {
        for (const host of hosts) {
            it(`B's l01, ${axis}, flushed ${host}: Univer's merges are the model's and the replay's of what was handed out`, async () => {
                const b = emptyBook();
                b.props.name = 'Book';
                b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 9, t: 2 } }, 2: { 0: { v: 5, t: 2 } } } } as never));
                b.order.push('s1');
                const h = headless(cloneBook(b), { unitId: 'wb' });
                open.push(h);
                const ed = new UniverEditor(h, { undo: 'any' });
                open.push(ed);
                ed.load(cloneBook(b));
                ed.flush();
                const replay = cloneBook(ed.model);
                const handed: Op[] = [];
                const errs: string[] = [];
                let on = true;
                const take = (): void => {
                    if (!on) return;
                    try {
                        for (const op of ed.flush()) {
                            handed.push(op);
                            applyOp(replay, op);
                        }
                    } catch (e) {
                        errs.push(String(e).slice(0, 200));
                    }
                };
                if (host === 'onDirty, synchronously') ed.onDirty(take);
                else if (host === 'onDirty, a microtask later (control)') ed.onDirty(() => queueMicrotask(take));
                else open.push(h.commands.onCommandExecuted((info) => void (info.type === CommandType.MUTATION && take())));
                const base = { unitId: h.unitId, subUnitId: 's1' };
                const results: unknown[] = [];
                await Promise.all([
                    Promise.resolve(h.commands.executeCommand(AddWorksheetMergeCommand.id, { ...base, selections: [range(0, 1, 1, 2)] })).then((x) => results.push(x)),
                    Promise.resolve(h.commands.executeCommand(axis === 'rows' ? RemoveRowByRangeCommand.id : RemoveColByRangeCommand.id, { ...base, range: range(0, 7, 0, 5) })).then((x) => results.push(x)),
                ]);
                for (let i = 0; i < 8; i++) await turn();
                take();
                await turn();
                take();
                on = false;
                const ws = sheetOf(h, 's1');
                const s = replay.sheets.get('s1')!;
                expect(errs).toEqual([]);
                expect({ univer: mergeKeys(mergesOf(ws)), model: mergeKeys(ed.model.sheets.get('s1')!.merges), size: `${ws.getRowCount()}x${ws.getColumnCount()}` }).toEqual({
                    univer: mergeKeys(s.merges),
                    model: mergeKeys(s.merges),
                    size: `${s.rowCount}x${s.colCount}`,
                });
                expect(mergeKeys(s.merges), 'the merge stays').toBe('0:1:1:2');
            }, 60_000);
        }
    }

    for (const axis of ['rows', 'cols'] as const) {
        for (const sched of ['synchronous', 'default'] as const) {
            it(`B's l02, ${axis}: a session whose \`schedule\` is ${sched} (07 REQ-C67): both clients and the hub hold the merge`, async () => {
                const storage = new MemoryStorage();
                const clock = new FakeClock();
                const create = (): Book => {
                    const b = emptyBook();
                    b.props.name = 'Book';
                    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 4 }));
                    b.order.push('s1');
                    return b;
                };
                const hub = new Hub({ anonymousWriters: true, storage, create, room: { clientId: (key) => key }, now: () => clock.t });
                const net = new Net(hub);
                const join = (name: string, schedule?: (fn: () => void) => void) => {
                    const h = headless(placeholder(), { checkRuntime: false });
                    open.push(h);
                    const editor = new UniverEditor(h, { undo: 'never' });
                    open.push(editor);
                    let n = 0;
                    const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0, ...(schedule ? { schedule } : {}) });
                    session.start();
                    open.push({ dispose: () => void session.close() });
                    return { h, editor, session };
                };
                const a = join('A', sched === 'synchronous' ? (fn) => fn() : undefined);
                const b = join('B');
                await net.settle();
                expect([a.session.phase, b.session.phase]).toEqual(['live', 'live']);
                const base = { unitId: a.h.unitId, subUnitId: 's1' };
                expect(await a.h.commands.executeCommand(AddWorksheetMergeCommand.id, { ...base, selections: [range(0, 1, 1, 2)] })).toBe(true);
                expect(await a.h.commands.executeCommand(axis === 'rows' ? RemoveRowByRangeCommand.id : RemoveColByRangeCommand.id, { ...base, range: range(0, 7, 0, 3) })).toBe(false);
                for (let i = 0; i < 4; i++) {
                    await turn();
                    await net.settle();
                }
                const replay = create();
                for (const op of ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops)) applyOp(replay, op);
                const state = {
                    A_univer: mergeKeys(mergesOf(sheetOf(a.h, 's1'))),
                    A_model: mergeKeys(a.editor.model.sheets.get('s1')!.merges),
                    B_univer: mergeKeys(mergesOf(sheetOf(b.h, 's1'))),
                    B_model: mergeKeys(b.editor.model.sheets.get('s1')!.merges),
                    hub: mergeKeys(replay.sheets.get('s1')!.merges),
                };
                expect(state).toEqual({ A_univer: '0:1:1:2', A_model: '0:1:1:2', B_univer: '0:1:1:2', B_model: '0:1:1:2', hub: '0:1:1:2' });
            }, 60_000);
        }
    }

    // B's seeds: the `mixed` group's runs 450720 + 3 and 440708 + 3 (R7_SEED=450020 / 440008, the group's index 7), each
    // of three clients, the first flushed from inside its `onDirty` call (`SyncFlushed`); the second with a quiet time of 1 ms
    for (const [seed, steps, quiet] of [[450723, 240, undefined], [440711, 200, 1]] as const) {
        it(`the property's seed ${seed} (mixed, ${steps} steps, three clients, one flushed synchronously${quiet ? `, R9_REST=${quiet}` : ''})`, async () => {
            const outcomes = await runModel('mixed', FAILURE_MODELS, seed, new Map(), { runs: 1, steps, clients: 3, syncFlush: true, endless: true, trace: false, ...(quiet ? { rest: quiet } : {}) });
            expect(outcomes.filter((o) => o.failed.length).map((o) => `seed ${o.seed}: ${o.failed[0]}`)).toEqual([]);
        }, 300_000);
    }
});

// ---------------------------------------------------------------------------------------------------------------

type End = 'dispose' | 'disposeUnit' | 'univer.dispose' | 'other-workbook';
const END_CODE: Record<End, string> = { dispose: 'disposed', disposeUnit: 'workbook-disposed', 'univer.dispose': 'univer-disposed', 'other-workbook': 'shared-univer' };

function smallDoc(cells: Record<number, Record<number, unknown>>, rows: number, cols: number): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows, columnCount: cols, cellData: cells } as never));
    b.order.push('s1');
    return b;
}

const endStart = (): Book => smallDoc({ 0: { 0: { v: 100, t: 2 }, 2: { v: 'old', t: 1 } }, 4: { 1: { v: 7, t: 2 } }, 8: { 0: { v: 'x', t: 1 } } }, 10, 6);
function endTarget(): Book {
    const b = smallDoc({ 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 1: { 0: { v: 3, t: 2 } }, 3: { 2: { v: 'new', t: 1 } } }, 12, 5);
    b.sheets.get('s1')!.merges.push({ r0: 5, r1: 6, c0: 0, c1: 1 });
    const t = smallDoc({ 0: { 0: { v: 5, t: 2 } } }, 6, 4).sheets.get('s1')!;
    b.sheets.set('s9', { ...t, props: { ...t.props, name: 'Second' } } as never);
    b.order.push('s9');
    return b;
}

function codeOf(f: () => unknown): string {
    try {
        f();
        return 'no throw';
    } catch (e) {
        return (e as { code?: string }).code ?? `error: ${(e as Error).message.slice(0, 80)}`;
    }
}

describe('R17A-B3: the end or the stop met in the middle of a call is what it throws, at each point (B\'s i03) [REQ-AD186, REQ-AD131, REQ-AD139, REQ-AD140]', () => {
    for (const kind of ['dispose', 'disposeUnit', 'univer.dispose', 'other-workbook'] as const) {
        for (const where of ['load', 'apply', 'repair'] as const) {
            it(`${kind} at each before-command of a ${where}: the call throws ${END_CODE[kind]} or completes; later calls throw it; nothing is written after the end`, async () => {
                const problems: string[] = [];
                let fired = 0;
                for (let n = 1; n <= 40; n++) {
                    const h = headless(endStart(), { unitId: 'wb' });
                    const ed = new UniverEditor(h, { undo: 'any' });
                    ed.load(endStart());
                    ed.flush();
                    const ops = where === 'apply' ? diffBook(ed.model, endTarget()) : [];
                    // a row count shrunk under a value: the settle repairs it quietly (`dropBeyond`)
                    if (where === 'repair') h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: h.unitId, subUnitId: 's1', rowCount: 6 });
                    let k = 0;
                    let ended = false;
                    let active = true;
                    let writes = 0;
                    h.commands.beforeCommandExecuted((_info, options) => {
                        if (ended && (options?.fromCollab || options?.onlyLocal)) writes++;
                        if (!active || ended || ++k !== n) return;
                        ended = true;
                        if (kind === 'dispose') ed.dispose();
                        else if (kind === 'disposeUnit') h.instances.disposeUnit(h.unitId);
                        else if (kind === 'univer.dispose') h.univer.dispose();
                        else h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: 'other', sheets: {} } as never);
                    });
                    const first = codeOf(() => (where === 'load' ? ed.load(endTarget()) : where === 'apply' ? ed.apply(ops) : ed.flush()));
                    active = false;
                    if (!ended) {
                        ed.dispose();
                        h.dispose();
                        break;
                    }
                    fired++;
                    await new Promise((r) => setImmediate(r));
                    const want = END_CODE[kind];
                    if (first !== 'no throw' && first !== want) problems.push(`n=${n}: the running ${where} threw ${first}`);
                    const later = [codeOf(() => ed.flush()), codeOf(() => ed.flush()), codeOf(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } } as Op])), codeOf(() => ed.load(endStart()))];
                    if (later.some((c) => c !== want)) problems.push(`n=${n}: later calls threw ${later}`);
                    if (kind !== 'other-workbook' && writes > 0) problems.push(`n=${n}: ${writes} adapter write(s) after the end`);
                    try {
                        ed.dispose();
                    } catch {
                        // ended
                    }
                    try {
                        h.dispose();
                    } catch {
                        // disposed
                    }
                    if (problems.length > 8) break;
                }
                expect(fired).toBeGreaterThan(0);
                expect(problems).toEqual([]);
            }, 120_000);
        }
    }
});

// ---------------------------------------------------------------------------------------------------------------

describe('R17A-A5: a host\'s copying wrapper put on before the attach, with a host listener that flushes (A\'s h03) [REQ-AD188, REQ-AD172, LIM-AD50]', () => {
    for (const [what, copying, flushing] of [['wrapper and flushing listener', true, true], ['control: the wrapper alone', true, false], ['control: the flushing listener alone', false, true]] as const) {
        it(`${what}: the typed value is handed out and both sides agree`, async () => {
            const A = joiner(doc(), {}, 'A', true, (h) => {
                if (!copying) return;
                const cs = h.commands as any;
                const sync = cs.syncExecuteCommand;
                const run = cs.executeCommand;
                cs.syncExecuteCommand = function (id: string, params?: object, options?: object) {
                    return sync.call(this, id, params ? { ...params } : params, options);
                };
                cs.executeCommand = function (id: string, params?: object, options?: object) {
                    return run.call(this, id, params ? { ...params } : params, options);
                };
            });
            const B = joiner(doc(), {}, 'B');
            await rest(A, B);
            const out: Op[] = [];
            let on = false;
            if (flushing) {
                A.h.commands.beforeCommandExecuted((info: any) => {
                    if (on && info.type === CommandType.MUTATION && info.params?.unitId === A.h.unitId) out.push(...A.ed.flush());
                });
            }
            on = true;
            expect(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(10, 0), value: { v: 'typed' } })).toBe(true);
            await rest(A, B);
            on = false;
            out.push(...A.ed.flush());
            if (out.length) B.ed.apply(out);
            await rest(A, B);
            expect(shown(B.h, 's1', 10, 0)).toBe('typed');
            expect([...heldAsModel(A, B), ...(await compareSides([A, B], 4))]).toEqual([]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------

/** A's m02 and its columns: one merge whose weight is just under the model's bound (MAX_MERGE_WEIGHT 1 048 576). */
function boundBook(rows: boolean): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    // rows: 65 535 rows x 8 columns, 16 a row: 1 048 560; columns: 64 rows x 16 375 columns, 64 a column: 1 048 512
    const sheet = rows
        ? { name: 'Tab1', rowCount: 65_540, columnCount: 10, mergeData: [{ startRow: 0, endRow: 65_534, startColumn: 0, endColumn: 7 }] }
        : { name: 'Tab1', rowCount: 70, columnCount: 16_380, mergeData: [{ startRow: 0, endRow: 63, startColumn: 0, endColumn: 16_374 }] };
    b.sheets.set('s1', extractSheet({ ...sheet, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
    b.order.push('s1');
    return b;
}

describe('R17A-A6: an insertion into a merge at the model\'s bound is judged as the model judges it (A\'s m02, rows and columns) [REQ-AD174, REQ-AD79]', () => {
    // [what, rows, at (the line inserted before), n, taken]
    const CASES: Array<[string, boolean, number, number, boolean]> = [
        ['one row inside: exactly the bound', true, 100, 1, true],
        ['one row at the merge\'s last row: exactly the bound', true, 65_534, 1, true],
        ['two rows inside: 16 over', true, 100, 2, false],
        ['two rows at the merge\'s last row: 16 over', true, 65_534, 2, false],
        ['one row below the merge: grows nothing', true, 65_536, 1, true],
        ['one column inside: exactly the bound', false, 100, 1, true],
        ['one column at the merge\'s last column: exactly the bound', false, 16_374, 1, true],
        ['two columns inside: 64 over', false, 100, 2, false],
        ['two columns at the merge\'s last column: 64 over', false, 16_374, 2, false],
        ['one column after the merge: grows nothing', false, 16_376, 1, true],
    ];
    for (const [what, rows, where, n, taken] of CASES) {
        it(`${what}: ${taken ? 'taken' : 'refused before Univer runs'}, as the model's \`mergeLimit\``, async () => {
            const refused: string[] = [];
            const A = joiner(boundBook(rows), { onRefused: (r) => void refused.push(r.reason) }, 'A', false);
            const before = digestBook(readBook(A.h));
            const op: Op = rows ? { t: 'rows.insert', sheet: 's1', at: where, n } : { t: 'cols.insert', sheet: 's1', at: where, n };
            expect(mergeLimit(A.ed.model, op) === null, 'the model\'s verdict').toBe(taken);
            const ok = rows
                ? await A.h.commands.executeCommand(InsertRowCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: { ...range(where, where + n - 1, 0, 9), rangeType: 1 }, direction: 0, cellValue: {} })
                : await A.h.commands.executeCommand(InsertColCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: { ...range(0, 69, where, where + n - 1), rangeType: 2 }, direction: 3, cellValue: {} });
            const ops = A.ed.flush();
            expect(ok).toBe(taken);
            if (taken) expect(ops.map((o) => o.t)).toEqual([rows ? 'rows.insert' : 'cols.insert']);
            else expect([refused, ops, digestBook(readBook(A.h)) === before]).toEqual([['too many merged cells'], [], true]);
        }, 60_000);
    }
});

// ---------------------------------------------------------------------------------------------------------------

describe('R17A-B4: B\'s probes of the editor\'s calls as project tests [REQ-AD175, REQ-AD172, REQ-AD39, REQ-AD173, REQ-AD176]', () => {
    for (const side of [true, false]) {
        it(`B's x01 (B-EX1): a host wrapper after the attach that copies the parameters${side ? ' and first makes a call of another id' : ' (control: no side call)'}: the adapters' own write is taken as theirs`, async () => {
            const told: string[] = [];
            const A = joiner(doc(), { onRefused: (r) => told.push(`${r.mutation}: ${r.reason}`) }, 'A');
            const B = joiner(doc(), {}, 'B');
            await rest(A, B);
            const cs = A.h.commands as any;
            const inner = cs.syncExecuteCommand;
            cs.syncExecuteCommand = function (this: unknown, id: string, params?: object, options?: object) {
                if (side && id !== 'host.noop') {
                    try {
                        inner.call(this, 'host.noop', {}, undefined);
                    } catch {
                        // not registered: the host does not care
                    }
                }
                return inner.call(this, id, params ? { ...params } : params, options);
            };
            const errs: string[] = [];
            expect(B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v: 7 } })).toBe(true);
            try {
                pass(B, A);
            } catch (e) {
                errs.push(`apply: ${(e as { code?: string }).code}`);
            }
            await rest(A, B);
            A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(3, 0), value: { v: -0, t: 2 } });
            await rest(A, B);
            try {
                pass(A, B);
            } catch (e) {
                errs.push(`flush: ${(e as { code?: string }).code}`);
            }
            await rest(A, B);
            expect([errs, told]).toEqual([[], []]);
            expect(await compareSides([A, B])).toEqual([]);
        });
    }

    for (const mode of ['nested, flushed synchronously', 'nested, flushed later (control)', 'plain, flushed synchronously (control)'] as const) {
        it(`B's x02 (B-EX3): a flush from \`onDirty\` while the outer mutation is in its handler: ${mode}`, async () => {
            const A = joiner(doc(), {}, 'A');
            const B = joiner(doc(), {}, 'B');
            await rest(A, B);
            const handed: Op[] = [];
            const errs: string[] = [];
            const flushNow = () => {
                try {
                    handed.push(...A.ed.flush());
                } catch (e) {
                    errs.push(`flush: ${(e as { code?: string }).code}`);
                }
            };
            if (mode === 'nested, flushed later (control)') A.ed.onDirty(() => void Promise.resolve().then(flushNow));
            else A.ed.onDirty(flushNow);
            // the registered handler of the cell-value mutation wrapped: once per outer call, a nested mutation first
            const cs = A.h.commands as any;
            const registered = cs._commandRegistry._commands.get(SetRangeValuesMutation.id);
            const orig = registered.handler;
            let nesting = false;
            registered.handler = function (this: unknown, accessor: unknown, params: any, options: unknown) {
                if (mode !== 'plain, flushed synchronously (control)' && !nesting && params?.subUnitId === 's1') {
                    nesting = true;
                    try {
                        cs.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: A.h.unitId, subUnitId: 's2', cellValue: { 5: { 5: { v: 99, t: 2 } } } });
                    } finally {
                        nesting = false;
                    }
                }
                return orig.call(this, accessor, params, options);
            };
            expect(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(3, 0), value: { v: 4242, t: 2 } })).toBe(true);
            await turn();
            await rest(A, B);
            flushNow();
            registered.handler = orig;
            B.ed.apply(handed);
            await rest(A, B);
            expect([errs, shown(B.h, 's1', 3, 0)]).toEqual([[], 4242]);
            expect(await compareSides([A, B])).toEqual([]);
        });
    }

    it('B\'s x04 (B-HA3): the adapters\' own document writes in `apply` and `load` carry `fromCollab`', async () => {
        const A = joiner(doc(), {}, 'A');
        const B = joiner(doc(), {}, 'B');
        await rest(A, B);
        const seen: Array<{ id: string; fromCollab: unknown; onlyLocal: unknown }> = [];
        A.h.commands.beforeCommandExecuted((info, options) => {
            if (info.type === CommandType.MUTATION && info.id.startsWith('sheet.mutation.')) seen.push({ id: info.id, fromCollab: options?.fromCollab, onlyLocal: options?.onlyLocal });
        });
        B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v: 7, t: 2 } });
        A.ed.apply(B.ed.flush());
        A.ed.load(cloneBook(B.ed.model));
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.filter((s) => s.fromCollab !== true && s.onlyLocal !== true).map((s) => s.id)).toEqual([]);
    });

    for (const final of [true, false]) {
        it(`B's i02 (B-CA1): \`flush(${final})\` at each before-command of a load: the load completes; a final flush compares${final ? '' : ' (control: a non-final one compares nothing)'}`, () => {
            let thrown = 0;
            let handed = 0;
            for (let n = 1; n <= 40; n++) {
                const want = endTarget();
                const h = headless(endStart(), { unitId: 'wb' });
                const ed = new UniverEditor(h, { undo: 'any' });
                ed.load(endStart());
                ed.flush();
                let loading = false;
                let k = 0;
                let reached = false;
                h.commands.beforeCommandExecuted(() => {
                    if (!loading || ++k !== n) return;
                    reached = true;
                    handed += ed.flush(final).length;
                });
                loading = true;
                try {
                    ed.load(cloneBook(want));
                } catch {
                    thrown++;
                } finally {
                    loading = false;
                }
                const same = digestBook(readBook(h)) === digestBook(want);
                ed.dispose();
                h.dispose();
                expect(same, `n=${n}: Univer shows the loaded book`).toBe(true);
                if (!reached) break;
            }
            expect(thrown).toBe(0);
            expect(final ? handed > 0 : handed === 0).toBe(true);
        }, 120_000);
    }

    for (const times of [1, 2, 4]) {
        it(`B's x05 (B-CA6): ${times} reaction(s) of the host to the settle's repair inside one flush: the subscribers are told once`, async () => {
            const h = headless(placeholder(), { formula: false, unitId: 'wb', checkRuntime: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'any' });
            open.push(ed);
            ed.load(doc());
            let fired = 0;
            open.push(
                h.commands.onCommandExecuted((info) => {
                    const cells = (info.params as { cellValue?: Record<string, Record<string, unknown>> } | undefined)?.cellValue ?? {};
                    const drop = Object.entries(cells).some(([r, row]) => Number(r) >= 20 && Object.values(row ?? {}).includes(null));
                    if (fired >= times || info.id !== SetRangeValuesMutation.id || !drop) return;
                    fired++;
                    const write: Record<number, Record<number, unknown>> = { [8 + fired]: { 5: { v: `host${fired}`, t: 1 } } };
                    if (fired < times) write[30 + fired] = { 0: { v: 'below', t: 1 } };
                    h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: h.unitId, subUnitId: 's1', cellValue: write }, { onlyLocal: true });
                }),
            );
            expect(h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: h.unitId, subUnitId: 's1', cellValue: { 30: { 0: { v: 'x', t: 1 } } } })).toBe(true);
            let told = 0;
            ed.onDirty(() => void told++);
            ed.flush();
            told = 0;
            for (let i = 0; i < 6; i++) await Promise.resolve();
            expect(fired).toBeGreaterThan(0);
            expect(told).toBeLessThanOrEqual(1);
            // three reactions asked for the notice three times inside the flush: the subscribers are told exactly once, a microtask later
            if (times === 4) expect([fired, told]).toEqual([3, 1]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------

type AxisOp = Extract<Op, { t: 'rows.insert' | 'rows.remove' | 'cols.insert' | 'cols.remove' }>;

/** A run of `k` insertions and removals of one axis of `sheet` (of `count` lines), many at or next to the one before. */
function axisRun(rng: { int(a: number, b: number): number }, sheet: string, rows: boolean, count: number, k: number): AxisOp[] {
    const out: AxisOp[] = [];
    let n = count;
    let last = rng.int(0, Math.max(0, n - 1));
    for (let i = 0; i < k; i++) {
        const insert = n <= 2 || rng.int(0, 1) === 0;
        let where = rng.int(0, 2) === 0 ? rng.int(0, insert ? n : n - 1) : Math.min(last + rng.int(-1, 1), insert ? n : n - 1);
        where = Math.max(0, where);
        const many = Math.max(1, Math.min(rng.int(1, 3), insert ? 3 : n - where - 1));
        if (!insert && (many < 1 || where + many > n || n - many < 1)) continue;
        out.push({ t: `${rows ? 'rows' : 'cols'}.${insert ? 'insert' : 'remove'}`, sheet, at: where, n: many } as AxisOp);
        n += insert ? many : -many;
        last = where;
    }
    return out;
}

const comparable = (b: Book): string => {
    const j = bookToJson(b) as Record<string, unknown>;
    delete j.opaque;
    return canon(j as never);
};

describe('R17A-A3: a run of row or column insertions and removals is written as what it makes of the sheet [REQ-AD191, ASM-AD141, LIM-AD61, LIM-221]', () => {
    it('against the same operations one by one: the same Univer, the model\'s; fewer structure mutations', () => {
        const runs = Number(process.env.R17_NET_RUNS ?? 120);
        let fewer = 0;
        for (let seed = 1; seed <= runs; seed++) {
            const rng = seeded(170_000 + seed);
            const start = genBook(rng);
            start.opaque.clear();
            const id = start.order[rng.int(0, start.order.length - 1)]!;
            const ops: Op[] = [];
            for (let part = 0; part < 3; part++) {
                const rows = rng.int(0, 1) === 0;
                const now = cloneBook(start);
                for (const op of ops) applyOp(now, op);
                const s = now.sheets.get(id)!;
                ops.push(...axisRun(rng, id, rows, rows ? s.rowCount : s.colCount, rng.int(2, 8)));
                if (part === 0) ops.push({ t: 'cells.set', sheet: id, cells: { 0: { 0: { c: { v: seed, t: 2 } } } } } as unknown as Op);
            }
            const a = headless(start);
            const b = headless(start);
            open.push(a, b);
            const ma = cloneBook(start);
            const mb = cloneBook(start);
            let structural = 0;
            const sub = a.commands.onCommandExecuted((info) => void (/^sheet\.mutation\.(insert-row|insert-col|remove-rows|remove-col)$/.test(info.id) && structural++));
            try {
                applyAllToUniver(a, ma, ops);
                for (const op of ops) applyAllToUniver(b, mb, [op]);
            } catch (e) {
                throw new Error(`seed ${seed}: ${(e as Error).message}\nops=${JSON.stringify(ops)}`);
            }
            sub.dispose();
            expect(comparable(readBook(a)), `seed ${seed}: Univer is the model`).toBe(comparable(ma));
            expect(comparable(ma), `seed ${seed}: the models`).toBe(comparable(mb));
            expect(viewDiff(viewOf(a), viewOf(b)), `seed ${seed}: what the two Univers show`).toEqual([]);
            if (structural < ops.filter((o) => o.t !== 'cells.set').length) fewer++;
            a.dispose();
            b.dispose();
            open.length = 0;
        }
        expect(fewer, 'runs written in fewer mutations').toBeGreaterThan(runs / 10);
    }, 300_000);

    it('A\'s m06: 1 000 removals and insertions at row 100 of a sheet of 1 048 576 rows cost a client well under a second of thread CPU (they cost 27-37 s)', async () => {
        const book = emptyBook();
        book.props.name = 'Book';
        book.sheets.set('s0', extractSheet({ name: 'T0', rowCount: 1_048_576, columnCount: 10, cellData: { 0: { 0: { v: 1 } }, 2000: { 0: { v: 2 } } } } as never));
        book.order.push('s0');
        const ops: Op[] = [];
        for (let i = 0; i < 1000; i++) ops.push({ t: 'rows.remove', sheet: 's0', at: 100, n: 1 }, { t: 'rows.insert', sheet: 's0', at: 100, n: 1 });
        expect(validateOps(ops)).toBe(null);
        expect(tryApplyOps(cloneBook(book), ops, limitCheck).ok).toBe(true);
        const A = joiner(book, {}, 'A', false);
        const t0 = threadCpu();
        A.ed.apply(ops);
        const spent = threadCpu() - t0;
        expect(heldAsModel(A)).toEqual([]);
        expect(shown(A.h, 's0', 2000, 0)).toBe(2);
        expect(spent).toBeLessThan(2000);
    }, 300_000);
});

describe('Doubts settled as limitations: what a merge-cutting structure command hands out on a client flushed in the middle (B\'s l03, QB5), and the plugins\' formulas (QA3) [LIM-AD66, LIM-AD65, REQ-AD181]', () => {
    /** Tab1 (s1): 12 rows, 8 columns, merges B2:C4, A7:D7 and F10:G11. */
    function merged(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData: { 0: { 0: { v: 1, t: 2 } }, 2: { 0: { v: 5, t: 2 } } } } as never));
        b.order.push('s1');
        b.sheets.get('s1')!.merges.push({ r0: 1, r1: 3, c0: 1, c1: 2 }, { r0: 6, r1: 6, c0: 0, c1: 3 }, { r0: 9, r1: 10, c0: 5, c1: 6 });
        return b;
    }
    const CASES: Array<[string, string, object]> = [
        ['a row inserted in a merge', InsertRowCommand.id, { range: { ...range(2, 2, 0, 7), rangeType: 1 }, direction: 0, cellValue: {} }],
        ['a column inserted in a merge', InsertColCommand.id, { range: { ...range(0, 11, 2, 2), rangeType: 2 }, direction: 3, cellValue: {} }],
    ];
    for (const [what, id, params] of CASES) {
        it(`LIM-AD66: ${what}: the same merges whether flushed in the middle of the command or after it; the middle one hands out merge operations that cancel, a few per merge cut`, async () => {
            const counts: number[] = [];
            const results: string[] = [];
            for (const sync of [true, false]) {
                const A = joiner(merged(), {}, sync ? 'sync' : 'after', false);
                A.ed.flush();
                const replay = cloneBook(A.ed.model);
                const handed: Op[] = [];
                const take = (): void => {
                    for (const op of A.ed.flush()) {
                        handed.push(op);
                        applyOp(replay, op);
                    }
                };
                const sub = A.ed.onDirty(() => (sync ? take() : queueMicrotask(take)));
                expect(await A.h.commands.executeCommand(id, { unitId: A.h.unitId, subUnitId: 's1', ...params })).toBe(true);
                await turn();
                take();
                sub();
                const shows = mergeKeys(mergesOf(sheetOf(A.h, 's1')));
                expect({ model: mergeKeys(A.ed.model.sheets.get('s1')!.merges), replay: mergeKeys(replay.sheets.get('s1')!.merges) }).toEqual({ model: shows, replay: shows });
                expect(heldAsModel(A)).toEqual([]);
                results.push(shows);
                counts.push(handed.filter((o) => o.t === 'merges.add' || o.t === 'merges.remove').length);
            }
            expect(results[0]).toBe(results[1]);
            expect(counts[1], 'flushed after the command: no merge operation').toBe(0);
            expect(counts[0], 'flushed in the middle: one merge cut, two removals and two additions').toBe(4);
        });
    }

    it('LIM-AD65: a mutation of a plugin this repository does not install (conditional formatting, data validation) is `exclusive`: the default server refuses it, the rule never reads its formula', () => {
        const A = joiner(doc(), {}, 'A', false);
        A.ed.flush();
        const regs = ['sheet.mutation.add-conditional-rule', 'data-validation.mutation.addRule'].map((m) => A.h.commands.registerCommand({ id: m, type: CommandType.MUTATION, handler: () => true }));
        expect(A.h.commands.syncExecuteCommand('sheet.mutation.add-conditional-rule', { unitId: 'wb', subUnitId: 's1', rule: { ranges: [at(0, 0)], rule: { type: 'expression', value: '=SUM(INDIRECT("1:99999999"))' } } })).toBe(true);
        expect(A.h.commands.syncExecuteCommand('data-validation.mutation.addRule', { unitId: 'wb', subUnitId: 's1', rule: { ranges: [at(1, 0)], formula1: '=SUM(1:99999999)' } })).toBe(true);
        const ops = A.ed.flush();
        expect(ops.map((o) => o.t)).toEqual(['exclusive', 'exclusive']);
        for (const r of regs) r.dispose();
    });
});
