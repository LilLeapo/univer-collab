/** Headless Univer instances for differential and simulation tests. */
import type { Book, Json, JsonObject } from '../../ot/src/index';
import type { Workbook, Worksheet } from '@univerjs/core';
import type { EngineReads, UniverHandle } from '../../client/src/univer/handle';
import * as univerEditor from '../../client/src/univer/editor';
import { unsafeShareRuntime } from '../../client/src/univer/runtime';
import { ICommandService, IResourceManagerService, IUndoRedoService, IUniverInstanceService, LocaleType, Univer, UniverInstanceType } from '@univerjs/core';
import { CalculateController, FormulaCalculationTriggerService, FormulaDataModel, UniverFormulaEnginePlugin } from '@univerjs/engine-formula';
import { UniverSheetsPlugin } from '@univerjs/sheets';
import { UniverSheetsFormulaPlugin } from '@univerjs/sheets-formula';
import { bookToRaw, canon, cellFromRaw } from '../../ot/src/index';

/**
 * What a host gives as `UniverHandle.engine` (04 REQ-AD154, ASM-AD102, REQ-AD155): the formula engine's
 * `CalculateController`, `FormulaDataModel` and `FormulaCalculationTriggerService` from the Univer's injector; undefined
 * for a Univer whose engine does not compute (`notExecuteFormula`: Univer registers no `CalculateController` then) or that
 * has none. The adapters cannot take them themselves: they import only Univer's core and sheets packages (ENG-2).
 */
export function engineReadsOf(injector: { get(token: unknown): unknown }): EngineReads | undefined {
    try {
        const calculation = injector.get(CalculateController) as object | undefined;
        const formulas = injector.get(FormulaDataModel) as object | undefined;
        const trigger = injector.get(FormulaCalculationTriggerService) as object | undefined;
        return calculation && formulas ? { calculation, formulas, trigger } : undefined;
    } catch {
        return undefined;
    }
}

export interface Headless extends UniverHandle {
    univer: Univer;
    dispose(): void;
}

export interface HeadlessOptions {
    /** also load the sheets formula plugin (formula calculation and reference updates) */
    formula?: boolean;
    unitId?: string;
    /** configuration of the sheets plugin (`IUniverSheetsConfig`), e.g. `{ freezeSync: false }` */
    sheets?: Record<string, unknown>;
    /**
     * the Univer's `locale` (default en-US): the engine reads it (`DOLLAR`, the financial functions' formats, ASM-AD87),
     * and the host gives every client of a document the same one (04 §4, REQ-AD132), the oracle too
     */
    locale?: LocaleType;
    /**
     * the Univer's editors meet the runtime's check as a host's do (04 REQ-AD138: one collaborative Univer per JavaScript
     * runtime). By default a test Univer's editors share the runtime on purpose (`unsafeShareRuntime`, test only): every
     * test process holds several clients at once (the simulations, the property, each test of two clients), and where a
     * workbook has `SUMIF` or `AVERAGEIF` such clients can come to rest on different values (LIM-AD41)
     */
    checkRuntime?: boolean;
}

export function workbookData(book: Book, unitId: string): JsonObject {
    return bookToRaw(book, { id: unitId, appVersion: '1.6.3', locale: LocaleType.EN_US });
}

/**
 * The few strings the sheets plugin itself asks the locale for. With none at all, the name of a copied sheet is
 * the same on every try and a second copy of one sheet loops for ever (R2A-17).
 */
const LOCALE = { sheets: { tabs: { sheet: 'Sheet', sheetCopy: '(Copy{0})' } } };

/** Start a headless Univer holding one workbook built from snapshot JSON. */
export function headlessFromData(data: JsonObject, opts: HeadlessOptions = {}): Headless {
    const locale = opts.locale ?? LocaleType.EN_US;
    const univer = new Univer({ locale, locales: { [locale]: LOCALE } });
    univer.registerPlugin(UniverFormulaEnginePlugin);
    univer.registerPlugin(UniverSheetsPlugin, opts.sheets as never);
    if (opts.formula) univer.registerPlugin(UniverSheetsFormulaPlugin);
    univer.createUnit(UniverInstanceType.UNIVER_SHEET, JSON.parse(JSON.stringify(data)));
    const injector = univer.__getInjector();
    const instances = injector.get(IUniverInstanceService);
    // several clients in one process: their editors share the runtime on purpose unless the test checks it (REQ-AD138)
    if (!opts.checkRuntime) unsafeShareRuntime(instances);
    const unitId = String(data.id);
    // undo and redo act on the focused unit; an application focuses the workbook it shows (R2A-15)
    instances.focusUnit(unitId);
    const h: Headless = {
        univer,
        unitId,
        commands: injector.get(ICommandService),
        instances,
        undo: injector.get(IUndoRedoService),
        resources: injector.get(IResourceManagerService),
        engine: engineReadsOf(injector),
        dispose: () => {
            disposed.add(h);
            univer.dispose();
        },
    };
    watchEngine(h);
    watchTrigger(h);
    return h;
}

/** Whether the formula engine of each Univer is in the middle of a calculation (`watchEngine`). */
const calculating = new WeakMap<object, { busy: boolean }>();
const CALCULATION_START = 'formula.mutation.set-formula-calculation-start';
const CALCULATION_NOTIFICATION = 'formula.mutation.set-formula-calculation-notification';

/**
 * Follow the formula engine of `h` the way Univer's own trigger service does (`FormulaCalculationTriggerService` of
 * `@univerjs/engine-formula` 1.6.3): a calculation runs from its start mutation to the notification that carries its
 * end state (1, 2 or 3). It yields to the event loop on the way (`requestImmediateMacroTask`), and in between the
 * engine's transient blank may sit on a plain cell in the way of an array (ASM-AD21, REQ-AD80).
 */
function watchEngine(h: Headless): void {
    const state = { busy: false };
    calculating.set(h, state);
    h.commands.onCommandExecuted((info) => {
        if (info.id === CALCULATION_START) state.busy = true;
        else if (info.id === CALCULATION_NOTIFICATION) {
            const end = (info.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState;
            if (end === 1 || end === 2 || end === 3) state.busy = false;
        }
    });
}

/** Whether the formula engine of `h` is in the middle of a calculation. */
export function engineBusy(h: Headless): boolean {
    return calculating.get(h)?.busy ?? false;
}

/**
 * The state of Univer's `FormulaCalculationTriggerService` (`@univerjs/engine-formula` 1.6.3,
 * `lib/es/plugin-DLaNAi0c.js:45094-45213`, ASM-AD33): a write the formula plugin passes on is queued
 * (`_waitingCommandQueue`) and a flush is scheduled 10 ms later (`_timer`); the flush makes the calculation pending
 * (`_hasPendingCalculation`) or starts it (`_executionInProgress`, until the notification that carries the end state;
 * the results are written before it, `_completeExecution`). Before it is started (`_started`, at once under Node) it
 * computes nothing at all.
 */
interface TriggerState {
    _started: boolean;
    _executionInProgress: boolean;
    _hasPendingCalculation: boolean;
    _timer: unknown;
    _waitingCommandQueue: readonly unknown[];
}
const triggers = new WeakMap<object, TriggerState>();
/** Univers disposed: their engines do nothing any more (a disposed trigger service keeps its last timer handle). */
const disposed = new WeakSet<object>();

function watchTrigger(h: Headless): void {
    try {
        triggers.set(h, h.univer.__getInjector().get(FormulaCalculationTriggerService) as unknown as TriggerState);
    } catch {
        // a Univer without the formula engine: nothing is ever pending
    }
}

/**
 * Whether the editor on a handle has brought it to the stable result (04 REQ-AD116); always, with an editor of before
 * round 9 (no `editorSettled`: the old code run in memory by the fix's own configuration).
 */
const editorSettled = (univerEditor as { editorSettled?: (h: object) => boolean }).editorSettled ?? (() => true);

/** What else holds a Univer from rest: the testkit oracle bringing a bare Univer to its stable result (`stable-oracle.ts`). */
const holds = new WeakMap<object, () => boolean>();

/** Hold `h` from rest while `busy()` says so (`engineIdle`), or let it go (undefined). */
export function holdRest(h: object, busy: (() => boolean) | undefined): void {
    if (busy) holds.set(h, busy);
    else holds.delete(h);
}

/**
 * Whether the formula engine of `h` has nothing to do: no calculation running, none pending, no write waiting for the
 * debounced flush (QA4: before it, "not busy" said nothing about a write made a moment ago); and since round 9, the
 * editor on it, if any, has brought it to the stable result (04 REQ-AD116), and so has the oracle on a bare one (`own`:
 * not that hold, for the oracle's own waits).
 */
export function engineIdle(h: Headless, own = false): boolean {
    if (disposed.has(h)) return true;
    if (engineBusy(h)) return false;
    if (!editorSettled(h)) return false;
    if (!own && holds.get(h)?.()) return false;
    const t = triggers.get(h);
    if (!t) return true;
    if (t._executionInProgress || t._hasPendingCalculation || t._timer !== undefined) return false;
    return !t._started || t._waitingCommandQueue.length === 0;
}

/**
 * Wait until the formula engine of every Univer of `hs` is idle (`engineIdle`) on two turns of the event loop in a row,
 * at most `turns` turns (each a timer turn: the engine's debounce is a timer): the moment at which what a Univer holds is
 * the replicated state and the engine's results for everything written so far, without the engine's transient blank
 * (REQ-AD80). Always waits at least two turns, so that a write executed with `executeCommand` a moment ago, whose
 * mutation reaches the engine a few microtasks later, is seen. Tests that compare what Univer holds wait for this, not
 * for a number of milliseconds (R6A-B6); they do not widen the comparison. Returns whether the engines came to rest.
 */
export async function engineSettled(hs: readonly Headless[], turns = 20000, own = false): Promise<boolean> {
    let calm = 0;
    // at least two turns, whatever `turns` says: one turn can never be two calm turns in a row
    for (let i = 0; i < Math.max(2, turns); i++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        calm = hs.every((h) => engineIdle(h, own)) ? calm + 1 : 0;
        if (calm >= 2) return true;
    }
    return false;
}

export function headless(book: Book, opts: HeadlessOptions = {}): Headless {
    return headlessFromData(workbookData(book, opts.unitId ?? 'wb'), opts);
}

/**
 * What a workbook SHOWS, read from Univer's own accessors instead of through the model's extraction, which
 * normalises away exactly the differences a defect would leave (R2A-16): rendered row heights and column widths,
 * visibility, the sheet configuration as stored, merges as listed (duplicates and out-of-range ones included),
 * every cell Univer holds (also beyond the row and column counts) and every row or column entry beyond them.
 * Cells are compared by their model form (`cellFromRaw`, formula results dropped), so that an untyped and a typed
 * spelling of the same shown value do not count as a difference.
 */
export function viewOf(h: Headless): Json {
    const wb = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;
    const styles = wb.getStyles();
    const plain = (x: unknown): Json => (x === undefined ? null : (JSON.parse(JSON.stringify(x)) as Json));
    const sheets: JsonObject = {};
    for (const ws of wb.getSheets()) {
        const config = ws.getConfig() as unknown as Record<string, unknown>;
        const rowCount = ws.getRowCount();
        const colCount = ws.getColumnCount();
        const rm = ws.getRowManager();
        const cm = ws.getColumnManager();
        const rows: Json[] = [];
        for (let i = 0; i < rowCount; i++) rows.push([rm.getRowHeight(i), ws.getRowVisible(i) ? 1 : 0]);
        const cols: Json[] = [];
        for (let i = 0; i < colCount; i++) cols.push([cm.getColumnWidth(i), ws.getColVisible(i) ? 1 : 0]);
        const cells: JsonObject = {};
        ws.getCellMatrix().forValue((r, c, raw) => {
            if (!raw) return;
            const copy = JSON.parse(JSON.stringify(raw)) as JsonObject;
            if (typeof copy.s === 'string') copy.s = plain(styles.get(copy.s));
            const cell = cellFromRaw(copy);
            if (cell) cells[`${r},${c}`] = plain(cell);
        });
        const beyond = (bag: object, count: number) => Object.keys(bag).filter((k) => !(Number(k) >= 0 && Number(k) < count));
        const defaultStyle = typeof config.defaultStyle === 'string' ? styles.get(config.defaultStyle) : config.defaultStyle;
        sheets[ws.getSheetId()] = {
            name: ws.getName(),
            hidden: ws.isSheetHidden() ? 1 : 0,
            tabColor: plain(config.tabColor ?? ''),
            freeze: plain(config.freeze),
            gridlines: plain(config.showGridlines),
            gridlinesColor: plain(config.gridlinesColor),
            defaultStyle: plain(defaultStyle),
            defaultRowHeight: plain(config.defaultRowHeight),
            defaultColumnWidth: plain(config.defaultColumnWidth),
            rightToLeft: plain(config.rightToLeft),
            rowCount,
            colCount,
            merges: ws.getMergeData().map((m) => `${m.startRow}:${m.endRow}:${m.startColumn}:${m.endColumn}`).sort(),
            rows,
            cols,
            cells,
            rowsBeyond: beyond(rm.getRowData(), rowCount),
            colsBeyond: beyond(cm.getColumnData(), colCount),
        };
    }
    return { name: plain(wb.getSnapshot().name), order: [...wb.getSheetOrders()], sheets };
}

/**
 * Univer's interceptors of protection rules (`SheetPermissionViewModelController`, priority 999): they mark a cell with
 * `selectionProtection` and, where the rule's view permission point is false, drop the cell's value, style and rich
 * text and stop the chain (ASM-AD59). Protection rules are not replicated (04 LIM-AD12), so what they hide on the
 * client that set them is not a difference of the replicated state (QB5): the oracles read past them (`shownCell`).
 */
function notProtection(i: { priority?: number; handler?: unknown }): boolean {
    return !(i.priority === 999 && typeof i.handler === 'function' && Function.prototype.toString.call(i.handler).includes('selectionProtection'));
}

/**
 * What `getCell` shows of a cell (every interceptor, spilled arrays included) without the mask of the protection rules
 * this Univer holds (`notProtection`; 04 LIM-AD12, ASM-AD59).
 */
export function shownCell(ws: Worksheet, r: number, c: number): ReturnType<Worksheet['getCell']> {
    return ws.getCellWithFilteredInterceptors(r, c, 'uc-oracle-unprotected', notProtection);
}

/**
 * The values a workbook SHOWS in its cells, formula results and spilled arrays included (`getCell`, through Univer's
 * interceptors), at every position inside the row and column counts: what `viewOf` leaves out. Two Univers holding
 * one model show the same here only when their formula engines computed alike (R6A-B5: every replica, the author
 * included, shows what a fresh Univer made from the model shows, 04 REQ-AD64). Meant for the small sheets of the
 * simulations: linear in rows times columns.
 */
export function shownOf(h: Headless): Json {
    const wb = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;
    const out: JsonObject = {};
    for (const ws of wb.getSheets()) {
        const cells: JsonObject = {};
        const rows = ws.getRowCount();
        const cols = ws.getColumnCount();
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const v = shownCell(ws, r, c)?.v;
                if (v !== undefined && v !== null) cells[`${r},${c}`] = v as Json;
            }
        }
        out[ws.getSheetId()] = cells;
    }
    return out;
}

/** The first differences between two views, as paths. */
export function viewDiff(a: Json, b: Json, path = '', out: string[] = [], max = 8): string[] {
    if (out.length >= max || canon(a) === canon(b)) return out;
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) viewDiff((a as JsonObject)[k] ?? null, (b as JsonObject)[k] ?? null, `${path}.${k}`, out, max);
    } else {
        out.push(`${path}: ${JSON.stringify(a)?.slice(0, 200)} vs ${JSON.stringify(b)?.slice(0, 200)}`);
    }
    return out;
}
