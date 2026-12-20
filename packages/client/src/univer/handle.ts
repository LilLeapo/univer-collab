/**
 * The only place (together with the other files in this directory) that touches Univer (AGENTS.md, REQ-A1).
 */
import type { IExecutionOptions, IResourceHook, IUniverInstanceService, IWorkbookData, Workbook, Worksheet } from '@univerjs/core';
import type { Book, Cell, Json, JsonObject, Op, Props, Rect, Sheet } from '@univer-collab/ot';
import { ICommandService, UniverInstanceType } from '@univerjs/core';
import { extractBook, extractSheet, keyedObject } from '@univer-collab/ot';
import { plainJson } from './plain';
import { ownCall, ownWrites } from './executing';

/**
 * The objects of a Univer's formula engine the reads of a calculation go through (ASM-AD102, REQ-AD154), and its trigger
 * (ASM-AD106, REQ-AD155): from the Univer's injector, `{ calculation: injector.get(CalculateController), formulas:
 * injector.get(FormulaDataModel), trigger: injector.get(FormulaCalculationTriggerService) }` (all exported by
 * `@univerjs/engine-formula` 1.6.3; there is no `CalculateController` when the engine does not compute).
 */
export interface EngineReads {
    /** the engine's `CalculateController`: its listener reads a calculation's formulas in `_calculate` */
    calculation: object;
    /** the engine's `FormulaDataModel`: `getFormulaData` scans the cells of every workbook for their formulas */
    formulas: object;
    /**
     * the engine's `FormulaCalculationTriggerService`: until its start (a browser's Univer before `LifecycleStages.Rendered`,
     * ASM-AD106) no calculation starts, and a pass that waits for that is not waiting for a stuck engine (REQ-AD155).
     * Without it, every pass the engine has not started counts against the bound of REQ-AD145 (LIM-AD48).
     */
    trigger?: object;
}

/**
 * Whether the engine's trigger has started (ASM-AD106): its `_started` (engine-formula 1.6.3 45103, set by `start()` at
 * 45111), read only; true when the host gave no trigger, or one without that field (LIM-AD48).
 */
export function triggerStarted(engine: EngineReads | undefined): boolean {
    const t = engine?.trigger as { _started?: unknown } | undefined;
    return t?._started !== false;
}

/**
 * A calculation's end whose `onCommandExecuted` listeners Univer did not call (REQ-AD209): what the engine's trigger
 * service does with it in its own listener (ASM-AD151, engine-formula 1.6.3 45140–45142 and 45190–45202: the end states
 * 1, 2 and 3 clear `_executionInProgress`, and the calculations asked for meanwhile are scheduled; while that field is
 * true, `_flush` starts no calculation, 45173–45178) is done now, with the end's parameters. `none`: the trigger had the
 * end (the field is false), nothing to do; `done`: done; `unknown`: no trigger was given, or one not of 1.6.3's shape
 * (LIM-AD48), and the trigger may still count the calculation as going on.
 */
export function triggerEnded(engine: EngineReads | undefined, params: unknown): 'none' | 'done' | 'unknown' {
    const t = engine?.trigger as { _executionInProgress?: unknown; _handleCalculationNotification?: unknown } | undefined;
    if (t === undefined || typeof t._executionInProgress !== 'boolean') return 'unknown';
    if (!t._executionInProgress) return 'none';
    if (typeof t._handleCalculationNotification !== 'function') return 'unknown';
    (t._handleCalculationNotification as (p: unknown) => void).call(t, params);
    return 'done';
}

export interface UniverHandle {
    commands: ICommandService;
    instances: IUniverInstanceService;
    unitId: string;
    /** Univer's `IUndoRedoService` (or anything with its `clearUndoRedo`), for the undo policy of REQ-AD57. */
    undo?: { clearUndoRedo(unitId: string): void };
    /**
     * Univer's `IResourceManagerService` (or anything with its `getAllResourceHooks`): `load` drops through it the
     * workbook resources (plugin data beside the sheets: defined names, protection, range themes) the model does not
     * carry (REQ-AD84, ASM-AD34). Without it, only the workbook snapshot's list of resources is cleared (LIM-AD22).
     */
    resources?: { getAllResourceHooks(): readonly IResourceHook[] };
    /**
     * Univer's formula engine, the two objects its reads of a calculation's formulas go through (`CalculateController` and
     * `FormulaDataModel` of `@univerjs/engine-formula`, ASM-AD102): capture keeps the formulas the engine never ends from
     * that read, and from nothing else (REQ-AD144, REQ-AD148). The host gives them (the adapters import only Univer's core
     * and sheets packages, ENG-2; REQ-AD154), directly or through `UniverEditor.of`'s `engine`; a handle without them keeps
     * nothing from the engine, which then stops on such a formula, and REQ-AD145 reports that (LIM-AD47).
     */
    engine?: EngineReads;
    /**
     * Set by the editor on the handle it makes for itself (`bind`); a host leaves it out. The workbook object the editor
     * attached to (04 REQ-AD139): every read of the adapters is of this object, never of another unit that has, or later
     * gets, the same id (Univer looks units up by id, the first of any type, core 1.6.3 26242, ASM-AD94).
     */
    workbook?: Workbook;
    /**
     * Set with `workbook`: why the adapters must write nothing into Univer now, undefined while they may: the editor's end
     * (REQ-AD139), or the stop of REQ-AD131 until a load begins (REQ-AD140). It ends the editor first when its workbook is
     * no longer one of the Univer's units. Every write of the adapters asks it first (`exec`, `run`).
     */
    ended?: () => AdapterError | undefined;
}

export type AdapterErrorCode =
    | 'apply-failed'
    | 'apply-mismatch'
    | 'missing-unit'
    | 'capture-failed'
    | 'shared-univer'
    | 'shared-runtime'
    | 'workbook-disposed'
    | 'univer-disposed'
    | 'disposed'
    | 'engine-stuck';

export class AdapterError extends Error {
    /**
     * On a failure thrown by `flush` (`capture-failed`, the stop of REQ-AD131, the end of REQ-AD139): the local changes
     * capture had already turned into operations and not yet handed out when it failed, in order (REQ-AD59, LIM-AD13).
     * They are never sent; the caller reports them as discarded when it loads the workbook again (or, after an end, when
     * its load fails). Empty when the failure came from applying remote operations or from a load.
     */
    captured?: readonly Op[];

    /**
     * `shared-univer`: the Univer holds another workbook (04 REQ-AD131): the editor will not attach or load, or, once
     * attached, capture stopped when the other one came (every later `flush` and `apply` throws it).
     *
     * `shared-runtime`: another collaborative editor is attached in this JavaScript runtime (04 REQ-AD138): the editor
     * will not attach, load or start synchronising (a new `onDirty` subscriber) until that one ends. Nothing was changed.
     *
     * `workbook-disposed`, `univer-disposed`, `disposed`: the editor ended (04 REQ-AD139): its workbook was disposed, or its
     * Univer, or the host disposed the editor. Every later `flush`, `apply` and `load` throws it, and the editor writes
     * nothing into any Univer again; what capture had made of the edits before the end is in `captured`, never sent.
     *
     * `engine-stuck`: the formula engine of the editor's Univer gave no sign for the bound while the editor waited for it
     * (04 REQ-AD145): a calculation that will not end. It is only told to the host (`onStuck`, a microtask later, once for
     * each stop), never thrown: capture goes on as usual, every edit before and after it captured and handed out by
     * `flush` (REQ-AD157, round 13; R14A QA5). That Univer computes no formula of the workbook again, and a load does not
     * change that: the host makes a new Univer and editor for the document (REQ-AD145 item 4).
     */
    constructor(readonly code: AdapterErrorCode, message: string, readonly detail?: unknown) {
        super(message);
        this.name = 'AdapterError';
    }
}

export function workbookOf(h: UniverHandle): Workbook {
    // the editor's: the object it attached to, whatever unit answers to its id now (REQ-AD139)
    if (h.workbook) return h.workbook;
    const wb = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET);
    if (!wb) throw new AdapterError('missing-unit', `workbook ${h.unitId} not found`);
    return wb;
}

/**
 * The editor's own handle (REQ-AD139): `h` bound to the workbook of its id the Univer lists now (among its workbooks,
 * whatever unit of another type has that id; ASM-AD94), and to `ended`. Throws `missing-unit` when there is none.
 */
export function bind(h: UniverHandle, ended?: () => AdapterError | undefined): UniverHandle {
    const workbook = h.workbook ?? h.instances.getAllUnitsForType<Workbook>(UniverInstanceType.UNIVER_SHEET).find((u) => u.getUnitId() === h.unitId);
    if (!workbook) throw new AdapterError('missing-unit', `workbook ${h.unitId} not found`);
    return { commands: h.commands, instances: h.instances, unitId: h.unitId, undo: h.undo, resources: h.resources, engine: h.engine, workbook, ended: ended ?? h.ended };
}

/** Whether the bound workbook of `h` is one of its Univer's workbooks still (REQ-AD139); a handle not bound: its id names one. */
export function workbookListed(h: UniverHandle): boolean {
    if (!h.workbook) return !!h.instances.getUnit(h.unitId, UniverInstanceType.UNIVER_SHEET);
    return h.instances.getAllUnitsForType<Workbook>(UniverInstanceType.UNIVER_SHEET).includes(h.workbook);
}

/** Throw why the adapters must write nothing now (`UniverHandle.ended`: the end of REQ-AD139, the stop of REQ-AD131). */
export function live(h: UniverHandle): void {
    const over = h.ended?.();
    if (over) throw over;
}

/**
 * Execute one of the formula engine's own local mutations (a calculation's trigger, the array state, results kept),
 * which the adapters write so that Univer shows what a fresh Univer shows (REQ-AD63, REQ-AD64): nothing once the editor
 * ended (REQ-AD139: its end is what `flush`, `apply` and `load` report) or stopped (REQ-AD131, until a load begins).
 * Returns what Univer returned; false when skipped.
 */
export function run(h: UniverHandle, id: string, params: object, options: IExecutionOptions): boolean {
    if (h.ended?.()) return false;
    // an own write, never refused as another's made while the adapters write (REQ-AD167), whatever a host's wrapper
    // passes on (REQ-AD175)
    ownWrites.add(params);
    const was = ownCall.id;
    ownCall.id = id;
    try {
        return h.commands.syncExecuteCommand(id, params, options);
    } finally {
        ownCall.id = was;
    }
}

export function worksheetOf(h: UniverHandle, sheetId: string): Worksheet | undefined {
    return workbookOf(h).getSheetBySheetId(sheetId) ?? undefined;
}

/**
 * Execute one mutation the way the adapters write to Univer (REQ-AD39): as a collaboration write, reported as
 * `apply-failed` when Univer throws or returns false; the editor's end (REQ-AD139) or stop (REQ-AD131) instead.
 */
export function exec(h: UniverHandle, id: string, params: object): void {
    // nothing once the editor ended (REQ-AD139) or stopped (REQ-AD131): that is thrown instead
    live(h);
    let ok: boolean;
    // an own write, never refused as another's made while the adapters write (REQ-AD167), whatever a host's wrapper
    // passes on (REQ-AD175)
    ownWrites.add(params);
    const was = ownCall.id;
    ownCall.id = id;
    try {
        ok = h.commands.syncExecuteCommand(id, params, { fromCollab: true });
    } catch (e) {
        // a listener before the handler ended the editor or stopped it (it disposed the workbook, whose mutation handler
        // then throws, ASM-AD138; or made another): the end or the stop is thrown, not `apply-failed` (REQ-AD186, R17A-B3)
        live(h);
        throw new AdapterError('apply-failed', `${id} threw: ${(e as Error).message}`, { id, params });
    } finally {
        ownCall.id = was;
    }
    // a listener of the mutation ended the editor (it disposed the workbook or the Univer): what follows the write, its
    // check included, would read what is no longer the editor's; the end is thrown instead (REQ-AD139)
    live(h);
    if (!ok) throw new AdapterError('apply-failed', `${id} returned false`, { id, params });
}

/** Plain JSON copy of the workbook snapshot (cells, styles table, sheet order), by `plainJson` (REQ-AD74). */
export function snapshotOf(h: UniverHandle): IWorkbookData {
    return plainJson(workbookOf(h).save());
}

/** The replicated state of the workbook as a model book. */
export function readBook(h: UniverHandle): Book {
    return extractBook(snapshotOf(h) as unknown as JsonObject);
}

/** Plain JSON copy of a cell or a row / column entry, with a style id replaced by the style it names (null when unknown). */
export function plainEntry(wb: Workbook, raw: unknown): JsonObject | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const plain = plainJson(raw) as JsonObject;
    if (typeof plain.s === 'string') {
        const style = wb.getStyles().get(plain.s);
        plain.s = style ? (plainJson(style) as unknown as Json) : null;
    }
    return plain;
}

export interface SheetPart {
    cells?: Iterable<readonly [number, number]>;
    rows?: Iterable<number>;
    cols?: Iterable<number>;
}

/**
 * Some cells, rows and columns of a worksheet in model form, read the way `readBook` reads the whole workbook:
 * through `extractSheet`, with the sheet's real row and column counts (spec 04 §1.1, R2A-7). The capture and
 * the apply checks use this instead of normalising on their own, so that both always agree with `readBook`.
 */
export function readPart(wb: Workbook, ws: Worksheet, part: SheetPart): Sheet {
    // objects keyed by index are built by `keyedObject` (02 REQ-M40: one key far out must not cost a dense array)
    const rowKeys: string[] = [];
    const byRow = new Map<string, [string[], JsonObject[]]>();
    const matrix = ws.getCellMatrix();
    for (const [r, c] of part.cells ?? []) {
        const raw = plainEntry(wb, matrix.getValue(r, c));
        if (!raw) continue;
        let row = byRow.get(String(r));
        if (!row) {
            byRow.set(String(r), (row = [[], []]));
            rowKeys.push(String(r));
        }
        row[0].push(String(c));
        row[1].push(raw);
    }
    const cellData: JsonObject = keyedObject(rowKeys, rowKeys.map((rk) => keyedObject(...byRow.get(rk)!) as Json));
    const bagOf = (bag: Record<string, unknown>, indexes: Iterable<number>): JsonObject => {
        const keys: string[] = [];
        const values: JsonObject[] = [];
        for (const i of indexes) {
            const raw = plainEntry(wb, bag[i]);
            if (!raw) continue;
            keys.push(String(i));
            values.push(raw);
        }
        return keyedObject(keys, values);
    };
    const rowData = bagOf(ws.getRowManager().getRowData() as Record<string, unknown>, part.rows ?? []);
    const columnData = bagOf(ws.getColumnManager().getColumnData() as Record<string, unknown>, part.cols ?? []);
    return extractSheet({ rowCount: ws.getRowCount(), columnCount: ws.getColumnCount(), cellData, rowData, columnData });
}

/**
 * The replicated properties of a worksheet, read through `extractSheet` from its configuration without the cell,
 * row, column and merge data (and with a default style id resolved), so that they agree with `readBook`.
 */
export function readProps(wb: Workbook, ws: Worksheet): Props {
    const config = ws.getConfig() as unknown as Record<string, unknown>;
    const header: JsonObject = {};
    for (const k of Object.keys(config)) {
        if (k === 'cellData' || k === 'rowData' || k === 'columnData' || k === 'mergeData') continue;
        const v = config[k];
        if (v !== undefined) header[k] = plainJson(v) as Json;
    }
    if (typeof header.defaultStyle === 'string') {
        const style = wb.getStyles().get(header.defaultStyle);
        header.defaultStyle = style ? (plainJson(style) as unknown as Json) : null;
    }
    return extractSheet(header).props;
}

/** The merges Univer lists for a worksheet, as rectangles, in its own order, as they are. */
export function mergesOf(ws: Worksheet): Rect[] {
    return ws.getMergeData().map((m) => ({ r0: m.startRow, r1: m.endRow, c0: m.startColumn, c1: m.endColumn }));
}

/**
 * The merges of a worksheet as the model reads them (`extractSheet`): inside the sheet, at least two cells, one of
 * each, none overlapping another (an overlapping group is dropped whole), sorted. Sub-quadratic (R2A-10).
 */
export function modelMerges(ws: Worksheet): Rect[] {
    const mergeData = plainJson(ws.getMergeData()) as unknown as Json;
    return extractSheet({ rowCount: ws.getRowCount(), columnCount: ws.getColumnCount(), mergeData }).merges;
}

const isIndexIn = (i: number, count: number): boolean => Number.isInteger(i) && i >= 0 && i < count;

/**
 * A whole worksheet in model form, as `readBook` reads it, except that what Univer keeps beyond the row and
 * column counts is left out (R2A-6: it is never shown and the model has no place for it).
 */
export function readSheet(wb: Workbook, ws: Worksheet): Sheet {
    const rowCount = ws.getRowCount();
    const colCount = ws.getColumnCount();
    const cells: Array<[number, number]> = [];
    const matrix = ws.getCellMatrix().getMatrix() as unknown as Record<string, Record<string, unknown> | undefined>;
    for (const rk of Object.keys(matrix)) {
        const r = Number(rk);
        if (!isIndexIn(r, rowCount)) continue;
        for (const ck of Object.keys(matrix[rk] ?? {})) if (isIndexIn(Number(ck), colCount)) cells.push([r, Number(ck)]);
    }
    const rows = Object.keys(ws.getRowManager().getRowData()).map(Number).filter((i) => isIndexIn(i, rowCount));
    const cols = Object.keys(ws.getColumnManager().getColumnData()).map(Number).filter((i) => isIndexIn(i, colCount));
    const sheet = readPart(wb, ws, { cells, rows, cols });
    sheet.props = readProps(wb, ws);
    sheet.merges = modelMerges(ws);
    return sheet;
}

/** The replicated state of one cell, with its style resolved. */
export function readCell(h: UniverHandle, sheetId: string, r: number, c: number): Cell | undefined {
    const wb = workbookOf(h);
    const ws = wb.getSheetBySheetId(sheetId);
    if (!ws) return undefined;
    return readPart(wb, ws, { cells: [[r, c]] }).cells.get(r)?.get(c);
}

export { ICommandService };
