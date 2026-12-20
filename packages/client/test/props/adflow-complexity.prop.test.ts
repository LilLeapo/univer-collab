/**
 * Batch "adapters-flow", family complexity: the work an edit, a flush, an apply, a load or a scan costs the adapters is
 * bounded by what it touches, stated as a count of the work done (cells compared, rows visited, indexes added, mutations
 * written, caches built, judgements asked, steps of the scan, entries of the engine's state read), and where only time
 * shows it, as per-thread CPU against a control of the same size (with a wide margin; a kill is confirmed by a second run).
 *
 * Invariants:
 *  - AP (04 REQ-AD83, 05 REQ-P32): no call spreads an array whose length the application decides: `appendAll` appends
 *    any number of items in order; a flush with more mutations in flight than a call takes as arguments hands out what
 *    was captured before them.
 *  - LT (REQ-AD67, REQ-AD83): mutations whose report never comes (cell writes, row insertions and removals, which wait
 *    for their reports as in-flight records) are escalated at the next flush after the later task, whatever else was
 *    flushed in between: what they wrote is handed out.
 *  - ST (REQ-AD95, REQ-AD108, REQ-AD115): a flush after n columns or rows inserted compares what the rows hold, not rows x
 *    n, nor the whole sheet: cells read, rows visited and indexes taken are bounded by what the sheet holds; Univer then
 *    equals the model.
 *  - IR (REQ-AD115): `IndexRanges.remap` is the index map of the operation, range by range.
 *  - RS (REQ-AD130, REQ-AD136): the reseed reads the engine's spilled cells, not the area of the `ref` ranges.
 *  - KS (REQ-AD164): `killing` reads with a bounded number of steps a character, doubling a nesting at most doubles the
 *    steps, never more than `MAX_SCAN_STEPS`, does not read a formula longer than that, closes what is open at the end,
 *    and `isNumber` accepts what the old expression did; a run of digits before a letter costs what digits alone cost.
 *  - MG (REQ-AD174, REQ-AD28, REQ-AD45): an entry of merge, cell, structure and sheet operations builds Univer's merge
 *    cache and writes merges a bounded number of times a sheet, not once an operation; merges of a run of thousands cost
 *    the same per merge; Univer ends with the model's merges; bringing a sheet whose merges Univer holds already to the
 *    model's (a reload) costs what is linear in the merges (R2A-10), and so does replacing merges Univer holds all
 *    stale (RW-A1: one covering range, not each stale range against each merge).
 *  - RR (REQ-AD191): a run of row insertions at one place is one insertion in Univer; Univer equals the model.
 *  - JD (REQ-AD193, REQ-AD183): an entry of sheet moves asks the area rule's verdicts once, at its end.
 *  - LD (REQ-AD196): a load runs at most three full calculations to rest.
 *  - CP (REQ-AD195, REQ-AD187): Univer's idle replay of a large copy's chunks leaves its command stack empty and the
 *    chunks' matrices empty.
 *  - UR (REQ-AD211, REQ-AD215, REQ-AD216): an edit no formula reads forces no calculation; the check of a write and the
 *    reading of a formula cost what is linear in them.
 */
import type { Book, Op, Rect, StructOp } from '@univer-collab/ot';
import type { ICommandInfo, Workbook, Worksheet } from '@univerjs/core';
import type { Headless } from '../../../testkit/src/headless';
import type { UniverHandle } from '../../src/index';
import { cloneBook, digestBook, emptyBook, extractSheet, IndexSet, limitCheck, mapIndex, tryApplyOps } from '@univer-collab/ot';
import { ObjectMatrix, UniverInstanceType } from '@univerjs/core';
import { CopySheetCommand, RemoveSheetCommand, SetRangeValuesCommand, SetWorksheetOrderCommand, SheetLazyExecuteScheduleService } from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { engineSettled, headless } from '../../../testkit/src/headless';
import { checkAsync } from '../../../testkit/src/props/async';
import { counted } from '../../../testkit/src/props/count';
import { check, holds, propsSeed, show, total, Violation } from '../../../testkit/src/props/harness';
import { readBook, UniverEditor } from '../../src/index';
import { appendAll } from '../../src/univer/arrays';
import { isNumber, Judged, killing, lastScan, MAX_SCAN_STEPS } from '../../src/univer/kept';
import { IndexRanges } from '../../src/univer/ranges';
import { formulaReads, Unread } from '../../src/univer/reads';
import { reconcileMerges } from '../../src/univer/apply';
import { reseedRefs } from '../../src/univer/stable';
import { sheet, withWorld, type World } from './adcap-world';

const SEED = propsSeed(0xad_f1_c0);
const R = <T>(xs: readonly T[]) => fc.constantFrom(...xs);

/** Thread CPU of `f`, in ms (never wall clock). */
function cpu<T>(f: () => T): { ms: number; value: T } {
    const t = process.threadCpuUsage();
    const value = f();
    const d = process.threadCpuUsage(t);
    return { ms: (d.user + d.system) / 1000, value };
}
/** The least thread CPU of `times` calls of `f` (the machine is shared: the least is the work's own). */
function leastCpu(f: () => unknown, times = 3): number {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < times; i++) best = Math.min(best, cpu(f).ms);
    return best;
}

const sheetOf = (h: Headless, id: string): Worksheet => h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId(id)!;

function bookOf(sheets: ReadonlyArray<{ id: string; name: string; rows: number; cols: number; cells?: Record<number, Record<number, unknown>>; merges?: Rect[]; rowData?: Record<number, unknown> }>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const s of sheets) {
        const sh = extractSheet({ name: s.name, rowCount: s.rows, columnCount: s.cols, cellData: s.cells ?? {}, rowData: s.rowData ?? {} } as never);
        if (s.merges) sh.merges = s.merges.map((m) => ({ ...m }));
        b.sheets.set(s.id, sh);
        b.order.push(s.id);
    }
    return b;
}

/** A client: a headless Univer (no formula engine unless asked) and an editor that loaded `book`, flushed. */
function client(w: World, book: Book, opts: { formula?: boolean; later?: (f: () => void) => void; before?: (h: Headless) => void } = {}): { h: Headless; ed: UniverEditor } {
    const h = w.univer(book, { formula: opts.formula ?? false });
    opts.before?.(h);
    const ed = w.editor(h, opts.later ? { later: opts.later } : {});
    ed.load(cloneBook(book));
    ed.flush();
    return { h, ed };
}

const asModel = (h: Headless, ed: UniverEditor) => digestBook(readBook(h)) === digestBook(ed.model);

// ---------------------------------------------------------------------------------------------------------------
// AP: no spread of an application-sized array (REQ-AD83)

/** A handle whose `beforeCommandExecuted` hands the test capture's listener: mutations announced as Univer announces a non-awaited one. */
function announcing(h: Headless): { handle: UniverHandle; announce: (info: ICommandInfo) => void } {
    const real = h.commands;
    const listeners: Array<(info: ICommandInfo, options?: unknown) => void> = [];
    const commands = new Proxy(real, {
        get: (target, key) => {
            if (key === 'beforeCommandExecuted') {
                return (l: (info: ICommandInfo, options?: unknown) => void) => {
                    listeners.push(l);
                    return target.beforeCommandExecuted(l as never);
                };
            }
            const v = Reflect.get(target, key, target) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
    });
    return { handle: { unitId: h.unitId, commands, instances: h.instances }, announce: (info) => listeners.forEach((l) => l(info, {})) };
}

describe('adflow complexity AP: no call spreads an array whose length the application decides [REQ-AD83]', () => {
    it('AP1: appendAll appends any number of items in order, past what a call takes as arguments', () => {
        check(SEED + 1, 12, fc.property(fc.integer({ min: 0, max: 5 }), R([0, 1, 7, 1000, 124_000, 130_000, 200_000]), (pre, n) => {
            const into = Array.from({ length: pre }, (_v, i) => -1 - i);
            const items = Array.from({ length: n }, (_v, i) => i);
            total('REQ-AD83', `appendAll of ${n} items`, () => appendAll(into, items));
            holds(into.length === pre + n && (n === 0 || (into[pre] === 0 && into[pre + n - 1] === n - 1)) && (pre === 0 || into[0] === -1), 'REQ-AD83', () => `appendAll of ${n} items to ${pre}: length ${into.length}, ends ${into[pre]} .. ${into[into.length - 1]}`);
        }));
    });

    it('AP2: a flush with more unreported mutations in flight than a call takes as arguments hands out what came before them', async () => {
        await checkAsync(SEED + 2, 2, fc.asyncProperty(R([130_000, 160_000]), fc.integer({ min: 1, max: 3 }), async (n, writes) =>
            withWorld((w) => {
                const book = bookOf([{ id: 's1', name: 'Tab1', rows: 8, cols: 4 }]);
                const h = w.univer(book);
                h.commands.registerCommand({ id: 'test.mutation.noop', type: 2, handler: () => true });
                const { handle, announce } = announcing(h);
                const ed = new UniverEditor(handle, { undo: 'never', later: () => undefined });
                w.editors.push(ed);
                for (let i = 0; i < writes; i++) h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: i, endRow: i, startColumn: 0, endColumn: 0 }, value: { v: `w${i}` } });
                for (let i = 0; i < n; i++) announce({ id: 'test.mutation.noop', type: 2, params: { unitId: h.unitId, subUnitId: 's1', i } });
                const ops = total('REQ-AD83', `a flush with ${n} mutations in flight`, () => ed.flush());
                holds(ops.length === 1 && ops[0]!.t === 'cells.set', 'REQ-AD83', () => `the flush with ${n} in flight handed out ${show(ops.map((o) => o.t))}`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// LT: late reports (REQ-AD67)

describe('adflow complexity LT: a mutation whose report never comes is escalated after the later task, at the next flush [REQ-AD67, REQ-AD83]', () => {
    it('LT1: writes whose reports a host listener before capture\'s cuts off, flushes between, the later tasks run: the model ends as Univer', async () => {
        // writes, and row insertions and removals (a structure mutation waits for its report: an in-flight record, REQ-AD67)
        type Step = { k: 'write'; r: number; c: number; cut: boolean } | { k: 'insert' | 'remove'; r: number; cut: boolean } | { k: 'flush' } | { k: 'later' };
        const step: fc.Arbitrary<Step> = fc.oneof(
            { weight: 4, arbitrary: fc.record({ k: fc.constant('write' as const), r: fc.integer({ min: 0, max: 5 }), c: fc.integer({ min: 0, max: 3 }), cut: fc.boolean() }) },
            { weight: 2, arbitrary: fc.record({ k: fc.constantFrom('insert' as const, 'remove' as const), r: fc.integer({ min: 0, max: 6 }), cut: fc.boolean() }) },
            fc.constant({ k: 'flush' as const }),
            fc.constant({ k: 'later' as const }),
        );
        await checkAsync(SEED + 10, 40, fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), async (steps) =>
            withWorld((w) => {
                const queue: Array<() => void> = [];
                let cut = false;
                const book = bookOf([{ id: 's1', name: 'Tab1', rows: 8, cols: 4 }]);
                const { h, ed } = client(w, book, {
                    later: (f) => void queue.push(f),
                    before: (hh) => {
                        // a host listener before capture's: it throws on the writes the step marks, so capture's report never comes
                        const d = hh.commands.onCommandExecuted((info) => {
                            if (cut && /^sheet\.mutation\.(set-range-values|insert-row|remove-rows)$/.test(info.id)) throw new Error('host listener');
                        });
                        w.later(() => d.dispose());
                    },
                });
                // what the operations handed out make (`tryApplyOps` returns the new state, it does not change its argument)
                let model = cloneBook(ed.model);
                const take = (ops: Op[]) => {
                    const r = tryApplyOps(model, ops, limitCheck);
                    holds(r.ok, 'REQ-AD67, REQ-AD59', () => `after ${show(steps)}: the model refuses what was handed out (${r.ok ? '' : r.why})`);
                    model = r.book;
                };
                const runLater = () => {
                    for (const f of queue.splice(0)) f();
                };
                let v = 0;
                for (const s of steps) {
                    if (s.k === 'write') {
                        cut = s.cut;
                        try {
                            h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: s.r, endRow: s.r, startColumn: s.c, endColumn: s.c }, value: { v: ++v, t: 2 } });
                        } catch {
                            // the host's listener threw after Univer executed the write
                        }
                        cut = false;
                    } else if (s.k === 'insert' || s.k === 'remove') {
                        const rows = sheet(h, 's1')!.getRowCount();
                        if (s.k === 'remove' && rows <= 3) continue;
                        const r = s.r % rows;
                        cut = s.cut;
                        try {
                            h.commands.syncExecuteCommand(s.k === 'insert' ? 'sheet.mutation.insert-row' : 'sheet.mutation.remove-rows', { unitId: h.unitId, subUnitId: 's1', range: { startRow: r, endRow: r, startColumn: 0, endColumn: 3 } });
                        } catch {
                            // the host's listener threw after Univer executed the mutation
                        }
                        cut = false;
                    } else if (s.k === 'flush') {
                        take(ed.flush());
                    } else runLater();
                }
                runLater();
                runLater();
                take(ed.flush());
                holds(asModel(h, ed), 'REQ-AD67', () => `after ${show(steps)}: the editor's model is not what Univer holds (a late write never handed out)`);
                holds(digestBook(model) === digestBook(ed.model), 'REQ-AD67', () => `after ${show(steps)}: the operations handed out do not make the model`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// ST: structure insertions compared by what the rows hold (REQ-AD95, REQ-AD108, REQ-AD115)

const matrixProto = ObjectMatrix.prototype as unknown as object;
const PROBES_ST = [
    { name: 'getValue', on: matrixProto, key: 'getValue' },
    { name: 'getRow', on: matrixProto, key: 'getRow' },
    { name: 'indexAdd', on: IndexSet.prototype as unknown as object, key: 'add' },
] as const;

describe('adflow complexity ST: a flush after an insertion compares what the rows hold [REQ-AD95, REQ-AD108, REQ-AD115]', () => {
    it('ST1: n columns or rows inserted on a sheet of held rows (writes into the new places too): cells read, rows visited and indexes taken bounded by what the sheet holds; Univer is the model', async () => {
        await checkAsync(SEED + 20, 24, fc.asyncProperty(
            fc.integer({ min: 20, max: 300 }),
            fc.array(fc.integer({ min: 1, max: 24 }), { minLength: 1, maxLength: 6 }),
            fc.integer({ min: 0, max: 40 }),
            fc.oneof(
                fc.record({ axis: fc.constant('cols' as const), at: fc.integer({ min: 0, max: 29 }), n: R([1, 1, 2, 3, 5, 60, 300, 700]) }),
                fc.record({ axis: fc.constant('rows' as const), at: fc.integer({ min: 0, max: 400 }), n: R([1, 3, 200, 60_000, 250_000]) }),
            ),
            fc.array(fc.tuple(fc.integer({ min: 0, max: 9 }), fc.integer({ min: 0, max: 9 })), { maxLength: 3 }),
            async (rowsHeld, widths, props, ins, writes) => withWorld((w) => {
                const cells: Record<number, Record<number, unknown>> = {};
                let held = 0;
                for (let r = 0; r < rowsHeld; r++) {
                    const k = widths[r % widths.length]!;
                    cells[r * 2] = {};
                    for (let c = 0; c < k; c++) cells[r * 2]![c] = { v: r * 100 + c, t: 2 };
                    held += k;
                }
                const rowData: Record<number, unknown> = {};
                for (let i = 0; i < props; i++) rowData[i * 3] = { h: 30 + i, hd: 0 };
                const { h, ed } = client(w, bookOf([{ id: 's1', name: 'Tab1', rows: rowsHeld * 2 + 10, cols: 30, cells, rowData }]));
                const range = ins.axis === 'cols'
                    ? { startRow: 0, endRow: rowsHeld * 2 + 9, startColumn: ins.at, endColumn: ins.at + ins.n - 1 }
                    : { startRow: ins.at, endRow: ins.at + ins.n - 1, startColumn: 0, endColumn: 29 };
                h.commands.syncExecuteCommand(ins.axis === 'cols' ? 'sheet.mutation.insert-col' : 'sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range });
                // writes into the new places, which the marks bring to the comparison
                const cellValue: Record<number, Record<number, unknown>> = {};
                for (const [a, b] of writes) {
                    const [r, c] = ins.axis === 'cols' ? [a * 2, ins.at + (b % ins.n)] : [ins.at + (a % ins.n), b];
                    (cellValue[r] ??= {})[c] = { v: `n${a}${b}`, t: 1 };
                }
                if (writes.length) h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue });
                const { result: ops, counts } = counted(() => ed.flush(), PROBES_ST as never);
                // the places a column insertion compares: in each held row, the new columns when it holds as many cells, else none
                const touched = ins.axis === 'cols' ? Array.from({ length: rowsHeld }, (_v, r) => Math.min(ins.n, 2 * widths[r % widths.length]!)).reduce((a, b) => a + b, 0) : 0;
                // a column insertion compares the new places only (R6A-QB2, R7A-B1); a row insertion what the rows hold
                const bound = {
                    getValue: 3 * ((ins.axis === 'cols' ? touched : held) + writes.length) + 64,
                    getRow: 4 * (rowsHeld + writes.length) + 64,
                    indexAdd: 4 * (held + props + rowsHeld + writes.length) + 256,
                };
                const what = `${ins.n} ${ins.axis} inserted at ${ins.at} on ${rowsHeld} held rows (${held} cells, ${props} row heights), ${writes.length} writes`;
                for (const k of ['getValue', 'getRow', 'indexAdd'] as const) {
                    holds(counts[k]! <= bound[k], 'REQ-AD108, REQ-AD115, REQ-AD95', () => `${what}: the flush took ${counts[k]} ${k} (bound ${bound[k]})`);
                }
                holds(asModel(h, ed), 'REQ-AD95, REQ-AD108', () => `${what}: Univer is not the model after the flush (${show(ops.map((o) => o.t))})`);
            }),
        ));
    }, 300_000);
});

// ---------------------------------------------------------------------------------------------------------------
// IR: IndexRanges.remap (REQ-AD115)

describe('adflow complexity IR: the ranges of touched indexes move as the operation maps each index [REQ-AD115]', () => {
    it('IR1: remap of ranges added in any order by inserts, removals and moves equals mapIndex index by index', () => {
        const op: fc.Arbitrary<StructOp> = fc.oneof(
            fc.record({ t: fc.constant('rows.insert' as const), sheet: fc.constant('s'), at: fc.integer({ min: 0, max: 60 }), n: fc.integer({ min: 1, max: 20 }) }),
            fc.record({ t: fc.constant('rows.remove' as const), sheet: fc.constant('s'), at: fc.integer({ min: 0, max: 60 }), n: fc.integer({ min: 1, max: 20 }) }),
            fc.record({ t: fc.constant('cols.move' as const), sheet: fc.constant('s'), from: fc.integer({ min: 0, max: 60 }), n: fc.integer({ min: 1, max: 20 }), to: fc.integer({ min: 0, max: 81 }) })
                .filter((o) => o.to <= o.from || o.to >= o.from + o.n),
        ) as fc.Arbitrary<StructOp>;
        check(SEED + 30, 400, fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 80 }), fc.integer({ min: 1, max: 15 })), { maxLength: 6 }), op, (adds, o) => {
            const set = new IndexRanges();
            const want = new Set<number>();
            for (const [a, n] of adds) {
                set.addRange(a, a + n);
                for (let i = a; i < a + n; i++) want.add(i);
            }
            const mapped = [...want].map((i) => mapIndex(o, i)).filter((x): x is number => x !== null).sort((x, y) => x - y);
            const got = [...set.remap(o)];
            holds(show(got) === show([...new Set(mapped)]), 'REQ-AD115', () => `remap(${show(o)}) of ${show(adds)}: ${show(got)}, index by index ${show([...new Set(mapped)])}`);
        }));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// RS: the reseed by the spilled cells (REQ-AD130, REQ-AD136)

describe('adflow complexity RS: the reseed reads the spilled cells, not the area of the ref ranges [REQ-AD130, REQ-AD136]', () => {
    it('RS1: ref ranges of any area, a few spilled cells: the entries of the engine\'s state read are bounded by the spilled cells', async () => {
        await checkAsync(SEED + 40, 10, fc.asyncProperty(R([10, 1000, 100_000, 1_000_000]), R([1, 26, 100]), fc.array(fc.tuple(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 30 })), { minLength: 1, maxLength: 12 }), async (rows, cols, spilled) =>
            withWorld((w) => {
                const end = (c: number) => { let s = ''; for (let x = c; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s; return s; };
                const book = bookOf([{ id: 's1', name: 'Tab1', rows: Math.max(rows, 60), cols: Math.max(cols, 40), cells: { 0: { 0: { f: '=SEQUENCE(3,3)' } } } }]);
                const h = w.univer(book);
                // the formula's `ref`, as an application writes it: the area of the array it seeds from
                const cell = sheetOf(h, 's1').getCellMatrix().getValue(0, 0) as Record<string, unknown>;
                cell.ref = `A1:${end(cols)}${rows}`;
                const data: Record<number, Record<number, unknown>> = {};
                for (const [r, c] of spilled) (data[r] ??= {})[c] = { v: r + c, t: 2 };
                let reads = 0;
                const counting = new Proxy(data, {
                    get: (t, k, rcv) => {
                        reads++;
                        return Reflect.get(t, k, rcv);
                    },
                });
                const known = { arrayFormulaRange: { [h.unitId]: { s1: {} } }, arrayFormulaCellData: { [h.unitId]: { s1: counting } } };
                total('REQ-AD130', 'reseedRefs', () => reseedRefs(h, known as never));
                const n = new Set(spilled.map(([r, c]) => `${r},${c}`)).size;
                const bound = 4 * n + 16;
                holds(reads <= bound, 'REQ-AD136, REQ-AD130', () => `a ref of ${rows} x ${cols} with ${n} spilled cells: the reseed read ${reads} entries of the engine's state (bound ${bound})`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// KS: the scan of `killing` (REQ-AD164)

/** The nestings of the record of R14A-B3, each at a depth. */
const NESTINGS: ReadonlyArray<readonly [string, (d: number) => string]> = [
    ['parentheses', (d) => `=${'('.repeat(d)}1${')'.repeat(d)}`],
    ['SUM(', (d) => `=${'SUM('.repeat(d)}1${')'.repeat(d)}`],
    ['IF(1,', (d) => `=${'IF(1,'.repeat(d)}1${')'.repeat(d)}`],
    ['CELL(', (d) => `=${'CELL("row",'.repeat(d)}A1${')'.repeat(d)}`],
    ['LET(', (d) => `=${'LET(x,1,'.repeat(d)}x${')'.repeat(d)}`],
    ['LET in values', (d) => `=${'LET(x,'.repeat(d)}1${',x)'.repeat(d)}`],
    ['LAMBDA invocation', (d) => `=${'LAMBDA(x,x)('.repeat(d)}1${')'.repeat(d)}`],
    ['LOOKUP', (d) => `=${'LOOKUP(2,A1:A3,'.repeat(d)}B1:B3${')'.repeat(d)}`],
];

const OLD_NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:E\d*)?$/i;

describe('adflow complexity KS: the scan of a formula is linear, bounded, never throws [REQ-AD164]', () => {
    it('KS1: each nesting costs a bounded number of steps a character, and twice the depth at most about twice the steps', () => {
        check(SEED + 50, 60, fc.property(fc.integer({ min: 0, max: NESTINGS.length - 1 }), fc.integer({ min: 20, max: 1500 }), (k, d) => {
            const [name, make] = NESTINGS[k]!;
            const f1 = make(d);
            total('REQ-AD164', `killing of ${name} x ${d}`, () => killing(f1, new Set(['tab1'])));
            const s1 = lastScan().steps;
            const f2 = make(2 * d);
            total('REQ-AD164', `killing of ${name} x ${2 * d}`, () => killing(f2, new Set(['tab1'])));
            const s2 = lastScan().steps;
            // linear: a bounded number of steps a character (measured up to 5.5 for bare parentheses; 04 REQ-AD164 item 3
            // reports 2 to 4.5, see the batch record), and doubling the depth at most about doubles the steps
            holds(s2 <= 8 * f2.length + 16, 'REQ-AD164', () => `${name} x ${2 * d}: ${s2} steps for ${f2.length} characters`);
            holds(s2 <= 2.05 * s1 + 64, 'REQ-AD164', () => `${name}: ${s1} steps at depth ${d}, ${s2} at ${2 * d}`);
        }));
    });

    it('KS2: what is open at the end is closed there: a formula without its last parentheses is read as with them', () => {
        const SHAPES = ['=LET(x,x,1)', '=LET(x,y,y,x,1)', '=LAMBDA(x,x)(x)', '=LOOKUP(2,A1:A3,5)', '=SUM(LOOKUP(2,A1:A3,"x"))', '=DROP(1,0)', '=CELL("address",Tab1:Tab2!A1)', '=SUM(A1:-A3,1)', '=LET(A1:A3*2,2,2)', '=SUM(A1:A3)', '=LOOKUP(2,A1:A3,B1:B3)', '=IF(1,LET(x,1,x))'];
        check(SEED + 51, 60, fc.property(fc.integer({ min: 0, max: SHAPES.length + NESTINGS.length - 1 }), fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 6 }), (k, d, cut) => {
            const f = k < SHAPES.length ? SHAPES[k]! : NESTINGS[k - SHAPES.length]![1](d);
            let m = 0;
            while (m < cut && f[f.length - 1 - m] === ')' && f[f.length - 2 - m] !== '(') m++;
            if (m === 0) return;
            const open = f.slice(0, f.length - m);
            const sheets = new Set(['tab1', 'tab2']);
            const a = killing(f, sheets);
            const b = killing(open, sheets);
            holds(a === b, 'REQ-AD164', () => `killing(${show(f, 200)}) is ${a}, without its last ${m} parentheses ${b}`);
        }));
    });

    it('KS3: never more than MAX_SCAN_STEPS steps; a formula longer than that is not read, and is kept', () => {
        check(SEED + 52, 6, fc.property(R([0.4, 0.6, 0.9, 1.05, 1.3]), R(['1+', '(', 'A1:']), (part, unit) => {
            const n = Math.floor((MAX_SCAN_STEPS * part) / unit.length);
            const f = `=${unit.repeat(n)}1`;
            const kept = total('REQ-AD164', `killing of ${f.length} characters`, () => killing(f, new Set()));
            const { steps, over } = lastScan();
            // the scan stops at the step that passes the bound; one step is at most an expression's tokens
            holds(steps <= MAX_SCAN_STEPS + f.length + 2, 'REQ-AD164', () => `${f.length} characters of ${unit}: ${steps} steps (bound ${MAX_SCAN_STEPS})`);
            if (f.length > MAX_SCAN_STEPS) holds(steps === 0 && over && kept, 'REQ-AD164', () => `${f.length} characters, over the bound: ${steps} steps read, over ${over}, kept ${kept}`);
            if (over) holds(kept, 'REQ-AD164', () => `a scan over the bound must keep the formula`);
        }));
    });

    it('KS4: isNumber accepts exactly what the old expression accepted', () => {
        check(SEED + 53, 3000, fc.property(fc.oneof(fc.string({ unit: fc.constantFrom(...'019.eE+x'), maxLength: 6 }), fc.string({ unit: fc.constantFrom(...'0123456789.eE'), maxLength: 30 })), (s) => {
            holds(isNumber(s) === OLD_NUMBER.test(s), 'REQ-AD164', () => `isNumber(${show(s)}) is ${isNumber(s)}, the expression says ${OLD_NUMBER.test(s)}`);
        }));
    });

    it('KS5: a run of digits before a letter costs the scan what the digits alone cost (thread CPU, wide margin)', () => {
        check(SEED + 54, 3, fc.property(R([20_000, 40_000]), R(['a', 'x', '_', 'E1x']), (n, tail) => {
            const digits = '7'.repeat(n);
            const plain = `=${digits}+LOOKUP(1,A1:A3,B1:B3)`;
            const odd = `=${digits}${tail}+LOOKUP(1,A1:A3,B1:B3)`;
            const base = leastCpu(() => killing(plain, new Set()));
            const test = leastCpu(() => killing(odd, new Set()));
            holds(test <= 4 * base + 40, 'REQ-AD164', () => `${n} digits then ${show(tail)}: ${test.toFixed(1)} ms of thread CPU, the digits alone ${base.toFixed(1)} ms`);
        }));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// MG: merges of an entry written once a sheet (REQ-AD174)

/** While `fn` runs: Univer's merge cache builds (of a non-empty list), the merge mutations, and the tests of its removals. */
function mergeWork(h: Headless, fn: () => void): { builds: number; adds: number; removes: number; tests: number } {
    const out = { builds: 0, adds: 0, removes: 0, tests: 0 };
    const any = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheets()[0]!;
    const proto = Object.getPrototypeOf(any.getSpanModel()) as { _createCache: (data: unknown[]) => void };
    const build = proto._createCache;
    proto._createCache = function (this: unknown, data: unknown[]) {
        if (data.length > 0) out.builds++;
        return build.call(this, data);
    };
    const d = h.commands.beforeCommandExecuted((info) => {
        const p = info.params as { subUnitId?: string; ranges?: unknown[] } | undefined;
        if (info.id === 'sheet.mutation.add-worksheet-merge') out.adds++;
        if (info.id === 'sheet.mutation.remove-worksheet-merge') {
            out.removes++;
            const ws = p?.subUnitId ? h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId(p.subUnitId) : undefined;
            out.tests += (p?.ranges?.length ?? 0) * (ws?.getMergeData().length ?? 0);
        }
    });
    try {
        fn();
    } finally {
        proto._createCache = build;
        d.dispose();
    }
    return out;
}

function mergesShown(h: Headless, ed: UniverEditor): boolean {
    if (!asModel(h, ed)) return false;
    for (const id of ed.model.order) {
        const want = ed.model.sheets.get(id)!.merges.map((m) => `${m.r0}:${m.r1}:${m.c0}:${m.c1}`).sort();
        const got = sheetOf(h, id).getMergeData().map((m) => `${m.startRow}:${m.endRow}:${m.startColumn}:${m.endColumn}`).sort();
        if (want.join() !== got.join()) return false;
    }
    return true;
}

type MOp = 'churn' | 'removeMany' | 'cells' | 'rowsIns' | 'colsIns' | 'rowsMove' | 'sheetPair' | 'addNew';

describe('adflow complexity MG: an entry writes a sheet\'s merges once, at its end [REQ-AD174, REQ-AD28, REQ-AD45]', () => {
    it('MG1: entries of merge, cell, structure and sheet operations: cache builds and merge writes bounded by the sheets, not the operations; Univer has the model\'s merges', async () => {
        await checkAsync(SEED + 60, 14, fc.asyncProperty(fc.integer({ min: 4, max: 30 }), fc.array(R<MOp>(['churn', 'removeMany', 'cells', 'rowsIns', 'colsIns', 'rowsMove', 'sheetPair', 'addNew']), { minLength: 8, maxLength: 40 }), fc.boolean(), async (m, kinds, applyIt) =>
            withWorld((w) => {
                const small = Array.from({ length: m }, (_v, i) => ({ r0: 4 * i + 2, r1: 4 * i + 2, c0: 0, c1: 1 }));
                const book = bookOf([{ id: 's0', name: 'S0', rows: 4 * m + 40, cols: 12, merges: small }, { id: 's1', name: 'S1', rows: 30, cols: 8, merges: [{ r0: 1, r1: 2, c0: 1, c1: 2 }] }]);
                let model = cloneBook(book);
                const ops: Op[] = [];
                const push = (op: Op) => {
                    const r = tryApplyOps(model, [op], limitCheck);
                    if (r.ok) {
                        model = r.book;
                        ops.push(op);
                    }
                };
                kinds.forEach((k, i) => {
                    const cur = model.sheets.get('s0')!.merges;
                    const pick = cur[i % Math.max(1, cur.length)];
                    if (k === 'churn' && pick) {
                        push({ t: 'merges.remove', sheet: 's0', rects: [{ ...pick }] });
                        push({ t: 'merges.add', sheet: 's0', rects: [{ ...pick }] });
                    } else if (k === 'removeMany' && cur.length > 3) push({ t: 'merges.remove', sheet: 's0', rects: cur.slice(0, 3).map((x) => ({ ...x })) });
                    else if (k === 'cells') push({ t: 'cells.set', sheet: 's0', cells: { 1: { 5: { c: { v: i, t: 2 } } } } });
                    else if (k === 'rowsIns') {
                        push({ t: 'rows.insert', sheet: 's0', at: 0, n: 1 });
                        if (i % 2) push({ t: 'rows.remove', sheet: 's0', at: 0, n: 1 });
                    } else if (k === 'colsIns') {
                        push({ t: 'cols.insert', sheet: 's0', at: 0, n: 1 });
                        if (i % 2) push({ t: 'cols.remove', sheet: 's0', at: 0, n: 1 });
                    } else if (k === 'rowsMove') {
                        const rows = model.sheets.get('s0')!.rowCount;
                        push({ t: 'rows.move', sheet: 's0', from: rows - 1, n: 1, to: 0 });
                    } else if (k === 'sheetPair') {
                        const raw = { name: `T${i}`, rowCount: 20, columnCount: 6, mergeData: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }] };
                        push({ t: 'sheet.insert', sheet: `t${i}`, index: 1, raw } as Op);
                        if (i % 3) push({ t: 'sheet.remove', sheet: `t${i}`, index: 1 } as Op);
                    } else if (k === 'addNew') {
                        const r = model.sheets.get('s0')!.rowCount - 3;
                        push({ t: 'merges.add', sheet: 's0', rects: [{ r0: r, r1: r, c0: 4 + (i % 6), c1: 4 + (i % 6) + 1 }] });
                    }
                });
                if (ops.length === 0) return;
                const { h, ed } = client(w, book);
                // the sheets the entry touches that are there at its end (a sheet inserted and removed again costs nothing)
                const touchedSheets = new Set(ops.map((o) => (o as { sheet?: string }).sheet).filter((id) => id !== undefined && model.sheets.has(id))).size;
                const n = mergeWork(h, () => (applyIt ? ed.apply(ops) : ed.load(cloneBook(model))));
                const how = applyIt ? 'apply' : 'load';
                const bound = { builds: 2 * touchedSheets + 2, adds: touchedSheets + 1, removes: 2 * touchedSheets + 2, tests: (2 * touchedSheets + 2) * (m + 4) };
                for (const key of ['builds', 'adds', 'removes', 'tests'] as const) {
                    holds(n[key] <= bound[key], 'REQ-AD174', () => `${how} of ${ops.length} operations (${show(kinds)}) on ${touchedSheets} sheets: ${n[key]} ${key} (bound ${bound[key]})`);
                }
                holds(mergesShown(h, ed), 'REQ-AD174, REQ-AD28', () => `${how} of ${show(kinds)}: Univer does not hold the model (or its merges)`);
            }),
        ));
    }, 300_000);

    it('MG3: bringing a sheet whose merges Univer holds already, or holds all stale, to the model\'s merges (a reload) costs what is linear in the merges (thread CPU, wide margin)', async () => {
        await checkAsync(SEED + 62, 2, fc.asyncProperty(R([500]), fc.boolean(), async (small, shuffled) =>
            withWorld((w) => {
                const time = (n: number) => {
                    const merges = Array.from({ length: n }, (_v, i) => ({ r0: 2 * i + 1, r1: 2 * i + 1, c0: i % 3, c1: (i % 3) + 1 }));
                    const book = bookOf([{ id: 's0', name: 'S0', rows: 2 * n + 10, cols: 8, merges }]);
                    const h = w.univer(book);
                    // the model's merges, in Univer's order or another: nothing stale, nothing missing (R2A-10)
                    const want = shuffled ? [...merges].reverse() : merges;
                    return leastCpu(() => reconcileMerges(h, 's0', want), 3);
                };
                const a = time(small);
                const b = time(16 * small);
                holds(b <= 16 * 3 * a + 40, 'REQ-AD28, REQ-AD45', () => `the merges of a sheet of ${small} merges brought to the model in ${a.toFixed(2)} ms of thread CPU, of ${16 * small} in ${b.toFixed(2)} ms`);
                // every merge Univer holds stale (the model's are a column to the right): taken away and the model's added,
                // in work linear in them (RW-A1, ASM-AD134: not each stale range against each merge); a fresh Univer each
                // time, as the first call leaves nothing stale
                const stale = (n: number) => {
                    let best = Number.POSITIVE_INFINITY;
                    for (let k = 0; k < 3; k++) {
                        const merges = Array.from({ length: n }, (_v, i) => ({ r0: 2 * i + 1, r1: 2 * i + 1, c0: i % 3, c1: (i % 3) + 1 }));
                        const h = w.univer(bookOf([{ id: 's0', name: 'S0', rows: 2 * n + 10, cols: 8, merges }]));
                        const want = merges.map((m) => ({ ...m, c0: m.c0 + 1, c1: m.c1 + 1 }));
                        best = Math.min(best, cpu(() => reconcileMerges(h, 's0', shuffled ? want.reverse() : want)).ms);
                    }
                    return best;
                };
                const c = stale(small);
                const d = stale(32 * small);
                holds(d <= 32 * 3 * c + 40, 'REQ-AD174, REQ-AD28, REQ-AD45', () => `the stale merges of a sheet of ${small} merges replaced by the model's in ${c.toFixed(2)} ms of thread CPU, of ${32 * small} in ${d.toFixed(2)} ms`);
            }),
        ));
    }, 120_000);

    it('MG2: an entry on a sheet of a thousand merges and on one of eight thousand costs about the same per merge (thread CPU, wide margin)', async () => {
        await checkAsync(SEED + 61, 2, fc.asyncProperty(R([1000]), R(['rows.insert', 'cols.insert', 'cells.set'] as const), async (small, kind) =>
            withWorld((w) => {
                const time = (n: number) => {
                    const merges = Array.from({ length: n }, (_v, i) => ({ r0: 3 * i + 1, r1: 3 * i + 1, c0: 0, c1: 1 }));
                    const book = bookOf([{ id: 's0', name: 'S0', rows: 3 * n + 10, cols: 6, merges }]);
                    const op = (kind === 'cells.set' ? { t: 'cells.set', sheet: 's0', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } } : { t: kind, sheet: 's0', at: 0, n: 1 }) as Op;
                    let best = Number.POSITIVE_INFINITY;
                    for (let i = 0; i < 2; i++) {
                        const { ed } = client(w, book);
                        best = Math.min(best, cpu(() => ed.apply([op, { t: 'merges.add', sheet: 's0', rects: [{ r0: 0, r1: 0, c0: 3, c1: 4 }] }])).ms);
                    }
                    return best;
                };
                const a = time(small);
                const b = time(8 * small);
                holds(b <= 8 * 2.5 * a + 60, 'REQ-AD28, REQ-AD45', () => `${kind} and a merge on a sheet of ${small} merges took ${a.toFixed(1)} ms of thread CPU, of ${8 * small} ${b.toFixed(1)} ms`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// RR: a run of row insertions (REQ-AD191)

describe('adflow complexity RR: a run of insertions and removals of one axis is written as what it makes [REQ-AD191]', () => {
    it('RR1: runs of row and column insertions and removals, at one place or adjacent: Univer is the model; insertions at one place are one mutation', async () => {
        type RunOp = { t: 'rows.insert' | 'rows.remove' | 'cols.insert' | 'cols.remove'; at: number; n: number };
        await checkAsync(SEED + 70, 25, fc.asyncProperty(R(['rows', 'cols'] as const), fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 4 })), { minLength: 2, maxLength: 30 }), fc.integer({ min: 2, max: 30 }), fc.boolean(), async (axis, raw, base, same) =>
            withWorld((w) => {
                const cells: Record<number, Record<number, unknown>> = {};
                for (let r = 0; r < 40; r++) for (let c = 0; c < 10; c++) if ((r + c) % 3 === 0) (cells[r] ??= {})[c] = { v: r * 10 + c, t: 2 };
                const book = bookOf([{ id: 's0', name: 'S0', rows: 60, cols: 20, cells }]);
                let model = cloneBook(book);
                const ops: Op[] = [];
                for (const [ins, off, n] of raw) {
                    const t = `${axis}.${ins || same ? 'insert' : 'remove'}` as RunOp['t'];
                    const op = { t, sheet: 's0', at: same ? base : base + off, n } as Op;
                    const r = tryApplyOps(model, [op], limitCheck);
                    if (r.ok) {
                        model = r.book;
                        ops.push(op);
                    }
                }
                if (ops.length === 0) return;
                const { h, ed } = client(w, book);
                const ids: string[] = [];
                const d = h.commands.beforeCommandExecuted((info) => {
                    if (/^sheet\.mutation\.(insert|remove)-(row|col)$/.test(info.id)) ids.push(info.id);
                });
                try {
                    ed.apply(ops);
                } catch (e) {
                    throw new Violation('REQ-AD191, REQ-AD35', `the apply of ${show(ops, 400)} failed: ${show(String((e as Error).message), 300)}`);
                }
                d.dispose();
                holds(asModel(h, ed), 'REQ-AD191', () => `${show(ops)}: Univer is not the model after the entry`);
                if (same) holds(ids.length === 1, 'REQ-AD191', () => `${ops.length} insertions at ${base}: ${ids.length} structure mutations (${show(ids)})`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// JD: the verdicts judged once an entry (REQ-AD193)

describe('adflow complexity JD: an entry of sheet moves asks the area rule once, at its end [REQ-AD193, REQ-AD183]', () => {
    it('JD1: entries of sheet moves (with renames, cell writes) against three-dimensional formulas: the verdicts asked once an entry', async () => {
        await checkAsync(SEED + 80, 6, fc.asyncProperty(fc.integer({ min: 2, max: 30 }), fc.integer({ min: 2, max: 12 }), fc.array(fc.tuple(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 4 })), { minLength: 2, maxLength: 30 }), async (formulas, sheetsN, moves) =>
            withWorld(async (w) => {
                const sheets = Array.from({ length: Math.max(3, Math.min(5, sheetsN)) }, (_v, i) => ({ id: `s${i}`, name: `Tab${i + 1}`, rows: 20, cols: 6, cells: i === 0 ? Object.fromEntries(Array.from({ length: formulas }, (_x, r) => [r, { 0: { f: `=SUM(Tab2:Tab3!A${r + 1})` } }])) : { 0: { 0: { v: i, t: 2 } } } }));
                const book = bookOf(sheets);
                const A = client(w, book, { formula: true });
                const B = client(w, book, { formula: true });
                holds(await engineSettled([A.h, B.h], 4000), 'REQ-AD116', () => 'the clients did not come to rest after loading');
                for (const [a, b] of moves) {
                    const order = A.ed.model.order;
                    const id = order[(a % (order.length - 1)) + 1]!;
                    await A.h.commands.executeCommand(SetWorksheetOrderCommand.id, { unitId: A.h.unitId, subUnitId: id, order: (b % (order.length - 1)) + 1 });
                }
                const ops = A.ed.flush();
                const { counts } = counted(() => B.ed.apply(ops), [{ name: 'changed', on: Judged.prototype as unknown as object, key: 'changed' }]);
                const moved = ops.filter((o) => o.t === 'sheet.move').length;
                if (moved > 0) holds(counts.changed === 1, 'REQ-AD193', () => `an entry of ${moved} sheet moves asked the verdicts ${counts.changed} times`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// LD: the full calculations of a load (REQ-AD196)

describe('adflow complexity LD: a load runs at most three full calculations to rest [REQ-AD196, REQ-AD122]', () => {
    it('LD1: workbooks with formulas of four kinds (none, a removed sheet, a missing sheet, a computed reference): at most three forced calculations at load', async () => {
        await checkAsync(SEED + 90, 8, fc.asyncProperty(fc.array(R(['=SUM(A1:B2)', '=SUM(loading!A1:B2)+1', '=SUM(Nope!A1)', '=SUM(INDIRECT("A"&"1:B2"))', '=A1*2', '=Tab2!A1+1']), { minLength: 1, maxLength: 4 }), async (fs) =>
            withWorld(async (w) => {
                const cells: Record<number, Record<number, unknown>> = {};
                for (let r = 0; r < 10; r++) for (let c = 0; c < 4; c++) (cells[r] ??= {})[c] = { v: r + c + 1, t: 2 };
                fs.forEach((f, i) => ((cells[i] ??= {})[6] = { f }));
                const book = bookOf([{ id: 's1', name: 'Tab1', rows: 20, cols: 8, cells }, { id: 's2', name: 'Tab2', rows: 20, cols: 8 }]);
                const placeholder = emptyBook();
                placeholder.props.name = 'loading';
                placeholder.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
                placeholder.order.push('placeholder');
                const h = w.univer(placeholder, { formula: true });
                let starts = 0;
                h.commands.beforeCommandExecuted((i) => {
                    if (i.id === 'formula.mutation.set-formula-calculation-start' && (i.params as { forceCalculation?: boolean }).forceCalculation) starts++;
                });
                const ed = w.editor(h);
                ed.load(cloneBook(book));
                holds(await engineSettled([h], 4000), 'REQ-AD116', () => 'the client did not come to rest after loading');
                holds(starts <= 3, 'REQ-AD196', () => `a load of ${show(fs)}: ${starts} full calculations`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// CP: the idle replay of a large copy (REQ-AD195)

describe('adflow complexity CP: the idle replay of a large copy leaves nothing on Univer\'s command stack [REQ-AD195, REQ-AD187]', () => {
    it('CP1: copies of sheets of tens of thousands of cells, removed again: the command stack is empty, every chunk\'s matrix empty', async () => {
        await checkAsync(SEED + 100, 2, fc.asyncProperty(R([2600, 3400]), fc.integer({ min: 1, max: 2 }), async (rows, copies) =>
            withWorld(async (w) => {
                const cells: Record<number, Record<number, unknown>> = {};
                for (let r = 0; r < rows; r++) {
                    cells[r] = {};
                    for (let c = 0; c < 20; c++) cells[r]![c] = { v: `r${r}c${c}-text`, t: 1 };
                }
                const { h, ed } = client(w, bookOf([{ id: 's1', name: 'Tab1', rows: rows + 10, cols: 22, cells }]));
                const lazy = h.univer.__getInjector().get(SheetLazyExecuteScheduleService);
                const seen: object[] = [];
                const sub = h.commands.onMutationExecutedForCollab((info, options) => {
                    const p = info.params as { __splitChunk__?: unknown; cellValue?: object } | undefined;
                    if (options?.syncOnly && p?.__splitChunk__ === true && p.cellValue) seen.push(p.cellValue);
                });
                w.later(() => sub.dispose());
                for (let i = 0; i < copies; i++) {
                    await h.commands.executeCommand(CopySheetCommand.id, { unitId: h.unitId, subUnitId: 's1' });
                    const out = ed.flush();
                    const copy = (out.find((o) => o.t === 'sheet.insert') as { sheet: string } | undefined)?.sheet;
                    for (let t = 0; t < 4000 && lazy.hasPendingTasks(); t++) await new Promise<void>((r) => setTimeout(r, 0));
                    if (copy) await h.commands.executeCommand(RemoveSheetCommand.id, { unitId: h.unitId, subUnitId: copy });
                    ed.flush();
                    await engineSettled([h], 2000);
                }
                // Univer's own command stack (private state of its command service, read only)
                const stack = (h.commands as unknown as { _commandExecutionStack: unknown[] })._commandExecutionStack;
                holds(stack.length === 0, 'REQ-AD195', () => `after ${copies} copies of ${rows * 20} cells: ${stack.length} items left on Univer's command stack`);
                const full = seen.filter((m) => Object.keys(m).length > 0).length;
                holds(full === 0, 'REQ-AD195', () => `after ${copies} copies: ${full} of ${seen.length} chunks keep their matrix`);
            }),
        ));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// UR: unread edits, and the cost of reading (REQ-AD211, REQ-AD215, REQ-AD216)

describe('adflow complexity UR: an edit no formula reads forces nothing; reading costs what is linear [REQ-AD211, REQ-AD215, REQ-AD216]', () => {
    it('UR1: workbooks with formulas over whole columns and ranges, edits of cells no formula reads: no forced calculation', async () => {
        await checkAsync(SEED + 110, 8, fc.asyncProperty(fc.array(R(['=SUM(A:A)', '=UNIQUE(A:A)', '=SUM(A1:B6)', '=B2*2', '=SUM(3:3)', '=SEQUENCE(2,2)']), { minLength: 1, maxLength: 4 }), fc.array(fc.tuple(fc.integer({ min: 10, max: 30 }), fc.integer({ min: 4, max: 9 }), fc.integer({ min: 1, max: 99 })), { minLength: 1, maxLength: 4 }), async (fs, edits) =>
            withWorld(async (w) => {
                const cells: Record<number, Record<number, unknown>> = {};
                for (let r = 0; r < 6; r++) cells[r] = { 0: { v: r + 1, t: 2 }, 1: { v: r * 2, t: 2 } };
                fs.forEach((f, i) => ((cells[40 + i * 3] ??= {})[12] = { f }));
                const { h, ed } = client(w, bookOf([{ id: 's1', name: 'Tab1', rows: 60, cols: 16, cells }]), { formula: true });
                holds(await engineSettled([h], 4000), 'REQ-AD116', () => 'the client did not come to rest after loading');
                ed.flush();
                let forced = 0;
                const d = h.commands.beforeCommandExecuted((i) => {
                    if (i.id === 'formula.mutation.set-formula-calculation-start' && (i.params as { forceCalculation?: boolean }).forceCalculation) forced++;
                });
                w.later(() => d.dispose());
                for (const [r, c, v] of edits) {
                    // rows 10..30, columns E..J: no formula reads there, no array spills there
                    await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: r, endRow: r, startColumn: c, endColumn: c }, value: { v, t: 2 } });
                    ed.flush();
                    holds(await engineSettled([h], 4000), 'REQ-AD116', () => 'the client did not come to rest after an edit');
                }
                holds(forced === 0, 'REQ-AD211', () => `edits ${show(edits)} that no formula of ${show(fs)} reads forced ${forced} full calculations`);
            }),
        ));
    }, 120_000);

    it('UR2: the check of a write is linear in the write and the areas near it: fifty times the formulas far from it cost about the same (thread CPU)', async () => {
        await checkAsync(SEED + 111, 2, fc.asyncProperty(R([5000]), R([0, 1]), async (writeCells, shape) =>
            withWorld((w) => {
                const time = (formulas: number) => {
                    const cells: Record<number, Record<number, unknown>> = {};
                    for (let i = 0; i < formulas; i++) (cells[i] ??= {})[0] = { f: shape ? `=SUM(B${i + 1}:C${i + 1})` : `=B${i + 1}+1` };
                    const h = w.univer(bookOf([{ id: 's1', name: 'Tab1', rows: formulas + 6000, cols: 40, cells }]));
                    const u = new Unread();
                    const cellValue: Record<number, Record<number, unknown>> = {};
                    for (let i = 0; i < writeCells; i++) (cellValue[formulas + 10 + (i % 4000)] ??= {})[20 + Math.floor(i / 4000)] = { v: i, t: 2 };
                    // the reads indexed once, as capture keeps them between writes
                    u.unread(h, 's1', { [formulas + 5]: { 30: { v: 1 } } }, undefined);
                    let answer = false;
                    const ms = leastCpu(() => (answer = u.unread(h, 's1', cellValue, undefined)), 2);
                    holds(answer, 'REQ-AD211', () => `a write of ${writeCells} cells far from ${formulas} formulas counts as read`);
                    return ms;
                };
                const a = time(1000);
                const b = time(50_000);
                holds(b <= 8 * a + 60, 'REQ-AD216', () => `the check of a ${writeCells}-cell write took ${a.toFixed(1)} ms of thread CPU beside 1 000 formulas, ${b.toFixed(1)} ms beside 50 000`);
            }),
        ));
    }, 120_000);

    it('UR3: reading a formula is linear in its text: eight times the text costs at most about twenty times the time (thread CPU)', () => {
        const SHAPES: ReadonlyArray<(n: number) => string> = [
            (n) => `=${'A'.repeat(n)}(1)`,
            (n) => `=SUM(${'B'.repeat(n)})`,
            (n) => `=${'_x.'.repeat(Math.floor(n / 3))}(2)+A1`,
            (n) => `=${'Ab1'.repeat(Math.floor(n / 3))}`,
            (n) => `="${'q'.repeat(n)}"&A1`,
        ];
        check(SEED + 112, 5, fc.property(fc.integer({ min: 0, max: SHAPES.length - 1 }), (k) => {
            const time = (n: number) => leastCpu(() => {
                for (let i = 0; i < 20; i++) formulaReads(SHAPES[k]!(n), 's1', new Map([['tab1', 's1']]));
            }, 3);
            const a = time(1000);
            const b = time(8000);
            holds(b <= 20 * a + 30, 'REQ-AD215', () => `shape ${k}: 1 000 characters ${a.toFixed(1)} ms of thread CPU, 8 000 ${b.toFixed(1)} ms`);
        }));
    }, 120_000);
});
