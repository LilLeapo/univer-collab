/**
 * Batch "adapters-capture", family emit-validation (R2A-14, R5A-NaN, R6A-A7, R6A-B3, R6A-B4, R7A-A4, R7A-A5, R7A-A6,
 * R7A-A7, R7A-B6, R12A-QB3, R13A-QA2): a local edit the model would refuse is refused before Univer executes it and
 * reported once; everything else runs; what capture sends is always valid.
 *
 * - EV1 (04 REQ-AD79, REQ-AD82, REQ-AD86, REQ-AD100, REQ-AD101, REQ-AD149, REQ-AD62): generated local edits at each rule:
 *   row/column insertions and removals by mutation with generated range ends (indexes, 2.5, NaN, a text, -1, ends out of
 *   order; never Infinity, on which Univer itself loops), counts set to whole numbers, 0, -1, 2.5, NaN, ±Infinity, a
 *   text, past the maximum; sheets inserted under ids the model does or does not take (129 characters, a backslash,
 *   empty, a reserved id) with generated counts; the last sheet removed; workbook names that are no text or too long;
 *   sheet renames by mutation (a name that is no text) and by command (a taken name by the model's fold, an empty or
 *   too long name); cell matrices of set-range-values and of both sides of move-range with rows Univer's dirty-range
 *   controller cannot read (a null row, a key that is no number, "01"); the removal of every row or column of a sheet
 *   with a merge by command. The reference: the model's own rules (`isSheetId`, `validateOp` of the operation the edit
 *   stands for, the counts, the last sheet, the fold) and REQ-AD149's reading of a matrix (each row by the number of its
 *   key). Each edit is refused (Univer returns false, one report, Univer unchanged, merges included) exactly when the
 *   reference says so; else it runs and nothing is reported. The flush then returns operations that replay validly on
 *   the replica's state and lead to the author's; the replica applying them shows what the author shows.
 */
import type { Op } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, emptyBook, extractSheet, foldName, isSheetId, normalizeBook, validateOp } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { RemoveColByRangeCommand, RemoveRowByRangeCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { viewDiff, viewOf, type Headless } from '../../../testkit/src/headless';
import { readBook, type Refusal } from '../../src/index';
import { attempt, opsText, replay, replicated, sheet, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271591);
const MAX_ROWS = 1_048_576;
const MAX_COLS = 16_384;

const endArb = fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 7 }) }, { weight: 1, arbitrary: fc.constantFrom<unknown>(2.5, Number.NaN, '3', -1) });
const countArb = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 14 }) }, { weight: 2, arbitrary: fc.constantFrom<unknown>(0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5', MAX_ROWS + 1) });
const sheetCountArb = fc.oneof({ weight: 2, arbitrary: fc.integer({ min: 1, max: 30 }) }, { weight: 2, arbitrary: fc.constantFrom<unknown>(0, -1, 2.5, Number.NaN, '5', MAX_ROWS + 1) });
const keyArb = fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 0, max: 6 }).map(String) }, { weight: 1, arbitrary: fc.constantFrom('01', 'x', '02') });
const rowArb = fc.oneof({ weight: 5, arbitrary: fc.dictionary(fc.integer({ min: 0, max: 4 }).map(String), fc.constantFrom<unknown>({ v: 1, t: 2 }, { v: 'a', t: 1 }, null), { minKeys: 1, maxKeys: 2 }) }, { weight: 1, arbitrary: fc.constant(null) });
const matrixArb = fc.array(fc.tuple(keyArb, rowArb), { minLength: 1, maxLength: 3 }).map((rows) => {
    const m: Record<string, unknown> = {};
    for (const [k, r] of rows) m[k] = r;
    return m;
});
const sheetIdArb = fc.constantFrom('fresh1', 'fresh2', 'x'.repeat(128), 'y'.repeat(129), 'a\\b', '', '__proto__');
const editArb = fc.oneof(
    { weight: 3, arbitrary: fc.record({ t: fc.constant('axis' as const), mut: fc.constantFrom('sheet.mutation.insert-row', 'sheet.mutation.remove-rows', 'sheet.mutation.insert-col', 'sheet.mutation.remove-col'), a: endArb, b: endArb, all: fc.boolean(), sheet: fc.nat() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('count' as const), rows: fc.boolean(), n: countArb, sheet: fc.nat() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('insert-sheet' as const), id: sheetIdArb, rows: fc.option(sheetCountArb, { nil: undefined }), cols: fc.option(sheetCountArb, { nil: undefined }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('remove-sheet' as const), sheet: fc.nat() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('book-name' as const), name: fc.constantFrom<unknown>('Named', 'x'.repeat(1024), 'x'.repeat(1025), 5, null, '', { a: 1 }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('name-mutation' as const), name: fc.constantFrom<unknown>('Alone', 7, null, { n: 1 }), sheet: fc.nat() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('name-command' as const), name: fc.constantFrom('S1', 's1', 'S2', 'Fresh', '', 'z'.repeat(256), 'z'.repeat(255)), sheet: fc.nat() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('cells' as const), m: matrixArb, sheet: fc.nat() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('move' as const), from: fc.oneof(fc.constant({ 6: { 3: null } } as Record<string, unknown>), matrixArb), to: matrixArb }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('remove-all-command' as const), rows: fc.boolean(), all: fc.boolean(), sheet: fc.nat() }) },
);
const ev1Arb = fc.record({ sheets: fc.integer({ min: 1, max: 3 }), edits: fc.array(editArb, { minLength: 1, maxLength: 6 }) });

/** REQ-AD149 (ASM-AD101): Univer's dirty-range controller reads each row by the number of its key; a row so read that is null or undefined breaks it. */
function brokenMatrix(m: unknown): boolean {
    if (typeof m !== 'object' || m === null) return false;
    const rows = m as Record<string, unknown>;
    return Object.keys(rows).some((k) => rows[Number(k)] === null || rows[Number(k)] === undefined);
}

const isIndex = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0;
const isCount = (n: unknown, max: number) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max;

const turns = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

describe('adcap emit-validation: an edit the model refuses is refused before Univer runs it, reported once; capture sends only valid operations [04 REQ-AD79, REQ-AD82, REQ-AD86, REQ-AD100, REQ-AD101, REQ-AD149, REQ-AD62]', () => {
    it('EV1: local edits at every rule of the model x the reference of what the model refuses', async () => {
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(ev1Arb, async (g) => {
                await withWorld(async (w) => {
                    const b0 = emptyBook();
                    b0.props.name = 'Book';
                    for (let i = 1; i <= g.sheets; i++) {
                        b0.sheets.set(`s${i}`, extractSheet({ name: `S${i}`, rowCount: 8, columnCount: 5, mergeData: [{ startRow: 1, endRow: 2, startColumn: 1, endColumn: 2 }], cellData: { 0: { 0: { v: i, t: 2 } } } } as never));
                        b0.order.push(`s${i}`);
                    }
                    const doc = normalizeBook(b0);
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const refused: Refusal[] = [];
                    const ea = w.editor(a, { onRefused: (r) => void refused.push(r) });
                    const eb = w.editor(b);
                    const ids = () => workbook(a).getSheets().map((s) => s.getSheetId());
                    const mergesOf = (h: Headless) => workbook(h).getSheets().map((s) => s.getMergeData().length).join(',');
                    for (const [i, e] of g.edits.entries()) {
                        const list = ids();
                        const sid = 'sheet' in e ? list[(e as { sheet: number }).sheet % list.length]! : list[0]!;
                        const ws = sheet(a, sid)!;
                        const rowsN = ws.getRowCount();
                        const colsN = ws.getColumnCount();
                        let expect: string | undefined; // the reference's reason, or undefined: runs
                        let act: () => unknown;
                        const p = { unitId: 'wb', subUnitId: sid };
                        if (e.t === 'axis') {
                            const rows = e.mut.endsWith('row') || e.mut.endsWith('rows');
                            const insert = e.mut.includes('insert');
                            const count = rows ? rowsN : colsN;
                            // whole sheet removals from 0 when `all`
                            const a0 = e.all && !insert && isIndex(e.a) ? 0 : e.a;
                            const a1 = e.all && !insert && isIndex(e.b) ? count - 1 : e.b;
                            const range = rows ? { startRow: a0, endRow: a1, startColumn: 0, endColumn: colsN - 1 } : { startRow: 0, endRow: rowsN - 1, startColumn: a0, endColumn: a1 };
                            if (!isIndex(a0) || !isIndex(a1) || a1 < a0) expect = 'range ends must be indexes in order';
                            else if (insert && (a0 > count || a1 - a0 + 1 > 3)) continue;
                            else if (!insert && a1 >= count) continue;
                            else if (!insert && count - (a1 - a0 + 1) < 1) expect = 'keep at least one';
                            act = () => a.commands.syncExecuteCommand(e.mut, { ...p, range });
                        } else if (e.t === 'count') {
                            const max = e.rows ? MAX_ROWS : MAX_COLS;
                            if (!isCount(e.n, max)) expect = 'count';
                            act = () => a.commands.syncExecuteCommand(e.rows ? 'sheet.mutation.set-worksheet-row-count' : 'sheet.mutation.set-worksheet-column-count', e.rows ? { ...p, rowCount: e.n } : { ...p, columnCount: e.n });
                        } else if (e.t === 'insert-sheet') {
                            if (list.includes(e.id)) continue;
                            if (!isSheetId(e.id)) expect = 'sheet id';
                            else if ((e.rows !== undefined && !isCount(e.rows, MAX_ROWS)) || (e.cols !== undefined && !isCount(e.cols, MAX_COLS))) expect = 'counts';
                            const raw: Record<string, unknown> = { id: e.id, name: `Ins ${i}` };
                            if (e.rows !== undefined) raw.rowCount = e.rows;
                            if (e.cols !== undefined) raw.columnCount = e.cols;
                            // Univer's default snapshot gives the counts not given; the given ones stay as they are
                            const snap = { ...mergeWorksheetSnapshotWithDefault({ id: e.id, name: `Ins ${i}` } as never), ...raw };
                            if (expect === undefined && ((snap.rowCount as number) > 2000 || (snap.columnCount as number) > 200)) continue;
                            act = () => a.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: list.length, sheet: snap });
                        } else if (e.t === 'remove-sheet') {
                            if (list.length <= 1) expect = 'last sheet';
                            act = () => a.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { ...p, subUnitName: ws.getName() });
                        } else if (e.t === 'book-name') {
                            if (typeof e.name !== 'string' || validateOp({ t: 'book.set', props: { name: e.name } }) !== null) expect = 'workbook name';
                            act = () => a.commands.syncExecuteCommand('sheet.mutation.set-workbook-name', { unitId: 'wb', name: e.name });
                        } else if (e.t === 'name-mutation') {
                            if (typeof e.name !== 'string') expect = 'sheet name text';
                            act = () => a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { ...p, name: e.name });
                        } else if (e.t === 'name-command') {
                            const taken = workbook(a).getSheets().some((o) => o.getSheetId() !== sid && foldName(o.getName()) === foldName(e.name));
                            if (taken || validateOp({ t: 'sheet.set', sheet: 's', props: { name: e.name } }) !== null) expect = 'sheet name';
                            act = () => a.commands.executeCommand(SetWorksheetNameCommand.id, { ...p, name: e.name });
                        } else if (e.t === 'cells') {
                            if (brokenMatrix(e.m)) expect = 'cell values';
                            act = () => a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { ...p, cellValue: e.m });
                        } else if (e.t === 'move') {
                            if (brokenMatrix(e.from) || brokenMatrix(e.to)) expect = 'cell values';
                            act = () => a.commands.syncExecuteCommand('sheet.mutation.move-range', { unitId: 'wb', from: { subUnitId: list[0], value: e.from }, to: { subUnitId: list[0], value: e.to } });
                        } else {
                            const count = e.rows ? rowsN : colsN;
                            const n = e.all ? count : Math.max(1, count - 2);
                            if (n >= count) expect = 'keep at least one';
                            const range = e.rows ? { startRow: 0, endRow: n - 1, startColumn: 0, endColumn: colsN - 1 } : { startRow: 0, endRow: rowsN - 1, startColumn: 0, endColumn: n - 1 };
                            act = () => a.commands.executeCommand(e.rows ? RemoveRowByRangeCommand.id : RemoveColByRangeCommand.id, { ...p, range });
                        }
                        const before = replicated(normalizeBook(readBook(a)));
                        const mergesBefore = mergesOf(a);
                        const reports = refused.length;
                        const r = attempt(act);
                        const result = r.value instanceof Promise ? await r.value.catch((x: unknown) => `rejected ${String(x)}`) : (r.value ?? `threw ${r.thrown}`);
                        await turns();
                        const told = refused.slice(reports);
                        const what = `edit ${i} ${show(e, 300)}`;
                        if (expect !== undefined) {
                            holds(result === false, 'REQ-AD86, REQ-AD100', () => `${what} should be refused (${expect}); Univer returned ${show(result)}`);
                            holds(told.length === 1, 'REQ-AD82', () => `${what} refused: ${told.length} report(s) ${show(told)}`);
                            holds(replicated(normalizeBook(readBook(a))) === before && mergesOf(a) === mergesBefore, 'REQ-AD86, REQ-AD101', () => `${what} was refused and Univer changed (merges ${mergesBefore} -> ${mergesOf(a)})`);
                        } else {
                            holds(told.length === 0, 'REQ-AD86, REQ-AD100, REQ-AD149', () => `${what} was refused though the model takes it: ${show(told)}`);
                            holds(result === true, 'REQ-AD86', () => `${what} did not run: ${show(result)}`);
                        }
                    }
                    const before = cloneBook(eb.model);
                    const fl = attempt(() => ea.flush());
                    holds(fl.thrown === undefined, 'REQ-AD62', () => `the flush threw ${fl.thrown}`);
                    const ops: Op[] = fl.value!;
                    const rp = replay(before, ops);
                    holds(rp.refused === undefined, 'REQ-AD62', () => `capture sent what the model refuses: ${rp.refused}`);
                    holds(replicated(rp.book!) === replicated(normalizeBook(readBook(a))), 'REQ-AD62', () => `the operations do not lead to the author's state: ${opsText(ops)}`);
                    const applied = attempt(() => eb.apply(ops));
                    holds(applied.thrown === undefined, 'REQ-AD62', () => `the replica failed: ${applied.thrown}`);
                    const d = viewDiff(viewOf(a), viewOf(b));
                    holds(d.length === 0, 'REQ-AD62', () => `author and replica show different things: ${show(d)}`);
                });
            }),
        );
    });
});
