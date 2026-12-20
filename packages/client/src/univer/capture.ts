/**
 * Capture adapter (spec 04 §2): turn what the local user did in Univer into canonical operations.
 *
 * Capture is by EFFECT, not by replaying mutation parameters. The adapter keeps the model state that the
 * editor is supposed to show (`shadow`). Univer mutations only tell it WHERE to look:
 *   - every known mutation marks cells / rows / columns / merges / properties as touched, BEFORE Univer executes
 *     it (`beforeCommandExecuted`): once a mutation runs, no other listener can make the capture miss it (R2A-3);
 *   - structural mutations become their operation once Univer reports them executed, if their effect is what
 *     their parameters say; the sheet list is settled at once after a sheet is inserted, removed or moved;
 *   - `flush()` compares the touched places in Univer with the shadow and emits exactly the difference.
 * So after a flush, `shadow` equals the replicated state of the Univer workbook, whatever the commands did
 * internally (type inference, style merging, formula bookkeeping, merge shifting, undo, ...).
 * Every operation is checked before it is emitted (REQ-AD62); what cannot be captured fails loudly.
 */
import type { ICommandInfo, IDisposable, IExecutionOptions, IRange, Workbook, Worksheet } from '@univerjs/core';
import type { Book, CellPatch, CellsPatch, IndexedPatch, Json, JsonObject, Op, Props, PropsPatch, Rect, Sheet, StructOp } from '@univer-collab/ot';
import { CommandType, CustomCommandExecutionError, normalizeWorkbookCalculationSettings, ObjectMatrix, UndoCommand } from '@univerjs/core';
import {
    applyOp, chainKeyExclusive, cleanJson, compareRect, DEFAULT_SHEET_NAME, diffCell, diffProps, extractSheet, foldName, hashStr, isFormulaContent, isHiddenValue, isObject, isRowAxis, isSheetId, keyedObject, limitCheck, mapIndex,
    IndexMap, IndexSet, MAX_COLS, MAX_JSON_DEPTH, MAX_MERGE_WEIGHT, MAX_RECTS_PER_OP, MAX_ROWS, MAX_SHEETS, mergeLimit, MERGE_ROW_WEIGHT, mergeWeight, precheck, rectArea, rectFromRange, rectKey, ROW_PROP_KEYS, SHEET_PROP_KEYS, sheetNameOf, sheetOfChainKey, sheetToRaw, validateOp,
} from '@univer-collab/ot';
import { otherWorkbook, sharedUniver } from './alone';
import { dropBeyond, isEngineBlank, listUnlisted, markCleared, reconcileMerges } from './apply';
import { appendAll } from './arrays';
import { type ArrayState, blockedRanges, CALCULATION_NOTIFICATION, CALCULATION_RESULT, CALCULATION_START, calculateAll, dirty, type DirtyRange, dropArrays, formulaString, type GroupFormula, groupFormulas, groupsChanged, groupsOf, hasNested, membersOf, type Orphaned, orphanResults, orphansBack, ownBack, ownResults, resultsDropped, rowsShown, sameFormula, SET_ARRAYS, SET_CALCULATION_SETTINGS, textMembersOf, type Taken, TRIGGER_CALCULATION, valueKeysChanged, type ValueKeys, valueKeysOf, valueWins } from './engine';
import { hostCall } from './callbacks';
import { type Call, type Execution, type Executor, watchExecution } from './executing';
import { AdapterError, bind, exec, mergesOf, modelMerges, readPart, readProps, readSheet, run, triggerEnded, type UniverHandle, workbookListed, workbookOf, worksheetOf } from './handle';
import { plainJson } from './plain';
import { Unread } from './reads';
import { hideKept, Judged, watchReads } from './kept';
import { IndexRanges } from './ranges';
import { bringsRuns, sheetsOf, Stable, type StableOptions } from './stable';

type Params = Record<string, unknown>;

/**
 * The engine's blank (`v: ""` without a type, ASM-AD21) on a member of a shared formula (`si`, no `f`), which
 * `isEngineBlank` does not take for one (a member is formula content). Only for a member without a primary (the caller
 * says so, `lazyPrimaries`): the engine computes no such cell, and copies it in a blocked array's way as a plain cell,
 * setting the blank on it (e-formula 10748-10750, ASM-AD55; R8A-B2).
 */
function isOrphanBlank(live: unknown, model: { c?: { v?: unknown } } | undefined): live is Record<string, unknown> & { si: string } {
    if (!live || typeof live !== 'object') return false;
    const cell = live as Record<string, unknown>;
    return cell.v === '' && (cell.t === undefined || cell.t === null) && typeof cell.si === 'string' && cell.si !== '' && !(typeof cell.f === 'string' && cell.f !== '') && model?.c?.v !== '';
}

/**
 * The shared-formula groups (`si`) with a primary (`f` and `si`) in a sheet's cells, read once when first asked for (linear in
 * the sheet). `formulas`: only a cell whose `f` is a formula (`formulaString`, ASM-AD153) is a primary, as the engine takes
 * one; `keepResultsOnFormulas` asks so (R24A-A2, REQ-AD227), the other callers count any `f` (the D1217 ruling on QB1).
 */
function lazyPrimaries(cells: { forValue: (fn: (r: number, c: number, v: unknown) => boolean | void) => unknown }, formulas = false): () => ReadonlySet<string> {
    let primaries: Set<string> | undefined;
    return () => {
        if (primaries) return primaries;
        const found = new Set<string>();
        cells.forValue((_r, _c, v) => {
            const cell = v as { f?: unknown; si?: unknown } | null | undefined;
            if (typeof cell?.si === 'string' && cell.si !== '' && typeof cell.f === 'string' && cell.f !== '' && (!formulas || formulaString(cell.f))) found.add(cell.si);
        });
        primaries = found;
        return primaries;
    };
}

const M = {
    setRangeValues: 'sheet.mutation.set-range-values',
    moveRange: 'sheet.mutation.move-range',
    setRowData: 'sheet.mutation.set-row-data',
    setColData: 'sheet.mutation.set-col-data',
    rowAutoHeight: 'sheet.mutation.set-worksheet-row-auto-height',
    addMerge: 'sheet.mutation.add-worksheet-merge',
    removeMerge: 'sheet.mutation.remove-worksheet-merge',
    insertRow: 'sheet.mutation.insert-row',
    removeRows: 'sheet.mutation.remove-rows',
    insertCol: 'sheet.mutation.insert-col',
    removeCol: 'sheet.mutation.remove-col',
    moveRows: 'sheet.mutation.move-rows',
    moveCols: 'sheet.mutation.move-columns',
    insertSheet: 'sheet.mutation.insert-sheet',
    removeSheet: 'sheet.mutation.remove-sheet',
    setOrder: 'sheet.mutation.set-worksheet-order',
    setName: 'sheet.mutation.set-worksheet-name',
    setHidden: 'sheet.mutation.set-worksheet-hidden',
    setWorkbookName: 'sheet.mutation.set-workbook-name',
    rowCount: 'sheet.mutation.set-worksheet-row-count',
    colCount: 'sheet.mutation.set-worksheet-column-count',
} as const;

/** Sheet properties a mutation can change. */
const SHEET_PROP_MUTATIONS: Record<string, string> = {
    'sheet.mutation.set-worksheet-name': 'name',
    'sheet.mutation.set-worksheet-hidden': 'hidden',
    'sheet.mutation.set-tab-color': 'tabColor',
    'sheet.mutation.set-frozen': 'freeze',
    'sheet.mutation.toggle-gridlines': 'showGridlines',
    'sheet.mutation.set-gridlines-color': 'gridlinesColor',
    'sheet.mutation.set-worksheet-default-style': 'defaultStyle',
};

const ROW_AXIS = new Set(['sheet.mutation.set-row-hidden', 'sheet.mutation.set-row-visible', 'sheet.mutation.set-worksheet-row-height', 'sheet.mutation.set-worksheet-row-is-auto-height']);
const COL_AXIS = new Set(['sheet.mutation.set-col-hidden', 'sheet.mutation.set-col-visible', 'sheet.mutation.set-worksheet-col-width']);
const STRUCTURE = new Set<string>([M.insertRow, M.removeRows, M.insertCol, M.removeCol, M.moveRows, M.moveCols]);
const SHEET_LIST = new Set<string>([M.insertSheet, M.removeSheet, M.setOrder]);
/**
 * The mutations that change a sheet's row or column count, or the sheets' order, and that `engineAfter` follows with no
 * full calculation of its own (a count set, a sheet moved; rows and columns inserted or removed are structure, which a
 * full calculation follows, REQ-AD102): the verdicts of the area rule that read them are judged again (REQ-AD183,
 * `Judged`); while remote operations are applied, once after all of them (`judgeLater`, REQ-AD193); after local ones, once
 * at the flush (`outgoing`, REQ-AD235).
 */
const EXTENTS = new Set<string>([M.rowCount, M.colCount, M.setOrder]);

/** Mutations that rewrite cells in ways their parameters do not spell out; the whole sheet is compared. */
/** What a formula engine's result write may carry into a formula cell: the value and its type, nothing replicated (REQ-AD70). */
const RESULT_KEYS: ReadonlySet<string> = new Set(['v', 't']);
const WHOLE_SHEET = new Set<string>(['sheet.mutation.reorder-range', 'sheet.mutation.set.numfmt', 'sheet.mutation.remove.numfmt', M.rowCount, M.colCount]);

/**
 * Commands whose cell writes Univer's formula plugin does not pass on to the formula engine (`ActiveDirtyController`
 * of `@univerjs/sheets-formula` 1.6.3: `shouldTrigger` of `set-range-values`, ASM-AD28): a style command can change a
 * value's type (a number format), and then nothing would compute the formulas that depend on it at the author, while
 * every replica, whose write is no such command's, computes them (R5A-A6). The engine is told of such a write by its
 * own mutation for that (`TRIGGER_CALCULATION`), which is local and no document state (REQ-AD78).
 */
const ENGINE_SKIPS: ReadonlySet<string> = new Set(['sheet.command.set-style', 'sheet.command.set-border', 'sheet.command.clear-selection-format']);
/** What the formula engine reads of a cell: its value and type (a number format changes them, not the write). */
const engineRead = (cell: unknown): string => {
    const c = (cell ?? {}) as { v?: unknown; t?: unknown };
    return JSON.stringify([c.v ?? null, c.t ?? null]);
};


/**
 * Mutations that never carry document state (04 §2.7, REQ-AD63): markers, and the formula engine's control and
 * bookkeeping. Defined names are the formula plugin's only document state.
 */
const NON_DOCUMENT = new Set(['sheet.mutation.copy-worksheet-end', 'sheet.mutation.mark-dirty-filter-change', 'sheet.mutation.empty', 'sheet.mutation.data-validation-formula-mark-dirty']);
const DOCUMENT_FORMULA = new Set(['formula.mutation.set-defined-name', 'formula.mutation.remove-defined-name', 'formula.mutation.set-host-external-reference']);

function isDocumentMutation(id: string): boolean {
    if (id.startsWith('formula.mutation.')) return DOCUMENT_FORMULA.has(id);
    return !NON_DOCUMENT.has(id);
}

interface Touched {
    cells: Map<number, Set<number>>;
    /** rows compared whole: rows inserted. As ranges, so that n rows cost what the sheet holds in them (REQ-AD115) */
    wholeRows: IndexRanges;
    /** columns compared whole: columns inserted (REQ-AD95) */
    wholeCols: IndexRanges;
    all: boolean;
    /** rows and columns whose properties are compared (REQ-AD115: as ranges, for the same reason) */
    rows: IndexRanges;
    cols: IndexRanges;
    merges: boolean;
    props: Set<string>;
}

function emptyTouched(): Touched {
    return { cells: new IndexMap(), wholeRows: new IndexRanges(), wholeCols: new IndexRanges(), all: false, rows: new IndexRanges(), cols: new IndexRanges(), merges: false, props: new Set() };
}

function remapSet(set: Set<number>, op: StructOp): Set<number> {
    const out = new IndexSet();
    for (const i of set) {
        const ni = mapIndex(op, i);
        if (ni !== null) out.add(ni);
    }
    return out;
}

/**
 * The end's dry settle (REQ-AD152): what the sheet repairs would leave in Univer, for the settle to read in place of
 * writing them: sheets appended to the order, and names and visibility by sheet.
 */
interface SheetRepairs {
    order: string[];
    props: Map<string, { name?: string; hidden?: number }>;
}

/** A mutation between the moment Univer is about to execute it and its report as executed. */
interface Inflight {
    info: Readonly<ICommandInfo>;
    /** a document mutation with no rule, to be replicated as `exclusive` once it has executed */
    exclusive: boolean;
    sheet: string | undefined;
    /** row and column counts of the sheet before the mutation (structural mutations) */
    rows: number;
    cols: number;
    /** registration number; the records are kept in this order */
    seq: number;
    /** how many captured operations, not yet handed out, came before the mutation: its own operation goes there (REQ-AD19) */
    mark: number;
    /** a later task has begun since it was registered, so its report will not come any more (ASM-AD1, REQ-AD67) */
    late: boolean;
    /** the instance of its sheet in the shadow when it was registered (`Capture.gens`), undefined if none (REQ-AD72, REQ-AD87) */
    gen?: number | undefined;
}

/**
 * The room of the parameters of an `exclusive` (02 REQ-M42): they lie three levels down in the operation (op, muts, the
 * mutation, params), so `validateOp` admits no more than MAX_JSON_DEPTH - 3 levels below them. What lies deeper is
 * kept empty, as extraction keeps a value at its place, and is only in the mutation the author executed (LIM-AD17).
 */
const PARAMS_ROOM = MAX_JSON_DEPTH - 3;

const isIndex = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0;

/** A list of keys in a form that does not depend on its order. */
const canonKeys = (keys: readonly string[]): string => [...keys].sort().join(' ');

/**
 * Two sheet names are one name when their folds are equal, as the model compares them (02 INV-M4, REQ-M49, `precheck`):
 * the model's own table (`foldName`), not the engine's `toLowerCase`, whose result follows the engine's Unicode version
 * (the OT fix's R7T-B4). Every "same name" of capture goes through the fold.
 */
function sameName(a: unknown, b: unknown): boolean {
    return a === b || (typeof a === 'string' && typeof b === 'string' && foldName(a) === foldName(b));
}

/** The operation a structural mutation stands for; 'noop' for a move onto itself; undefined when its numbers are not indexes. */
function structureOp(id: string, p: Params, sheet: string): StructOp | 'noop' | undefined {
    if (id === M.moveRows || id === M.moveCols) {
        const src = p.sourceRange as IRange | undefined;
        const dst = p.targetRange as IRange | undefined;
        if (!src || !dst) return undefined;
        const rows = id === M.moveRows;
        const from = rows ? src.startRow : src.startColumn;
        const end = rows ? src.endRow : src.endColumn;
        const to = rows ? dst.startRow : dst.startColumn;
        if (!isIndex(from) || !isIndex(end) || !isIndex(to) || end < from) return undefined;
        const n = end - from + 1;
        if (to >= from && to <= from + n) return 'noop';
        return { t: rows ? 'rows.move' : 'cols.move', sheet, from, n, to };
    }
    const r = p.range as IRange | undefined;
    if (!r) return undefined;
    const rows = id === M.insertRow || id === M.removeRows;
    const at = rows ? r.startRow : r.startColumn;
    const end = rows ? r.endRow : r.endColumn;
    if (!isIndex(at) || !isIndex(end) || end < at) return undefined;
    const t = id === M.insertRow ? 'rows.insert' : id === M.removeRows ? 'rows.remove' : id === M.insertCol ? 'cols.insert' : 'cols.remove';
    return { t, sheet, at, n: end - at + 1 };
}

/** Whether a mutation touched a place at or beyond the row and column counts of the sheet. */
function touchedBeyond(t: Touched, rowCount: number, colCount: number): boolean {
    const out = (i: number, count: number) => !(Number.isInteger(i) && i >= 0 && i < count);
    for (const [r, set] of t.cells) {
        if (out(r, rowCount)) return true;
        for (const c of set) if (out(c, colCount)) return true;
    }
    for (const x of [t.wholeRows, t.rows]) if (x.stray || x.end > rowCount) return true;
    for (const x of [t.wholeCols, t.cols]) if (x.stray || x.end > colCount) return true;
    return false;
}

/** Did Univer do what the structural operation says, judged by the sizes before and after (04 §7 #15)? */
function effectSeen(op: StructOp, before: Inflight, rows: number, cols: number): boolean {
    switch (op.t) {
        case 'rows.insert':
            return op.at <= before.rows && rows === before.rows + op.n && cols === before.cols;
        case 'rows.remove':
            return op.at + op.n <= before.rows && rows === before.rows - op.n && cols === before.cols;
        case 'cols.insert':
            return op.at <= before.cols && cols === before.cols + op.n && rows === before.rows;
        case 'cols.remove':
            return op.at + op.n <= before.cols && cols === before.cols - op.n && rows === before.rows;
        default: {
            const count = isRowAxis(op) ? rows : cols;
            return rows === before.rows && cols === before.cols && op.from + op.n <= count && op.to <= count;
        }
    }
}

export interface CaptureOptions extends StableOptions {
    /** called for every mutation the adapter has no rule for (it is replicated as an exclusive operation) */
    onUnknown?: (id: string) => void;
    /**
     * What a host's callback the editor called threw (`onDirty`'s subscribers, `onRefused` and its subscribers,
     * `onUnknown`, `onStuck`), a microtask later (REQ-AD14, R15A-B5); without it, that is thrown from the microtask, for
     * the runtime to report as an uncaught error. Nothing a callback throws reaches capture or another callback.
     */
    onCallbackError?: (error: unknown) => void;
    /**
     * Run `fn` once every mutation registered so far has been reported, unless its report was cut off (ASM-AD1,
     * REQ-AD67); never synchronously. Default: after `REPORT_STEPS` microtask steps, still inside the task that
     * executed the mutation, so before any message from the server can be applied. `setTimeout(fn, 0)` (any later
     * task) also qualifies. Tests pass a queue of their own, as `Session` takes a clock and a scheduler.
     */
    later?: (fn: () => void) => void;
    /**
     * Called, a microtask after the fact, for every mutation capture refused before Univer executed it, because the
     * model's limits do not admit its effect (REQ-AD79, LIM-AD19): the edit did not happen, in Univer or anywhere.
     */
    onRefused?: (refusal: Refusal) => void;
    /**
     * Called, a microtask after the fact, when the formula engine of the editor's Univer counts as stuck (REQ-AD145): it
     * gave no sign for the bound while the editor waited for it. That Univer computes no formula of the workbook again;
     * the host makes a new Univer and editor for the document (the editor goes on synchronising meanwhile).
     */
    onStuck?: (error: AdapterError) => void;
}

/** The reason of a refusal of REQ-AD167: a host's edit made while the adapters write into Univer. */
export const WHILE_WRITING = 'executed while the editor writes into Univer (remote operations, a load, a repair): do it after';

/** A mutation capture refused before Univer executed it (REQ-AD79). */
export interface Refusal {
    /** the mutation's id, e.g. `sheet.mutation.insert-row` */
    mutation: string;
    sheet?: string;
    /** the operation it stands for, when it stands for one */
    op?: Op;
    /** the model's reason (`limitCheck`), e.g. 'too many rows' */
    reason: string;
}

/**
 * A matrix of cells that Univer's dirty-range controller throws on (REQ-AD149, ASM-AD101): it reads each row by the
 * number of its key and takes that row's keys (`ObjectMatrix.forEach`, `getDiscreteRanges`, core 1.6.3 8118-8127,
 * 8490-8494; sheets-formula 2600-2615), so a key whose row so read is null or undefined (a row that is null or
 * undefined, a key that is no number, a key that is another spelling of a number the matrix lacks) throws.
 */
function brokenRows(m: unknown): boolean {
    if (typeof m !== 'object' || m === null) return false;
    const rows = m as Record<string, unknown>;
    return Object.keys(rows).some((r) => rows[Number(r)] === null || rows[Number(r)] === undefined);
}

/**
 * Microtask steps after which every mutation registered before them has been reported, unless its report was cut
 * off. `syncExecuteCommand` reports a mutation at once; `executeCommand` two microtask steps after the mutation's
 * handler returned (`await this._execute(...)`, which awaits the handler's result: `CommandService` in
 * `@univerjs/core` 1.6.3; no mutation handler of the sheets, docs, formula and core plugins is async, ASM-AD1).
 * Sixteen times that, so that a few more awaits in a later Univer do not turn a report into a failure.
 */
export const REPORT_STEPS = 32;

/** The default of `CaptureOptions.later`: `fn` after `REPORT_STEPS` microtask steps. */
export function afterReports(fn: () => void): void {
    let n = REPORT_STEPS;
    const step = (): void => {
        if (--n > 0) queueMicrotask(step);
        else fn();
    };
    queueMicrotask(step);
}

/** follow-up calculations in a row at most (`afterCalculation`): the engine computes the follow-ups of one end in one calculation (ASM-AD35), so one is the most a run needs */

export class Capture {
    private readonly touched = new Map<string, Touched>();
    private bookProps = false;
    private sheetList = false;
    /** sheets a `set-worksheet-order` mutation named: the order is settled by moving them rather than others */
    private readonly moved = new Set<string>();
    private pending: Op[] = [];
    private inflight: Inflight[] = [];
    /**
     * False when no structure mutation (`exclusive: false`) is in `inflight`: then `dropStructure` and `gap` have
     * nothing to give up and return at once, so that each unnamed mutation in flight costs its registration a constant,
     * not the number of those in flight (REQ-AD83). True may be stale (a record left another way): only a scan then.
     */
    private structureInFlight = false;
    /**
     * False when no record in `inflight` is `late`: then `escalate` returns at once, so that a flush after every
     * report costs its own work, not a scan of every mutation still in flight (REQ-AD83, R6 QA5). True may be stale.
     */
    private lateMarked = false;
    /** set once capture cannot follow Univer any more; every flush reports it until `reset` (04 §7 #14, #16) */
    private failure: AdapterError | undefined;
    /** what undoes the watch on the engine's reads of formulas (`watchReads`, REQ-AD144): the editor's end */
    private unwatch: (() => void) | undefined;
    /**
     * The executions capture follows from `start` to the end (`watchExecution`, REQ-AD158, REQ-AD159): which command
     * executes a mutation, and the `trigger` of each set right; undefined before, after, and on a Univer whose command
     * service has not the shape of 1.6.3 (LIM-AD50).
     */
    execution: Execution | undefined;
    /**
     * The executions (Univer's command info objects, one per execution, ASM-AD104) one of capture's before-listeners was
     * called for (R13A-A2): a mutation reported without it was executed while listeners before both of capture's went
     * away during Univer's call (ASM-AD93, ASM-AD104), and is marked late, or capture fails (`unheard`, REQ-AD150)
     */
    private readonly heard = new WeakSet<object>();
    /** The executions one of capture's report listeners was called for: each is reported once (REQ-AD151) */
    private readonly reported = new WeakSet<object>();
    /**
     * The executions whose report's work in Univer and for the engine (`effects`) is done: by their report, or late when it
     * never came (`lateReports`), structure mutations and those with an in-flight record included; once each (REQ-AD199)
     */
    private readonly effected = new WeakSet<object>();
    /**
     * Mutations capture heard and whose report has not come, in their order: one whose report never comes (a listener
     * before capture's went away or threw, ASM-AD104) has its report's work done late (`lateReports`, REQ-AD151)
     */
    private readonly awaiting = new Map<object, { info: Readonly<ICommandInfo>; options: IExecutionOptions | undefined; seq: number; ends: number; starts: number; unrun?: boolean }>();
    /**
     * Mutations of the workbook that are not the adapters' own, executed while capture repairs quietly (a settle's repair,
     * the signed-zero write-back of a report, the stable procedure's writes; not `apply`, which compares its places after
     * its write, nor a load), that `foreign` lets run (not in a command, with an option Univer marks its own side effects
     * with): a host's lone mutation in reaction to the repair, or a plugin's side effect of it. Their places are compared
     * at the next settle like a local mutation's (`foldReactions`), so that what they changed is captured and sent, never
     * left in this Univer alone (REQ-AD176, R16A-A4: a host's `onlyLocal` write in reaction to the signed-zero repair
     * stayed in the author's Univer, unsent and unreported). Until then capture is dirty, and the subscribers are told a
     * microtask after the first (`noticeLater`)
     */
    private reactions: Array<{ id: string; params: Params }> = [];
    /** a call of the subscribers asked for in a microtask (`noticeLater`) */
    private noticeDue = false;
    /** the ends of calculations reported so far (a calculation's notification with its end state) */
    private ends = 0;
    /** what the workbook's formulas read, as written (REQ-AD211) */
    private readonly reads = new Unread();
    /** the calculations' starts capture's before-listener heard so far (`before`, REQ-AD208) */
    private starts = 0;
    /** the full calculations capture asked the engine for so far (`recalculate`): one per pass of `lateReports` (REQ-AD207) */
    private calculations = 0;
    /** the engine's results whose report was cut off since one came (`resultsCut`, REQ-AD212) */
    private resultsLost = 0;
    /** the engine's results whose report came, late or not (REQ-AD212) */
    private readonly resultsHeard = new WeakSet<object>();
    /**
     * The end's own settle is going on (REQ-AD139 step 2): `write`, its repair writes go into the workbook (nothing else
     * does: `barred`); `dry`, the workbook can take no write (its disposal took it off the Univer's list first, ASM-AD91),
     * and each repair is accounted for as if it had been written (R13A-A3, REQ-AD152)
     */
    private endSettle: 'write' | 'dry' | undefined;
    /**
     * Why the editor ended (`end`, REQ-AD139): its workbook or its Univer disposed, or the editor disposed. For good: it is
     * the failure from then on (no `reset` clears it), and nothing is captured, written or listened to again.
     */
    private over: AdapterError | undefined;
    /**
     * The failure of the stop of REQ-AD131 (`halt`), until a load begins (`loading`): while it is set the adapters write
     * nothing into Univer (`barred`), a write of a load or of remote operations going on when the stop came included.
     */
    private stopped: AdapterError | undefined;
    /** stops (`halt`) and ends so far: a load that met one does not start synchronisation again (QA2, REQ-AD140) */
    private stops = 0;
    /** capture's own work going on (`guard`): an end that comes from inside it settles nothing more (`end`, step 2) */
    private working = 0;
    /** a load is being written (`loading`), and `stops` when it began */
    private isLoading = false;
    private loadStops = 0;
    /** the Univer was disposed: its unit service completed `unitAdded$` (ASM-AD92) */
    private univerGone = false;
    private subscriptions: IDisposable[] = [];
    private applying = false;
    /**
     * a mutation of `EXTENTS` was executed: the verdicts are judged once the remote operations are (REQ-AD193), or, for a
     * local one, at the flush (`outgoing`, REQ-AD235)
     */
    private judgeLater = false;
    /** settling what was edited before another workbook came, while synchronisation stops (`halt`, REQ-AD131) */
    private halting = false;
    /** comparing Univer with the model after remote operations: nothing found then is a local edit */
    private verifying = false;
    private muted = false;
    /**
     * by a row data mutation's parameters, which of its rows were shown before it (`rowsShownNow`, REQ-AD112); undefined
     * for a row not known, of a mutation marked after the fact (`unheard`): each such row is told to the engine (R14A-A4)
     */
    private readonly rowsShownBefore = new WeakMap<object, Map<string, boolean | undefined>>();
    /** registration numbers of in-flight mutations, and whether a later task has been asked for (`arm`) */
    private seq = 0;
    private armed = false;
    /**
     * whether a later task has been asked for the mutations awaiting their report (`armReports`, REQ-AD151): a call of
     * its own, so that a mutation heard and reported as usual never puts off the call that judges an in-flight record
     * registered after it (LIM-AD13, R3A-1)
     */
    private reportsArmed = false;
    private onDirty: (() => void) | undefined;
    /** for every exclusive operation emitted: its fingerprint chain before it, to chain it again when one is put before it (REQ-AD72) */
    private readonly chainBefore = new WeakMap<Op, string | undefined>();
    /**
     * For every sheet id, how many times a sheet of that id was inserted into the shadow: an exclusive in flight is
     * scoped to its sheet only if the sheet it ran on is still the shadow's instance of that id (REQ-AD72, R5A-B1).
     */
    private readonly gens = new Map<string, number>();
    /**
     * by sheet, the cells local writes the formula plugin keeps from the engine (`ENGINE_SKIPS`) wrote since the last flush
     * that handed everything out: the flush tells the engine of those that go out (`outgoing`, REQ-AD235, REQ-AD78)
     */
    private readonly styled = new Map<string, ObjectMatrix<boolean>>();
    /** a calculation started since the last flush that handed everything out with a sheet name the model does not hold (`atCalculation`, REQ-AD235) */
    private namesStrayed = false;
    /** the same for the workbook's name (`atCalculation`, REQ-AD235) */
    private bookStrayed = false;
    /** this flush hands out a count set directly as rows or columns inserted or removed (`settleSheet`, `outgoing`, REQ-AD235) */
    private countsOut = false;
    /**
     * writes that leave the formula of a cell as it is (a style, a border, custom data): the results its engine wrote
     * there before, by position, `[v, t]` (REQ-AD78)
     */
    private readonly resultsBefore = new WeakMap<object, Map<string, [unknown, unknown]>>();
    /** local writes and moves of cells of shared-formula groups: the groups, by sheet, as Univer held them before (REQ-AD90) */
    private readonly groupsBefore = new WeakMap<object, Map<string, Set<string>>>();
    /**
     * the members' values `orphanResults` took since the engine's last calculation start, by sheet: put back when the
     * group has a formula cell again before the engine computed (`orphansBack`, REQ-AD90, R28A-C2)
     */
    private readonly orphaned = new Map<string, Orphaned[]>();
    /**
     * the values `ownResults` took since the engine's last calculation start, by sheet, with the `f` and `si` of the model's
     * cell when they were taken: put back at the next start on the cells whose content the tick left as the model holds
     * it (`ownBack`, REQ-AD224, FOLLOWUP-C2b)
     */
    private readonly taken = new Map<string, Array<Taken & { model: { f: unknown; si: unknown } }>>();
    /**
     * the formula cells of shared-formula groups a `set-range-values` names, or the two sides of a `move-range`, before
     * Univer executes it, by sheet (`engineAfter`, REQ-AD228)
     */
    private readonly formulasBefore = new WeakMap<object, Map<string, Map<string, GroupFormula>>>();
    /**
     * the cells of a local `set-range-values` whose value or formula keys it changes, read before Univer executes it: the
     * only ones `ownResults` judges after it (REQ-AD224, P26A-F1)
     */
    private readonly valueKeysBefore = new WeakMap<object, Record<string, Record<string, unknown>>>();
    /** the local `set-range-values` Univer's undo executes: `ownResults` keeps a value such a write puts back on a member (R27A-E2) */
    private readonly undoWrites = new WeakSet<object>();
    /**
     * the cells of a local `set-range-values` as they were before the formula plugin's rewrite of them, executed from the
     * write's before-listener ahead of capture's (ASM-AD163), by the write's parameters and with its sheet: what the
     * write's `valueKeysChanged` reads as "before it" (R27A-E2)
     */
    private readonly rewrittenBefore = new WeakMap<object, { sheet: string; cells: ValueKeys }>();
    /** the engine's whole array state as the last `SET_ARRAYS` executed carried it, none seen yet when undefined (ASM-AD46) */
    private arrays: ArrayState | undefined;
    /** a calculation that carries sheet names has started and not ended (`afterCalculation`) */
    private namedRun = false;
    /** the engine is calculating: its start mutation has come and its end notification has not (`afterCalculation`) */
    private computing = false;
    /** cells moved while the engine was calculating (`blanksBeforeMove`): its results came by the positions of before */
    private movedRun = false;
    /** the sheets whose cells moved while the engine calculated (`blanksBeforeMove`), for the end of that calculation */
    private readonly movedSheets = new Set<string>();
    /** by sheet, the ranges of the arrays the calculation going on found blocked (`blockedRanges`, REQ-AD106) */
    private blocked: Map<string, IRange[]> | undefined;
    /** the stable result at rest (04 §2.9, REQ-AD116 to REQ-AD122) */
    readonly stable: Stable;
    /** the verdicts of the area rule's last read that read the sheets' counts or order (REQ-AD183) */
    private readonly judged = new Judged();
    /**
     * The handle capture works with, and the editor too (REQ-AD139): bound to the workbook object of the handle's id now,
     * and to why the editor must write nothing (`barred`), which every write of the adapters asks first.
     */
    readonly h: UniverHandle;

    /**
     * `release`: the editor's, called when synchronisation stops (`halt`, REQ-AD131) and when the editor ends (`end`, its
     * workbook or its Univer disposed, or the editor disposed; REQ-AD139): the editor gives up the runtime's place
     * (REQ-AD138).
     */
    constructor(h: UniverHandle, private shadow: Book, private readonly opts: CaptureOptions = {}, private readonly release?: () => void) {
        this.h = bind(h, () => this.barred());
        this.stable = new Stable(this.h, {
            quietly: (fn) => this.quietly(fn),
            arrays: () => this.arrays,
            blanks: () => this.allBlanksBack(),
            // a mutation waits for its report until a later task has marked it as one whose report never comes (`lapse`):
            // that one waits for nothing, and the flush that compares its scope may never come while nothing is edited
            // (formula-all seed 9078: a session that did not flush again, an editor that never came to rest)
            busy: () => this.applying || this.muted || this.inflight.some((r) => !r.late),
            stabilizing: (on) => this.stabilizingNow(on),
            stuck: (error) => this.engineStuck(error),
        }, { rest: opts.rest, maxPasses: opts.maxPasses, stuck: opts.stuck });
    }

    /**
     * The engine counts as stuck (REQ-AD145, `Stable.stall`): the host is told a microtask later (`onStuck`), unless the
     * editor ended by then. Capture does not fail with it (round 13, R13A-B4): a stuck engine changes nothing capture
     * reads or hands out, so every edit, before the verdict and after it, is captured and sent as usual, exactly once
     * (INV-10), and the session loads nothing. (Until round 13 capture failed with it and the session loaded the workbook
     * again: an edit typed between the verdict and the end of that load was neither sent nor reported.) From a timer: no
     * listener of Univer is running.
     */
    private engineStuck(error: AdapterError): void {
        queueMicrotask(() => {
            const onStuck = this.opts.onStuck;
            if (!this.over && onStuck) hostCall(() => onStuck(error), this.opts.onCallbackError);
        });
    }

    /**
     * Inside the engine's scan of the formulas at a calculation's start (`watchReads`, ASM-AD102): the formulas it never
     * ends taken off (`hideKept`, REQ-AD144); returns what puts them back, which `watchReads` calls as the scan returns.
     * Whatever capture's state, but for an editor that ended (REQ-AD139): a failure or a stop of capture leaves the engine
     * computing this workbook. An exception here would end the calculation's start, and the engine would never compute
     * again: it is the failure instead (capture's own catch, `guard`). No formula's text makes one (R14A-B1): `killing`
     * takes a formula whose scan throws, or goes over its bound, for one the engine never ends (REQ-AD164), so a failure
     * here is Univer's own (its workbook's cells unreadable), not one that a load of the same workbook meets again.
     */
    private hideForRead(): (() => void) | undefined {
        if (this.over) return undefined;
        try {
            return hideKept(this.h, this.judged);
        } catch (e) {
            this.guard(() => {
                throw e;
            });
            return undefined;
        }
    }

    /**
     * Inside the same read, as it returns (`watchReads`, REQ-AD234): what every calculation that is not a full one is
     * completed with (round 27, R27A-A1: whatever its argument names; round 26 took only those that named cell work, and
     * a sheet move's calculation, which names none, computed the `INDIRECT`, `OFFSET`, `SHEETS`, `SHEET` and
     * three-dimensional readers without the members, ASM-AD179), the text members the engine computes (`textMembersOf`), so that a formula that reads one computes by
     * its runtime value in every calculation that computes the formula, on every client, whatever made the calculation
     * start (a local or a peer's write, another input, a structure change, a sheet move, how edits fell into calculations): as a fresh
     * Univer's full calculation does (LIM-AD73, R26A-A1, R26A-A2, R26A-B1, R26A-B2, R26A-D3, R26A-C1, R27A-A1). Nothing for an editor
     * that ended or whose procedure is stopped (REQ-AD200: it changes nothing the engine computes; the run its return makes
     * due computes every formula from no state). A failure is capture's (`guard`), the calculation goes on without them.
     * Round 28: the text members are every cell whose result the sheets plugin drops, by the plugin's own test on what the
     * engine records (`dropsResult`; a formula whose `si` is no formula id too, R28A-A2, REQ-AD241); and what this gives
     * joins the calculation only when the engine, by its own selection, computes a formula in it (`watchReads`,
     * REQ-AD239 as corrected, REQ-AD240): a calculation the engine computes nothing in stays one (R28A-A1).
     *
     * Every calculation, a full one included: the sheet names and the workbook's name it starts with (the engine reads
     * them as it starts, ASM-AD177), when they are not those the model holds (the shadow's, as of the last flush): a local
     * rename not handed out yet. The flush that follows calculates in full, or makes a run due, even when the rename was
     * taken back within the tick: the results of a calculation that read the other name stay on this client alone
     * (REQ-AD235). A client applying remote operations starts no calculation in between (ASM-AD175).
     */
    private atCalculation(formulaData: unknown, completing: boolean): DirtyRange[] {
        const out: DirtyRange[] = [];
        if (this.over || this.stable.stopped) return out;
        this.guard(() => {
            const wb = workbookOf(this.h);
            if ((wb.name ?? '') !== (this.shadow.props.name ?? '')) this.bookStrayed = true;
            for (const ws of wb.getSheets()) {
                const was = this.shadow.sheets.get(ws.getSheetId());
                if (was && was.props.name !== ws.getName()) this.namesStrayed = true;
            }
            if (completing) for (const x of textMembersOf(this.h, formulaData)) out.push(x);
        });
        return out;
    }

    /** A run of the stable result begins or ends: the steering of the calculations of before stands aside (REQ-AD123). */
    private stabilizingNow(on: boolean): void {
        if (on) {
            // the run computes everything from no state: nothing of before is to be computed again
            this.namedRun = false;
            this.movedRun = false;
            this.movedSheets.clear();
        }
    }

    /**
     * The merges of each sheet as Univer held them before the first merge mutation of the command now executing, by the
     * command's call (`executorOf`, REQ-AD158, REQ-AD171: the call of the command whose handler's synchronous run executes
     * the mutation, not its listeners', never Univer's `trigger`, which a command cut short leaves on later mutations,
     * R14A-A1, R15A-A1) and sheet: what `takeBack`
     * restores when a later mutation of that call is refused (REQ-AD101). Univer's merge controller removes the merges of
     * the active sheet that a row or column removal, a range insertion or a move shifts, before the structure mutation
     * itself runs (R7A-A4). Kept for the synchronous run of the command only: emptied in the next microtask.
     */
    private readonly mergesBefore = new Map<Executor, Map<string, IRange[]>>();

    /** A local merge mutation executed by a command is about to run: the sheet's merges before it, once per command. */
    private journal(info: Readonly<ICommandInfo>, options?: IExecutionOptions): void {
        if (info.type !== CommandType.MUTATION || (info.id !== M.removeMerge && info.id !== M.addMerge)) return;
        if (this.applying || this.muted || this.failure || options?.syncOnly) return;
        const p = (info.params ?? {}) as Params;
        const by = this.execution?.executorOf(info.params);
        if (p.unitId !== this.h.unitId || by === undefined || typeof p.subUnitId !== 'string') return;
        if (this.mergesBefore.size === 0) queueMicrotask(() => this.mergesBefore.clear());
        let bySheet = this.mergesBefore.get(by);
        if (!bySheet) this.mergesBefore.set(by, (bySheet = new Map()));
        if (bySheet.has(p.subUnitId)) return;
        const ws = worksheetOf(this.h, p.subUnitId);
        if (ws) bySheet.set(p.subUnitId, ws.getMergeData().map((m) => ({ startRow: m.startRow, endRow: m.endRow, startColumn: m.startColumn, endColumn: m.endColumn })));
    }

    /**
     * A mutation of a command is refused (REQ-AD79): the merges the command changed before it are brought back to what
     * Univer held before the command, quietly, so that the refused command leaves nothing of itself (REQ-AD101, R7A-A4).
     * The places stay touched; compared with the shadow they show no change. Each sheet whose merges are put back is
     * marked again (REQ-AD185, R17A-B1): a synchronous `flush` in the middle of the command (a host's `onDirty`, a
     * synchronous `schedule`, a flush in a Univer listener: REQ-AD181) compared the merges the command removed, sent
     * their removal and took the mark; the merges put back now differ from the shadow, and the next flush sends them.
     */
    private takeBack(info: Readonly<ICommandInfo>): void {
        const by = this.execution?.executorOf(info.params);
        const bySheet = by !== undefined ? this.mergesBefore.get(by) : undefined;
        if (!bySheet) return;
        this.mergesBefore.delete(by!);
        const key = (m: IRange) => `${m.startRow}:${m.endRow}:${m.startColumn}:${m.endColumn}`;
        this.quietly(() => {
            for (const [sheet, before] of bySheet) {
                const now = worksheetOf(this.h, sheet)?.getMergeData();
                if (!now || canonKeys(now.map(key)) === canonKeys(before.map(key))) continue;
                if (now.length) exec(this.h, M.removeMerge, { unitId: this.h.unitId, subUnitId: sheet, ranges: now.map((m) => ({ startRow: m.startRow, endRow: m.endRow, startColumn: m.startColumn, endColumn: m.endColumn })) });
                if (before.length) exec(this.h, M.addMerge, { unitId: this.h.unitId, subUnitId: sheet, ranges: before });
                this.sheetTouched(sheet).merges = true;
            }
        });
    }

    /**
     * A large sheet's copy (REQ-AD187, R17A-A2): Univer's copy command inserts the copy with the first chunk of its cells,
     * announces each other chunk `syncOnly` (not executed here) and leaves it to an idle replay, `onlyLocal`, of the same
     * objects (ASM-AD15, ASM-AD138). Captured then, the replay was an edit of the copier made at idle: written over the
     * edits others made to the copy meanwhile, at the rows of before a row insertion, and never sent when the copier ended
     * first. So each chunk is executed here, as it is announced, in the command that copies, `onlyLocal` as Univer's
     * replay does: its cells are marked as any write's (REQ-AD16), and their `cells.set` goes with the sheet's insertion
     * in the command's flush; the replay of it is turned down (`replayedChunk`), by any editor of the runtime (`CHUNKS_DONE`:
     * the copier's editor may have been replaced by another on the same Univer before the idle time). By the chunk's cell
     * matrix, which a host's wrapper that copies the parameters passes on (REQ-AD175). A chunk Univer did not take is left
     * to the replay, as before.
     */
    private copyChunk(id: string, p: Params): void {
        if (id !== M.setRangeValues || p.__splitChunk__ !== true || typeof p.subUnitId !== 'string' || !isObject(p.cellValue as Json)) return;
        if (this.applying || this.isLoading || !worksheetOf(this.h, p.subUnitId)) return;
        if (this.h.commands.syncExecuteCommand(M.setRangeValues, { unitId: this.h.unitId, subUnitId: p.subUnitId, cellValue: p.cellValue }, { onlyLocal: true })) CHUNKS_DONE.add(p.cellValue as object);
    }

    /** Univer's idle replay of a chunk `copyChunk` executed (REQ-AD187). */
    private replayedChunk(info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): boolean {
        if (info.id !== M.setRangeValues || !options?.onlyLocal) return false;
        const cells = (info.params as Params | undefined)?.cellValue;
        return typeof cells === 'object' && cells !== null && CHUNKS_DONE.has(cells);
    }

    /** Start listening. `onDirty` is called when there may be something to flush. */
    start(onDirty?: () => void): void {
        if (this.over || this.subscriptions.length > 0) return;
        this.onDirty = onDirty;
        // the announcement of a unit (REQ-AD131); its end, which the Univer's disposal is (ASM-AD90, ASM-AD92), ends the
        // editor (REQ-AD139), while the Univer and the workbook are as they were
        const added = this.h.instances.unitAdded$.subscribe({
            next: () => this.alone(),
            complete: () => {
                this.univerGone = true;
                this.end('univer-disposed');
            },
        });
        // the editor's workbook disposed (`disposeUnit`, ASM-AD90, ASM-AD91): the editor ends (REQ-AD139). By identity: a
        // unit of another type with that id is not it (QA4)
        const gone = this.h.instances.unitDisposed$.subscribe((unit) => {
            if (unit === this.h.workbook) this.end('workbook-disposed');
        });
        // the formulas the engine never ends kept from its read at a calculation's start, and from nothing else: no command,
        // listener or host code meets a kept cell taken off (REQ-AD144, REQ-AD148)
        this.unwatch = watchReads(this.h.engine, () => this.hideForRead(), (data, completing) => this.atCalculation(data, completing));
        // which command executes each mutation, and its `trigger` set right, whatever a command cut short left on Univer's
        // stack (REQ-AD158, REQ-AD159, R14A-A1): before the listeners, so that a mutation's lookup is followed before any
        // of its listeners runs
        this.execution = watchExecution(this.h.commands, () => this.applying || this.isLoading || this.muted, (call) => this.foreign(call), (id) => {
            if (id === CALCULATION_START) this.startLooked();
        });
        // Univer calls its listeners from the live arrays, and a listener that goes away during the call makes it skip the
        // next one (ASM-AD93, ASM-AD104): each of capture's two listeners is there twice, one after the other, and does
        // its work once for each execution (`heard`, `reported`), so that no single listener going away skips it
        // (R13A-A2, REQ-AD150, REQ-AD151)
        const onBefore = (info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): void => {
            if (this.heard.has(info)) return;
            // heard: its report will not be taken for one of a mutation executed behind capture's back (REQ-AD150)
            this.heard.add(info);
            // first of all, before any command of any unit runs: a Univer that holds another workbook now (REQ-AD131), or
            // no longer the editor's (REQ-AD139)
            this.alone();
            // an editor that ended does nothing in Univer: it captures and refuses nothing (REQ-AD139)
            if (this.over) return;
            // Univer's idle replay of a chunk of a large sheet's copy, which capture executed when the copy announced it: made a
            // write of nothing, whatever capture's state (a load since included), and passed on to Univer, which executes it
            // and takes it off its command stack as any other (REQ-AD187, R17A-A2). Turned down with an exception (round
            // 17), each replay left its item on that stack, holding the chunk's cells, until the Univer went (R18A-A1, ASM-AD29)
            if (this.replayedChunk(info, options)) {
                emptyChunk((info.params as Params).cellValue as Record<string, unknown>);
                return;
            }
            // outside `guard`: the exception is Univer's way to turn a mutation down (ASM-AD29)
            const refusal = this.refusal(info, options);
            if (refusal) {
                // what the command of the refused mutation did before it is taken back, here (REQ-AD101)
                this.guard(() => this.takeBack(info));
                queueMicrotask(() => this.opts.onRefused?.(refusal));
                throw new CustomCommandExecutionError(`${refusal.mutation}: ${refusal.reason}`);
            }
            // a local command while the engine calculates: its blanks taken back before the command's handler reads cells
            // (REQ-AD201)
            if (info.type === CommandType.COMMAND && this.computing && !this.applying && !this.muted && !this.isLoading) this.guard(() => this.blanksBeforeCommand());
            this.awaitReport(info, options);
            this.guard(() => this.journal(info, options));
            this.guard(() => this.before(info, options));
            // marked, not yet executed: a flush before Univer executed it keeps the marks (REQ-AD172). Flagged after its own
            // `before`, whose settle (an exclusive's) compares what came before it, all executed
            this.markUnrun(info);
        };
        const onReport = (info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): void => {
            // the engine's results reached the sheets plugin's listener, which writes them into the cells (REQ-AD212): also
            // when the report comes after `lateReports` took it for cut off (a host's `later` before Univer's reports)
            if (info.id === CALCULATION_RESULT) {
                this.resultsLost = 0;
                this.resultsHeard.add(info);
            }
            if (this.reported.has(info)) return;
            this.reported.add(info);
            this.unawait(info);
            // the engine gave a sign (REQ-AD145), whatever capture's state
            if (info.id === CALCULATION_START || info.id === CALCULATION_NOTIFICATION) this.engineSign(info);
            // a mutation of the workbook Univer executed without either of capture's before-listeners (R13A-A2, REQ-AD150)
            if (!this.heard.has(info)) this.guard(() => this.unheard(info, options));
            const failed = this.failure !== undefined;
            this.guard(() => this.after(info, options));
            // capture failed (the editor not ended), so `after` did not run: the procedure still follows the engine's starts
            // and ends, and its runs come to their end (REQ-AD155, B's p03: else it waited for a start that came, or for the
            // end of a calculation that ended, and called the engine stuck)
            if (failed && !this.over) this.stable.engine(info);
        };
        this.subscriptions = [
            this.h.commands.beforeCommandExecuted(onBefore),
            this.h.commands.beforeCommandExecuted((info, options) => onBefore(info, options)),
            this.h.commands.onMutationExecutedForCollab(onReport),
            this.h.commands.onMutationExecutedForCollab((info, options) => onReport(info, options)),
            { dispose: () => added.unsubscribe() },
            { dispose: () => gone.unsubscribe() },
        ];
        // a Univer that came to hold another workbook between the editor's check and now (REQ-AD131)
        this.alone();
    }

    /**
     * A mutation of the workbook that is none of the adapters' own writes, executed while they write into Univer (remote
     * operations, a load, capture's quiet repairs: `watchExecution`'s `ours`), REQ-AD167 (round 15, R15A-A4): a host's
     * listener reacting to what the adapters write, with a command (whose mutations come here) or with a mutation of its
     * own. It cannot be captured exactly: the adapters' writes after it are made from the model, at the model's places,
     * and would overwrite what it wrote, or write at places a structure change of it moved; and it is no side effect of
     * the remote operation either (the check after `apply` found it, `apply-mismatch`, and the session loaded the
     * workbook again: the host's edit, its command having returned true, was gone). So it is refused here, at Univer's
     * lookup, before any of its listeners (the formula plugin's included) runs: Univer returns false for it, its command
     * gets false from it (and, in Univer's own commands, returns false and keeps no undo item), nothing of it is in
     * Univer, and it is reported a microtask later as a refused edit (`onRefused`, REQ-AD82). Not refused: what a
     * mutation's options mark as a side effect of the adapters' write (the formula plugin's `onlyLocal` rewrite and
     * calculation start, Univer's `fromCollab` follow-ups such as the freeze sync, ASM-AD117), unless a command executes
     * it; mutations of no document state, and of another unit. Returns the exception to throw, or undefined.
     */
    private foreign(call: Call): Error | undefined {
        // the height Univer measured is local (R2A-9), whoever executes it
        if (this.over || !isDocumentMutation(call.id) || call.id === M.rowAutoHeight) return undefined;
        const p = (call.params ?? {}) as Params;
        if (p.unitId !== this.h.unitId) return undefined;
        const o = (call.options ?? {}) as IExecutionOptions;
        if (!call.inCommand && (o.onlyLocal || o.fromCollab || o.fromChangeset || o.syncOnly || o.applyFormulaCalculationResult || o.fromFormula)) {
            // during a quiet repair (not `apply`, not a load): its places are compared at the next settle, and the subscribers
            // are told a microtask later, whatever report follows or not (REQ-AD176: a reaction to a settle's last round, or to
            // a repair outside a settle); not the formula plugin's rewrite from its before-listener of the repair's own write
            // (it clears the formula of a cell the repair writes a value to, which the repair wrote from the shadow)
            if (this.muted && !this.applying && !this.isLoading && !call.inOwnBefore && !o.syncOnly && !o.applyFormulaCalculationResult) {
                this.reactions.push({ id: call.id, params: p });
                this.noticeLater();
            }
            return undefined;
        }
        const refusal: Refusal = { mutation: call.id, ...(typeof p.subUnitId === 'string' ? { sheet: p.subUnitId } : {}), reason: WHILE_WRITING };
        queueMicrotask(() => this.opts.onRefused?.(refusal));
        return new CustomCommandExecutionError(`${call.id}: ${WHILE_WRITING}`);
    }

    /**
     * One Univer per document (REQ-AD131): checked before every command of every unit runs and when Univer announces a
     * unit. Univer adds a unit to its list before it announces it or anything executes a command on it (ASM-AD81), so
     * the first command after another workbook came, whichever unit it is for, meets this check before it runs.
     * And the editor's workbook still one of the Univer's (REQ-AD139): Univer takes a unit off its list before it
     * announces its disposal, and the formula engine's own listener of that announcement executes a command (ASM-AD91),
     * which meets this check; the editor ends there, the workbook still whole. Linear in the Univer's units (`otherWorkbook`).
     */
    private alone(): void {
        if (this.over || this.halting || this.subscriptions.length === 0) return;
        if (!workbookListed(this.h)) {
            this.end('workbook-disposed');
            return;
        }
        const other = otherWorkbook(this.h);
        if (other !== undefined) this.halt(other);
    }

    /**
     * Why the adapters must write nothing into Univer now (`UniverHandle.ended`, which `exec` and `run` ask first): the
     * editor ended (REQ-AD139), or synchronisation stopped and no load has begun since (REQ-AD131). An editor whose
     * workbook is no longer one of its Univer's ends here, if nothing told it before (capture listens to both
     * announcements, so nothing should): without settling anything, as the workbook may be disposed already.
     */
    private barred(): AdapterError | undefined {
        // the end's own settle, while the workbook can take its repairs (REQ-AD139 step 2, R13A-A3): nothing else writes
        // then (every entry of the editor throws the end; capture's listeners do nothing once it is set)
        if (this.endSettle === 'write' && workbookListed(this.h)) return undefined;
        if (!this.over && this.subscriptions.length > 0 && !workbookListed(this.h)) this.end('workbook-disposed', false);
        return this.over ?? this.stopped;
    }

    /** Why the editor ended (REQ-AD139); undefined while it has not. */
    get ended(): AdapterError | undefined {
        return this.over;
    }

    /**
     * Synchronisation stops (REQ-AD131): what was edited before the other workbook came is settled now, while Univer
     * still shows it as it was (as a final flush does, REQ-AD73), and goes with the failure as `captured`, never sent
     * (REQ-AD59); capture fails with `shared-univer`, so that nothing later is captured, every flush and `apply` throws
     * it, and the session is told (`onDirty`); the stable result's procedure puts back what a run going on took and runs
     * no more (`Stable.halt`). The editor writes nothing into Univer from then on. A load into a Univer that holds no other
     * workbook any more starts it again (`reset`, `Stable.need`). A failure capture had before stays as it is (its
     * `captured` may have been handed out already); the procedure stops all the same.
     */
    private halt(other: string): void {
        this.halting = true;
        this.stops++;
        try {
            // a load going on (QA2, REQ-AD140): nothing it wrote is an edit, and what capture failed with before it was handed
            // over before it (07: the final flush before a load); the stop is the failure, and the load throws it
            if (!this.failure && !this.isLoading) {
                this.guard(() => {
                    for (const rec of this.inflight) rec.late = true;
                    this.lateMarked = true;
                    this.escalate();
                    this.settle();
                }, false);
            }
            if (!this.over && (!this.failure || this.isLoading)) {
                const stop = sharedUniver(this.h, other, 'stop');
                stop.captured = this.applying || this.verifying || this.isLoading ? [] : [...this.pending];
                this.failure = stop;
            }
            // what a run going on took is put back (REQ-AD128), the last write; nothing more is written into Univer until a load
            // begins (`barred`), a load or remote operations going on included
            this.stable.halt();
            this.stopped = this.failure;
        } finally {
            this.halting = false;
            // the editor ends with its synchronisation: it gives the runtime's place up (REQ-AD138), whatever happened above
            this.release?.();
        }
        if (!this.applying) this.onDirty?.();
    }

    /** The editor disposed (REQ-AD139): it ends (`end`). */
    dispose(): void {
        this.end('disposed');
    }

    /**
     * The editor ends (REQ-AD139), for good: its workbook was disposed (`disposeUnit`, or found gone, `barred`), or its
     * Univer (`unitAdded$` completed), or the host disposed the editor (`dispose`). In this order:
     *  1. the end is set first: from here on nothing the host or a remote operation starts is captured or written by the
     *     editor (every entry of the editor throws the end, capture's listeners return, `Stable` starts nothing), and the
     *     engine reads every formula again (`unwatch`);
     *  2. what was edited before is settled completely, its own repair writes included (R13A-A3, REQ-AD152), as at the
     *     stop of REQ-AD131 (`halt`): the mutations still in flight taken as late, and everything touched compared, while
     *     the workbook is still whole (ASM-AD91, ASM-AD92: both announcements come before Univer disposes it). Its
     *     repairs are written while the workbook is one of the Univer's (`dispose`, the Univer's disposal: `barred` lets
     *     capture's own writes through in this settle only); when `disposeUnit` took it off first, they cannot be, and
     *     the settle reads each as written (`endSettle` 'dry': `repair`, `repairSheets`). Not while remote operations or
     *     a load are written, not when capture failed before (its `captured` is handed over again, the same operations,
     *     which the session takes once each, 07 REQ-C69), and not from inside capture's own work (a listener of a repair
     *     it wrote disposed the workbook: that work stops at its next write, and what it emitted before is handed over);
     *  3. from the settle's end nothing is written into any Univer (`exec`, `run` throw or skip it); the end becomes the
     *     failure, with what was captured and not handed out as `captured`, never sent (REQ-AD59);
     *  4. Univer's command service has its own execution methods again (`execution`, REQ-AD158: after the settle, whose
     *     repairs are the adapters' own writes, REQ-AD159); the stable result's procedure ends where it is: a run going on
     *     is dropped, nothing put back (`Stable.end`);
     *  5. capture stops listening: Univer's command listeners are let go a microtask later (Univer calls them from a live
     *     array, and one taken out while it does makes it skip the next, ASM-AD93); none after the Univer's disposal,
     *     which let go of them all;
     *  6. the runtime's place is given up (REQ-AD138), and the session is told (`onDirty`, but while remote operations
     *     are written: `apply` throws the end itself).
     */
    end(code: 'workbook-disposed' | 'univer-disposed' | 'disposed', settle = true): void {
        if (this.over) return;
        const why = code === 'workbook-disposed'
            ? `workbook ${this.h.unitId} was disposed`
            : code === 'univer-disposed'
                ? `the Univer of workbook ${this.h.unitId} was disposed`
                : `the editor of workbook ${this.h.unitId} was disposed`;
        const over = new AdapterError(code, `UniverEditor ended: ${why}; nothing of it is captured, sent or written from now on (04 REQ-AD139)`, { unitId: this.h.unitId, afterEnd: [] as unknown[] });
        this.over = over;
        this.stops++;
        // the engine reads every formula again (the editor keeps nothing from it any more, REQ-AD144)
        this.unwatch?.();
        this.unwatch = undefined;
        const quiet = this.applying || this.verifying || this.isLoading;
        if (settle && !this.failure && !quiet && this.working === 0) {
            // complete, its own repairs included (R13A-A3): written while the workbook is one of the Univer's (a `dispose`,
            // the Univer's disposal), accounted for as written when it is not (`disposeUnit` took it off first, ASM-AD91)
            this.endSettle = workbookListed(this.h) ? 'write' : 'dry';
            try {
                this.guard(() => {
                    for (const rec of this.inflight) rec.late = true;
                    this.lateMarked = true;
                    this.escalate();
                    this.settle();
                }, false);
            } finally {
                this.endSettle = undefined;
            }
        }
        over.captured = this.failure ? [...(this.failure.captured ?? [])] : quiet ? [] : [...this.pending];
        this.failure = over;
        // after the settle, whose repairs are the adapters' own writes (REQ-AD159): Univer's methods as they were
        this.execution?.off();
        this.execution = undefined;
        this.stable.end();
        this.detach();
        this.release?.();
        if (!this.applying) this.onDirty?.();
    }

    /** Stop listening to Univer (`end`): see its step 5. */
    private detach(): void {
        const subs = this.subscriptions;
        this.subscriptions = [];
        if (subs.length === 0) return;
        queueMicrotask(() => {
            // the Univer disposed: its command service let go of every listener, and its unit service of its subscribers
            if (this.univerGone) return;
            for (const s of subs) s.dispose();
        });
    }

    /**
     * Run `fn`, which loads a workbook (`UniverEditor.load`): the stop of REQ-AD131 before it is lifted (a load into a
     * Univer that holds no other workbook starts synchronisation again); a stop or the end of the editor while it runs
     * is not (QA2, REQ-AD140): every write after it throws it, and so does `reset`. Throws the end of an editor that ended.
     */
    loading(fn: () => void): void {
        if (this.over) throw this.over;
        this.isLoading = true;
        this.stopped = undefined;
        this.loadStops = this.stops;
        try {
            fn();
        } finally {
            this.isLoading = false;
        }
    }

    /**
     * Replace the state the editor is supposed to show (after loading a snapshot or resynchronising). Throws instead,
     * changing nothing, the end of an editor that ended, and, in a load, the stop of REQ-AD131 or the end that came while
     * it ran (QA2, REQ-AD140).
     */
    reset(shadow: Book): void {
        if (this.over) throw this.over;
        // `halt` and `end` set the failure, in a load always
        if (this.isLoading && this.stops !== this.loadStops) throw this.failure;
        this.shadow = shadow;
        this.reads.dirty();
        this.touched.clear();
        this.moved.clear();
        this.reactions = [];
        this.pending = [];
        this.inflight = [];
        this.structureInFlight = false;
        this.bookProps = false;
        this.sheetList = false;
        // the notes of the tick for the flush that hands its operations out (`outgoing`, REQ-AD235): the operations are dropped,
        // and nothing of them goes out. Left, the next flush compensated on the author alone for what never went out (lane
        // D's QD2: a calculation started with a local rename not handed out, then a load, then a full calculation at the next
        // flush, which in an engine's own stale state made the author alone show a fresh Univer's value)
        this.styled.clear();
        this.namesStrayed = false;
        this.bookStrayed = false;
        this.countsOut = false;
        this.judgeLater = false;
        // the values taken from the workbook a load replaces: nothing of it to put back (R28A-C2, FOLLOWUP-C2b)
        this.orphaned.clear();
        this.taken.clear();
        this.failure = undefined;
        this.stopped = undefined;
        this.gens.clear();
    }

    get model(): Book {
        return this.shadow;
    }

    get dirty(): boolean {
        return this.pending.length > 0 || this.touched.size > 0 || this.bookProps || this.sheetList || this.inflight.length > 0 || this.reactions.length > 0;
    }

    /**
     * Run `fn`, which applies remote operations to Univer. Mutations executed meanwhile are not local edits; the
     * places they touch are checked against the model afterwards, so a side effect in Univer cannot go unnoticed.
     * If `fn` fails or Univer differs afterwards, what Univer holds is not the model any more: capture fails from
     * then on, so that none of it is sent as a local edit (04 §7 #16), until the workbook is loaded again.
     */
    whileApplying(fn: () => unknown): void {
        this.applyNow(fn);
    }

    private applyNow(fn: () => unknown): void {
        if (this.failure) throw this.failure;
        if (this.dirty) throw new AdapterError('capture-failed', 'local changes must be flushed before remote operations are applied');
        this.applying = true;
        let done = false;
        let judge = false;
        let unwritten = false;
        try {
            // true: a run of rows or columns inserted and removed came to nothing, and no mutation was written for it
            // (`applyAllToUniver`, REQ-AD191)
            unwritten = fn() === true;
            done = true;
        } finally {
            this.applying = false;
            judge = this.judgeLater;
            this.judgeLater = false;
            if (!done) this.failure ??= new AdapterError('capture-failed', 'remote operations could not be applied; the workbook must be loaded again');
        }
        // the area rule's verdicts that read the counts or the order, judged once with the extents all the operations left
        // (REQ-AD193, REQ-AD183): what a verdict depends on is the extents at rest, not the ones in between
        if (judge && this.judged.changed(this.h)) this.quietly(() => this.recalculate());
        // rows or columns inserted and removed again came as operations and were written as nothing: the full calculation a
        // structure mutation brings (REQ-AD102), which the client that made them had after its own mutations, and Univer's
        // own calculation of them there (its dependency trees of the sheet built again), here as well (REQ-AD237). Without
        // it, in a workbook the engine itself left stale on every client present (10 LIM-238 (5)), the author showed what a
        // fresh Univer shows and the others kept the stale value (the sibling audit's s05: a row inserted and undone)
        else if (unwritten) this.quietly(() => this.recalculate());
        // remote operations are written with synchronous mutations only: a report that has not come now never will
        for (const rec of this.inflight) rec.late = true;
        this.lateMarked = true;
        this.verifying = true;
        let leftover: Op[];
        try {
            leftover = this.flush();
        } finally {
            this.verifying = false;
        }
        if (leftover.length) {
            this.failure ??= new AdapterError('capture-failed', 'Univer differed from the model after remote operations; the workbook must be loaded again', { leftover });
            throw new AdapterError('apply-mismatch', 'Univer differs from the model after applying remote operations', { leftover });
        }
    }

    /**
     * The engine's array state of this workbook dropped (`dropArrays`), quietly: a load replaced the workbook, and the
     * full calculation that follows puts every array back (REQ-AD104).
     */
    dropArrays(): void {
        this.quietly(() => this.dropArraysOf());
    }

    /**
     * The engine's array state of `sheets` of this workbook dropped (every sheet when undefined, REQ-AD104). Run quietly
     * by the caller. (A `SET_ARRAYS` begun before the drop and executed after it puts the state of before back, ASM-AD49;
     * it is no longer dropped again since round 9, REQ-AD110: the run at rest starts from no array state.)
     */
    private dropArraysOf(sheets?: readonly string[]): void {
        dropArrays(this.h, this.arrays, sheets);
    }

    /**
     * A repair write of a settle, quietly; none in the end's settle when the workbook can take no write (`endSettle` is
     * `dry`): what the settle emits does not depend on it, it reads within the counts and the model's merges (REQ-AD152).
     */
    private repair(fn: () => void): void {
        if (this.endSettle === 'dry') return;
        this.quietly(fn);
    }

    /** Run something whose mutations must not be captured (a local repair, loading a snapshot). */
    quietly(fn: () => void): void {
        const was = this.muted;
        this.muted = true;
        try {
            fn();
        } finally {
            this.muted = was;
        }
    }

    /**
     * Compare everything touched with the shadow, emit the difference, and return all operations captured
     * since the last flush. Afterwards the shadow equals the replicated state of the Univer workbook.
     *
     * While a mutation Univer has executed is still to be reported (`executeCommand` reports it a few microtasks
     * later, ASM-AD1), only the operations captured before it are returned; the rest stays, `dirty` stays true, and
     * the report or the later task (`CaptureOptions.later`) asks for the next flush (REQ-AD19 step 5, REQ-AD67).
     *
     * With `final` (the session is about to load a snapshot, or stops: REQ-AD73), no report is waited for: every
     * mutation still in flight is taken as one whose report will never come (`late`), and everything is handed over,
     * or reported through `captured` when capture fails.
     */
    flush(final = false): Op[] {
        return this.flushNow(final);
    }

    private flushNow(final: boolean): Op[] {
        // a flush from a host callback while the adapters write into Univer (a host listener of a remote write, of a load's
        // writes, of a quiet repair of a settle) compares nothing: `apply` compares the places of its write itself after it,
        // a load replaces the model, and the settle going on emits what it finds, for its own caller to hand out; what was
        // captured before is handed out (REQ-AD173). A final one takes everything as before, but during `apply`, which
        // began with nothing local (REQ-AD2) and whose places are no local edit
        const compare = !this.applying && (final || !this.muted);
        let upTo = Number.POSITIVE_INFINITY;
        this.guard(() => {
            if (final) {
                for (const rec of this.inflight) rec.late = true;
                this.lateMarked = true;
            }
            if (compare) this.escalate();
            if (compare && this.inflight.length === 0) this.settle();
            // the lowest mark, one record at a time: there is one per mutation still waiting for its report, as many as
            // the application executes without awaiting them (REQ-AD83, 05 REQ-P32)
            for (const r of this.inflight) if (r.mark < upTo) upTo = r.mark;
        }, false);
        // what this client's engine is told for its own edits, from what goes out now (REQ-AD235); not in the flush that checks
        // what remote operations wrote (`verifying`: nothing of this client's goes out). `all`: nothing of the edits so far is
        // held back, so the notes of the tick are done with. Not while a mutation is in flight: `settle` did not run, and
        // what Univer did after its mark (a style command run after an exclusive mutation not yet reported) is still only
        // marked, its ops to come at the flush after the report, which needs the notes. Taken as "nothing in `pending`
        // past the mark" (`upTo`), a flush in that gap found `pending` empty and cleared the style's notes, and its
        // `cells.set` went out later with none: the author's engine alone was never told of the style's cells (R28A-F1)
        if (compare && !this.verifying) {
            const all = this.inflight.length === 0;
            this.guard(() => this.outgoing(all ? this.pending : this.pending.slice(0, upTo), all), false);
        }
        if (this.failure) throw this.failure;
        const out = this.pending;
        this.pending = out.splice(upTo);
        for (const rec of this.inflight) rec.mark -= out.length;
        return out;
    }

    /**
     * The only place capture catches (04 §7 #14): an exception in a Univer listener would reach the command that
     * is executing, or cut off the listeners after it. It is kept instead, and every flush reports it.
     */
    private guard(fn: () => void, callback = true): void {
        if (this.failure) return;
        this.working++;
        try {
            fn();
        } catch (e) {
            // the editor ended meanwhile (a write after it threw its end, or the workbook it read is gone): the end is the
            // failure (`end` sets it, with what was captured before); what was thrown after it goes with it
            if (this.over) {
                if (e !== this.over) (this.over.detail as { afterEnd: unknown[] }).afterEnd.push(e);
                return;
            }
            // synchronisation stopped meanwhile (a write of `fn` met another workbook: `halt`, REQ-AD131), or a guard inside
            // `fn` failed: that failure stays, with its code and what it took as captured (REQ-AD186, R17A-B3: the stop that
            // `exec` threw after it was taken for a new `capture-failed`)
            if (this.failure) return;
            this.failure = e instanceof AdapterError && e.code === 'capture-failed'
                ? e
                : new AdapterError('capture-failed', `capture failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
            // what was captured and not handed out goes with it, never sent (REQ-AD59, LIM-AD13); nothing found while
            // remote operations were written or checked is a local edit
            this.failure.captured = this.applying || this.verifying ? [] : [...this.pending];
            // a failure inside a Univer callback is announced, so that the next flush reports it (REQ-AD67)
            if (callback && !this.applying) this.onDirty?.();
        } finally {
            this.working--;
        }
    }

    /**
     * Ask to be called back once the reports due have come (`CaptureOptions.later`, ASM-AD1): a mutation registered
     * before the call was asked for and not reported by then was cut off (a listener before the capture's threw, or
     * the mutation did) and never will be.
     */
    private arm(): void {
        if (this.armed || this.applying) return;
        this.armed = true;
        const upTo = this.seq;
        (this.opts.later ?? afterReports)(() => this.lapse(upTo));
    }

    private lapse(upTo: number): void {
        this.armed = false;
        if (this.over || this.subscriptions.length === 0) return;
        let waiting = false;
        for (const rec of this.inflight) {
            if (rec.seq <= upTo) {
                rec.late = true;
                this.lateMarked = true;
            } else waiting = true;
        }
        if (waiting) this.arm();
        this.guard(() => this.signal());
    }

    /** As `arm`, for the mutations awaiting their report (`awaitReport`, `lateReports`, REQ-AD151). */
    private armReports(): void {
        if (this.reportsArmed || this.applying) return;
        this.reportsArmed = true;
        const upTo = this.seq;
        (this.opts.later ?? afterReports)(() => this.reportsLapse(upTo));
    }

    private reportsLapse(upTo: number): void {
        this.reportsArmed = false;
        if (this.over || this.subscriptions.length === 0) return;
        // a mutation registered after the call was asked for waits for the next one (its report may still come)
        if ([...this.awaiting.values()].some((w) => w.seq > upTo)) this.armReports();
        this.lateReports(upTo);
        this.guard(() => this.signal());
    }

    /**
     * A mutation capture heard, about to run: its report is waited for (`lateReports`, REQ-AD151). Not capture's own
     * writes, nor what remote operations write (synchronous mutations, checked against the model after them), nor what
     * does not concern the workbook or the engine.
     */
    private awaitReport(info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): void {
        // not capture's own quiet writes: should their report be skipped (R14A-B7), what `after` does late for them finds
        // nothing changed (they write the model's form or the engine's results); a guard, equivalent where tested
        if (info.type !== CommandType.MUTATION || this.applying || this.muted) return;
        const engine = info.id === CALCULATION_START || info.id === CALCULATION_NOTIFICATION || info.id === SET_ARRAYS || info.id === CALCULATION_RESULT;
        if (!engine && ((info.params as Params | undefined)?.unitId !== this.h.unitId || options?.syncOnly)) return;
        this.awaiting.set(info, { info, options, seq: ++this.seq, ends: this.ends, starts: this.starts });
        this.armReports();
    }

    /**
     * Univer looks a calculation's start up, before any before-listener runs (REQ-AD209): when capture's before-listener has
     * not heard it by the next microtask, a before-listener ordered before capture's cancelled it (04 §4 item 9 allows a
     * host to cancel, ASM-AD150), and the engine's trigger service, which counts the calculation as going on from just
     * before it executes the start (ASM-AD151), starts none again, forced or not: the author's formulas would keep their
     * values at rest, silently (the family probe of R20A-A1, `B0`). A run is due: its pass waits for a start that never
     * comes, and the engine counts as stuck (REQ-AD145), which the host is told (`onStuck`; 04 §4 item 8).
     */
    private startLooked(): void {
        if (this.over) return;
        const heard = this.starts;
        queueMicrotask(() => {
            if (this.over || this.failure !== undefined || this.starts !== heard) return;
            this.stable.needUnlessStopped();
        });
    }

    /** The engine gave a sign (REQ-AD145): a calculation started, or a notification of one came (its progress or its end). */
    private engineSign(info: Readonly<ICommandInfo>): void {
        if (info.id === CALCULATION_NOTIFICATION && typeof (info.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState === 'number') this.ends++;
        this.stable.sign();
    }

    /**
     * The mutations registered up to `upTo` whose report never came (R13A-A2: a listener before capture's went away while
     * Univer called the report listeners, or one threw, or the mutation did; ASM-AD104): what their report does is done
     * now, in their order (REQ-AD151). A structure or exclusive mutation is the late record `lapse` marked: its sheet is
     * compared whole (`escalate`). A calculation's start whose calculation ended meanwhile starts a run anew, as the run
     * waits for a start that came and went. Each done here is reported (`reported`): should its report come after all
     * (only late, not skipped: a host's `later` that runs before Univer's reports, against ASM-AD1), it is not done twice
     * (R14A QA4). Not a structure or exclusive one: its record waits for its report, or for `lapse`; what its report does
     * in Univer and for the engine (`effects`) is done here all the same, once (REQ-AD199).
     */
    private lateReports(upTo: number): void {
        const calculations = this.calculations;
        let edited = false;
        for (const [key, w] of this.awaiting) {
            if (w.seq > upTo) continue;
            this.unawait(key);
            const info = w.info;
            if (!STRUCTURE.has(info.id) && !this.inflight.some((r) => r.info === info)) this.reported.add(info);
            // a local edit of the workbook whose report never came (REQ-AD207): see below
            if (this.skippedEdit(info, w.options)) edited = true;
            this.guard(() => {
                if (info.id === CALCULATION_START || info.id === CALCULATION_NOTIFICATION) {
                    this.engineSign(info);
                    if (info.id === CALCULATION_START && this.ends !== w.ends) {
                        this.stable.needUnlessStopped();
                        return;
                    }
                }
                // the engine's results whose report did not come (REQ-AD212): the engine executes them with `executeCommand`,
                // whose listeners run a few microtasks after the call, so a host's `later` that runs before Univer's reports
                // finds them late, not cut off; a later task tells (ASM-AD1)
                if (info.id === CALCULATION_RESULT) {
                    setTimeout(() => {
                        if (!this.over && !this.resultsHeard.has(info)) this.guard(() => this.resultsCut());
                    }, 0);
                    return;
                }
                // a structure or exclusive mutation's record is compared whole (`lapse`, `escalate`); what its report does in
                // Univer and for the engine is done now all the same (REQ-AD199: else the full calculation of REQ-AD192 never came)
                if (STRUCTURE.has(info.id) || this.inflight.some((r) => r.info === info)) {
                    this.effects(info, w.options);
                    return;
                }
                this.after(info, w.options);
                // a calculation's end whose report never came, and no start heard since (REQ-AD209): the engine's trigger
                // service may not have had it either, and would start no calculation again
                if (info.id === CALCULATION_NOTIFICATION && w.starts === this.starts) this.endSkipped(info);
            });
        }
        // the report of a local edit was cut off: a host's `onCommandExecuted` listener ordered before the engine's trigger
        // service threw on it (04 §4 item 6), and Univer called no later listener, the trigger service's included (ASM-AD149),
        // which turns the edit into the engine's work (R20A-A1: the author's formulas kept the values of before at rest,
        // every other client computed the new ones). Which listeners it cut off is not known here, nor is what the trigger
        // service would have made of it: a full calculation computes every formula anew, once per pass, unless what was done
        // late for a structure mutation, a sheet inserted or removed asked for one already (REQ-AD192, REQ-AD93), or a run of
        // the stable result is due, which computes every formula from no state at rest (REQ-AD122). A rename is no such edit
        // (`skippedEdit`)
        if (edited && this.calculations === calculations && !this.stable.runDue) this.guard(() => this.quietly(() => this.recalculate()));
    }

    /**
     * Whether a mutation whose report never came is a local edit of the workbook (REQ-AD207): a document mutation of this
     * unit, not announced only (`syncOnly`), not the engine's results, not a height Univer measured, not one of the
     * adapters' own writes (those `awaitReport` does not wait for), not a rename of a sheet or of the workbook: the formula
     * plugin makes no work for the engine of either (ASM-AD39, ASM-AD86), so a cut report of one cost the engine nothing,
     * and the full calculation or the run a rename asks for is decided at the flush from what goes out (REQ-AD235:
     * REQ-AD93, REQ-AD134). Counted here, a report only late asked for a full calculation before the flush and the flush
     * for another (the coordinator's RT4, REQ-AD163).
     */
    private skippedEdit(info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): boolean {
        if (info.type !== CommandType.MUTATION || !isDocumentMutation(info.id) || info.id === M.rowAutoHeight) return false;
        if (info.id === CALCULATION_START || info.id === CALCULATION_NOTIFICATION || info.id === SET_ARRAYS) return false;
        if (info.id === M.setName || info.id === M.setWorkbookName) return false;
        const p = (info.params ?? {}) as Params;
        return p.unitId === this.h.unitId && !options?.syncOnly && !options?.applyFormulaCalculationResult;
    }

    /**
     * The engine's results of a calculation whose report never came (REQ-AD212): a host's `onCommandExecuted` listener
     * ordered before the sheets plugin's, which writes the results into the cells (ASM-AD149), threw on them with Univer's
     * own cancellation, which the engine's unawaited call swallows, so the calculation ended as usual and the cells kept
     * the values of before, silently (the author's `=A1+1` 2, every other client 6). What the sheets plugin's listener does
     * with the results is not done here (it writes them through the engine's own conversions); a full calculation computes
     * them again, once. Should the results of that one be cut off too, the engine's results do not reach this Univer's
     * cells: the engine counts as stuck (REQ-AD145), which the host is told (`onStuck`), not a calculation after another.
     * Nothing while the procedure is stopped (a parked editor, REQ-AD200): it computes nothing, as a bare Univer whose
     * host's listener threw shows the values of before too; the run its return makes due computes every formula.
     */
    private resultsCut(): void {
        if (this.stable.stopped) return;
        this.resultsLost++;
        if (this.resultsLost === 1) {
            this.quietly(() => this.recalculate());
            return;
        }
        this.stable.lost('the formula engine\'s results did not reach the cells of the workbook twice in a row (a listener ordered before the sheets plugin\'s cut their report off): this Univer will not show the workbook\'s formulas computed; make a new Univer for the document (04 REQ-AD212)');
    }

    /**
     * A calculation's end whose report never came (REQ-AD209): when the engine's trigger service did not have it either (a
     * host's `onCommandExecuted` listener ordered before it threw on the end, ASM-AD149), it still counts the calculation
     * as going on and starts none again, forced or not (ASM-AD151): every later edit left the author's formulas as they
     * were. What its listener does with the end is done now (`triggerEnded`); with a trigger of another shape, a run is
     * due, whose pass waits for a start that never comes, and the engine counts as stuck (REQ-AD145): reported, not silent.
     */
    private endSkipped(info: Readonly<ICommandInfo>): void {
        const verdict = triggerEnded(this.h.engine, info.params);
        if (verdict === 'unknown') this.stable.needUnlessStopped();
    }

    /**
     * A mutation heard and marked (`before`), not refused, about to be executed (REQ-AD172): flagged on its `awaiting` entry
     * until its report comes (`unawait`) or is done late (`lateReports`). The engine's own mutations mark nothing of the
     * workbook and are not flagged.
     */
    private markUnrun(info: Readonly<ICommandInfo>): void {
        const w = this.awaiting.get(info);
        if (!w || info.id === CALCULATION_START || info.id === CALCULATION_NOTIFICATION || info.id === SET_ARRAYS || info.id === CALCULATION_RESULT) return;
        w.unrun = true;
    }

    /** The report of `key` came (or is done late): no longer awaited. */
    private unawait(key: object): void {
        this.awaiting.delete(key);
    }

    /**
     * Whether a mutation capture heard and marked has not been executed by Univer yet (REQ-AD172): its call is still in its
     * lookup and before-listeners or in its handler (`Execution.unexecuted`, ASM-AD130). One whose call returned or threw
     * without its report (cut off: a listener before capture's threw, or its handler did) is not: its report never comes,
     * and what it did, if anything, is in the workbook. Without the execution followed (a host's command service not of
     * 1.6.3's shape, LIM-AD50), a flagged mutation counts until its report or its late work.
     */
    private holding(): boolean {
        for (const w of this.awaiting.values()) {
            if (w.unrun && (this.execution === undefined || this.execution.unexecuted(w.info.params))) return true;
        }
        return false;
    }

    /**
     * A mutation Univer executed without capture's before-listener (R13A-A2; ASM-AD104: a listener before it went away
     * while Univer called them), reported now: it is marked from its parameters as `before` marks it, where nothing of
     * `before` had to see the workbook before Univer changed it; otherwise capture fails with its own reason, after
     * settling what it can, so that the session loads the workbook again: never silently (REQ-AD150). Univer's report
     * comes after the mutation and before any other of the same command runs (ASM-AD1), so nothing else moved meanwhile.
     */
    private unheard(info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): void {
        if (info.type !== CommandType.MUTATION) return;
        if (info.id === SET_ARRAYS) {
            this.before(info, options);
            return;
        }
        const p = (info.params ?? {}) as Params;
        // capture's own quiet writes (`muted`) included: a host's one-shot can skip capture's listeners on one of them too
        // (R14A-B7); they are `fromCollab` or `onlyLocal`, of the model's form or the engine's results, so `lateRisk` gives
        // no reason and `before` returns at once for them: a guard, equivalent where tested (adapters.r14b.test.ts)
        if (p.unitId !== this.h.unitId || options?.syncOnly || this.muted) return;
        // begun before capture followed Univer: an `executeCommand` of a mutation in flight at attach, whose handler ran
        // within that call, before the attach (ASM-AD114), so its effect is in the workbook capture read then, or in what a
        // load replaced since; only its report comes now. Not one capture missed (REQ-AD150 item 3, R14A-A5)
        if (this.execution !== undefined && !this.execution.began(info.params)) return;
        const why = this.lateRisk(info, options, p);
        if (why) {
            // what was edited before is settled first, as at a stop (REQ-AD131): it goes with the failure (REQ-AD59)
            for (const rec of this.inflight) rec.late = true;
            this.lateMarked = true;
            this.escalate();
            this.settle();
            throw new AdapterError('capture-failed', `Univer executed mutation ${info.id} on the workbook without calling capture's listener first (a listener before it went away during Univer's call, 04 ASM-AD104), and ${why}: capture cannot tell what it changed; the workbook must be loaded again (REQ-AD150)`, { mutation: info.id });
        }
        this.before(info, options, true);
    }

    /**
     * Why a mutation executed without capture's before-listener cannot be marked after the fact (`unheard`); undefined
     * when it can. Everything `before` does before Univer executes a mutation and that depends on the workbook as it was:
     * a refusal (REQ-AD79, REQ-AD149), the engine's results kept to formulas (REQ-AD64, REQ-AD70), a value written into a
     * member of a shared formula or a group's cells moved or removed (REQ-AD89, REQ-AD90), cells moved while the engine
     * calculates (REQ-AD105), stale cells beyond a count that grows (R2A-6), a sheet's removal not yet reported
     * (REQ-AD88), a mutation with no rule (04 §7 #5), the calculation settings (REQ-AD99); round 14 (R14A-A3, R14A-A4):
     * the results on formula cells a write keeps formulas (REQ-AD78, `resultsOn`), and a structure mutation whose counts
     * before it are not rebuilt (`countsBefore`). What `before` reads otherwise is rebuilt: the rows shown are told to the
     * engine whole, the counts are rebuilt (04 §5, REQ-AD150); the cells of a style command's write are noted from its
     * parameters (`noteStyled`, REQ-AD235).
     */
    private lateRisk(info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined, p: Params): string | undefined {
        const id = info.id;
        const sheet = typeof p.subUnitId === 'string' ? p.subUnitId : undefined;
        if (options?.applyFormulaCalculationResult) {
            if (id !== M.setRangeValues || sheet === undefined || !isObject(p.cellValue as Json)) return undefined;
            const cells = worksheetOf(this.h, sheet)?.getCellMatrix();
            for (const [r, row] of Object.entries(p.cellValue as Record<string, unknown>)) {
                if (!isObject(row as Json)) continue;
                for (const [c, write] of Object.entries(row as Record<string, unknown>)) {
                    const live = cells?.getValue(Number(r), Number(c)) as JsonObject | undefined | null;
                    if (!live || !isFormulaContent(live) || !isObject(write as Json) || Object.keys(write as object).some((k) => !RESULT_KEYS.has(k))) return 'the formula engine wrote more than results onto formulas';
                }
            }
            return undefined;
        }
        if (this.applying || !isDocumentMutation(id) || id === M.rowAutoHeight) return undefined;
        const refused = this.refusal(info, options);
        if (refused && !STRUCTURE.has(id) && id !== M.insertSheet) return `capture would have refused it (${refused.reason})`;
        if (id === SET_CALCULATION_SETTINGS) return 'it may have changed the calculation settings, which are not replicated';
        // the results the engine wrote on formula cells the write leaves formulas (a style, a border), which `before` keeps
        // from before the write (REQ-AD78): changed already, by a number format (ASM-AD28), and not known (R14A-A4)
        if (id === M.setRangeValues && sheet !== undefined && !options?.onlyLocal && this.resultsOn(sheet, p.cellValue).size > 0) return 'it wrote onto formula cells that hold a result, which capture keeps from before the write';
        if (options?.onlyLocal || options?.fromCollab || options?.fromChangeset) return undefined;
        const grouped = (at: string | undefined, matrix: unknown): boolean => {
            if (at === undefined || !isObject(matrix as Json)) return false;
            const cells = worksheetOf(this.h, at)?.getCellMatrix();
            const shadow = this.shadow.sheets.get(at);
            for (const [r, row] of Object.entries(matrix as Record<string, unknown>)) {
                if (!isObject(row as Json)) continue;
                for (const c of Object.keys(row as object)) {
                    const live = cells?.getValue(Number(r), Number(c)) as { si?: unknown } | undefined | null;
                    const had = shadow?.cells.get(Number(r))?.get(Number(c))?.c as { si?: unknown } | undefined;
                    if ((typeof live?.si === 'string' && live.si !== '') || (typeof had?.si === 'string' && had.si !== '')) return true;
                }
            }
            return false;
        };
        switch (id) {
            case M.setRangeValues:
                return grouped(sheet, p.cellValue) ? 'it wrote cells of a shared formula' : undefined;
            case M.moveRange: {
                const from = p.from as { subUnitId?: string; value?: unknown } | undefined;
                const to = p.to as { subUnitId?: string; value?: unknown } | undefined;
                if (this.computing) return 'it moved cells while the engine calculated';
                return grouped(from?.subUnitId, from?.value) || grouped(to?.subUnitId, to?.value) ? 'it moved cells of a shared formula' : undefined;
            }
            case M.insertSheet: {
                const target = (p.sheet as { id?: unknown } | undefined)?.id;
                return typeof target === 'string' && this.shadow.sheets.has(target) ? 'it inserted a sheet under the id of one whose removal was not reported' : undefined;
            }
            case M.rowCount:
            case M.colCount: {
                const shadow = sheet !== undefined ? this.shadow.sheets.get(sheet) : undefined;
                const n = id === M.rowCount ? p.rowCount : p.columnCount;
                return shadow && typeof n === 'number' && n > (id === M.rowCount ? shadow.rowCount : shadow.colCount) ? 'it made a sheet larger, where stale cells may have come into view' : undefined;
            }
            default:
                break;
        }
        if (STRUCTURE.has(id)) {
            if (this.computing) return 'it moved cells while the engine calculated';
            // the groups of the cells removed (`noteRemoved`), in the shadow or in Univer (R14A-A4: in Univer, the cells now
            // where the removed ones were are read after the fact)
            if ((id === M.removeRows || id === M.removeCol) && sheet !== undefined && this.sharedOn(sheet)) return 'it removed cells of a sheet with shared formulas';
            if (sheet !== undefined && this.countsBefore(id, p, sheet) === undefined) return 'the counts of its sheet before it are not those its parameters give';
            return undefined;
        }
        const ruled = id === M.setRowData || id === M.setColData || id === M.addMerge || id === M.removeMerge || id === M.setWorkbookName || SHEET_LIST.has(id)
            || ROW_AXIS.has(id) || COL_AXIS.has(id) || SHEET_PROP_MUTATIONS[id] !== undefined || WHOLE_SHEET.has(id);
        return ruled ? undefined : 'capture has no rule for it';
    }

    private sheetTouched(id: string): Touched {
        let t = this.touched.get(id);
        if (!t) {
            t = emptyTouched();
            this.touched.set(id, t);
        }
        return t;
    }

    private signal(): void {
        if (!this.applying && this.dirty) this.onDirty?.();
    }

    /**
     * Check an operation and apply it to the shadow (REQ-AD62, R2A-14): capture never emits what the model refuses.
     * `at` puts it before operations already pending; the caller makes sure it is valid there as well.
     */
    private emit(op: Op, at = this.pending.length): void {
        const why = validateOp(op) ?? precheck(this.shadow, op) ?? limitCheck(this.shadow, op);
        if (why) throw new AdapterError('capture-failed', `capture produced an invalid ${op.t} operation: ${why}`, { op });
        this.pending.splice(at, 0, op);
        if (op.t === 'exclusive') this.chainBefore.set(op, this.shadow.opaque.get(chainKeyExclusive(op.sheet)));
        if (op.t === 'sheet.insert') this.gens.set(op.sheet, (this.gens.get(op.sheet) ?? 0) + 1);
        applyOp(this.shadow, op);
    }

    /** The instance of sheet `id` the shadow holds now (`gens`); undefined when it holds none. */
    private gen(id: string | undefined): number | undefined {
        return id !== undefined && this.shadow.sheets.has(id) ? (this.gens.get(id) ?? 0) : undefined;
    }

    /**
     * A mutation whose effect the model does not admit, about to be executed as a local edit: it is refused before
     * Univer executes it (REQ-AD79, REQ-AD86, ASM-AD29), so that neither Univer nor its plugins do any of it (an
     * insertion command's formula updates run after its insertion, which then fails, and are never executed). The rules
     * are every rule of the model's limits (`limitCheck`) and preconditions (`precheck`, `validateOp`) a local
     * mutation can break in a way capture could only fail on: a row or column insertion past MAX_ROWS or MAX_COLS; a
     * removal that leaves no row or no column; a count set past the maximum or below 1; a sheet past MAX_SHEETS, with
     * counts out of range, or under an id the model does not take (`isSheetId`); the removal of the last sheet. Judged
     * on Univer's counts, which are the ones the mutation acts on. A workbook name the model does not take is refused too.
     * Never throws.
     */
    private refusal(info: Readonly<ICommandInfo>, options?: IExecutionOptions): Refusal | undefined {
        if (info.type !== CommandType.MUTATION || this.applying || this.muted || this.failure || options?.syncOnly) return undefined;
        const p = (info.params ?? {}) as Params;
        if (p.unitId !== this.h.unitId) return undefined;
        const id = info.id;
        const sheet = typeof p.subUnitId === 'string' ? p.subUnitId : undefined;
        try {
            // cell values Univer's own dirty-range controller throws on, after which its engine never computes again
            // (REQ-AD149, ASM-AD101, reviewer B's QB3): in `set-range-values`, and in both matrices of `move-range` (round
            // 13, reviewer A's QA2, ASM-AD101). Univer's command makes such a matrix of `{ ref }` alone, which it does not
            // take for a cell
            const moved = id === M.moveRange ? [(p.from as { value?: unknown } | undefined)?.value, (p.to as { value?: unknown } | undefined)?.value] : [];
            if ((id === M.setRangeValues && brokenRows(p.cellValue)) || moved.some(brokenRows)) return { mutation: id, sheet, reason: 'cell values must be rows of cells by row index' };
            if (STRUCTURE.has(id)) {
                const ws = sheet !== undefined ? worksheetOf(this.h, sheet) : undefined;
                const op = ws ? structureOp(id, p, sheet!) : undefined;
                // range ends that are no indexes in order (2.5, NaN, Infinity, a text): Univer would act on them as it
                // could (an insertion up to Infinity never ends), and capture could only fail (REQ-AD100, R7A-B6)
                if (ws && op === undefined) return { mutation: id, sheet, reason: 'range ends must be indexes in order' };
                if (!op || op === 'noop' || op.t === 'rows.move' || op.t === 'cols.move') return undefined;
                const rows = isRowAxis(op);
                const count = rows ? ws!.getRowCount() : ws!.getColumnCount();
                if (op.t === 'rows.insert' || op.t === 'cols.insert') {
                    if (count + op.n > (rows ? MAX_ROWS : MAX_COLS)) return { mutation: id, sheet, op, reason: rows ? 'too many rows' : 'too many columns' };
                    // the merges it grows (02 §4.5) would weigh more than the model's bound (REQ-M55, REQ-AD174)
                    if (mergesOver(modelMerges(ws!), [], op)) return { mutation: id, sheet, op, reason: TOO_MANY_MERGED };
                    return undefined;
                }
                if (op.t === 'rows.remove' || op.t === 'cols.remove') {
                    if (count - op.n >= 1) return undefined;
                    return { mutation: id, sheet, op, reason: rows ? 'a sheet must keep at least one row' : 'a sheet must keep at least one column' };
                }
                return undefined;
            }
            if (id === M.rowCount || id === M.colCount) {
                const rows = id === M.rowCount;
                const n = rows ? p.rowCount : p.columnCount;
                // a count that is no whole number (2.5, NaN, ±Infinity, a text): the model's counts are whole numbers,
                // and capture could only fail on it (REQ-AD100, R7A-A5, B6)
                if (typeof n !== 'number' || !Number.isInteger(n)) return { mutation: id, sheet, reason: rows ? 'row count must be a whole number' : 'column count must be a whole number' };
                if (n > (rows ? MAX_ROWS : MAX_COLS)) return { mutation: id, sheet, reason: rows ? 'too many rows' : 'too many columns' };
                if (n < 1) return { mutation: id, sheet, reason: rows ? 'a sheet must keep at least one row' : 'a sheet must keep at least one column' };
                return undefined;
            }
            if (id === M.insertSheet) {
                const wb = workbookOf(this.h);
                if (wb.getSheetOrders().length >= MAX_SHEETS) return { mutation: id, reason: 'too many sheets' };
                const raw = (p.sheet ?? {}) as { id?: unknown; rowCount?: unknown; columnCount?: unknown };
                const target = typeof raw.id === 'string' ? raw.id : undefined;
                // the model's own words (`validateOp`): an id it does not take could only make capture fail (R6A-B4)
                if (target !== undefined && !isSheetId(target)) return { mutation: id, reason: 'sheet must be a string of length 1-128' };
                // counts given and no whole numbers in range (2.5, NaN, a text) as well (REQ-AD100, R7A-A6, B7)
                const count = (n: unknown, max: number) => n === undefined || (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max);
                if (!count(raw.rowCount, MAX_ROWS)) return { mutation: id, sheet: target, reason: 'sheet row count out of range' };
                if (!count(raw.columnCount, MAX_COLS)) return { mutation: id, sheet: target, reason: 'sheet column count out of range' };
                // the merges of the new sheet (a copy of a sheet included) over the model's bound, as the model weighs a
                // `sheet.insert`'s raw (02 REQ-M55, REQ-AD174)
                const listed = (p.sheet as { mergeData?: unknown } | undefined)?.mergeData;
                if (Array.isArray(listed)) {
                    let w = 0;
                    for (const x of listed) {
                        const r = rectFromRange(x as Json);
                        if (r && rectArea(r) >= 2) w += mergeWeight(r);
                    }
                    if (w > MAX_MERGE_WEIGHT) return { mutation: id, sheet: target, reason: TOO_MANY_MERGED };
                }
            }
            if (id === M.addMerge && sheet !== undefined) {
                // merges that would make the sheet's merges weigh more than the model's bound (02 REQ-M55, REQ-AD174): refused
                // before Univer builds its cache for them (about 28 bytes a cell, LIM-AD55), as the server would refuse them
                const ws = worksheetOf(this.h, sheet);
                if (ws && Array.isArray(p.ranges)) {
                    const added = extractSheet({ rowCount: ws.getRowCount(), columnCount: ws.getColumnCount(), mergeData: plainJson(p.ranges) as unknown as Json }).merges;
                    if (mergesOver(modelMerges(ws), added)) return { mutation: id, sheet, reason: TOO_MANY_MERGED };
                }
            }
            if (id === M.setWorkbookName) {
                // a name the model does not take: longer than 1024 characters, or no text at all (REQ-AD100, R7A-A7)
                const why = typeof p.name === 'string' ? validateOp({ t: 'book.set', props: { name: p.name } }) : 'workbook name must be a text';
                if (why) return { mutation: id, reason: why };
            }
            if (id === M.setName && sheet !== undefined) {
                // a name that is no text at all: the model has no form of it (REQ-AD100)
                if (typeof p.name !== 'string') return { mutation: id, sheet, reason: 'sheet name must be a text' };
                // executed by a command (`executorOf`, REQ-AD158; not Univer's `trigger`, which a command cut short leaves
                // on later mutations, R14A-A1): a sheet name the model does not take (`validateOp`), or one another sheet
                // has, by the model's fold (02 INV-M4, REQ-M49), is refused before the rename runs, so that the formula
                // plugin's rewrites of the formulas that name the sheet, which the command executes after the rename, never
                // run (REQ-AD101, R7A-A4). A rename mutation executed alone (by an application, a replay) rewrites nothing:
                // its name is repaired as before (REQ-AD65)
                if (this.execution?.executorOf(info.params) !== undefined) {
                    const why = validateOp({ t: 'sheet.set', sheet: 's', props: { name: p.name } });
                    if (why) return { mutation: id, sheet, reason: why };
                    const wb = workbookOf(this.h);
                    const own = wb.getSheetBySheetId(sheet);
                    if (own && wb.getSheets().some((ws) => ws !== own && sameName(ws.getName(), p.name))) return { mutation: id, sheet, reason: 'sheet name already in use' };
                }
            }
            if (id === SET_CALCULATION_SETTINGS) {
                // the workbook's calculation settings are no replicated state (04 §1.1): a change of them would show on the
                // author only (REQ-AD99, R7A-A1). Setting them to what they are changes nothing and runs.
                const now = workbookOf(this.h).getCalculationSettings();
                const next = normalizeWorkbookCalculationSettings(p.settings as never);
                if (JSON.stringify(now) !== JSON.stringify(next)) return { mutation: id, reason: 'the calculation settings of the workbook are not replicated' };
            }
            if (id === M.removeSheet) {
                // the command does not run on the last sheet (sheets 1.6.3 `RemoveSheetCommand`); its mutation does
                const wb = workbookOf(this.h);
                if (sheet !== undefined && wb.getSheetBySheetId(sheet) && wb.getSheets().length <= 1) return { mutation: id, sheet, reason: 'cannot remove the last sheet' };
            }
        } catch {
            // whatever Univer holds that cannot be judged here is left to the capture, which fails loudly on it
        }
        return undefined;
    }

    private touchCells(id: string, matrix: unknown): void {
        if (!isObject(matrix as Json)) return;
        const t = this.sheetTouched(id);
        for (const r of Object.keys(matrix as object)) {
            const row = (matrix as Record<string, unknown>)[r];
            if (!isObject(row as Json)) continue;
            let set = t.cells.get(Number(r));
            if (!set) t.cells.set(Number(r), (set = new IndexSet()));
            for (const c of Object.keys(row as object)) set.add(Number(c));
        }
    }

    private touchAxis(id: string, rows: boolean, ranges: unknown): void {
        const t = this.sheetTouched(id);
        const list = Array.isArray(ranges) ? ranges : ranges ? [ranges] : [];
        for (const r of list as IRange[]) {
            const from = rows ? r.startRow : r.startColumn;
            const to = rows ? r.endRow : r.endColumn;
            if (!Number.isInteger(from) || !Number.isInteger(to) || to - from > 1_000_000) {
                t.all = true;
                continue;
            }
            (rows ? t.rows : t.cols).addRange(from, to + 1);
        }
    }

    /** Every sheet in the scope of a mutation (the named one, or all of them) is compared whole. */
    private touchScope(sheet: string | undefined): void {
        if (sheet !== undefined && this.shadow.sheets.has(sheet)) this.sheetTouched(sheet).all = true;
        else for (const sid of this.shadow.order) this.sheetTouched(sid).all = true;
        this.bookProps = true;
    }

    /**
     * Univer is about to execute a mutation: mark where to look, before anything can interfere. `late`: Univer executed it
     * already, without capture's before-listeners (`unheard`, REQ-AD150): what is read of the workbook as it was before
     * is rebuilt (`countsBefore`; every cell and row of the write told to the engine, R14A-A3, R14A-A4), or `lateRisk` gave
     * a reason and this is not called.
     */
    private before(info: Readonly<ICommandInfo>, options?: IExecutionOptions, late = false): void {
        if (info.type !== CommandType.MUTATION) return;
        if (info.id === CALCULATION_START) {
            // the engine computes from here (REQ-AD208): known in capture's before-listener, which no host listener can skip
            // (a before-listener that throws cancels the start, ASM-AD150), and not only in its report, which a host's
            // listener can cut off (R20A-A2): the blanks of a command in the calculation are taken back (REQ-AD201 item 1)
            this.computing = true;
            this.starts++;
            // the values `ownResults` took from cells the tick left as the model holds them, put back before the engine reads
            // the workbook (FOLLOWUP-C2b); the engine computes with the members' values `orphanResults` took: from here they
            // stay taken (R28A-C2)
            if (this.taken.size) {
                const all = [...this.taken];
                this.taken.clear();
                this.quietly(() => {
                    for (const [s, list] of all) ownBack(this.h, s, list);
                });
            }
            this.orphaned.clear();
            return;
        }
        if (info.id === SET_ARRAYS) {
            // the engine's array state is no longer cleaned here (REQ-AD92, retired in round 9, step 5): an array whose primary
            // holds no formula any more only changes what the engine shows before rest; a workbook whose state holds one
            // is order-dependent, and the run at rest starts from no array state (REQ-AD117, REQ-AD122)
            // the whole state, which this mutation sets (ASM-AD46): what `dropArrays` starts from (REQ-AD104); taken again
            // when it has been executed, which may be a few awaits later (ASM-AD49)
            const state = info.params as ArrayState | undefined;
            if (state) this.arrays = { arrayFormulaRange: state.arrayFormulaRange, arrayFormulaCellData: state.arrayFormulaCellData };
            // set by a calculation, just before its results: the ranges of the arrays it found blocked (REQ-AD106)
            if (options?.fromFormula) this.blocked = blockedRanges(this.h, info.params);
            this.stable.activity();
            return;
        }
        const p = (info.params ?? {}) as Params;
        // not addressed to this workbook (no unit at all, or another one), or announced without being executed here
        if (p.unitId !== this.h.unitId || options?.syncOnly) return;
        const id = info.id;
        // the engine's results, a row height Univer measured, and what carries no document state are no edit; anything
        // else of the workbook ends a run of the stable result (REQ-AD121)
        if (options?.applyFormulaCalculationResult || id === M.rowAutoHeight || !isDocumentMutation(id)) this.stable.activity();
        else {
            // a write of values only leaves what the formulas read as it is; anything else may change it (a formula written,
            // moved or removed, a sheet renamed, inserted or removed, a name): read again at the next question
            const at = typeof p.subUnitId === 'string' ? p.subUnitId : undefined;
            const values = id === M.setRangeValues && !Unread.writesFormula(this.h, at, p.cellValue);
            if (!values) this.reads.dirty();
            // an edit of cells no formula reads, outside every array, leaves the stable result as it is: no run for it
            // (REQ-AD211, R20A-B2)
            this.stable.edit(values && this.reads.unread(this.h, at, p.cellValue, this.arrays));
            // a formula the engine does not keep up to date after edits makes every edit bring a run (REQ-AD133, REQ-AD134)
            if (bringsRuns(p)) this.stable.unfollowed();
        }
        const sheet = typeof p.subUnitId === 'string' ? p.subUnitId : undefined;
        // a local rename to the name the sheet has (P26A-E2): nothing here. No full calculation follows a local rename (the
        // flush decides from what goes out, REQ-AD235), and the formula plugin's writes after it (every formula that names
        // the sheet written again with the same text) are left as they are: the calculation they bring takes every text
        // member in (REQ-AD234), so it computes what the others show. Round 26 took out `unchangedOut`, which took the cells
        // such a write leaves as they are out of every write of the call: a host's own command that renames a sheet to its
        // name and writes a cell in the same call lost that write on the author alone (R26A-F7)
        if (options?.applyFormulaCalculationResult) {
            // formula results are not replicated (REQ-AD64); what would land elsewhere than on a formula is dropped
            if (id === M.setRangeValues && sheet !== undefined && !this.muted) this.keepResultsOnFormulas(sheet, p);
            return;
        }
        if (this.muted) return;
        // a local count set or sheet move: the area rule's verdicts judged at the flush that follows (`outgoing`, REQ-AD183,
        // REQ-AD235), noted here and not at the report, which a host's flush can come before (R27A-B3: the move went out at
        // such a flush, unjudged, and the report's note waited for a flush that nothing asked for)
        if (EXTENTS.has(id) && !this.applying) this.judgeLater = true;
        switch (id) {
            case M.setRangeValues: {
                this.gap(sheet);
                // a value the host writes over a text `f` wins, as the facade's write and a peer's whole cell do: the write
                // itself takes the cell's `f` and `si` away (REQ-AD224, R25A-B3's remaining loss). First, so that everything
                // below and Univer see the write as executed
                if (sheet && !this.applying && !late && !options?.onlyLocal && !options?.fromCollab && !options?.fromChangeset) valueWins(this.h, sheet, p.cellValue);
                // the formula plugin's rewrite of a local write's cells, executed from that write's before-listener, ahead of
                // capture's (ASM-AD163: `v` and `t` taken off each cell with an `f` or an `si`): the cells as they are now, before
                // it, kept for that write's judgement just below (R27A-E2)
                const rewritten = options?.onlyLocal && options?.fromFormula ? this.execution?.rewriteOf(p) : undefined;
                if (rewritten && sheet && !this.applying && !late) this.keepRewritten(rewritten, sheet, p.cellValue);
                // the cells whose value or formula keys the write changes, as they are before it (before the formula plugin's
                // rewrite of them, kept just above when that ran: R27A-E2): only those can be left holding a value the model
                // does not (`ownResults` in `effects`); a style changes no cached result (P26A-F1), nor its undo
                const kept = this.rewrittenBefore.get(p);
                this.rewrittenBefore.delete(p);
                if (sheet && !this.applying && !late) this.valueKeysBefore.set(p, valueKeysChanged(this.h, sheet, p.cellValue, kept?.sheet === sheet ? kept.cells : undefined));
                // Univer's undo writes back its copy of each cell, the value the cell showed included: `ownResults` keeps it
                // on a member whose group has a formula cell (R27A-E2, FOLLOWUP-E3)
                if (sheet && !this.applying && !late && this.execution?.executorOf(info.params)?.id === UndoCommand.id) this.undoWrites.add(p);
                // the engine's blank on a cell of the write, taken back before Univer executes it: a write that carries no
                // value gives it a type (`mergeCellData`, ASM-AD47) and capture would hand it out as the user's empty text
                // (REQ-AD198, R18 QB1). A remote write takes it back in `apply` (REQ-AD80)
                if (sheet && !this.applying && !late) this.blanksUnder(sheet, p.cellValue);
                // Univer's undo of a write puts back its copy of the old cells, which carried the engine's blank when the
                // write came while the blank was there and the command's own take-back did not run (REQ-AD201 item 2)
                if (sheet && !this.applying && !late && this.execution?.executorOf(info.params)?.id === UndoCommand.id) this.blanksUndone(sheet, p.cellValue);
                if (sheet) this.touchCells(sheet, p.cellValue);
                // a local write the formula plugin keeps from the engine (a style command's): its cells noted for the flush that
                // hands them out, here, where they are marked, so that every flush that hands them out finds them noted: a
                // host's flush at the mutation's report included, which runs before capture's report listener (ASM-AD183).
                // Round 26 noted them at the report (`effects`): such a flush handed the `cells.set` out first, and the author
                // never told its engine of the cells every receiver is told of (R27A-B3, REQ-AD235)
                if (sheet && !this.applying && ENGINE_SKIPS.has(p.trigger as string)) this.noteStyled(sheet, p.cellValue);
                // the formula cells of groups the write names, local, the formula plugin's own or a remote one: a group that
                // loses one, or whose one changes, has its members told to the engine after it (REQ-AD228)
                if (sheet && !late) this.noteFormulas(p, sheet, p.cellValue);
                if (sheet && !this.applying && !options?.onlyLocal && !options?.fromCollab && !options?.fromChangeset) {
                    this.valuesIntoMembers(sheet, p.cellValue);
                    this.noteGroups(p, sheet, p.cellValue);
                }
                // the formula plugin's own local write that takes a shared formula's `si` away (after a row move, it writes
                // every primary as a plain formula, first this way: ASM-AD163): its group, noted before, loses the results
                // of its members if no primary is left (REQ-AD90, R23A-B2, REQ-AD223). By the plugin's write that follows,
                // the cell holds no `si` any more
                if (sheet && !this.applying && options?.onlyLocal && options?.fromFormula) this.noteUnshared(p, sheet, p.cellValue);
                if (sheet && !options?.onlyLocal) {
                    const results = this.resultsOn(sheet, p.cellValue);
                    if (results.size) this.resultsBefore.set(p, results);
                }
                break;
            }
            case M.moveRange: {
                const from = p.from as { subUnitId?: string; value?: unknown } | undefined;
                const to = p.to as { subUnitId?: string; value?: unknown } | undefined;
                if (this.computing && typeof from?.subUnitId === 'string') this.blanksBeforeMove(from.subUnitId);
                if (typeof from?.subUnitId === 'string') this.gap(from.subUnitId);
                if (typeof to?.subUnitId === 'string') this.gap(to.subUnitId);
                if (typeof from?.subUnitId === 'string') this.touchCells(from.subUnitId, from.value);
                if (typeof to?.subUnitId === 'string') this.touchCells(to.subUnitId, to.value);
                // the formula cells of groups the move takes away or writes over, on either side: Univer's redo of a primary's
                // move moves it out with its `si` and writes it in without (R24A-B2, REQ-AD228)
                if (!late) {
                    if (typeof from?.subUnitId === 'string') this.noteFormulas(p, from.subUnitId, from.value);
                    if (typeof to?.subUnitId === 'string') this.noteFormulas(p, to.subUnitId, to.value);
                }
                if (!this.applying && !options?.onlyLocal && !options?.fromCollab && !options?.fromChangeset) {
                    if (typeof from?.subUnitId === 'string') this.noteGroups(p, from.subUnitId, from.value);
                    if (typeof to?.subUnitId === 'string') this.noteGroups(p, to.subUnitId, to.value);
                }
                break;
            }
            case M.setRowData:
                this.gap(sheet);
                if (sheet && isObject(p.rowData as Json)) for (const k of Object.keys(p.rowData as object)) this.sheetTouched(sheet).rows.add(Number(k));
                // which of its rows are shown now: the engine is told of those that change (REQ-AD112)
                if (sheet && isObject(p.rowData as Json)) {
                    const rows = Object.keys(p.rowData as object).filter((r) => /^\d+$/.test(r));
                    this.rowsShownBefore.set(p, late ? new Map(rows.map((r) => [r, undefined])) : this.rowsShownNow(sheet, rows));
                }
                break;
            case M.setColData:
                this.gap(sheet);
                if (sheet && isObject(p.columnData as Json)) for (const k of Object.keys(p.columnData as object)) this.sheetTouched(sheet).cols.add(Number(k));
                break;
            case M.rowAutoHeight:
                // the measured automatic height is local (R2A-9); it would only matter if the model replicated it
                if (sheet && (ROW_PROP_KEYS as readonly string[]).includes('ah') && Array.isArray(p.rowsAutoHeightInfo)) {
                    this.gap(sheet);
                    for (const x of p.rowsAutoHeightInfo as { row: number }[]) this.sheetTouched(sheet).rows.add(x.row);
                }
                break;
            case M.addMerge:
            case M.removeMerge:
                if (sheet) this.sheetTouched(sheet).merges = true;
                break;
            case M.setWorkbookName:
                this.bookProps = true;
                break;
            default: {
                if (STRUCTURE.has(id)) {
                    this.gap(sheet);
                    if (this.computing && sheet !== undefined) this.blanksBeforeMove(sheet);
                    // the groups of the shared formulas whose cells go: a member left without its primary keeps the result
                    // its engine computed, which a fresh Univer does not hold (REQ-AD90; the simulation's seed 12051)
                    if (sheet !== undefined && (id === M.removeRows || id === M.removeCol)) this.noteRemoved(p, sheet, id === M.removeRows);
                    const ws = sheet !== undefined ? worksheetOf(this.h, sheet) : undefined;
                    // the counts before it: read now, or, executed already, rebuilt from its parameters (R14A-A3)
                    const was = late && sheet !== undefined ? this.countsBefore(id, p, sheet) : undefined;
                    this.inflight.push({ info, exclusive: false, sheet, rows: was?.rows ?? ws?.getRowCount() ?? Number.NaN, cols: was?.cols ?? ws?.getColumnCount() ?? Number.NaN, seq: ++this.seq, mark: this.pending.length, late: false, gen: this.gen(sheet) });
                    this.structureInFlight = true;
                    this.arm();
                } else if (SHEET_LIST.has(id)) {
                    if (id === M.insertSheet && !this.applying) this.removedUnreported(p);
                    this.sheetList = true;
                    if (id === M.setOrder && sheet !== undefined) this.moved.add(sheet);
                } else if (ROW_AXIS.has(id)) {
                    this.gap(sheet);
                    if (sheet) this.touchAxis(sheet, true, p.ranges);
                } else if (COL_AXIS.has(id)) {
                    this.gap(sheet);
                    if (sheet) this.touchAxis(sheet, false, p.ranges);
                } else if (SHEET_PROP_MUTATIONS[id]) {
                    // whatever Univer's options say (`onlyLocal` under freezeSync: false included): R2A-8
                    if (sheet) this.sheetTouched(sheet).props.add(SHEET_PROP_MUTATIONS[id]!);
                } else if (WHOLE_SHEET.has(id)) {
                    if (sheet === undefined) break;
                    if ((id === M.rowCount || id === M.colCount) && !this.applying) this.dropGhosts(sheet);
                    this.sheetTouched(sheet).all = true;
                } else if (!isDocumentMutation(id)) {
                    return;
                } else if (this.applying) {
                    // part of a remote operation, or a side effect of one: checked against the model afterwards (04 §7 #5)
                    this.touchScope(sheet);
                } else if (options?.onlyLocal || options?.fromCollab || options?.fromChangeset) {
                    return;
                } else {
                    // no rule: replicated as it is once it has executed (LIM-9); what happened before it goes first (04 §7 #5)
                    this.dropStructure();
                    this.settle();
                    this.inflight.push({ info, exclusive: true, sheet, rows: 0, cols: 0, seq: ++this.seq, mark: this.pending.length, late: false, gen: this.gen(sheet) });
                    this.arm();
                }
            }
        }
        // no call of the subscribers here: Univer has not executed the mutation, and a flush now would read the marked
        // places as they were (REQ-AD14, REQ-AD172, R16A-A1). They are called at its report (`after`), or late (`lapse`)
    }

    /**
     * A sheet is about to be inserted under an id the shadow holds and Univer does not: that sheet's removal has run and
     * is not reported yet (an async `executeCommand`). Once the insertion has run, Univer holds a sheet under the id
     * again and the sheet list would show no change, so the new sheet's content would be taken for the old one's. The
     * removal is settled now, while it shows (REQ-AD88, R6A-B2).
     */
    private removedUnreported(p: Params): void {
        const id = (p.sheet as { id?: unknown } | undefined)?.id;
        if (typeof id !== 'string' || !this.shadow.sheets.has(id) || workbookOf(this.h).getSheetBySheetId(id)) return;
        this.settleSheetProps();
    }

    /**
     * A local write of a value (`v` or `p`, no formula, no `si`) into a member of a shared formula that has no formula of
     * its own: Univer keeps the member's `si` on it (core's cell merge; the formula plugin removes it only from a member
     * whose group has its primary, ASM-AD36), so the cell would be a member with a cached value, which the model reads
     * as the member alone: nothing would be sent, and only the author would show the value (R6A-A3). The write is made
     * to say what the user did, a value in place of the member (`si: null`), before Univer executes it (REQ-AD89).
     */
    private valuesIntoMembers(sheet: string, cellValue: unknown): void {
        if (!isObject(cellValue as Json)) return;
        const ws = worksheetOf(this.h, sheet);
        if (!ws) return;
        const matrix = ws.getCellMatrix();
        for (const r of Object.keys(cellValue as object)) {
            const row = (cellValue as Record<string, unknown>)[r];
            if (!isObject(row as Json)) continue;
            for (const c of Object.keys(row as object)) {
                const cell = (row as Record<string, unknown>)[c] as Record<string, unknown> | null | undefined;
                if (!cell || typeof cell !== 'object' || !('v' in cell || 'p' in cell) || 'f' in cell || 'si' in cell) continue;
                const now = matrix.getValue(Number(r), Number(c)) as { f?: unknown; si?: unknown } | undefined;
                if (typeof now?.si === 'string' && now.si !== '' && !now.f) cell.si = null;
            }
        }
    }

    /**
     * A local write left a number as a value that the model holds in another form: a negative zero (typed or pasted
     * `-0`, `-1e-400`, `-0.0`: Univer keeps the number as it parsed it), which the model reads as 0, or a number JSON
     * cannot hold (`NaN`, an infinity: an application's own write), which the model reads as no value (02 REQ-M43). Every
     * replica and a fresh Univer hold the model's form, while the author's engine would go on computing with -0
     * (`ATAN2(-1, x)`, `1/x`; R7A-A8, B5) or showing the infinity. The value is written back in the model's form at once,
     * quietly and locally (REQ-AD103, as REQ-AD81 writes members back): 0, or no value; which is what capture compares
     * anyway, so nothing is captured of it. Linear in the cells of the write.
     */
    private signedZeros(sheet: string, cellValue: unknown): void {
        if (!isObject(cellValue as Json)) return;
        const matrix = worksheetOf(this.h, sheet)?.getCellMatrix();
        if (!matrix) return;
        const back: Record<string, Record<string, { v: number | null }>> = {};
        let any = false;
        for (const r of Object.keys(cellValue as object)) {
            const row = (cellValue as Record<string, unknown>)[r];
            if (!isObject(row as Json)) continue;
            for (const c of Object.keys(row as object)) {
                const live = matrix.getValue(Number(r), Number(c)) as { v?: unknown; f?: unknown; si?: unknown } | null | undefined;
                // a formula's result is the engine's, which a fresh Univer computes alike
                if (typeof live?.v !== 'number' || (Number.isFinite(live.v) && !Object.is(live.v, -0)) || (typeof live.f === 'string' && live.f !== '') || (typeof live.si === 'string' && live.si !== '')) continue;
                (back[r] ??= {})[c] = { v: Number.isFinite(live.v) ? 0 : null };
                any = true;
            }
        }
        if (any) this.quietly(() => exec(this.h, M.setRangeValues, { unitId: this.h.unitId, subUnitId: sheet, cellValue: back }));
    }

    /**
     * The cells a local write left without a value where the model holds an empty text, marked (`markCleared`, REQ-AD202):
     * the engine may set its blank on such a cell before the clear is captured, and the blank is then taken back as the
     * engine's, not read as the model's own empty text (the clear was lost: the fix's b1-control, an undo of an empty
     * text in a blocked array's way, captured after the engine's calculation). Linear in the cells of the write.
     */
    private clearedTexts(sheet: string, cellValue: unknown): void {
        if (!isObject(cellValue as Json)) return;
        const matrix = worksheetOf(this.h, sheet)?.getCellMatrix();
        const shadow = this.shadow.sheets.get(sheet);
        if (!matrix || !shadow) return;
        for (const r of Object.keys(cellValue as object)) {
            const row = (cellValue as Record<string, unknown>)[r];
            if (!isObject(row as Json)) continue;
            for (const c of Object.keys(row as object)) {
                if (shadow.cells.get(Number(r))?.get(Number(c))?.c?.v !== '') continue;
                const live = matrix.getValue(Number(r), Number(c)) as { v?: unknown } | null | undefined;
                if (live && (live.v === undefined || live.v === null)) markCleared(live);
            }
        }
    }

    /**
     * Whether each of these rows of a sheet is shown, as the engine reads it (`getRowVisible`, s-formula 1.6.3 438); for
     * a row data mutation, which the formula plugin does not pass on (REQ-AD112, ASM-AD51). Linear in the rows.
     */
    private rowsShownNow(sheet: string, rows: readonly string[]): Map<string, boolean> {
        const ws = worksheetOf(this.h, sheet);
        const out = new Map<string, boolean>();
        if (!ws) return out;
        for (const r of rows) if (/^\d+$/.test(r)) out.set(r, ws.getRowVisible(Number(r)));
        return out;
    }

    /** Univer reports a mutation as executed. */
    private after(info: Readonly<ICommandInfo>, options?: IExecutionOptions): void {
        if (info.id === CALCULATION_START) {
            // a pass of the stable result: left alone (REQ-AD123), but for the engine's blanks it takes back at its end
            if (this.stable.calculationStart(info.params)) this.computing = true;
            else this.afterCalculation(info);
            return;
        }
        if (info.id === CALCULATION_NOTIFICATION) {
            const p = (info.params ?? {}) as { functionsExecutedState?: unknown; circularReferences?: unknown };
            if (typeof p.functionsExecutedState !== 'number') return;
            try {
                if (this.stable.passing) {
                    this.computing = false;
                    // model protection only (REQ-AD123): the engine's blanks on plain cells in a blocked array's range were
                    // taken back as its copies came (`keepResultsOnFormulas`); one with no copy needs a cell's formula cleared
                    // during the calculation, an edit, which ended the run (round 9, step 6)
                    this.blocked = undefined;
                } else {
                    this.afterCalculation(info);
                }
            } finally {
                // the procedure sees the end, also when capture fails here (B's QB2: a host listener that throws on the full
                // calculation `afterCalculation` asks for; else it waited for an end that came, and called the engine stuck)
                this.stable.calculationEnd(p);
            }
            return;
        }
        if (info.id === SET_ARRAYS) {
            const state = info.params as ArrayState | undefined;
            if (state) this.arrays = { arrayFormulaRange: state.arrayFormulaRange, arrayFormulaCellData: state.arrayFormulaCellData };
            this.stable.arrays(this.arrays);
            return;
        }
        if (info.id === CALCULATION_RESULT) {
            // the sheets plugin dropped a result on a cell that shows a value (`dropsResult`, the plugin's own test: a member
            // whose `f` is a text but no formula, ASM-AD159; a formula whose `si` is no formula id, R28A-A2, ASM-AD186):
            // the value of a reference of before (R23A-A1), or the reference of this calculation, dropped on the record of
            // the engine's pre-calculation of an OFFSET or INDIRECT range (R24A-A1, ASM-AD165). What it shows is what the
            // workbook's history left, which a fresh Univer's stable result need not show: a run is due (REQ-AD229). Not in
            // a pass of a run: the run computes every formula from no state, as a fresh Univer's passes do, and keeps what
            // the plugin keeps, as they do (R25A-A2). Not while the procedure is stopped (REQ-AD200): the run the editor's
            // return makes due covers it
            if (!this.stable.passing && resultsDropped(this.h, info.params)) this.stable.needUnlessStopped();
            return;
        }
        const at = this.inflight.findIndex((r) => r.info === info);
        const rec = at >= 0 ? this.inflight.splice(at, 1)[0] : undefined;
        const p = (info.params ?? {}) as Params;
        // a chunk of a large sheet's copy, announced and not executed: executed now (REQ-AD187)
        if (options?.syncOnly && p.unitId === this.h.unitId && !this.muted) this.copyChunk(info.id, p);
        if (p.unitId !== this.h.unitId || options?.syncOnly || options?.applyFormulaCalculationResult || this.muted) return;
        const id = info.id;
        const sheet = typeof p.subUnitId === 'string' ? p.subUnitId : undefined;
        this.effects(info, options);
        if (STRUCTURE.has(id)) {
            this.afterStructure(id, p, sheet, rec);
        } else if (SHEET_LIST.has(id)) {
            // emitted at once: a later structure operation on a new sheet needs the sheet in the shadow
            if (!this.applying) this.settleSheetProps();
        } else if (rec?.exclusive) {
            this.afterExclusive(rec, p, sheet);
        }
        this.signal();
    }

    /**
     * What a mutation's report does in Univer and for the engine, apart from what capture emits of it (the record of a
     * structure or exclusive mutation, the sheet list): the engine told of what it does not follow (the shared-formula
     * members, the rows shown; a style command's cells are noted where they are marked, `before`), the results kept on
     * formula cells, the `-0` written back (REQ-AD103), the
     * members without a primary losing their values (REQ-AD90), the full calculation after a structure mutation, a rename,
     * a sheet inserted or removed (REQ-AD192, REQ-AD93), the area verdicts judged again (REQ-AD183). Once per execution
     * (`effected`): from its report (`after`), or, when the report never comes, late (`lateReports`, REQ-AD151), a
     * structure mutation or one with an in-flight record included, whose record `escalate` compares whole (R19A-B2,
     * REQ-AD199: a host's `onCommandExecuted` listener that threw on a row insertion left the author's three-dimensional
     * references and the readers of the moved rows with the values of before, every other client showing the new ones).
     */
    private effects(info: Readonly<ICommandInfo>, options: IExecutionOptions | undefined): void {
        if (this.effected.has(info)) return;
        this.effected.add(info);
        const p = (info.params ?? {}) as Params;
        if (p.unitId !== this.h.unitId || options?.syncOnly || options?.applyFormulaCalculationResult || this.muted) return;
        const id = info.id;
        const sheet = typeof p.subUnitId === 'string' ? p.subUnitId : undefined;
        const results = this.resultsBefore.get(p);
        if (results && sheet !== undefined) {
            this.resultsBefore.delete(p);
            this.keepResults(sheet, results);
        }
        if (!this.applying) {
            // every local mutation that brings cell values in (sheets 1.6.3: the values of `set-range-values`, both sides
            // of `move-range`, the cells of an inserted sheet, a copied one included; REQ-AD103, R8A-A3, ASM-AD52)
            if (id === M.setRangeValues && sheet !== undefined) {
                this.signedZeros(sheet, p.cellValue);
                this.clearedTexts(sheet, p.cellValue);
                // a cell made formula content with no formula (`{f: 'B1'}`, a bare `{si}`) keeps the value Univer's write left:
                // taken away before the calculation the write brings reads it (R23A-A2, R22A-B4, REQ-AD224). Only the cells
                // whose value or formula keys the write changes: a style on a member keeps its result (P26A-F1); a write
                // whose before was not heard, the cells that name such a key. Univer's undo puts a member back with the value
                // it showed: kept where the member's group has a formula cell (R27A-E2, FOLLOWUP-E3)
                const changed = this.valueKeysBefore.get(p) ?? valueKeysChanged(undefined, sheet, p.cellValue);
                this.valueKeysBefore.delete(p);
                const undone = this.undoWrites.has(p);
                this.undoWrites.delete(p);
                let taken: Taken[] = [];
                this.quietly(() => {
                    taken = ownResults(this.h, sheet, changed, undone);
                });
                // what was taken, with the model's content of each cell now: put back at the calculation's start where the tick
                // leaves that content, so that nothing goes out for the cell (`ownBack`, FOLLOWUP-C2b)
                if (taken.length) {
                    const cells = this.shadow.sheets.get(sheet)?.cells;
                    const list = this.taken.get(sheet) ?? [];
                    for (const x of taken) {
                        const c = cells?.get(x.r)?.get(x.c)?.c as { f?: unknown; si?: unknown } | undefined;
                        list.push({ ...x, model: { f: c?.f ?? null, si: c?.si ?? null } });
                    }
                    this.taken.set(sheet, list);
                }
            } else if (id === M.moveRange) {
                const from = p.from as { subUnitId?: unknown; value?: unknown } | undefined;
                const to = p.to as { subUnitId?: unknown; value?: unknown } | undefined;
                if (typeof from?.subUnitId === 'string') this.signedZeros(from.subUnitId, from.value);
                if (typeof to?.subUnitId === 'string') this.signedZeros(to.subUnitId, to.value);
            } else if (id === M.insertSheet) {
                const inserted = p.sheet as { id?: unknown; cellData?: unknown } | undefined;
                if (typeof inserted?.id === 'string') this.signedZeros(inserted.id, inserted.cellData);
            }
            // not here: the cells a count set smaller leaves beyond it. Univer keeps them, and its engine reads them, until the
            // flush drops them (`settleSheet`, REQ-AD61): a shrink undone before the flush shows them again, as in Univer
            // alone. Dropped at once, the undo brought the count back without them and the flush handed out their clearing
            // (`adapters.r3.test.ts` M25). Until that flush the author shows what they make its formulas compute (LIM-AD68,
            // B's QB1); the session's flush comes a microtask after the report, before the engine's calculation starts
        }
        const shownBefore = this.rowsShownBefore.get(p);
        if (shownBefore && sheet !== undefined) {
            this.rowsShownBefore.delete(p);
            const now = this.rowsShownNow(sheet, [...shownBefore.keys()]);
            const changed = [...shownBefore].filter(([r, v]) => now.get(r) !== v).map(([r]) => Number(r));
            if (changed.length) this.tell(() => rowsShown(this.h, sheet, changed));
        }
        this.engineAfter(id, p, sheet, options);
    }

    /**
     * What the formula engine is to be told, or the cells brought back to what a fresh Univer holds, after a mutation
     * (local, or part of applying remote operations), so that this Univer shows what a fresh Univer made from the model
     * shows (04 REQ-AD64; nothing of it is captured or sent, REQ-AD63):
     *  - a sheet renamed, inserted or removed: a full calculation (REQ-AD93). The formula plugin turns none of these
     *    into work for the engine that covers every formula whose reference they change (ASM-AD39: no conversion at
     *    all for a rename; a removal's and an insertion's name map leave a formula written meanwhile, or one referring
     *    to a name no sheet had, as it was);
     *  - the formula plugin's own rewrite of shared-formula cells (`fromFormula`, local): it writes a formula into a
     *    member that the engine is not told of (ASM-AD37), so the engine is told those cells are dirty (REQ-AD91);
     *  - a local write or move of cells of shared-formula groups: the members left without a primary lose their cached
     *    results, which a fresh Univer does not have (REQ-AD90);
     *  - a structure mutation, local or remote, whatever executed it: a full calculation (REQ-AD102). The formula plugin
     *    follows some of Univer's own structure commands (it rewrites the formulas the change moves and tells the
     *    engine, ASM-AD45), and what it tells the engine is short of what moved (ASM-AD142): a three-dimensional
     *    reference over a sheet whose rows or columns were inserted, removed or moved, and every reader of the rows or
     *    columns a move shifts without naming them (`INDEX(Feb!B:B,2)`, `SUM(Feb!B:B)` after column C moved to A,
     *    `INDIRECT("Feb!B2")`), went on showing what it showed before on the author alone (R18A-B1, REQ-AD192).
     */
    private engineAfter(id: string, p: Params, sheet: string | undefined, options?: IExecutionOptions): void {
        const groups = this.groupsBefore.get(p);
        if (groups) {
            this.groupsBefore.delete(p);
            this.quietly(() => {
                for (const [s, g] of groups) {
                    const taken = orphanResults(this.h, s, g);
                    if (taken.length) this.orphaned.set(s, [...(this.orphaned.get(s) ?? []), ...taken]);
                }
            });
        }
        // the workbook renamed: a formula that names it (`[Name]Tab1!A1`, or in INDIRECT's text) is computed with the name
        // each calculation reads, the formula plugin turns the rename into no work for the engine, and a reference that no
        // unit answers any more keeps the value the cell held (R11A-A3, ASM-AD86): a run, from no state (REQ-AD134). Here
        // when a peer's rename is applied; after a local one, the flush decides from what goes out (`outgoing`, REQ-AD235)
        if (id === M.setWorkbookName && this.applying) this.stable.needUnlessStopped();
        // a text member read by a formula: no tell here. Every calculation that is not a full one brings every text member in
        // (`atCalculation`, REQ-AD234), on every client, whatever made its readers dirty (REQ-AD231 told the members on the
        // write, which ran where the write was heard and not where it netted out or came as another write: R26A-A1, R26A-A2,
        // R26A-B1, R26A-B2)
        // a sheet renamed by this client: no full calculation here. The model holds a rename only when the flush hands one
        // out, and the other clients calculate in full when they apply it; the flush decides from what goes out (`outgoing`,
        // REQ-AD235). A rename to the name the sheet has, or one taken back within the tick, brought a full calculation on the
        // author alone, which made it show what no other client showed (P26A-E2, R26A-B1)
        if (id === M.setName && !this.applying) return;
        if (id === M.setName || id === M.insertSheet || id === M.removeSheet || STRUCTURE.has(id)) {
            // both or neither (REQ-AD210): the array state dropped only when the full calculation that puts every array back
            // follows. While the procedure is stopped (a parked editor, REQ-AD200) there is none, and the drop alone left the
            // arrays of the sheet showing their anchors only until a subscriber came back, where a bare Univer and a live
            // editor show them whole (R20A-B1). The run the editor's return makes due starts from no array state (REQ-AD117)
            if (this.stable.stopped) return;
            this.quietly(() => {
                // the engine's array state stays where the cells were; the full calculation puts every array back (REQ-AD104)
                if (STRUCTURE.has(id) && sheet !== undefined) this.dropArraysOf([sheet]);
                this.recalculate();
            });
            return;
        }
        // a sheet's counts or the order changed, and the engine computes no formula anew for it whose text did not change:
        // the area rule's verdicts that read them judged again, and a full calculation when one differs (REQ-AD183, ASM-AD137)
        // while remote operations are applied, once after all of them: judged after each, every move of a sheet judged
        // every three-dimensional verdict again (4 000 of them and 2 000 moves in one changeset: about 20 s, R18A-B2)
        // locally, likewise once, at the flush, with the extents the tick leaves (`outgoing`, REQ-AD235): judged after each
        // mutation, a count set and set back within a tick brought a full calculation on the author alone. A local one is
        // noted in `before` (R27A-B3)
        if (EXTENTS.has(id) && this.applying) this.judgeLater = true;
        // a primary of a shared formula written with its own `si` (`{f, si}`: FRange.setValue, a remote `cells.set`): the
        // formula plugin tells the engine of the cell written only, and the members went on showing what the formula of
        // before computed (R9A-A1, ASM-AD66): they are told to the engine as well (REQ-AD125). A head's `f` is formula text,
        // as REQ-AD227 and REQ-AD228 judge a group's formula cell: a member written with an `f` that is a text but no formula
        // (`{f: 'B1', si}`) is no formula cell of its group, and its write changes nothing the members are computed by
        // (P26A-A2: it told every member, in a calculation that may read a mixture of new values and old results)
        if (id === M.setRangeValues && sheet !== undefined && isObject(p.cellValue as Json)) {
            const heads = new Set<string>();
            for (const row of Object.values(p.cellValue as Record<string, Record<string, { f?: unknown; si?: unknown } | null> | null>)) {
                for (const cell of Object.values(row ?? {})) if (formulaString(cell?.f) && typeof cell?.si === 'string' && cell.si !== '') heads.add(cell.si);
            }
            // whether each cell the write names is a formula cell of a group, before (`noteFormulas`) and now: a cell the
            // write took from its group (written as a value, a plain formula or a member, its `si` changed, or taken by the
            // formula plugin's own write) and a cell it made one (a bare `{si}` over a formula, which Univer's merge keeps,
            // R25A-B4) leave the members with what the formula of before computed, as the engine computes them by the
            // group's last formula cell (ASM-AD153) and is not told of them (ASM-AD66): on a client that applied a peer's
            // write, or the cell the author's row move or rename made plain, and on every client where the engine did not
            // compute the members itself (R24A-B3, B's seed 430 and y02; R25A-B1, R25A-B4). Told with the heads, on every
            // path (REQ-AD228); a cell made a formula cell of a group is one (REQ-AD125). A `move-range` below
            const before = this.formulasBefore.get(p)?.get(sheet);
            this.formulasBefore.delete(p);
            const { left, joined } = groupsChanged(before, groupFormulas(this.h, sheet, p.cellValue));
            for (const g of joined) heads.add(g);
            this.orphansJoined(sheet, joined);
            // a member whose `f` is a text but no formula keeps what it shows: Univer writes its result only when it is a
            // reference, and a computed one is dropped while it shows the result of the formula of before (R22A-A3), which
            // makes a run due (REQ-AD229, REQ-AD219 since round 25). Not cleared here: the calculation the tell brings may
            // read a mixture of new values and old results in the engine's pre-calculation of an INDIRECT or OFFSET range,
            // record a scalar for the member and so drop the main loop's reference too, and a cleared member then showed
            // nothing, with no run (P26A-A1; a bare Univer keeps its value)
            const told = new Set([...heads, ...left]);
            const ranges = told.size ? membersOf(this.h, sheet, told) : [];
            if (ranges.length) this.tell(() => dirty(this.h, sheet, ranges));
        }
        // a move that took a group's formula cell away, wrote over one (REQ-AD228, R24A-B2, R25A-B1), wrote one in (its
        // undo after a move to another sheet: nothing else tells the engine of the members of the sheet it comes back to,
        // R25A-B2, ASM-AD170), or changed the formula text of one that stays in its group (the same undo over a peer's head
        // with another formula, P26A-C2): its members, on either side, a cell written in told as a head (REQ-AD125)
        if (id === M.moveRange) {
            const before = this.formulasBefore.get(p);
            this.formulasBefore.delete(p);
            const now = new Map<string, Map<string, GroupFormula>>();
            for (const side of [p.from, p.to] as Array<{ subUnitId?: unknown; value?: unknown } | undefined>) {
                if (typeof side?.subUnitId !== 'string') continue;
                const found = groupFormulas(this.h, side.subUnitId, side.value);
                const into = now.get(side.subUnitId);
                if (into) for (const [k, x] of found) into.set(k, x);
                else now.set(side.subUnitId, found);
            }
            for (const s of new Set([...(before?.keys() ?? []), ...now.keys()])) {
                const { left, joined } = groupsChanged(before?.get(s), now.get(s) ?? new Map<string, GroupFormula>());
                this.orphansJoined(s, joined);
                const told = new Set([...left, ...joined]);
                const ranges = told.size ? membersOf(this.h, s, told) : [];
                if (ranges.length) this.tell(() => dirty(this.h, s, ranges));
            }
        }
        if (id === M.setRangeValues && sheet !== undefined && options?.fromFormula && isObject(p.cellValue as Json)) {
            const rewritten = new ObjectMatrix<boolean>();
            for (const [r, row] of Object.entries(p.cellValue as Record<string, Record<string, { f?: unknown } | null>>)) {
                for (const [c, cell] of Object.entries(row ?? {})) if (typeof cell?.f === 'string' && cell.f !== '') rewritten.setValue(Number(r), Number(c), true);
            }
            const ranges = rewritten.getDiscreteRanges();
            if (ranges.length) this.tell(() => dirty(this.h, sheet, ranges));
        }
    }

    /**
     * A calculation that carries sheet names (`dirtyNameMap`: a sheet inserted or removed) computes the references to a
     * removed sheet's name as references to an empty sheet: the engine adds the names of that map to its own for the
     * run (ASM-AD39). A fresh Univer computes them as names of no sheet. Once such a run has ended, another full
     * calculation, which carries no such names, computes them as a fresh Univer does (REQ-AD93).
     */
    private afterCalculation(info: Readonly<ICommandInfo>): void {
        const p = (info.params ?? {}) as { dirtyNameMap?: unknown; functionsExecutedState?: unknown };
        if (info.id === CALCULATION_START) {
            if (hasNested(p.dirtyNameMap)) this.namedRun = true;
            this.computing = true;
            return;
        }
        if (typeof p.functionsExecutedState !== 'number') return;
        this.computing = false;
        // the engine's blanks left on cells that are no formula in the ranges of the arrays it found blocked (REQ-AD70)
        if (this.blocked) this.blanksLeft(this.blocked);
        this.blocked = undefined;
        if (this.movedRun) {
            // the results of this calculation were written by the positions of when it computed, and cells have moved
            // since: on a formula cell where another formula is now, a result stays until the engine computes that cell
            // again. A full calculation computes every formula anew (REQ-AD105). It computes no member without a primary,
            // and a result written onto such a member stays (R7A-X4, the property's seed 90710): on the sheets whose cells
            // moved, the members without a primary lose their values first (REQ-AD90)
            const moved = [...this.movedSheets];
            this.movedSheets.clear();
            this.movedRun = false;
            this.namedRun = false;
            this.quietly(() => {
                for (const sheet of moved) orphanResults(this.h, sheet, groupsOf(this.h, sheet, worksheetOf(this.h, sheet)?.getCellMatrix().getMatrix()));
                this.recalculate();
            });
            return;
        }
        if (this.namedRun) {
            this.namedRun = false;
            // not when a run of the stable result is due (a load's, REQ-AD122 point 1): its passes compute every formula from no
            // state, with no sheet names carried, at the next rest; a load computed the workbook four times, a bare Univer
            // once (R18A-B4, REQ-AD196)
            if (!this.stable.runDue) this.quietly(() => this.recalculate());
        }
    }

    /**
     * A full calculation an event asks for: a structure change, a rename or a sheet inserted or removed that Univer's
     * formula plugin does not pass on (REQ-AD102, REQ-AD93), cells moved or sheet names carried while the engine computed
     * (REQ-AD105, REQ-AD93), a load (REQ-AD85). The follow-ups it takes in start their count anew: the bound of
     * `afterCalculation` is for follow-ups that full calculations nobody here asked for keep taking in, which no event
     * ends. Counted across the full calculations of a busy run, the fifth end in a row followed nothing up, and a formula
     * cell in a blocked array's way kept the value of before (R7A-X3, REQ-AD107; the property's seed 90238 with R7_PACE=4).
     */
    recalculate(): void {
        // not while the procedure is stopped (the stop of REQ-AD131, the runtime's place given up, REQ-AD147 item 2): the
        // follow-ups of a calculation that ended after the editor parked (`afterCalculation`), and those of a local edit on
        // a parked editor, started a calculation while another editor might hold the place (R19A-A1, A's p01; REQ-AD200).
        // The run that a load or the editor's return makes due computes every formula from no state, which covers them
        if (this.stable.stopped) return;
        this.calculations++;
        calculateAll(this.h);
    }

    /**
     * A group that has a formula cell on a sheet again (`joined`, REQ-AD228) before the engine computed with it gone: the
     * values `orphanResults` took from its members since the engine's last calculation start are put back (`orphansBack`;
     * REQ-AD90 as round 28 corrects it, R28A-C2). The rule is REQ-AD224's for the author's own writes (R27A-E2): a write and
     * its undo in one tick leave the author where a bare Univer given the same commands is, or nearer the oracle, never
     * farther. REQ-AD90's taking ran on the write that took the group's formula cell away, and nothing gave the values
     * back when the undo, or any later write or move of the tick, brought it back: the engine computed the members again,
     * and where the sheets plugin dropped a member's result (a text member, ASM-AD159) the author alone showed nothing.
     * On every path that brings a formula cell in (a write, a move, their undo and redo, a peer's write): the values are
     * what a bare Univer shows there. Run quietly.
     */
    private orphansJoined(sheet: string, joined: ReadonlySet<string>): void {
        const taken = joined.size ? this.orphaned.get(sheet) : undefined;
        if (!taken) return;
        this.orphaned.set(
            sheet,
            taken.filter((x) => !joined.has(x.si))
        );
        this.quietly(() => orphansBack(this.h, sheet, taken, joined));
    }

    /**
     * Tell the engine of cells capture marks dirty (`dirty`, `rowsShown`): every tell of capture goes through here, as
     * every full calculation it asks for goes through `recalculate`. Not while the procedure is stopped (REQ-AD200,
     * REQ-AD147 item 2; R27A-F1, the cause of R19A-A1 come back): a tell starts a calculation of its own when the edit
     * brings none (the cells of a style, border or clear-format command, which the formula plugin keeps from the engine,
     * ASM-AD176; a row data mutation, which it does not follow, ASM-AD51), and a parked editor started one where a bare
     * Univer starts none. A tell that would have joined the plugin's own calculation of the edit is left out as well: one
     * rule, not a list of the tells that merge (round 26's REQ-AD235 tell came in past such a list). The run that the
     * editor's return or a load makes due computes every formula from no state (REQ-AD122, REQ-AD200 (1)), which covers
     * every cell left untold.
     */
    private tell(go: () => void): void {
        if (this.stable.stopped) return;
        this.quietly(go);
    }

    /**
     * The shared-formula groups of the cells a removal of rows or columns takes away, before Univer executes it
     * (`engineAfter`), local or remote. Only the rows of the range are looked at for rows, every row for columns.
     */
    private noteRemoved(p: Params, sheet: string, rows: boolean): void {
        const range = p.range as { startRow?: unknown; endRow?: unknown; startColumn?: unknown; endColumn?: unknown } | undefined;
        const ws = worksheetOf(this.h, sheet);
        if (!ws || !range) return;
        const [from, to] = rows ? [range.startRow, range.endRow] : [range.startColumn, range.endColumn];
        if (typeof from !== 'number' || typeof to !== 'number') return;
        const matrix = ws.getCellMatrix().getMatrix() as unknown as Record<string, Record<string, { si?: unknown } | undefined> | undefined>;
        const found = new Set<string>();
        const take = (cell: { si?: unknown } | undefined) => {
            if (typeof cell?.si === 'string' && cell.si !== '') found.add(cell.si);
        };
        for (const r of Object.keys(matrix)) {
            const row = matrix[r];
            if (!row || (rows && (Number(r) < from || Number(r) > to))) continue;
            if (rows) for (const c of Object.keys(row)) take(row[c]);
            else for (const c of Object.keys(row)) if (Number(c) >= from && Number(c) <= to) take(row[c]);
        }
        if (found.size === 0) return;
        const bySheet = this.groupsBefore.get(p) ?? new Map<string, Set<string>>();
        const into = bySheet.get(sheet) ?? new Set<string>();
        for (const g of found) into.add(g);
        bySheet.set(sheet, into);
        this.groupsBefore.set(p, bySheet);
    }

    /**
     * The formula cells of shared-formula groups among the cells a write or a move names on a sheet, before Univer executes
     * it, on every path (local, the formula plugin's own, remote): `engineAfter` reads the same cells after it and tells the
     * members of a group one of them left or joined (`groupsChanged`, REQ-AD228). Linear in the cells named.
     */
    private noteFormulas(p: Params, sheet: string, cells: unknown): void {
        const formulas = groupFormulas(this.h, sheet, cells);
        if (formulas.size === 0) return;
        const bySheet = this.formulasBefore.get(p) ?? new Map<string, Map<string, GroupFormula>>();
        const into = bySheet.get(sheet);
        if (into) for (const [k, x] of formulas) into.set(k, x);
        else bySheet.set(sheet, formulas);
        this.formulasBefore.set(p, bySheet);
    }

    /** The shared-formula groups of the cells a local write or move names, before Univer executes it (`engineAfter`). */
    private noteGroups(p: Params, sheet: string, cells: unknown): void {
        const bySheet = this.groupsBefore.get(p) ?? new Map<string, Set<string>>();
        const groups = groupsOf(this.h, sheet, cells, bySheet.get(sheet) ?? new Set());
        if (groups.size === 0) return;
        bySheet.set(sheet, groups);
        this.groupsBefore.set(p, bySheet);
    }

    /**
     * The shared-formula groups of the cells a write takes the `si` of (`si: null` or `""` in the write), as Univer holds
     * them before it executes the write (`engineAfter`, REQ-AD223). Linear in the cells of the write.
     */
    private noteUnshared(p: Params, sheet: string, cellValue: unknown): void {
        if (!isObject(cellValue as Json)) return;
        const unshared: Record<string, Record<string, unknown>> = {};
        let any = false;
        for (const [r, row] of Object.entries(cellValue as Record<string, unknown>)) {
            if (!isObject(row as Json)) continue;
            for (const [c, cell] of Object.entries(row as Record<string, unknown>)) {
                if (!cell || typeof cell !== 'object' || !('si' in cell)) continue;
                const si = (cell as { si?: unknown }).si;
                if (si !== null && si !== '') continue;
                (unshared[r] ??= {})[c] = cell;
                any = true;
            }
        }
        if (any) this.noteGroups(p, sheet, unshared);
    }

    /**
     * The cells of a local write the formula plugin keeps from the formula engine (`ENGINE_SKIPS`: a style command's),
     * noted for the flush (`outgoing`): Univer's own handling of the write tells the engine nothing (ASM-AD28), where a
     * client that applies the `cells.set` it becomes has its engine told of every cell of it (ASM-AD176). Linear in the
     * cells of the write.
     */
    private noteStyled(sheet: string, cellValue: unknown): void {
        if (!isObject(cellValue as Json)) return;
        let m = this.styled.get(sheet);
        if (!m) this.styled.set(sheet, (m = new ObjectMatrix<boolean>()));
        for (const r of Object.keys(cellValue as object)) {
            const row = (cellValue as Record<string, unknown>)[r];
            if (isObject(row as Json)) for (const c of Object.keys(row as object)) m.setValue(Number(r), Number(c), true);
        }
    }

    /**
     * What this client's engine is told, or asked to compute, for its own edits, decided at the flush from the operations
     * that go out (`ops`), as a client that applies them decides it (REQ-AD235): a tick whose edits net out, or a rename
     * to the name a sheet has, asks for nothing, and an edit that goes out asks for what its operation asks for on every
     * other client. Nothing of it is captured or sent (REQ-AD63). `all`: nothing is held back for a report still to come
     * (the per-tick notes are then done with).
     *  - a sheet renamed (a `sheet.set` with a name): a full calculation (REQ-AD93), as the client that applies it runs
     *    one (`engineAfter`); also when a calculation started during the tick with a sheet name the model does not hold
     *    (`namesStrayed`): its results read the other name;
     *  - the workbook renamed (a `book.set` with a name), or a calculation that started with another name: a run (REQ-AD134);
     *  - a count or the order changed (`judgeLater`): the area rule's verdicts judged once, with the extents the tick
     *    leaves, and a full calculation when one differs (REQ-AD183), as `applyNow` judges once after the operations;
     *  - a count set directly, handed out as rows or columns inserted or removed (`countsOut`): a full calculation, as the
     *    client that applies them runs one (REQ-AD102). Univer's own calculation after a count set computes no cell formula
     *    (ASM-AD176); a count set and set back within the tick hands out nothing and asks for nothing;
     *  - the cells a style command wrote (`styled`) that a `cells.set` hands out: told to the engine, as Univer's formula
     *    plugin tells the engine of every cell of the write that applies it (ASM-AD176; REQ-AD78: a number format changes
     *    the type of a value; R26A-F1: a style on a reader of a stale value). A style taken back within the tick tells
     *    nothing.
     * The notes are made where a mutation is marked (`before`), not at its report, and kept while a mutation heard has not
     * run (`holding`): what is told depends on what goes out, not on when a host flushes (R27A-B3: a host's flush at the
     * style mutation's report, LIM-AD60 (1), handed the `cells.set` out before the round-26 note at the report).
     * Linear in the operations' cells.
     */
    private outgoing(ops: readonly Op[], all: boolean): void {
        let renamed = this.namesStrayed || this.countsOut;
        let named = this.bookStrayed;
        this.countsOut = false;
        const told = new Map<string, ObjectMatrix<boolean>>();
        for (const op of ops) {
            if (op.t === 'sheet.set') {
                if ('name' in op.props) renamed = true;
            } else if (op.t === 'book.set') {
                if ('name' in op.props) named = true;
            } else if (op.t === 'cells.set') {
                const m = this.styled.get(op.sheet);
                if (!m) continue;
                for (const r of Object.keys(op.cells)) {
                    for (const c of Object.keys(op.cells[r]!)) {
                        if (!m.getValue(Number(r), Number(c))) continue;
                        let t = told.get(op.sheet);
                        if (!t) told.set(op.sheet, (t = new ObjectMatrix<boolean>()));
                        t.setValue(Number(r), Number(c), true);
                    }
                }
            }
        }
        // a mutation heard and marked that has not run yet (`holding`, REQ-AD172: a host's flush from a before-listener after
        // capture's): its cells, count or order go out at a later flush, which finds its notes (R27A-B3)
        const keep = all && this.holding();
        const judge = all && !keep && this.judgeLater;
        if (all && !keep) {
            this.styled.clear();
            this.namesStrayed = false;
            this.bookStrayed = false;
            this.judgeLater = false;
        }
        // the style cells told through `tell`: none while the procedure is stopped (R27A-F1, REQ-AD200)
        if (told.size) this.tell(() => {
            for (const [sheet, t] of told) dirty(this.h, sheet, t.getDiscreteRanges());
        });
        this.quietly(() => {
            if (named) this.stable.needUnlessStopped();
            const moved = judge && this.judged.changed(this.h);
            if (renamed || moved) this.recalculate();
        });
    }

    /**
     * The results the engine wrote on formula cells that a write leaves formulas (it carries no value, formula or rich
     * text for them: a style, a border, custom data), by position. A number format in such a write changes the type of
     * the result Univer holds (ASM-AD28: 0 becomes "0" under a text format); the engine computes most formulas again
     * and writes the result back, never one that refers to its own cell, and a fresh Univer holds the result the
     * engine computes (REQ-AD78, the simulation's seed 12035).
     */
    private resultsOn(sheet: string, cellValue: unknown): Map<string, [unknown, unknown]> {
        const out = new Map<string, [unknown, unknown]>();
        const ws = worksheetOf(this.h, sheet);
        if (!ws || !isObject(cellValue as Json)) return out;
        const matrix = ws.getCellMatrix();
        for (const r of Object.keys(cellValue as object)) {
            const row = (cellValue as Record<string, unknown>)[r];
            if (!isObject(row as Json)) continue;
            for (const c of Object.keys(row as object)) {
                const patch = (row as Record<string, unknown>)[c];
                if (isObject(patch as Json) && ('v' in (patch as object) || 'f' in (patch as object) || 'si' in (patch as object) || 'p' in (patch as object))) continue;
                const cell = matrix.getValue(Number(r), Number(c)) as { f?: unknown; si?: unknown; v?: unknown; t?: unknown } | undefined;
                if (!cell || cell.v === undefined || cell.v === null) continue;
                if ((typeof cell.f === 'string' && cell.f !== '') || (typeof cell.si === 'string' && cell.si !== '')) out.set(`${r},${c}`, [cell.v, cell.t]);
            }
        }
        return out;
    }

    /**
     * Give the formula cells of `resultsOn` back the result the engine wrote, where the write changed it, as the engine
     * writes its results (locally, not captured: results are not replicated, REQ-AD64, REQ-AD63).
     */
    private keepResults(sheet: string, before: ReadonlyMap<string, [unknown, unknown]>): void {
        const ws = worksheetOf(this.h, sheet);
        if (!ws) return;
        const matrix = ws.getCellMatrix();
        const back: Record<number, Record<number, { v: unknown; t: unknown }>> = {};
        let any = false;
        for (const [key, [v, t]] of before) {
            const [r, c] = key.split(',').map(Number) as [number, number];
            const cell = matrix.getValue(r, c) as { f?: unknown; si?: unknown; v?: unknown; t?: unknown } | undefined;
            const formula = !!cell && ((typeof cell.f === 'string' && cell.f !== '') || (typeof cell.si === 'string' && cell.si !== ''));
            if (!formula || engineRead(cell) === engineRead({ v, t })) continue;
            (back[r] ??= {})[c] = { v, t: t ?? null };
            any = true;
        }
        if (!any) return;
        this.quietly(() => run(this.h, M.setRangeValues, { unitId: this.h.unitId, subUnitId: sheet, cellValue: back }, { onlyLocal: true, fromFormula: true, applyFormulaCalculationResult: true }));
    }

    /**
     * The row and column counts of a sheet before a structure mutation Univer executed already (`unheard`), rebuilt from
     * its parameters (R14A-A3): an insertion added its rows or columns, a removal took them, a move kept the counts. Only
     * when they are the shadow's counts, which are Univer's before it unless a count set directly is not settled yet, a
     * structure mutation on the sheet is still in flight, or Univer did other than the parameters say; undefined then,
     * and for parameters that name no such change (`lateRisk` gives the reason). A sheet the shadow does not hold: the
     * counts now (`afterStructure` compares it whole).
     */
    private countsBefore(id: string, p: Params, sheet: string): { rows: number; cols: number } | undefined {
        const ws = worksheetOf(this.h, sheet);
        const op = structureOp(id, p, sheet);
        if (!ws || op === undefined) return undefined;
        let rows = ws.getRowCount();
        let cols = ws.getColumnCount();
        const shadow = this.shadow.sheets.get(sheet);
        if (!shadow) return { rows, cols };
        if (op !== 'noop') {
            if (op.t === 'rows.insert') rows -= op.n;
            else if (op.t === 'rows.remove') rows += op.n;
            else if (op.t === 'cols.insert') cols -= op.n;
            else if (op.t === 'cols.remove') cols += op.n;
        }
        return rows === shadow.rowCount && cols === shadow.colCount ? { rows, cols } : undefined;
    }

    /** Whether a sheet holds a cell of a shared formula, in the shadow or in Univer (`lateRisk`). Linear in its cells. */
    private sharedOn(sheet: string): boolean {
        const shadow = this.shadow.sheets.get(sheet);
        for (const row of shadow?.cells.values() ?? []) for (const cell of row.values()) if (typeof (cell.c as { si?: unknown } | undefined)?.si === 'string') return true;
        let found = false;
        worksheetOf(this.h, sheet)?.getCellMatrix().forValue((_r, _c, live) => {
            if (typeof (live as { si?: unknown } | undefined)?.si === 'string' && (live as { si: string }).si !== '') found = true;
            return !found;
        });
        return found;
    }

    private afterStructure(id: string, p: Params, sheet: string | undefined, rec: Inflight | undefined): void {
        if (sheet === undefined) return;
        if (!this.shadow.sheets.has(sheet)) {
            // a sheet whose insertion went unreported: the sheet list settles it, this change included
            if (!this.applying) this.settleSheetProps();
            this.sheetTouched(sheet).all = true;
            return;
        }
        const ws = worksheetOf(this.h, sheet);
        const op = structureOp(id, p, sheet);
        if (op === 'noop') return;
        // refused, or not what its parameters say (04 §7 #15, R2A-14), or run on another instance of the sheet than the
        // one the shadow holds now (its insertion was unreported then, or it was removed and inserted again under the
        // same id since: REQ-AD87, R6A-B1), whose counts before the mutation say nothing of this one: the whole sheet is
        // compared instead
        if (!op || !ws || !rec || rec.gen !== this.gen(sheet) || !effectSeen(op, rec, ws.getRowCount(), ws.getColumnCount())) {
            this.sheetTouched(sheet).all = true;
            return;
        }
        this.structural(op, rec);
    }

    private structural(op: StructOp, before: Inflight): void {
        if (!this.applying) {
            this.settleSheetProps();
            this.settleSize(op, before);
        }
        const t = this.touched.get(op.sheet);
        if (t) {
            if (isRowAxis(op)) {
                const cells = new IndexMap<Set<number>>();
                for (const [r, set] of t.cells) {
                    const nr = mapIndex(op, r);
                    if (nr !== null) cells.set(nr, set);
                }
                t.cells = cells;
                t.wholeRows = t.wholeRows.remap(op);
                t.rows = t.rows.remap(op);
            } else {
                for (const [r, set] of t.cells) t.cells.set(r, remapSet(set, op));
                t.wholeCols = t.wholeCols.remap(op);
                t.cols = t.cols.remap(op);
            }
        }
        // while remote operations are being applied the model already holds this change; only the bookkeeping moves
        if (!this.applying) this.emit(op);
        const now = this.sheetTouched(op.sheet);
        now.merges = true;
        if (op.t === 'rows.insert') {
            // one range each, not n indices (R8A-B3, REQ-AD115)
            now.wholeRows.addRange(op.at, op.at + op.n);
            now.rows.addRange(op.at, op.at + op.n);
        } else if (op.t === 'cols.insert') {
            // new columns may be born with widths (the mutation's `colInfo`) and, by later mutations of the command, with
            // copied styles; the insertion itself writes no cell (ASM-AD40). The new columns are compared whole, as new
            // rows are: the rest of the sheet only moved, as the operation moves it (REQ-AD95, QB2)
            now.wholeCols.addRange(op.at, op.at + op.n);
            now.cols.addRange(op.at, op.at + op.n);
        }
    }

    /**
     * A row or column count that was set directly (not by an insert or a remove) and has not been emitted yet:
     * emit it before the structure operation that Univer has just executed, which may rely on it. The count before
     * that operation is known exactly: it was read before Univer executed it.
     */
    private settleSize(op: StructOp, before: Inflight): void {
        const shadow = this.shadow.sheets.get(op.sheet)!;
        const rowAxis = isRowAxis(op);
        const was = rowAxis ? before.rows : before.cols;
        const have = rowAxis ? shadow.rowCount : shadow.colCount;
        if (was > have) this.emit({ t: rowAxis ? 'rows.insert' : 'cols.insert', sheet: op.sheet, at: have, n: was - have });
        else if (was < have) this.emit({ t: rowAxis ? 'rows.remove' : 'cols.remove', sheet: op.sheet, at: was, n: have - was });
    }

    private afterExclusive(rec: Inflight, p: Params, sheet: string | undefined): void {
        // the parameters as Univer executed them, as JSON, without further normalisation (04 §7 #4), except the
        // members under keys the model does not allow, which are not replicated (REQ-AD75, LIM-AD17)
        const { trigger: _trigger, ...rest } = p;
        const params = cleanJson(plainJson(rest) as JsonObject, PARAMS_ROOM);
        // where the mutation ran (REQ-AD19, REQ-AD72): before what was captured while its report was outstanding. It is
        // scoped to its sheet only when the shadow held that sheet at the mark and holds the same instance of it now:
        // a sheet removed in the gap, or removed and inserted again under the same id (R5A-B1), is not the one it ran
        // on, and the workbook scope, which is valid at the mark whatever came after it, takes its place.
        const at = rec.mark;
        const scoped = sheet !== undefined && rec.gen !== undefined && this.gen(sheet) === rec.gen;
        this.chainAt({ t: 'exclusive', ...(scoped ? { sheet } : {}), muts: [{ id: rec.info.id, params }] }, at);
        for (const r of this.inflight) if (r.seq > rec.seq && r.mark >= at) r.mark++;
        // whatever it did to replicated state is picked up by comparing its whole scope
        this.touchScope(scoped ? sheet : undefined);
        const onUnknown = this.opts.onUnknown;
        // the host's, isolated (REQ-AD14): what it throws is no capture failure
        if (onUnknown) hostCall(() => onUnknown(rec.info.id), this.opts.onCallbackError);
    }

    /**
     * Emit an exclusive operation at `at`, before operations captured later (REQ-AD72, R4A-B2). Exclusive operations
     * of its chain among those ran after it in Univer: their fingerprints are chained again behind it, as replicas,
     * which apply the operations in this order, chain them (02 §4.8). None of them has been handed out: `flush`
     * stops at the mark of the first mutation in flight.
     */
    private chainAt(op: Extract<Op, { t: 'exclusive' }>, at: number): void {
        const key = chainKeyExclusive(op.sheet);
        const sheet = sheetOfChainKey(key);
        const later = this.pending.slice(at);
        const first = later.findIndex((o) => o.t === 'exclusive' && chainKeyExclusive(o.sheet) === key);
        if (first >= 0) {
            const prev = this.chainBefore.get(later[first]!);
            if (prev === undefined) this.shadow.opaque.delete(key);
            else this.shadow.opaque.set(key, prev);
        }
        this.emit(op, at);
        if (first < 0) return;
        for (const o of later.slice(first)) {
            if (o.t === 'sheet.remove' && o.sheet === sheet) this.shadow.opaque.delete(key);
            if (o.t !== 'exclusive' || chainKeyExclusive(o.sheet) !== key) continue;
            this.chainBefore.set(o, this.shadow.opaque.get(key));
            applyOp(this.shadow, o);
        }
    }

    /**
     * Mutations Univer was about to execute and will never report as executed (`late`): a listener before the
     * capture's threw, or the mutation itself did. Their effect, if any, is found by comparing their scope; a mutation
     * without a rule cannot be replicated that way, so capture fails (R2A-3). Mutations whose report may still come
     * are left alone (R3A-1).
     */
    private escalate(): void {
        if (!this.lateMarked) return;
        this.lateMarked = false;
        const stale = this.inflight.filter((r) => r.late);
        if (stale.length === 0) return;
        this.inflight = this.inflight.filter((r) => !r.late);
        for (const rec of stale) this.touchScope(rec.sheet);
        const lost = stale.find((r) => r.exclusive);
        if (!lost) return;
        // what can still be compared is, so that the failure reports it (`captured`, REQ-AD59, REQ-AD73, R4A-B3)
        this.dropStructure();
        this.settle();
        throw new AdapterError('capture-failed', `mutation ${lost.info.id} has no capture rule and was never reported as executed; it cannot be replicated`);
    }

    /**
     * A mark or a structure mutation on a sheet while a structure mutation of that sheet is unreported (the gap of an
     * async `executeCommand`, R4A-A4): the mark would be made in coordinates the shadow does not have yet, and the
     * structure operation, emitted at its report, would come after operations Univer executed later. The unreported
     * structure mutations of that sheet are given up instead: the sheet is compared whole, and their reports, when
     * they come, find nothing waiting (REQ-AD71). Marks on other sheets do not depend on them.
     */
    private gap(sheet: string | undefined): void {
        if (sheet === undefined || this.applying || !this.structureInFlight) return;
        const kept = this.inflight.filter((r) => r.exclusive || r.sheet !== sheet);
        if (kept.length === this.inflight.length) return;
        this.inflight = kept;
        this.touchScope(sheet);
    }

    /**
     * Structure mutations not reported yet (one that runs another mutation from a listener, or the gap of an async
     * `executeCommand`): the marks made before them are in their old coordinates, so a settle now would compare the
     * wrong places. Their sheets are compared whole instead, and their reports, when they come, find nothing waiting.
     */
    private dropStructure(): void {
        if (!this.structureInFlight) return;
        const kept: Inflight[] = [];
        for (const rec of this.inflight) {
            if (rec.exclusive) kept.push(rec);
            else this.touchScope(rec.sheet);
        }
        this.inflight = kept;
        this.structureInFlight = false;
    }

    /**
     * Everything touched so far, compared and emitted. While a mutation capture heard and marked has not run (`holding`,
     * REQ-AD172), the marks are kept: what Univer holds at them now is emitted, and they are compared again once it has run
     * (its report calls the subscribers, `after`, as every report of a workbook mutation does).
     */
    private settle(): void {
        this.settleOnce();
        // what reacted to this settle's own repairs (a host's lone mutation, REQ-AD176) is compared in a round of its own,
        // up to two more; what reacted to the last waits for the next flush, which its reaction asked for (`foreign`)
        for (let round = 1; round <= 2 && this.reactions.length > 0; round++) this.settleOnce();
    }

    private settleOnce(): void {
        const keep = this.holding();
        this.foldReactions();
        this.settleSheetProps();
        if (!keep) this.sheetList = false;
        for (const [id, t] of this.touched) this.settleSheet(id, t);
        if (!keep) this.touched.clear();
        const name = workbookOf(this.h).getSnapshot().name;
        const now = typeof name === 'string' ? name : '';
        if (now !== (this.shadow.props.name ?? '')) this.emit({ t: 'book.set', props: { name: now } });
        if (!keep) this.bookProps = false;
    }

    /**
     * The places of the mutations that ran during capture's quiet repairs and were not its own (`reactions`, REQ-AD176),
     * marked as `before` marks a local mutation's: the cells a `set-range-values` wrote, the whole sheet (or every sheet)
     * for anything else. Returns whether there were any.
     */
    private foldReactions(): boolean {
        if (this.reactions.length === 0) return false;
        for (const r of this.reactions.splice(0)) {
            const sheet = typeof r.params.subUnitId === 'string' ? r.params.subUnitId : undefined;
            if (r.id === M.setRangeValues && sheet !== undefined && this.shadow.sheets.has(sheet)) this.touchCells(sheet, r.params.cellValue);
            else this.touchScope(sheet);
        }
        return true;
    }

    /** Call the subscribers in a microtask, once however often asked (REQ-AD176). */
    private noticeLater(): void {
        if (this.noticeDue) return;
        this.noticeDue = true;
        queueMicrotask(() => {
            this.noticeDue = false;
            if (this.over || this.subscriptions.length === 0) return;
            this.guard(() => this.signal());
        });
    }

    /**
     * Univer can be left in sheet states that no operation may reach: every sheet hidden (a listener threw after a
     * hide was undone, R2A-3), or two sheets with one name, by the model's fold as the model compares names (02
     * INV-M4; Univer's mutations do not check, R2A-1). Such a state is repaired in Univer, quietly and towards the
     * shadow, before it is compared (REQ-AD65). What the shadow itself holds is never repaired (a state the server
     * holds may have it, from its initial snapshot): sheets that are all hidden in the shadow stay so.
     */
    private repairSheets(wb: Workbook): SheetRepairs | undefined {
        // the end's settle, when the workbook can take no write (REQ-AD152): each repair is what Univer would hold after it,
        // for the settle to read, and nothing is written
        const dry = this.endSettle === 'dry';
        const virtual: SheetRepairs = { order: [], props: new Map() };
        const set = (id: string, props: { name?: string; hidden?: number }) => virtual.props.set(id, { ...virtual.props.get(id), ...props });
        // a sheet Univer holds and its order does not list: shown nowhere, read by the model at the end (ASM-AD27)
        if (wb.getSheetOrders().length < wb.getWorksheets().size) {
            if (dry) {
                const listed = new Set(wb.getSheetOrders());
                for (const id of Object.keys(wb.getSnapshot().sheets ?? {})) if (!listed.has(id) && wb.getSheetBySheetId(id)) virtual.order.push(id);
            } else this.quietly(() => listUnlisted(this.h));
        }
        const sheets = [...wb.getSheets(), ...virtual.order.map((id) => wb.getSheetBySheetId(id)!)];
        if (sheets.length === 0) throw new AdapterError('capture-failed', 'the workbook has no sheet');
        // every sheet by the key Univer holds it under, which mutations find it by (REQ-AD77: its configured id may differ)
        const keyOf = new Map<Worksheet, string>();
        for (const id of [...wb.getSheetOrders(), ...virtual.order]) {
            const ws = wb.getSheetBySheetId(id);
            if (ws && !keyOf.has(ws)) keyOf.set(ws, id);
        }
        const key = (ws: Worksheet) => keyOf.get(ws) ?? ws.getSheetId();
        const nameOf = (ws: Worksheet): string => virtual.props.get(key(ws))?.name ?? ws.getName();
        const shadowShows = [...this.shadow.sheets.values()].some((sh) => !isHiddenValue(sh.props.hidden));
        if (shadowShows && sheets.every((ws) => ws.isSheetHidden())) {
            const shown = sheets.find((ws) => {
                const sh = this.shadow.sheets.get(key(ws));
                return sh !== undefined && !isHiddenValue(sh.props.hidden);
            }) ?? sheets[0]!;
            if (dry) set(key(shown), { hidden: 0 });
            else this.quietly(() => exec(this.h, M.setHidden, { unitId: this.h.unitId, subUnitId: key(shown), hidden: 0 }));
        }
        // a name the model does not read as it is (empty, longer than 255 characters, not a text; Univer's rename and
        // copy accept such names, R4A-B1): the sheet takes the name the model reads, made free as the model makes it
        // free when it reads a workbook (`univerSheetNames`: the counter appended, from 1)
        for (const ws of sheets) {
            const name = ws.getName() as unknown;
            if (sheetNameOf({ name } as JsonObject) === name) continue;
            const taken = new Set(sheets.filter((o) => o !== ws).map((o) => foldName(String(nameOf(o)))));
            let next = DEFAULT_SHEET_NAME;
            for (let k = 1; taken.has(foldName(next)); k++) next = `${DEFAULT_SHEET_NAME}${k}`;
            if (dry) set(key(ws), { name: next });
            else {
                // a rename the formula plugin does not pass on to the engine (ASM-AD39): it calculates anew (REQ-AD93); not
                // in the end's settle, after which the editor starts nothing
                this.quietly(() => {
                    exec(this.h, M.setName, { unitId: this.h.unitId, subUnitId: key(ws), name: next });
                    if (!this.endSettle) this.recalculate();
                });
            }
        }
        const byName = new Map<string, string[]>();
        for (const ws of sheets) {
            const fold = foldName(nameOf(ws));
            const list = byName.get(fold);
            if (list) list.push(key(ws));
            else byName.set(fold, [key(ws)]);
        }
        for (const [fold, ids] of byName) {
            if (ids.length < 2) continue;
            // the sheet the shadow knows under this name keeps it (shadow names are unique, so there is one at most)
            const keepers = ids.filter((id) => sameName(this.shadow.sheets.get(id)?.props.name, fold));
            if (keepers.length === 0) keepers.push(ids[0]!);
            for (const id of ids) {
                if (keepers.includes(id)) continue;
                const taken = new Set(sheets.map((ws) => foldName(nameOf(ws))));
                const name = nameOf(wb.getSheetBySheetId(id)!);
                const own = this.shadow.sheets.get(id)?.props.name;
                let next = typeof own === 'string' && !taken.has(foldName(own)) ? own : '';
                for (let k = 2; !next || taken.has(foldName(next)); k++) next = `${name.slice(0, 200)} (${k})`;
                if (dry) set(id, { name: next });
                else {
                    this.quietly(() => {
                        exec(this.h, M.setName, { unitId: this.h.unitId, subUnitId: id, name: next });
                        if (!this.endSettle) this.recalculate();
                    });
                }
            }
        }
        return dry ? virtual : undefined;
    }

    /** The sheet of the shadow, other than `except`, whose name is `name` by the model's fold (02 INV-M4, REQ-M49). */
    private holder(name: unknown, except: string): string | undefined {
        for (const [id, sheet] of this.shadow.sheets) if (id !== except && sameName(sheet.props.name, name)) return id;
        return undefined;
    }

    /** A name for a sheet to hold for a moment: nobody in the shadow has it and no sheet is to get it (`targets` folded). */
    private freeName(id: string, targets: ReadonlySet<string>): string {
        let name = `~${hashStr(id).slice(0, 8)}`;
        while (this.holder(name, '') !== undefined || targets.has(foldName(name))) name += '~';
        return name;
    }

    /**
     * Bring the shadow's sheet list and sheet properties to what Univer shows, every step valid on the state it
     * lands on: sheets become visible first; renames into free names go before insertions that need those names;
     * insertions (which may bring visible sheets) before removals; removals before the renames that need the
     * names of the removed sheets; hiding last; then the order. Name and visibility of every sheet are always
     * compared, so a missed report cannot leave them behind (R2A-3).
     */
    private settleSheetProps(): void {
        const wb = workbookOf(this.h);
        const virtual = this.repairSheets(wb);
        const order = [...new Set([...wb.getSheetOrders(), ...(virtual?.order ?? [])])].filter((id) => wb.getSheetBySheetId(id));
        const now = new Map<string, Props>(order.map((id) => [id, { ...readProps(wb, wb.getSheetBySheetId(id)!), ...virtual?.props.get(id) }]));
        const targets = new Set(order.map((id) => foldName(String(now.get(id)!.name))));
        // a. sheets that become visible
        for (const id of order) {
            const hidden = now.get(id)!.hidden;
            const sheet = this.shadow.sheets.get(id);
            if (sheet && isHiddenValue(sheet.props.hidden) && !isHiddenValue(hidden)) this.emit({ t: 'sheet.set', sheet: id, props: { hidden: hidden ?? 0 } });
        }
        // b. renames whose name is free already
        this.settleNames(order, now, targets, false);
        // c. sheets Univer has and the shadow does not, under a name nobody has if theirs is still taken
        for (const id of order) {
            if (this.shadow.sheets.has(id)) continue;
            const raw = this.rawSheet(wb, id);
            // the end's dry settle: the name and visibility the repairs would have given it (REQ-AD152)
            const repaired = virtual?.props.get(id);
            if (repaired) Object.assign(raw, repaired);
            if (this.holder(raw.name, id) !== undefined) raw.name = this.freeName(id, targets);
            this.emit({ t: 'sheet.insert', sheet: id, index: Math.min(order.indexOf(id), this.shadow.order.length), raw });
        }
        // d. sheets the shadow has and Univer does not
        for (const id of [...this.shadow.order]) {
            if (now.has(id)) continue;
            this.touched.delete(id);
            this.emit({ t: 'sheet.remove', sheet: id, index: this.shadow.order.indexOf(id) });
        }
        // e. the remaining names
        this.settleNames(order, now, targets, true);
        // f. the other properties, hiding included
        for (const id of order) {
            const patch = diffProps(this.shadow.sheets.get(id)!.props, now.get(id), SHEET_PROP_KEYS);
            if (patch) delete patch.name;
            if (patch && Object.keys(patch).length) this.emit({ t: 'sheet.set', sheet: id, props: patch });
        }
        // g. the order
        this.settleOrder(order);
    }

    /**
     * Rename sheets to their Univer names ("targets"), each one only when its target is free; with `park`, names
     * going round in a cycle are resolved by parking one sheet under a name nobody has.
     *
     * Names are compared by the model's fold (`foldName`), as the model does (02 INV-M4, REQ-M49): a name is "held" by a sheet whose
     * name differs from it in case only, and a rename to one's own name in other case is free.
     *
     * Termination (R2A-1). Let P be the sheets whose shadow name differs from their target. Univer names are
     * unique by the fold (`repairSheets`) and, when `park` is set, the shadow holds exactly Univer's
     * sheets, so the targets are pairwise distinct in that sense. A round either renames a sheet of P whose target
     * is free, and P shrinks, or finds every target taken. A target t(s) held by another sheet x means x is in P:
     * otherwise x's own target would be its shadow name, equal to t(s) but for case, and two targets would
     * coincide. So "s -> holder of t(s)" maps P into P without fixed points and has a cycle; following it |P| times
     * from any sheet ends on the cycle, and that sheet is parked under a name that is neither held nor a target.
     * Its old name is the target of its predecessor on the cycle and is now free (shadow names are unique without
     * regard to case in every valid state), so the next round renames that predecessor: P shrinks at least every
     * second round, 2|P| rounds at most. Without `park` every round shrinks P or ends the loop. The round budget
     * turns a broken invariant into a capture failure instead of a hang.
     */
    private settleNames(order: readonly string[], now: ReadonlyMap<string, Props>, targets: ReadonlySet<string>, park: boolean): void {
        const pending = new Map<string, unknown>();
        for (const id of order) {
            const sheet = this.shadow.sheets.get(id);
            const want = now.get(id)!.name;
            if (sheet && sheet.props.name !== want) pending.set(id, want);
        }
        let rounds = 2 * pending.size + 1;
        while (pending.size) {
            if (rounds-- <= 0) throw new AdapterError('capture-failed', 'sheet names could not be settled', { pending: [...pending] });
            const free = [...pending].find(([id, name]) => this.holder(name, id) === undefined);
            if (free) {
                this.emit({ t: 'sheet.set', sheet: free[0], props: { name: free[1] as Json } });
                pending.delete(free[0]);
                continue;
            }
            if (!park) return;
            let id = pending.keys().next().value as string;
            for (let i = 0; i < pending.size; i++) {
                const next = this.holder(pending.get(id), id);
                if (next === undefined || !pending.has(next)) throw new AdapterError('capture-failed', 'sheet names could not be settled', { pending: [...pending] });
                id = next;
            }
            this.emit({ t: 'sheet.set', sheet: id, props: { name: this.freeName(id, targets) } });
        }
    }

    /**
     * Move sheets until the shadow's order is Univer's. The sheets of a longest common subsequence (leaving out the
     * ones a mutation said it moved) stay; every other sheet moves at most twice, and one user move is one op.
     */
    private settleOrder(order: readonly string[]): void {
        const at = new Map(order.map((id, i) => [id, i]));
        const candidates = this.shadow.order.filter((id) => !this.moved.has(id));
        // kept while a marked mutation has not run (REQ-AD172): a move of the order it makes is still to be told apart
        if (!this.holding()) this.moved.clear();
        const keep = new Set(longestIncreasing(candidates.map((id) => at.get(id)!)).map((i) => candidates[i]!));
        let budget = 2 * order.length + 1;
        for (let i = 0; i < order.length;) {
            const cur = this.shadow.order[i]!;
            const want = order[i]!;
            if (cur === want) {
                i++;
                continue;
            }
            if (budget-- <= 0) throw new AdapterError('capture-failed', 'the sheet order could not be settled');
            if (!keep.has(want)) this.emit({ t: 'sheet.move', sheet: want, to: i });
            else this.emit({ t: 'sheet.move', sheet: cur, to: at.get(cur)! });
        }
    }

    /** The complete, self-contained worksheet data of a Univer sheet in model form (styles inlined). */
    private rawSheet(wb: Workbook, id: string): JsonObject {
        const ws = wb.getSheetBySheetId(id)!;
        this.repair(() => dropBeyond(this.h, id));
        const sheet = readSheet(wb, ws);
        // merges the model cannot have are dropped in Univer as well (REQ-AD28)
        if (mergesOf(ws).length !== sheet.merges.length) this.repair(() => reconcileMerges(this.h, id, sheet.merges));
        return sheetToRaw(sheet, id);
    }

    /**
     * Before Univer changes a row or column count: drop what it keeps beyond both its count and the shadow's, so
     * that nothing stale comes back into view and is taken for a local edit (R2A-6). What lies between the two
     * counts is what the shadow still holds there (a shrink not flushed yet, being undone).
     */
    private dropGhosts(sheet: string): void {
        const ws = worksheetOf(this.h, sheet);
        const shadow = this.shadow.sheets.get(sheet);
        if (!ws || !shadow) return;
        this.quietly(() => dropBeyond(this.h, sheet, Math.max(ws.getRowCount(), shadow.rowCount), Math.max(ws.getColumnCount(), shadow.colCount)));
    }

    /**
     * What the formula engine writes back is the value of formula cells, made when it computed and written a few
     * awaits later (ASM-AD21). It is not replicated (REQ-AD64), and it has no business on any other cell: a write onto
     * a cell that holds no formula, and one that would remove a formula cell, are dropped from the mutation before
     * Univer executes it. Such a write is stale (a remote operation applied in between removed or moved the formula,
     * or wrote the plain cell the engine had copied; Univer drops a stale result by itself only for scalar results,
     * with `sourceFormulaData`), or it is the engine's copy `{ ...cell }` of a plain cell in the way of an array that
     * cannot spill. For such a cell without a value the engine has also set `v: ""` on Univer's cell object itself:
     * that blank is taken out of the cell, so that the cell keeps the content the model gives it (R2A-4).
     */
    private keepResultsOnFormulas(sheet: string, p: Params): void {
        const matrix = p.cellValue;
        const ws = worksheetOf(this.h, sheet);
        const shadow = this.shadow.sheets.get(sheet);
        if (!isObject(matrix as Json) || !ws || !shadow) return;
        const cells = ws.getCellMatrix();
        // the shared-formula groups whose primary is not where the engine read it any more (`sourceFormulaData`: the
        // formulas it computed, by position): the run started before the primary went (a removal executed meanwhile), and
        // its results for the members are written where the members were. A member without a primary holds no result
        // in a fresh Univer (REQ-AD90; the simulation's seed 12051)
        const gone = new Set<string>();
        const source = p.sourceFormulaData;
        if (isObject(source as Json)) {
            for (const [rk, row] of Object.entries(source as Record<string, unknown>)) {
                if (!isObject(row as Json)) continue;
                for (const [ck, read] of Object.entries(row as Record<string, { f?: unknown; si?: unknown } | null>)) {
                    if (typeof read?.si !== 'string' || typeof read.f !== 'string' || read.f === '') continue;
                    const now = cells.getValue(Number(rk), Number(ck)) as { f?: unknown; si?: unknown } | undefined | null;
                    if (now?.si !== read.si || typeof now.f !== 'string' || now.f === '') gone.add(read.si);
                }
            }
        }
        // a primary is a cell whose `f` is a formula, as the engine takes one (ASM-AD153): `{f:'B1', si}` is none (R24A-A2)
        const primaries = lazyPrimaries(cells, true);
        // the groups with a cell whose `f` is any text, as the other callers count primaries (the D1217 ruling on QB1):
        // the ones the engine's copies of members keep to (below)
        const textPrimaries = lazyPrimaries(cells);
        for (const rk of Object.keys(matrix as object)) {
            const row = (matrix as Record<string, unknown>)[rk];
            if (!isObject(row as Json)) continue;
            for (const ck of Object.keys(row as object)) {
                const live = cells.getValue(Number(rk), Number(ck)) as Record<string, unknown> | undefined | null;
                const si = typeof live?.si === 'string' && live.si !== '' ? live.si : undefined;
                // a member: a cell of a group whose `f` is no formula (none, or a text such as `B1`, `=`; ASM-AD153, ASM-AD159)
                const member = si !== undefined && !formulaString(live!.f);
                // a member without a primary: its primary went in this run (`gone`), or before it. In a blocked array's way
                // the engine copies it (`{ ...cell }`) as it copies a plain cell, and does not compute it (ASM-AD55): what
                // comes onto it is such a copy (R8A-B2, B's seeds 961026, 921022). Elsewhere a result can still come onto
                // it, of a run that computed the group as it was (ASM-AD60): a fresh Univer shows no value there (REQ-AD90;
                // B's seed 630045, one client keeping `#SPILL!` on two such members). A member whose `f` is a text counts
                // too (R24A-A2, REQ-AD227: `{f:'B1', si:'zz'}` written while a calculation computed the cell's formula)
                const orphan = member && (gone.has(si) || !primaries().has(si));
                // a formula cell: its `f` is a formula, or it is a member of a group with a primary. A cell whose `f` is a
                // text and no formula, with no `si` (`{f:'B1'}`, `{f:'='}`), is none: the engine computes nothing for it
                // (ASM-AD153), and a result that comes onto it is one of a calculation that began while the cell held a
                // formula (a reference: no record for the sheets plugin to drop it by), kept, it stayed for good where the
                // other clients show none (R24A-A2, A's q02; REQ-AD227)
                const formula = !!live && (formulaString(live.f) || member) && !orphan;
                const write = (row as Record<string, unknown>)[ck];
                // the engine's copy of a cell in a blocked array's way (`{ ...cell }`, ASM-AD21: it carries the cell's own
                // `f` and `si`; no result does): a fresh Univer keeps it, its blank typed by the merge (ASM-AD47), so it
                // is kept as before REQ-AD227 where the cell's `f` is a text (R24A-B1, B's w01: seed 509 at its first step,
                // `{f:'=', si:'g3'}` over a spill with no primary of `g3`; ASM-AD167), and on a member whose group has a
                // cell whose `f` is a text (`{f:'B1', si}`) and did not lose it in this run (B's e01 seed 540: a bare
                // `{si:'g2'}` over a spill, `g2` with a text member only). A member of a group with no such cell is an
                // orphan whose copy goes (R8A-B2). A copy holds the cell's formula identity as it is now (`sameFormula`,
                // REQ-AD242, as every other place compares it): a copy of the cell from before a write that kept its `f` and
                // took its `si` would be none (no path found brings one: the engine takes its copy as it computes, after such
                // a write; the fix's `probes/e3-copy.test.ts`)
                const copy = !formula && !!live && isObject(write as Json) && ((typeof live.f === 'string' && live.f !== '' && sameFormula(write as { f?: unknown; si?: unknown }, live)) || (si !== undefined && (write as Record<string, unknown>).si === si && !gone.has(si) && textPrimaries().has(si)));
                if ((formula || copy) && isObject(write as Json)) {
                    // the result only: the engine also writes a number format (`s`) and its own `custom`, which are
                    // replicated state no user set (REQ-AD70, R4A-A1, A2, B8)
                    for (const k of Object.keys(write as object)) if (!RESULT_KEYS.has(k)) delete (write as Record<string, unknown>)[k];
                    continue;
                }
                delete (row as Record<string, unknown>)[ck];
                // the blank set on the cell may have been taken back already, by a comparison before this mutation
                if (isEngineBlank(live, shadow.cells.get(Number(rk))?.get(Number(ck))) || (orphan && isOrphanBlank(live, shadow.cells.get(Number(rk))?.get(Number(ck))))) delete live.v;
            }
        }
    }

    /**
     * The engine's blanks (`isEngineBlank`) still on cells in the ranges of the arrays a calculation found blocked, taken
     * back at its end. The engine sets one on each cell in the way as it computes and writes the cell's copy in its result,
     * where `keepResultsOnFormulas` takes the blank back. A cell whose formula a write cleared meanwhile (a remote one,
     * keeping the cell's style) gets no copy: the engine's copy of a formula cell is the formula's own result, which Univer
     * drops once the formula is gone (`sourceFormulaData`). Its blank stayed, and a later style write typed it: Univer
     * read through the model held an empty text the model does not hold (INV-C1, the coordinator's seed 9018 in the
     * formula group, one run in seven to ten after REQ-AD105; R7A-X5). The formulas that read such a cell are computed
     * again with the follow-ups (REQ-AD107), as for a blank taken back there. Linear in the size of those ranges.
     */
    private blanksLeft(blocked: ReadonlyMap<string, readonly IRange[]>): void {
        for (const [sheet, ranges] of blocked) {
            const ws = worksheetOf(this.h, sheet);
            if (!ws) continue;
            const cells = ws.getCellMatrix();
            const shadow = this.shadow.sheets.get(sheet);
            const primaries = lazyPrimaries(cells);
            for (const g of ranges) {
                for (let r = g.startRow; r <= g.endRow; r++) {
                    for (let c = g.startColumn; c <= g.endColumn; c++) {
                        if (r === g.startRow && c === g.startColumn) continue;
                        // not on a formula cell: a fresh Univer shows the engine's blank on a formula in an array's way too;
                        // a member without a primary is no formula to the engine (ASM-AD55, R8A-B2)
                        const live = cells.getValue(r, c) as unknown;
                        const model = shadow?.cells.get(r)?.get(c);
                        if (!isEngineBlank(live, model) && !(isOrphanBlank(live, model) && !primaries().has((live as { si: string }).si))) continue;
                        delete live.v;
                    }
                }
            }
        }
    }

    /**
     * Every engine blank on the workbook taken back (`isEngineBlank`, and on a member whose group has no primary on the
     * sheet, `isOrphanBlank`), wherever it was left: the start from no state of the stable result (REQ-AD117; R9A-B2, a
     * copy `{s, v: ""}` one client kept outside the ranges the calculations after it found blocked). Linear in the cells.
     */
    private allBlanksBack(): void {
        for (const ws of sheetsOf(this.h)) {
            const shadow = this.shadow.sheets.get(ws.getSheetId());
            const cells = ws.getCellMatrix();
            const primaries = lazyPrimaries(cells);
            cells.forValue((r, c, live) => {
                const model = shadow?.cells.get(r)?.get(c);
                if (isEngineBlank(live, model) || (isOrphanBlank(live, model) && !primaries().has(live.si))) delete (live as Record<string, unknown>).v;
            });
        }
    }

    /**
     * The engine's blanks of a sheet whose cells are about to move (a structure mutation, a move of a range, local or
     * remote) while the engine is calculating: every cell of the sheet that holds one (`isEngineBlank`), taken back now.
     * The engine sets its blank on the object of a cell in the way of an array as it computes, and writes the copies of
     * those cells in its result a few turns later, by the positions of when it computed (ASM-AD21, ASM-AD47); there
     * `keepResultsOnFormulas` takes it back. A mutation in between moves the cell with its blank, the result comes
     * where the cell no longer is, and the blank stayed for ever: Univer read through the model held an empty text the
     * model does not hold (INV-C1, the coordinator's seed 9018; REQ-AD105). Linear in the cells of the sheet, and only
     * while the engine is calculating. The rest of that calculation's results, written by the old positions too, are
     * computed anew by a full calculation at its end (`afterCalculation`).
     */
    private blanksBeforeMove(sheet: string): void {
        this.movedRun = true;
        this.movedSheets.add(sheet);
        const ws = worksheetOf(this.h, sheet);
        const shadow = this.shadow.sheets.get(sheet);
        if (!ws) return;
        ws.getCellMatrix().forValue((r, c, live) => {
            if (isEngineBlank(live, shadow?.cells.get(r)?.get(c))) delete (live as Record<string, unknown>).v;
        });
    }

    /**
     * The engine's blanks (`isEngineBlank`) on every sheet, taken back before a local command's handler runs while the engine
     * calculates (REQ-AD201, R19A-B1). A command reads cells before its first mutation and keeps what it read: Univer's undo
     * data of a write is a deep copy of the old cells (`SetRangeValuesUndoMutationFactory`, ASM-AD144), a sheet's copy a
     * copy of its cells (`CopySheetCommand`), a fill or a paste the source's cells. A blank read there came back typed
     * (`mergeCellData`, ASM-AD47) with the undo, or went into the copied sheet at once, and capture handed out
     * `{v: "", t: 1}`, an empty text nobody wrote (B's q01; the fix's b1-real with the engine: a style or a number on a
     * blocked array's plain cell undone, a sheet copied). Every command of the turn sees what the model holds; the
     * engine's result for the cell, which carries the blank too, is taken back as it comes (`keepResultsOnFormulas`).
     * Linear in the cells of the workbook, once per command run while the engine calculates.
     */
    private blanksBeforeCommand(): void {
        for (const ws of sheetsOf(this.h)) {
            const shadow = this.shadow.sheets.get(ws.getSheetId());
            ws.getCellMatrix().forValue((r, c, live) => {
                if (isEngineBlank(live, shadow?.cells.get(r)?.get(c))) delete (live as Record<string, unknown>).v;
            });
        }
    }

    /**
     * The cells the formula plugin's rewrite names (executed from the before-listener of the local write `outer` on
     * `sheet`, ASM-AD163), with their value and formula keys as they are before it, kept for `outer`'s `valueKeysChanged`
     * (R27A-E2, REQ-AD224). A cell kept by an earlier rewrite of the same write keeps what it held then. Linear in the
     * cells of the rewrite.
     */
    private keepRewritten(outer: object, sheet: string, cellValue: unknown): void {
        const now = valueKeysOf(this.h, sheet, cellValue);
        const had = this.rewrittenBefore.get(outer);
        if (had === undefined || had.sheet !== sheet) {
            this.rewrittenBefore.set(outer, { sheet, cells: now });
            return;
        }
        for (const [r, row] of Object.entries(now)) for (const [c, keys] of Object.entries(row)) if (!had.cells[r]?.[c]) (had.cells[r] ??= {})[c] = keys;
    }

    /**
     * The cells of Univer's undo of a write that are the engine's blank as Univer copied it with the old cells
     * (`SetRangeValuesUndoMutationFactory` deep-copies them, ASM-AD144): written as no value, which is what the cell held in
     * the model. Univer's undo data is copied from its cells, which hold an empty text without a type only as the engine's
     * blank (`isEngineBlank`: every empty text a command writes is typed, ASM-AD47, and a load types every value, REQ-AD68),
     * so no empty text anybody wrote is changed; a redo writes the command's own values, which may be an empty text the
     * user typed, and is left alone (REQ-AD201 item 2, B's q01: the blank set by hand, no engine). Linear in the cells of
     * the undo.
     */
    private blanksUndone(sheet: string, matrix: unknown): void {
        if (!isObject(matrix as Json)) return;
        const shadow = this.shadow.sheets.get(sheet);
        for (const [r, row] of Object.entries(matrix as Record<string, unknown>)) {
            if (!isObject(row as Json)) continue;
            for (const [c, cell] of Object.entries(row as Record<string, unknown>)) {
                if (isEngineBlank(cell, shadow?.cells.get(Number(r))?.get(Number(c)))) cell.v = null;
            }
        }
    }

    /**
     * The engine's blanks (`isEngineBlank`) on the cells a local write is about to write, taken back before Univer executes
     * it (REQ-AD198, R18 QB1). The engine sets its blank on a plain cell in a blocked array's way as it computes, and takes
     * it back with its result a few turns later (`keepResultsOnFormulas`, ASM-AD21). A write in between that carries no
     * value (a style, a cell's custom data) leaves the blank there and gives it a type (`mergeCellData`, ASM-AD47): capture
     * then read `{v: "", t: 1}` and handed it out as the user's empty text (B's chaos seed 1840595 left it on Univer only;
     * `adapters.r18.test.ts` "QB1"). Linear in the cells of the write.
     */
    private blanksUnder(sheet: string, matrix: unknown): void {
        if (!isObject(matrix as Json)) return;
        const cells = worksheetOf(this.h, sheet)?.getCellMatrix();
        if (!cells) return;
        const shadow = this.shadow.sheets.get(sheet);
        for (const [r, row] of Object.entries(matrix as Record<string, unknown>)) {
            if (!isObject(row as Json)) continue;
            for (const c of Object.keys(row as object)) {
                const live = cells.getValue(Number(r), Number(c)) as unknown;
                if (isEngineBlank(live, shadow?.cells.get(Number(r))?.get(Number(c)))) delete live.v;
            }
        }
    }

    /**
     * The blank the formula engine sets on a cell in the way of an array (above) is on the cell object at once, and in
     * a mutation only a few awaits later (ASM-AD21). A comparison in between (a remote column insertion compares the
     * whole sheet) would take it for a change. A value without a type that is an empty text, in a cell that is no
     * formula and where the model has no value, is that blank: Univer types every empty text a command writes, and a
     * load gives the model's type to every value (REQ-AD68). It is taken back the same way, before cells are read.
     */
    private takeBackEngineBlanks(matrix: ReturnType<Worksheet['getCellMatrix']>, shadow: Sheet, positions: ReadonlyArray<[number, number]>): void {
        for (const [r, c] of positions) {
            const live = matrix.getValue(r, c) as unknown;
            if (isEngineBlank(live, shadow.cells.get(r)?.get(c))) delete live.v;
        }
    }

    /** Compare what is touched in one sheet with the shadow and emit the difference. */
    private settleSheet(id: string, t: Touched): void {
        const wb = workbookOf(this.h);
        const ws = wb.getSheetBySheetId(id);
        const shadow = this.shadow.sheets.get(id);
        if (!ws || !shadow) return;
        const rowCount = ws.getRowCount();
        const colCount = ws.getColumnCount();
        if (!isIndex(rowCount) || !isIndex(colCount)) {
            throw new AdapterError('capture-failed', `Univer reports ${String(rowCount)} rows and ${String(colCount)} columns for sheet ${id}`);
        }
        // a count changed without an insert or a remove, or its report went missing
        if (rowCount !== shadow.rowCount || colCount !== shadow.colCount) t.all = true;
        if (t.all) {
            // handed out as rows or columns inserted or removed: a client that applies them calculates in full (REQ-AD102),
            // and so does this one at the end of the flush (`outgoing`, REQ-AD235)
            if (rowCount !== shadow.rowCount || colCount !== shadow.colCount) this.countsOut = true;
            if (rowCount > shadow.rowCount) this.emit({ t: 'rows.insert', sheet: id, at: shadow.rowCount, n: rowCount - shadow.rowCount });
            if (rowCount < shadow.rowCount) this.emit({ t: 'rows.remove', sheet: id, at: rowCount, n: shadow.rowCount - rowCount });
            if (colCount > shadow.colCount) this.emit({ t: 'cols.insert', sheet: id, at: shadow.colCount, n: colCount - shadow.colCount });
            if (colCount < shadow.colCount) this.emit({ t: 'cols.remove', sheet: id, at: colCount, n: shadow.colCount - colCount });
            // what Univer keeps beyond the counts is never shown and has no place in the model (R2A-6, REQ-AD61)
            this.repair(() => dropBeyond(this.h, id));
        } else if (touchedBeyond(t, rowCount, colCount)) {
            // a command wrote beyond the counts (a range shifted right past the last column; the formula plugin
            // moving formulas of another sheet along with a moved row): dropped as well, so it cannot come back
            this.repair(() => dropBeyond(this.h, id));
        }

        if (t.merges || t.all) this.settleMerges(id, shadow, modelMerges(ws), mergesOf(ws).length);

        // cells, read the way `readBook` reads them (R2A-7); nothing beyond the counts (R2A-6)
        const matrix = ws.getCellMatrix();
        const inside = (i: number, count: number) => Number.isInteger(i) && i >= 0 && i < count;
        const positions: Array<[number, number]> = [];
        const wholeRow = (r: number) => {
            if (!inside(r, rowCount)) return;
            const cols = new IndexSet(shadow.cells.get(r)?.keys() ?? []);
            const row = matrix.getRow(r);
            if (row) for (const c of Object.keys(row)) cols.add(Number(c));
            for (const c of cols) if (inside(c, colCount)) positions.push([r, c]);
        };
        // every row either side holds cells in (the shadow's and Univer's), once
        let heldRows: IndexSet | undefined;
        const held = (): IndexSet => {
            if (!heldRows) {
                heldRows = new IndexSet(shadow.cells.keys());
                for (const r of Object.keys(matrix.getMatrix())) heldRows.add(Number(r));
            }
            return heldRows;
        };
        if (t.all) {
            for (const r of held()) wholeRow(r);
        } else {
            // rows compared whole (inserted): a row neither side holds compares equal, so a range longer than the shadow's
            // rows is visited through the rows held, and n inserted rows cost what the sheet holds, not n (R8A-B3, REQ-AD115)
            for (const [from, to] of t.wholeRows.ranges()) {
                const lo = Math.max(0, from);
                const hi = Math.min(to, rowCount);
                if (hi - lo <= shadow.cells.size) {
                    for (let r = lo; r < hi; r++) wholeRow(r);
                } else {
                    for (const r of held()) if (r >= lo && r < hi) wholeRow(r);
                }
            }
            for (const [r, set] of t.cells) {
                if (t.wholeRows.has(r) || !inside(r, rowCount)) continue;
                for (const c of set) if (inside(c, colCount)) positions.push([r, c]);
            }
            const wholeCols = t.wholeCols.size;
            if (wholeCols) {
                // every row either side holds, in the columns compared whole; what the lines above took is not taken again.
                // A place neither side holds compares equal: in a row that holds fewer cells than there are such columns,
                // only the places it holds are taken, so that n new columns cost what the rows hold, not rows x n
                // (REQ-AD108, R7A-B1)
                for (const r of held()) {
                    if (t.wholeRows.has(r) || !inside(r, rowCount)) continue;
                    const marked = t.cells.get(r);
                    const had = shadow.cells.get(r);
                    const row = matrix.getRow(r);
                    const keys = row ? Object.keys(row) : [];
                    if ((had?.size ?? 0) + keys.length < wholeCols) {
                        const held = new IndexSet(had?.keys() ?? []);
                        for (const c of keys) held.add(Number(c));
                        for (const c of held) if (t.wholeCols.has(c) && inside(c, colCount) && !marked?.has(c)) positions.push([r, c]);
                    } else {
                        for (const c of t.wholeCols) if (inside(c, colCount) && !marked?.has(c)) positions.push([r, c]);
                    }
                }
            }
        }
        if (positions.length) {
            this.takeBackEngineBlanks(matrix, shadow, positions);
            const read = readPart(wb, ws, { cells: positions });
            // objects keyed by index are built by `keyedObject` (02 REQ-M40: one key far out must not cost a dense array)
            const rowKeys: string[] = [];
            const byRow = new Map<string, [string[], CellPatch[]]>();
            for (const [r, c] of positions) {
                const patch = diffCell(shadow.cells.get(r)?.get(c), read.cells.get(r)?.get(c));
                if (!patch) continue;
                let row = byRow.get(String(r));
                if (!row) {
                    byRow.set(String(r), (row = [[], []]));
                    rowKeys.push(String(r));
                }
                row[0].push(String(c));
                row[1].push(patch);
            }
            if (rowKeys.length) {
                const cells: CellsPatch = keyedObject(rowKeys, rowKeys.map((rk) => keyedObject(...byRow.get(rk)!)));
                this.emit({ t: 'cells.set', sheet: id, cells });
            }
        }

        // row and column properties, read through the model's extraction (R2A-7)
        const axis = (rows: boolean): IndexedPatch | undefined => {
            const have = rows ? shadow.rows : shadow.cols;
            const count = rows ? rowCount : colCount;
            const bag = (rows ? ws.getRowManager().getRowData() : ws.getColumnManager().getColumnData()) as Record<string, unknown>;
            const idx = new IndexSet();
            // as for the cells: a row or column neither side holds properties for compares equal, so a range longer than
            // the shadow's entries is visited through the entries held (REQ-AD115)
            let heldKeys: number[] | undefined;
            const heldIdx = () => (heldKeys ??= [...have.keys(), ...Object.keys(bag).map(Number)]);
            if (t.all) {
                for (const i of heldIdx()) if (inside(i, count)) idx.add(i);
            } else {
                for (const [from, to] of (rows ? t.rows : t.cols).ranges()) {
                    const lo = Math.max(0, from);
                    const hi = Math.min(to, count);
                    if (hi - lo <= have.size) {
                        for (let i = lo; i < hi; i++) idx.add(i);
                    } else {
                        for (const i of heldIdx()) if (inside(i, count) && i >= lo && i < hi) idx.add(i);
                    }
                }
            }
            if (idx.size === 0) return undefined;
            const read = readPart(wb, ws, rows ? { rows: idx } : { cols: idx });
            const keys: string[] = [];
            const patches: PropsPatch[] = [];
            for (const i of idx) {
                const patch = diffProps(have.get(i), (rows ? read.rows : read.cols).get(i));
                if (!patch) continue;
                keys.push(String(i));
                patches.push(patch);
            }
            return keys.length ? keyedObject(keys, patches) : undefined;
        };
        const rows = axis(true);
        if (rows) this.emit({ t: 'rows.set', sheet: id, rows });
        const cols = axis(false);
        if (cols) this.emit({ t: 'cols.set', sheet: id, cols });
    }

    /**
     * Merges, compared by key (R2A-10: no step is quadratic). `now` is what the model reads from Univer's merges
     * (`modelMerges`); merges Univer lists beyond that are dropped in Univer too (REQ-AD28). The operations are
     * checked for form; that the added merges are inside the sheet and overlap nothing holds by construction (they
     * belong to one valid set), which `precheck` would check in quadratic time; for the same reason the shadow
     * takes that set directly instead of applying the operations one rectangle at a time.
     */
    private settleMerges(id: string, shadow: Sheet, now: Rect[], listed: number): void {
        if (now.length !== listed) this.repair(() => reconcileMerges(this.h, id, now));
        const want = new Set(now.map(rectKey));
        const have = new Set(shadow.merges.map(rectKey));
        const remove = shadow.merges.filter((m) => !want.has(rectKey(m))).map((m) => ({ ...m }));
        const add = now.filter((m) => !have.has(rectKey(m))).map((m) => ({ ...m }));
        if (remove.length === 0 && add.length === 0) return;
        const ops: Op[] = [];
        for (let i = 0; i < remove.length; i += MAX_RECTS_PER_OP) ops.push({ t: 'merges.remove', sheet: id, rects: remove.slice(i, i + MAX_RECTS_PER_OP) });
        for (let i = 0; i < add.length; i += MAX_RECTS_PER_OP) ops.push({ t: 'merges.add', sheet: id, rects: add.slice(i, i + MAX_RECTS_PER_OP) });
        // the model's bound on the merges of a sheet, on the shadow as each operation lands (`mergeLimit`, 02 REQ-M55,
        // REQ-AD62, REQ-AD174): never an operation the server refuses; a merge that came by no path `refusal` judges fails
        // capture here, and the session loads the workbook again
        const kept = remove.length ? shadow.merges.filter((m) => want.has(rectKey(m))) : [...shadow.merges];
        const view = { sheets: new Map([[id, { ...shadow, merges: kept }]]) } as unknown as Book;
        for (const op of ops) {
            const why = validateOp(op) ?? (op.t === 'merges.add' ? mergeLimit(view, op) : null);
            if (why) throw new AdapterError('capture-failed', `capture produced an invalid ${op.t} operation: ${why}`, { op });
            // appended one at a time (05 REQ-P32: no call spreads an array whose length a user decides)
            if (op.t === 'merges.add') for (const r of op.rects) kept.push(r);
        }
        appendAll(this.pending, ops);
        shadow.merges = now.map((m) => ({ ...m })).sort(compareRect);
    }
}

/** The model's reason for an operation that makes a sheet's merges weigh more than its bound (02 REQ-M55). */
const TOO_MANY_MERGED = 'too many merged cells';

/**
 * The cell matrices of the chunks of large sheets' copies an editor executed as they were announced (`copyChunk`,
 * REQ-AD187): Univer replays the same objects at idle (ASM-AD138), and any editor of the runtime turns the replay down.
 * Each object is a copy command's own; held weakly.
 */
const CHUNKS_DONE = new WeakSet<object>();

/**
 * A chunk's cell matrix emptied, the object itself (REQ-AD187, R18A-A1): Univer's replay executes it as a write of no
 * cell (sheets 1.6.3 `SetRangeValuesMutation` walks the matrix it is given, ASM-AD143). Linear in the chunk's rows.
 */
function emptyChunk(cells: Record<string, unknown>): void {
    for (const r of Object.keys(cells)) delete cells[r];
}

/**
 * Whether the merges of a sheet as the model reads them from Univer (`have`) would weigh more than the model's bound
 * after a local mutation adds `added` (merges, those `have` holds already left out: Univer's list would hold them twice,
 * the model once) or grows them by an insertion `op` (the merges whose first row, or column, is before `at` and whose last
 * is at or after it, 02 §4.5), as `mergeLimit` weighs it (02 REQ-M55, REQ-AD174): only when it adds weight (REQ-M56: a
 * sheet over the bound already, from a document stored before the bound, takes every edit that adds none). Linear in
 * the merges.
 */
function mergesOver(have: readonly Rect[], added: readonly Rect[], op?: StructOp): boolean {
    let grows = 0;
    if (op && (op.t === 'rows.insert' || op.t === 'cols.insert')) {
        const rows = op.t === 'rows.insert';
        for (const m of have) {
            if (rows ? m.r0 < op.at && op.at <= m.r1 : m.c0 < op.at && op.at <= m.c1) grows += op.n * (rows ? m.c1 - m.c0 + 1 + MERGE_ROW_WEIGHT : m.r1 - m.r0 + 1);
        }
    }
    const held = new Set(have.map(rectKey));
    for (const r of added) if (rectArea(r) >= 2 && !held.has(rectKey(r))) grows += mergeWeight(r);
    if (grows === 0) return false;
    let w = grows;
    for (const m of have) {
        if (w > MAX_MERGE_WEIGHT) break;
        if (rectArea(m) >= 2) w += mergeWeight(m);
    }
    return w > MAX_MERGE_WEIGHT;
}

/** Indexes of a longest strictly increasing subsequence of `seq` (at most 256 sheets: quadratic is fine). */
function longestIncreasing(seq: readonly number[]): number[] {
    const len = seq.map(() => 1);
    const prev = seq.map(() => -1);
    let best = -1;
    for (let i = 0; i < seq.length; i++) {
        for (let j = 0; j < i; j++) {
            if (seq[j]! < seq[i]! && len[j]! + 1 > len[i]!) {
                len[i] = len[j]! + 1;
                prev[i] = j;
            }
        }
        if (best < 0 || len[i]! > len[best]!) best = i;
    }
    const out: number[] = [];
    for (let i = best; i >= 0; i = prev[i]!) out.unshift(i);
    return out;
}
