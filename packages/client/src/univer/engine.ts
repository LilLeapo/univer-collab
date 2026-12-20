/**
 * What the adapters do so that every replica, the author included, shows what a fresh Univer made from the model and
 * computed by its own formula engine shows (04 REQ-AD64, REQ-AD76; 10 LIM-1). Where an event leaves a Univer holding
 * engine or plugin state a fresh Univer would not hold, it is brought back here: locally, never captured, never sent.
 *
 *  - `calculateAll`: a full calculation by the engine's own trigger mutation (ASM-AD35), at the end of `load`
 *    (REQ-AD85) and after a sheet is renamed, inserted or removed (REQ-AD93, ASM-AD39);
 *  - `dropResources`: the workbook resources the model does not carry, at `load` (REQ-AD84, ASM-AD34);
 *  - `orphanResults`: the cached results of shared-formula members whose group has no primary (REQ-AD90), and
 *    `orphansBack`: what it took put back when the group has a formula cell again before the engine computed (R28A-C2);
 *  - `resultsDropped`: whether the sheets plugin dropped a result on a cell that shows a value (`dropsResult`, the
 *    plugin's own test: a member whose `f` is a text, a number, a boolean, R27A-A2; a formula whose `si` is no formula id,
 *    R28A-A2), for which capture makes a run of the stable result due (REQ-AD225, REQ-AD229; since round 25 also the
 *    result of the group's formula of before, which REQ-AD219 cleared until then: P26A-A1);
 *  - `ownResults`: the values left on the cells of a local write that are formula content with no formula, for the cells
 *    whose value or formula keys it changes (`valueKeysChanged`; REQ-AD224); `valueWins`: a value written over a text `f`
 *    takes the cell's formula identity away in the write (REQ-AD224);
 *  - `dropArrays`: the engine's array state of sheets whose cells moved without the formula plugin, and at `load`
 *    (REQ-AD104, ASM-AD46; again after a `SET_ARRAYS` in flight, REQ-AD110);
 *  - `freshBookSettings`: the date system and calculation settings of a fresh workbook, at `load` (REQ-AD99, ASM-AD43).
 * The full calculation clears the engine's dependency trees (REQ-AD97). The follow-ups at the end of a calculation are
 * capture's (`afterCalculation`, REQ-AD107).
 */
import type { IRange, IResourceHook, Workbook } from '@univerjs/core';
import type { UniverHandle } from './handle';
import { normalizeWorkbookCalculationSettings, ObjectMatrix, Tools, UniverInstanceType } from '@univerjs/core';
import { exec, live, run, workbookOf, worksheetOf } from './handle';

/** The formula engine's own mutation to start a calculation (engine-formula 1.6.3 `SetTriggerFormulaCalculationStartMutation`). */
export const TRIGGER_CALCULATION = 'formula.mutation.set-trigger-formula-calculation-start';
/** The engine's whole array state, set by its own mutation (engine-formula 1.6.3 `SetArrayFormulaDataMutation`, ASM-AD38). */
export const SET_ARRAYS = 'formula.mutation.set-array-formula-data';
/** The engine's mutations that open and close a calculation (engine-formula 1.6.3 `CalculateController`). */
export const CALCULATION_START = 'formula.mutation.set-formula-calculation-start';
export const CALCULATION_NOTIFICATION = 'formula.mutation.set-formula-calculation-notification';
/**
 * The engine's results of a calculation (engine-formula 1.6.3 `SetFormulaCalculationResultMutation`): the sheets plugin's
 * `onCommandExecuted` listener writes them into the cells (ASM-AD149); its handler writes nothing.
 */
export const CALCULATION_RESULT = 'formula.mutation.set-formula-calculation-result';
const SET_RANGE_VALUES = 'sheet.mutation.set-range-values';
const REMOVE_DEFINED_NAME = 'formula.mutation.remove-defined-name';

/**
 * A full calculation of every formula, local (`onlyLocal`) and no document state (REQ-AD63): the trigger mutation with
 * `forceCalculation` (ASM-AD35). Debounced by the engine with the other triggers of the moment. Nothing without the
 * formula engine. The caller runs it where capture does not look (`quietly`), though capture ignores it anyway.
 *
 * It clears the dependency tree of every sheet of the workbook too (`clearDependencyTreeCache`, REQ-AD97, ASM-AD41): a
 * forced calculation alone builds the dependencies anew, but goes on using the ranges the engine resolved for each
 * formula the last time as long as the sheets' ids, order and sizes are the same, whatever their names are now. After
 * a rename, a removal and an insertion under the same name, or a load, a formula that names a sheet would go on
 * reading the sheet its name meant before (R7A-A2, A3, B2, B3).
 */
export function calculateAll(h: UniverHandle): void {
    if (!h.commands.hasCommand(TRIGGER_CALCULATION)) return;
    const sheets: Record<string, string> = {};
    for (const ws of workbookOf(h).getSheets()) sheets[ws.getSheetId()] = '1';
    run(h, TRIGGER_CALCULATION, { forceCalculation: true, clearDependencyTreeCache: { [h.unitId]: sheets } }, { onlyLocal: true });
}

/** The workbook's calculation settings, set by their own mutation (sheets 1.6.3 `SetWorkbookCalculationSettingsMutation`, ASM-AD43). */
export const SET_CALCULATION_SETTINGS = 'sheet.mutation.set-workbook-calculation-settings';

/**
 * The workbook-level settings the formula engine reads that the model does not carry (REQ-AD99, R7A-A1), brought to
 * what a fresh Univer made from the model holds (ASM-AD43): no date system (core 1.6.3 `Workbook`: a workbook made
 * without one has none, which is the 1900 system; `getDateSystem` reads the snapshot on every call, and no mutation
 * sets it, so it is taken off the snapshot), and the default calculation settings (by their own mutation, which the
 * formula plugin passes on to the engine; the snapshot then holds what a fresh workbook holds). Run quietly by the
 * caller, at `load`; the engine calculates afterwards.
 */
export function freshBookSettings(h: UniverHandle): void {
    const wb = workbookOf(h);
    const snapshot = wb.getSnapshot() as { dateSystem?: unknown; calculationSettings?: unknown };
    if ('dateSystem' in snapshot) delete snapshot.dateSystem;
    const fresh = normalizeWorkbookCalculationSettings(undefined);
    if (JSON.stringify(snapshot.calculationSettings) !== JSON.stringify(fresh)) exec(h, SET_CALCULATION_SETTINGS, { unitId: h.unitId, settings: fresh });
}

/** Tell the engine that cells of a sheet changed under it (its trigger mutation with `dirtyRanges`, local). */
export function dirty(h: UniverHandle, sheet: string, ranges: readonly IRange[]): void {
    if (ranges.length === 0 || !h.commands.hasCommand(TRIGGER_CALCULATION)) return;
    const dirtyRanges = ranges.map((range) => ({ unitId: h.unitId, sheetId: sheet, range }));
    run(h, TRIGGER_CALCULATION, { dirtyRanges }, { onlyLocal: true });
}

/**
 * Rows of a sheet hidden or shown, told to the engine the way the formula plugin tells it of the two row mutations it
 * follows (`set-row-hidden`, `set-row-visible`; s-formula 1.6.3 `_initialHideRow` and `_getHideRowMutation`, 2531-2551
 * and 2660-2668, ASM-AD51): every cell of those rows dirty, and the sheet's dependency tree cleared. The engine reads
 * which rows are hidden when each calculation starts (s-formula 438 `getHiddenRowsFiltered`, e-formula 4365-4385), and
 * SUBTOTAL(1xx) and AGGREGATE with a hidden-rows option skip them (e-formula 19365, 19420, 19527); a formula that reads
 * those rows is computed again only when the engine is told (REQ-AD112, R8A-A1). The other way a row is hidden, the row
 * data mutation (`set-row-data` with `hd`: what `apply` writes for a remote `rows.set`, and what an application may
 * execute itself), the plugin does not follow. No column: the engine reads no hidden column. Linear in the rows.
 */
export function rowsShown(h: UniverHandle, sheet: string, rows: readonly number[]): void {
    const ws = worksheetOf(h, sheet);
    if (rows.length === 0 || !ws || !h.commands.hasCommand(TRIGGER_CALCULATION)) return;
    const sorted = [...rows].sort((a, b) => a - b);
    const endColumn = Math.max(0, ws.getColumnCount() - 1);
    const dirtyRanges: Array<{ unitId: string; sheetId: string; range: IRange }> = [];
    for (const r of sorted) {
        const last = dirtyRanges[dirtyRanges.length - 1];
        if (last && last.range.endRow + 1 >= r) last.range.endRow = Math.max(last.range.endRow, r);
        else dirtyRanges.push({ unitId: h.unitId, sheetId: sheet, range: { startRow: r, endRow: r, startColumn: 0, endColumn } });
    }
    run(h, TRIGGER_CALCULATION, { dirtyRanges, clearDependencyTreeCache: { [h.unitId]: { [sheet]: '1' } } }, { onlyLocal: true });
}

/** Whether a map of maps (the engine's `dirtyNameMap`, by workbook then sheet) names anything. */
export function hasNested(x: unknown): boolean {
    if (!x || typeof x !== 'object') return false;
    return Object.values(x).some((inner) => inner !== null && typeof inner === 'object' && Object.keys(inner).length > 0);
}

type Rule = { id?: unknown; subUnitId?: unknown };
/** Core's permission objects (`AuthzIoLocalService`, core 1.6.3 `index.js:22681-22720`, ASM-AD42). */
const AUTHZ_PLUGIN = 'SHEET_AuthzIoMockService_PLUGIN';

/** What a hook holds for each other unit of the Univer it serves, by its own `toJson`. */
function otherUnits(h: UniverHandle, hook: IResourceHook): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const type of hook.businesses) {
        for (const unit of h.instances.getAllUnitsForType<{ getUnitId(): string }>(type)) {
            const id = unit.getUnitId();
            if (id !== h.unitId) out.push([id, hook.toJson(id)]);
        }
    }
    return out;
}

/**
 * The hook's `onUnLoad` of the workbook; what it took away from another unit (`before`) is given back (REQ-AD98), and
 * only that: a hook whose `toJson` gives every unit's state at once, by unit id (the same text whatever unit it is asked
 * for, as the worksheet protection points' hook of sheets 1.6.3, whose `onLoad` replaces the whole model, ASM-AD53), gets
 * it back without this workbook's part, which a fresh Univer does not hold (R8A-A4).
 */
function unload(h: UniverHandle, hook: IResourceHook, before: ReadonlyArray<[string, string]>): void {
    const mine = hook.toJson(h.unitId);
    const whole = before.length > 0 && typeof mine === 'string' && mine !== '' && before.every(([, json]) => json === mine);
    hook.onUnLoad(h.unitId);
    for (const [id, json] of before) {
        if (hook.toJson(id) === json) continue;
        const value = typeof json === 'string' && json !== '' ? (hook.parseJson(json) as unknown) : undefined;
        if (value === undefined) continue;
        if (whole && value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const others = { ...(value as Record<string, unknown>) };
            delete others[h.unitId];
            hook.onLoad(id, others as never);
        } else {
            hook.onLoad(id, value as never);
        }
    }
}
/** What a hook holds for the workbook, by the hook's own `toJson` and `parseJson` (no JSON is parsed here, REQ-AD74). */
const held = (hook: IResourceHook, unitId: string): Record<string, unknown> => {
    const json = hook.toJson(unitId);
    const x = typeof json === 'string' && json !== '' ? (hook.parseJson(json) as unknown) : undefined;
    return x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
};

/**
 * Whether the workbook may hold a defined name (REQ-AD214, ASM-AD155): what the names' hook of sheets 1.6.3
 * (`SHEET_DEFINED_NAME_PLUGIN`, whose `toJson` gives the names service's map of the workbook) holds for it; true where
 * that cannot be seen (no `resources`, no such hook). The engine's lexer reads a name wherever a token is one, a token
 * shaped like a cell's address or a function's name included.
 */
export function holdsNames(h: UniverHandle): boolean {
    const hook = h.resources?.getAllResourceHooks().find((x) => x.pluginName === 'SHEET_DEFINED_NAME_PLUGIN');
    return !hook || Object.keys(held(hook, h.unitId)).length > 0;
}

/**
 * Drop every workbook resource of the workbook (REQ-AD84): plugin data that lives beside the sheets, which the model
 * does not carry (04 REQ-AD10), so that the Univer holds what a fresh Univer made from the model holds (ASM-AD34). For
 * every resource hook of the sheets that Univer has, its own `onUnLoad`, except where that does not do it in 1.6.3:
 * the defined names (`onUnLoad` removes them from the names service, but the engine goes on computing the formulas
 * that used them with what it made of them), the range protection rules (its `onUnLoad` drops a cache, not the rules)
 * and the worksheet protection rules (its `onUnLoad` drops every base permission point of the workbook): those are
 * removed by the engine's and the protection plugin's own mutations. Then the snapshot's own list, which a hook registered later would load from (core's
 * `ResourceLoaderService`), is emptied. Run quietly by the caller; the engine is to calculate afterwards.
 *
 * Nothing outside the workbook changes (REQ-AD98, R7A-A9): core's permission objects (`AuthzIoLocalService`, whose
 * `onUnLoad` drops the objects of every unit, ASM-AD42) keep those of other units, and what any other hook holds for
 * another unit of the Univer (its own `toJson`) is given back to it (`onLoad`) when its `onUnLoad` took it away.
 */
export function dropResources(h: UniverHandle): void {
    const unitId = h.unitId;
    const wb = workbookOf(h);
    for (const hook of h.resources?.getAllResourceHooks() ?? []) {
        if (!hook.businesses.includes(UniverInstanceType.UNIVER_SHEET)) continue;
        // hooks go by id: nothing once the editor ended (REQ-AD139), whatever unit has the id then
        live(h);
        if (hook.pluginName === AUTHZ_PLUGIN) {
            // `toJson(any)`: every unit's permission objects, by id, each naming its unit (`unitID`); `onUnLoad` drops them all
            const others = Object.entries(held(hook, unitId)).filter(([, o]) => (o as { unitID?: unknown } | null)?.unitID !== unitId);
            hook.onUnLoad(unitId);
            if (others.length) hook.onLoad(unitId, Object.fromEntries(others));
            continue;
        }
        const before = otherUnits(h, hook);
        if (hook.pluginName === 'SHEET_RANGE_PROTECTION_PLUGIN') {
            // `toJson(unit)`: the rules of the workbook by sheet
            for (const [subUnitId, rules] of Object.entries(held(hook, unitId))) {
                const ruleIds = Array.isArray(rules) ? (rules as Rule[]).map((r) => r.id).filter((id) => typeof id === 'string') : [];
                if (ruleIds.length) exec(h, 'sheet.mutation.delete-range-protection', { unitId, subUnitId, ruleIds });
            }
            unload(h, hook, before);
            continue;
        }
        if (hook.pluginName === 'SHEET_DEFINED_NAME_PLUGIN' && h.commands.hasCommand(REMOVE_DEFINED_NAME)) {
            // by the engine's own mutation, whose dirty conversion makes the engine forget what it made of each name;
            // `onUnLoad` alone leaves formulas that used one computing with it (R6A-A1)
            for (const item of Object.values(held(hook, unitId))) {
                const name = item as { id?: unknown; name?: unknown; formulaOrRefString?: unknown };
                if (typeof name?.id === 'string') exec(h, REMOVE_DEFINED_NAME, { ...name, unitId });
            }
            unload(h, hook, before);
            continue;
        }
        if (hook.pluginName === 'SHEET_WORKSHEET_PROTECTION_PLUGIN') {
            // `toJson` gives the rules of every workbook, by workbook
            const rules = held(hook, unitId)[unitId];
            for (const rule of Array.isArray(rules) ? (rules as Rule[]) : []) {
                if (typeof rule.subUnitId === 'string') exec(h, 'sheet.mutation.delete-worksheet-protection', { unitId, subUnitId: rule.subUnitId });
            }
            continue;
        }
        unload(h, hook, before);
    }
    const snapshot = wb.getSnapshot() as { resources?: unknown[] };
    if (snapshot.resources?.length) snapshot.resources = [];
}

type Raw = { f?: unknown; si?: unknown; v?: unknown; t?: unknown } | null | undefined;
const present = (x: unknown) => x !== undefined && x !== null;
/**
 * A formula as the engine takes one (core 1.6.3 `isFormulaString`, ASM-AD153): a text that starts with `=` and has more. A
 * cell of a group whose `f` is another text (`'='`, `'B1'`) is a member of its group (R22A-A3, ASM-AD159).
 */
export const formulaString = (f: unknown): f is string => typeof f === 'string' && f.length > 1 && f.startsWith('=');

/** A shared formula's id as the engine takes one (core `isFormulaId`, ASM-AD153): a text that is not empty. */
const formulaId = (si: unknown): si is string => typeof si === 'string' && si !== '';

/** The formula the engine records for a result it computed for a cell (`_currentSourceFormula`, ASM-AD159, ASM-AD164). */
export interface Recorded {
    readonly f: unknown;
    readonly si: unknown;
}

/**
 * The formula the engine records for what it computes for a cell, from the cell's item of its formula data (`setCurrent`,
 * ASM-AD159, ASM-AD186): a member's (an item with an offset, `x` or `y` not 0) is `{f: "", si}`, any other's is the
 * item's own `f` and `si`. Undefined for no item (the engine computes nothing for the cell).
 */
export function recorded(item: unknown): Recorded | undefined {
    if (!item || typeof item !== 'object') return undefined;
    const x = item as { f?: unknown; si?: unknown; x?: unknown; y?: unknown };
    return { f: (x.x ?? 0) !== 0 || (x.y ?? 0) !== 0 ? '' : x.f, si: x.si };
}

/**
 * The formula the engine records for a cell as Univer holds it now (`recorded` of the item the engine makes of it,
 * `buildSheetFormulaData`, ASM-AD153, ASM-AD186): `cell.f || ""` a formula text: that `f`, with the `si` only when
 * `cell.si || ""` is a formula id (a number, a boolean, `""` is none: the engine holds such a cell as a plain formula);
 * else a formula id: a member, `{f: "", si}` (when its group has a formula cell on the sheet; else the engine computes
 * nothing for it and records nothing); else undefined.
 */
export function recordedNow(cell: Raw): Recorded | undefined {
    const f = cell?.f || '';
    const si = cell?.si || '';
    if (formulaString(f)) return { f, si: formulaId(si) ? si : undefined };
    if (formulaId(si)) return { f: '', si };
    return undefined;
}

/**
 * Whether the sheets plugin drops a result the engine computed for a cell that holds `cell`, recorded `record` (REQ-AD234,
 * REQ-AD229; R27A-A2, R28A-A2; ASM-AD159, ASM-AD181, ASM-AD186): the plugin's own test, whole (`_getMergedCellData`):
 * the record's `f` is not the cell's `f ?? ""`, or its `si` is not the cell's `si ?? undefined`. So, of what the engine
 * computes (ASM-AD153), it drops the result of a member whose `f` is any but none, `null` and `""` (a text that is no
 * formula, `'B1'`, `'='`, `'0'`, and as well a number, a boolean or any other JSON the model takes as `f`: R27A-A2), and
 * of a formula cell whose `si` is there and no formula id (`""`, a number, a boolean: the engine holds the cell as a
 * plain formula and records no `si`; R28A-A2). The one rule for "a result the plugin drops" (a text member's, LIM-AD73),
 * for every place that asks: decided as the plugin decides it, from what the engine records, never by the type of a key
 * (round 27 compared the `f` of members only: R28A-A2). A primary, a plain formula and a member with no `f` keep theirs.
 */
export const dropsResult = (record: Recorded, cell: Raw): boolean => !sameFormula(record, formulaKeysOf(cell));

/**
 * A cell's formula identity as the engine and the sheets plugin take it (REQ-AD242; ASM-AD181, ASM-AD186): the pair
 * `(f ?? "", si ?? undefined)`, the plugin's own normalisation of a cell in its drop test (`_getMergedCellData`). The one
 * rule for every place that asks whether a cell's formula is the one of before or the one the engine recorded: two cells
 * hold the same formula exactly when both halves are the same (`sameFormula`). Round 27 judged a write by the `f` it
 * names alone (`valueKeysChanged` with `rewrittenBefore`, R28A-E3), and round 26 a member's record by its `f` alone
 * (R28A-A2): a cell that keeps its `f` and loses or changes its `si` is another formula to the engine and the plugin.
 */
export const formulaKeysOf = (cell: Raw | Recorded): Recorded => ({ f: cell?.f ?? '', si: cell?.si ?? undefined });

/** Whether two cells (or records) hold the same formula identity (`formulaKeysOf`; REQ-AD242). */
export const sameFormula = (a: Raw | Recorded, b: Raw | Recorded): boolean => {
    const x = formulaKeysOf(a);
    const y = formulaKeysOf(b);
    return x.f === y.f && x.si === y.si;
};

/**
 * The cached results of the members of shared-formula groups `groups` on a sheet whose group has no primary (no cell
 * holds the group's formula, `f` with the `si`): a fresh Univer made from the model shows no value on such a member
 * (LIM-AD20, LIM-56), but a Univer whose engine computed the member before its primary went keeps the old value
 * (R6A-A5, R6A-B7). Taken away (`v`, `t` written as null, which the engine is told of as any write: the cells that
 * refer to them compute anew). No content changes: the model reads a member as its `si` alone (02). Run quietly.
 * Linear in the cells of the sheet; only after writes or moves of cells of such groups. Returns what it took (`Orphaned`),
 * for `orphansBack`.
 */
export function orphanResults(h: UniverHandle, sheet: string, groups: ReadonlySet<string>): Orphaned[] {
    const taken: Orphaned[] = [];
    if (groups.size === 0) return taken;
    const ws = worksheetOf(h, sheet);
    if (!ws) return taken;
    const matrix = ws.getCellMatrix().getMatrix() as unknown as Record<string, Record<string, Raw> | undefined>;
    const primary = new Set<string>();
    const cached: Array<[string, string]> = [];
    for (const r of Object.keys(matrix)) {
        const row = matrix[r] ?? {};
        for (const c of Object.keys(row)) {
            const cell = row[c];
            const si = cell?.si;
            if (typeof si !== 'string' || !groups.has(si)) continue;
            if (formulaString(cell!.f)) primary.add(si);
            else if (present(cell!.v) || present(cell!.t)) cached.push([r, c]);
        }
    }
    const cellValue: Record<string, Record<string, { v: null; t: null }>> = {};
    let any = false;
    for (const [r, c] of cached) {
        const x = matrix[r]![c]!;
        if (primary.has(String(x.si))) continue;
        (cellValue[r] ??= {})[c] = { v: null, t: null };
        taken.push({ r: Number(r), c: Number(c), si: String(x.si), f: x.f ?? null, v: x.v ?? null, t: x.t ?? null });
        any = true;
    }
    if (any) exec(h, SET_RANGE_VALUES, { unitId: h.unitId, subUnitId: sheet, cellValue });
    return taken;
}

/** A member's value `orphanResults` took away: the cell, its group, its `f` then, and the value (`v`, `t`). */
export interface Orphaned {
    readonly r: number;
    readonly c: number;
    readonly si: string;
    readonly f: unknown;
    readonly v: unknown;
    readonly t: unknown;
}

/**
 * The values `orphanResults` took away from members of groups `groups` on a sheet put back (REQ-AD90 as round 28 corrects
 * it, R28A-C2), on the members that are still as it left them (the same `si` and `f`, no formula of their own, no value),
 * when their group has a formula cell on the sheet again before the engine computed with it gone: the caller keeps what
 * was taken from the engine's last calculation start (`before`) and calls this for the groups that have joined
 * (`groupsChanged`). A bare Univer never took the value: its member shows it until the engine computes the member again.
 * Taken away for good, a member whose result the sheets plugin drops (a text member, `dropsResult`, ASM-AD159) showed
 * nothing on the author alone, where B, a joiner, a fresh and the bare Univer show the value (the group's formula cell
 * written as it is, as a member, moved to another sheet, away or written over by a move, and undone in the same tick).
 * Put back as the engine's results are written (`onlyLocal`, `applyFormulaCalculationResult`, as `keepResults` writes
 * REQ-AD78's): a plain write of a value over a member makes the formula plugin take the member's `f` and `si` away first
 * (ASM-AD36), and the member left its group. The engine is told of the members by the group's return (REQ-AD228,
 * REQ-AD125): the calculation that brings computes them and their readers, and where the plugin drops a member's result,
 * REQ-AD229's run sees the value (it looks at members that show one). Returns how many cells it wrote. Run quietly.
 * Linear in `taken`.
 */
export function orphansBack(h: UniverHandle, sheet: string, taken: readonly Orphaned[], groups: ReadonlySet<string>): number {
    const matrix = worksheetOf(h, sheet)?.getCellMatrix();
    if (!matrix) return 0;
    const cellValue: Record<string, Record<string, { v: unknown; t: unknown }>> = {};
    let n = 0;
    for (const x of taken) {
        if (!groups.has(x.si)) continue;
        const now = matrix.getValue(x.r, x.c) as Raw;
        if (!now || !sameFormula(now, x) || formulaString(now.f) || present(now.v) || present(now.t)) continue;
        (cellValue[x.r] ??= {})[x.c] = { v: x.v, t: x.t };
        n++;
    }
    if (n > 0) run(h, SET_RANGE_VALUES, { unitId: h.unitId, subUnitId: sheet, cellValue }, { onlyLocal: true, fromFormula: true, applyFormulaCalculationResult: true });
    return n;
}

/**
 * The members (`si` of `groups`, no formula of their own: no `f`, or one that is no formula, R22A-A3) of shared formulas on
 * a sheet, as ranges for the engine (`dirty`): told to it after their primary is written with its own `si` (REQ-AD125).
 * Linear in the cells of the sheet.
 */
export function membersOf(h: UniverHandle, sheet: string, groups: ReadonlySet<string>): IRange[] {
    const ws = worksheetOf(h, sheet);
    if (!ws || groups.size === 0) return [];
    const found = new ObjectMatrix<boolean>();
    let any = false;
    ws.getCellMatrix().forValue((r, c, cell) => {
        const x = cell as Raw;
        if (typeof x?.si === 'string' && groups.has(x.si) && !formulaString(x.f)) {
            found.setValue(r, c, true);
            any = true;
        }
    });
    return any ? found.getDiscreteRanges() : [];
}

/** A dirty range of the engine's calculation (engine-formula 1.6.3 `IUnitRange`, `dirtyRanges`). */
export interface DirtyRange {
    unitId: string;
    sheetId: string;
    range: IRange;
}

/** The most columns of one sheet that the text members' dirty ranges name one by one (`textMembersOf`); beyond, one range. */
export const MEMBER_COLUMNS = 32;

/**
 * The text members of the workbook that a calculation computes, as dirty ranges of it (REQ-AD234, round 26): read from
 * the engine's own read of the formulas at the calculation's start (`formulaData`, what `getFormulaData` gave `_calculate`,
 * ASM-AD153, ASM-AD174): each item of a sheet is a cell the engine computes; it is a text member when the sheets plugin
 * drops its result, as the plugin decides it, from what the engine records for it (`dropsResult` of `recorded`): a member
 * (an offset `x`) whose cell's `f` is no formula and not none, `null` or `""` (`{f: 'B1', si}`, `{f: '=', si}`, and since
 * round 27 `{f: 0, si}`, `{f: true, si}` and any other `f` that is not a text, R27A-A2, ASM-AD181; the round-26 test took
 * a text `f` only), and since round 28 a formula cell whose `si` is there and no formula id (`{f: '=H2*2', si: ''}`,
 * `si: 5`, `si: true`: a plain formula to the engine, R28A-A2, ASM-AD186; round 27 looked at members and their `f`
 * only): the sheets plugin drops its scalar result (ASM-AD159), so a formula that reads it
 * computes by its runtime value only in a calculation that computes it too, and by its empty cell in any other (LIM-AD73).
 * The ranges are a sheet's columns, each from its first text member to its last, or, on a sheet with text members in more
 * than `MEMBER_COLUMNS` columns, the one rectangle that holds them all: the engine compares every formula of a sheet with
 * each dirty range of it until one holds it (ASM-AD174), so a range per member (members on alternate rows) made each
 * calculation quadratic. A formula cell inside them that is no text member is computed too, with the same inputs: the
 * same on every client, as the members are the model's. Linear in the items of the formula data (the engine built them
 * from every cell of the workbook a moment before).
 */
export function textMembersOf(h: UniverHandle, formulaData: unknown): DirtyRange[] {
    const out: DirtyRange[] = [];
    const unit = (formulaData as Record<string, unknown> | null | undefined)?.[h.unitId];
    if (!unit || typeof unit !== 'object') return out;
    for (const sheetId of Object.keys(unit)) {
        const rows = (unit as Record<string, unknown>)[sheetId];
        const ws = worksheetOf(h, sheetId);
        if (!ws || !rows || typeof rows !== 'object') continue;
        const cells = ws.getCellMatrix();
        // by column: the first and the last row of a text member
        const spans = new Map<number, [number, number]>();
        for (const r of Object.keys(rows)) {
            const row = (rows as Record<string, unknown>)[r];
            if (!row || typeof row !== 'object') continue;
            const ri = Number(r);
            for (const c of Object.keys(row)) {
                const record = recorded((row as Record<string, unknown>)[c]);
                const ci = Number(c);
                if (!record || !dropsResult(record, cells.getValue(ri, ci) as Raw)) continue;
                const span = spans.get(ci);
                if (!span) spans.set(ci, [ri, ri]);
                else {
                    if (ri < span[0]) span[0] = ri;
                    if (ri > span[1]) span[1] = ri;
                }
            }
        }
        if (spans.size === 0) continue;
        if (spans.size <= MEMBER_COLUMNS) {
            for (const [c, [r0, r1]] of spans) out.push({ unitId: h.unitId, sheetId, range: { startRow: r0, endRow: r1, startColumn: c, endColumn: c } });
            continue;
        }
        let r0 = Infinity;
        let r1 = -Infinity;
        let c0 = Infinity;
        let c1 = -Infinity;
        for (const [c, [a, b]] of spans) {
            if (a < r0) r0 = a;
            if (b > r1) r1 = b;
            if (c < c0) c0 = c;
            if (c > c1) c1 = c;
        }
        out.push({ unitId: h.unitId, sheetId, range: { startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 } });
    }
    return out;
}

const has = (w: object, k: string) => Object.prototype.hasOwnProperty.call(w, k);
/** The keys of a cell that hold its value or its formula: the only ones whose write changes a cached result (REQ-AD224). */
const VALUE_KEYS = ['v', 't', 'f', 'si'] as const;

/**
 * A local write's value wins over a text `f` (R25A-B3's remaining loss, the coordinator's ruling; REQ-AD224): a cell the
 * write names with a value (`v` or `t` not null) and without `f`, whose `f` is a text but no formula (`{f: 'B1'}`,
 * `{f: '='}`, with an `si` or not), gets `f: null`, and `si: null` unless the write names an `si` of its own, in the write
 * itself, before Univer executes it. Univer's write changes only the keys it names (`mergeCellData`, ASM-AD36), so the raw
 * write kept the text `f` and the model, which holds no value on formula content (02), lost the value (a bare `{si}` cell
 * and a member of a group with a formula cell lose their `si` to a value written over them without this: ASM-AD36); the
 * facade's `setValue` writes `f: null, si: null` ("Writing content
 * replaces the target formula", core `covertCellValue`, ASM-AD171), and a peer's `cells.set` replaces the whole cell, so
 * the value is what they leave. Put into the write, not written after it: the formula plugin and the engine see the cell
 * leave its group as they see the facade's write, and Univer's undo holds the whole cell of before (ASM-AD144). A cell
 * whose `f` is formula text is left: Univer's formula plugin takes the formula away itself (ASM-AD36), as in a bare
 * Univer. Changes `cellValue` in place; linear in the cells of the write.
 */
export function valueWins(h: UniverHandle, sheet: string, cellValue: unknown): void {
    const ws = worksheetOf(h, sheet);
    if (!ws || !cellValue || typeof cellValue !== 'object') return;
    const matrix = ws.getCellMatrix();
    for (const r of Object.keys(cellValue)) {
        const row = (cellValue as Record<string, unknown>)[r];
        if (!row || typeof row !== 'object') continue;
        for (const c of Object.keys(row)) {
            const w = (row as Record<string, unknown>)[c] as Record<string, unknown> | null | undefined;
            if (!w || typeof w !== 'object' || has(w, 'f') || (!present(w.v) && !present(w.t))) continue;
            const x = matrix.getValue(Number(r), Number(c)) as Raw;
            if (typeof x?.f !== 'string' || x.f === '' || formulaString(x.f)) continue;
            w.f = null;
            if (typeof w.si !== 'string' || w.si === '') w.si = null;
        }
    }
}

/** The value and formula keys (`VALUE_KEYS`) of a sheet's cells, by row and column. */
export type ValueKeys = Record<string, Record<string, Partial<Record<(typeof VALUE_KEYS)[number], unknown>>>>;

/**
 * The value and formula keys the cells a write names hold now (R27A-E2): read by capture before the formula plugin's
 * rewrite of a write's cells (ASM-AD163), for that write's `valueKeysChanged`. Linear in the cells of the write.
 */
export function valueKeysOf(h: UniverHandle, sheet: string, cellValue: unknown): ValueKeys {
    const out: ValueKeys = {};
    const matrix = worksheetOf(h, sheet)?.getCellMatrix();
    if (!matrix || !cellValue || typeof cellValue !== 'object') return out;
    for (const r of Object.keys(cellValue)) {
        const row = (cellValue as Record<string, unknown>)[r];
        if (!row || typeof row !== 'object') continue;
        for (const c of Object.keys(row)) {
            const x = (matrix.getValue(Number(r), Number(c)) ?? undefined) as Record<string, unknown> | undefined;
            const keys: Partial<Record<(typeof VALUE_KEYS)[number], unknown>> = {};
            for (const k of VALUE_KEYS) if (x && has(x, k)) keys[k] = x[k];
            (out[r] ??= {})[c] = keys;
        }
    }
    return out;
}

/**
 * The cells of a write whose value or formula it changes (P26A-F1; REQ-AD224): it names `v`, `t`, `f` or `si` with what
 * the cell does not hold before it (`h` given, read before Univer executes the write), or names one of them at all (no
 * `h`: a write whose before was not heard, REQ-AD150). A write that names none of them, a style (`SetStyleCommand`,
 * `ClearSelectionFormatCommand`, the border commands), or that copies the cell's own value and formula keys unchanged,
 * changes no cached result: `ownResults` leaves such a cell alone. Linear in the cells of the write.
 *
 * "Before it" is before the formula plugin's own rewrite of the write's cells, which its before-listener executes ahead
 * of capture's and which takes `v` and `t` off every cell of the write with an `f` or an `si` (ASM-AD163): `before`, the
 * cells as they were then (`valueKeysOf`), wins over the cell read now (round 27, R27A-E2). Read after the rewrite,
 * Univer's undo of a style on a member that shows a value (its copy of the old cell: `f`, `si`, `v`, `t` as they were,
 * the style taken back) counted as changing `v`, `t` and `f`, and `ownResults` took away the result the copy put back:
 * the author alone showed nothing, where B, a joiner, a fresh and a bare Univer show the value.
 *
 * A write changes a cell's formula too where the cell's formula identity (`(f, si)`, `sameFormula`, REQ-AD242) after it
 * is not the one of before, whatever keys it names: the formula plugin's rewrite of a write that names an `f` over a
 * member of a group takes the cell's `f` and `si` away (ASM-AD163), and the write puts back the `f` it names. Judged by its
 * keys alone against the cell of before the rewrite, `{f: 'B1'}` written over the text member `{f: 'B1', si: 'g'}` named
 * the `f` the cell had and changed nothing, and the value the member showed stayed where the model holds none (R28A-E3, a
 * regression of round 27: the author alone showed it). After the write is Univer's merge of the named keys over the cell
 * as it is now (after the rewrite; ASM-AD36).
 */
export function valueKeysChanged(h: UniverHandle | undefined, sheet: string, cellValue: unknown, before?: ValueKeys): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    if (!cellValue || typeof cellValue !== 'object') return out;
    const matrix = h ? worksheetOf(h, sheet)?.getCellMatrix() : undefined;
    for (const r of Object.keys(cellValue)) {
        const row = (cellValue as Record<string, unknown>)[r];
        if (!row || typeof row !== 'object') continue;
        for (const c of Object.keys(row)) {
            const w = (row as Record<string, unknown>)[c] as Record<string, unknown> | null | undefined;
            if (w === null || typeof w !== 'object') continue;
            const now = (matrix?.getValue(Number(r), Number(c)) ?? undefined) as Record<string, unknown> | undefined;
            const x = (before?.[r]?.[c] ?? now) as Record<string, unknown> | undefined;
            if (VALUE_KEYS.some((k) => has(w, k) && (!h || (w[k] ?? null) !== (x?.[k] ?? null)))) (out[r] ??= {})[c] = w;
            // the cell's formula identity after the write (Univer's merge of the keys it names over the cell as it is now,
            // after the formula plugin's rewrite, ASM-AD36, ASM-AD163) is not the one of before it (REQ-AD242, R28A-E3)
            else if (h && !sameFormula(x as Raw, { f: has(w, 'f') ? w.f : now?.f, si: has(w, 'si') ? w.si : now?.si })) (out[r] ??= {})[c] = w;
        }
    }
    return out;
}

/** A cell the model reads as formula content (02 `isFormulaContent`: an `f` or an `si`) whose `f` is no formula. */
const formulaless = (x: Raw): boolean => !!x && ((typeof x.f === 'string' && x.f !== '') || (typeof x.si === 'string' && x.si !== '')) && !formulaString(x.f);

/**
 * The cells of a local write (`cellValue`: only those whose value or formula keys it changes, `valueKeysChanged`) that are
 * now formula content whose `f` is no formula (`{f: 'B1'}`, `{f: '='}`, with an `si` or not, and a bare `{si}`) and hold a
 * value: Univer's write changes only the keys it names (`mergeCellData`, ASM-AD36), so such content written over a value
 * keeps the value. The model holds no value on formula content (02), and the engine computes nothing for such a cell (no
 * `si`; ASM-AD153) or writes no computed result into it (an `f` with an `si`, ASM-AD159), or computes nothing for a member
 * whose group has no formula (ASM-AD153): only the author showed the value, and formulas that read the cell computed from
 * it (R23A-A2, R22A-B4, REQ-AD224). Judged by the cell after the write. A value written over a text `f` is no such cell:
 * the value wins there (`valueWins`, put into the write before it). A cell whose value and formula keys the write leaves
 * alone (a style) keeps its cached result: a member's or a text member's result is what the engine gave it, and nothing
 * computes it again after a style (ASM-AD110; P26A-F1, the regression of round 25's first form, which judged every cell of
 * every write). Taken away locally, past the formula plugin (not captured), right after the write: the write itself told
 * the engine of its cells (it is no `onlyLocal` one), and the calculation that brings reads the workbook when it starts
 * (ASM-AD96), after this. Run quietly. Linear in the cells of the write.
 *
 * Univer's undo (`undone`) writes back its copy of each cell as the undone command found it, the value the cell showed
 * included (ASM-AD144). A member of a group that has a formula cell on its sheet, which the undo writes with its value
 * (the write names `v` and the cell holds it), keeps it (R27A-E2, FOLLOWUP-E3; round 27): the value is the result the
 * engine gave the member when the command came, the undo tells the engine of the cell as any write does, and the
 * calculation it brings computes the member again. Where the sheets plugin drops that result (ASM-AD164), the member goes
 * on showing the value, as in a bare Univer, and REQ-AD229's run sees it (it looks only at members that show a value).
 * Taken away, the member showed nothing and nothing computed it back: the author alone showed nothing, where B, a
 * joiner, a fresh and the bare Univer show the value (a value, a range of values, the content cleared, rows reordered,
 * the member written as it is, each undone). A member of a group with no formula cell on the sheet (a peer took it away
 * between the command and its undo) and a text `f` with no `si` lose the value as before: the engine computes nothing
 * for them (ASM-AD153). The sheet is read once, only when the undo wrote such a member with its value.
 */
export function ownResults(h: UniverHandle, sheet: string, cellValue: unknown, undone = false): Taken[] {
    const taken: Taken[] = [];
    const ws = worksheetOf(h, sheet);
    if (!ws || !cellValue || typeof cellValue !== 'object') return taken;
    const matrix = ws.getCellMatrix();
    const out: Record<string, Record<string, { v: null; t: null }>> = {};
    let any = false;
    const restored: Array<[string, string, string]> = [];
    for (const r of Object.keys(cellValue)) {
        const row = (cellValue as Record<string, unknown>)[r];
        if (!row || typeof row !== 'object') continue;
        for (const c of Object.keys(row)) {
            const w = (row as Record<string, unknown>)[c] as Raw;
            if (!w || typeof w !== 'object') continue;
            const x = matrix.getValue(Number(r), Number(c)) as Raw;
            if (!formulaless(x) || (!present(x!.v) && !present(x!.t))) continue;
            if (undone && present(w.v) && w.v === x!.v && typeof x!.si === 'string' && x!.si !== '') {
                restored.push([r, c, x!.si]);
                continue;
            }
            (out[r] ??= {})[c] = { v: null, t: null };
            taken.push({ r: Number(r), c: Number(c), f: x!.f ?? null, si: x!.si ?? null, v: x!.v ?? null, t: x!.t ?? null });
            any = true;
        }
    }
    if (restored.length > 0) {
        const groups = new Set(restored.map(([, , si]) => si));
        const computed = new Set<string>();
        matrix.forValue((_r, _c, cell) => {
            const x = cell as Raw;
            if (typeof x?.si === 'string' && groups.has(x.si) && formulaString(x.f)) computed.add(x.si);
        });
        for (const [r, c, si] of restored) {
            if (computed.has(si)) continue;
            const x = matrix.getValue(Number(r), Number(c)) as Raw;
            (out[r] ??= {})[c] = { v: null, t: null };
            taken.push({ r: Number(r), c: Number(c), f: x?.f ?? null, si: x?.si ?? null, v: x?.v ?? null, t: x?.t ?? null });
            any = true;
        }
    }
    if (any) run(h, SET_RANGE_VALUES, { unitId: h.unitId, subUnitId: sheet, cellValue: out }, { onlyLocal: true, fromFormula: true, applyFormulaCalculationResult: true });
    return taken;
}

/** A value an author-side compensation took from a cell (`ownResults`): the cell, its `f` and `si` then, and the value. */
export interface Taken {
    readonly r: number;
    readonly c: number;
    readonly f: unknown;
    readonly si: unknown;
    readonly v: unknown;
    readonly t: unknown;
}

/**
 * The values `ownResults` took from cells of a sheet in a tick put back (REQ-AD224 as round 28 corrects it, FOLLOWUP-C2b),
 * on the cells whose content the tick left as the model held it when they were taken (`model`: the `f` and `si` of the
 * model's cell then; no `cells.set` goes out for them), that are still as `ownResults` left them (the same `f` and
 * `si`, no value), and that are members of a group with a formula cell on the sheet (the engine computes them; for a
 * member of a group with none, and a text `f` with no `si`, it computes nothing, ASM-AD153, and the value stays taken as
 * REQ-AD224 takes it: R25A-B3's `{v: 5, f: null}` over `{si: zz}`, R27A-E2's undo after a peer cleared the group's
 * formula cell): called when the engine's calculation starts. The taking is a compensation for an edit that goes out:
 * the model holds no value on formula content (02), and B, which applies the edit, shows none. Where nothing goes out (a
 * member written as it is with another value, written over and written back in one tick) B applies nothing and shows the
 * value it showed, and so does the bare Univer; taken, the author alone showed nothing and nothing gave the value back
 * (the engine's result for a text member is dropped, ASM-AD159). Put back, the calculation computes the cell (its write
 * told the engine of it), and where the plugin drops the result, REQ-AD229's run sees the value. Put back as the
 * engine's results are written (as `orphansBack`). Returns how many cells it wrote. Run quietly. Linear in `taken`.
 */
export function ownBack(h: UniverHandle, sheet: string, taken: ReadonlyArray<Taken & { readonly model: { readonly f: unknown; readonly si: unknown } }>): number {
    const matrix = worksheetOf(h, sheet)?.getCellMatrix();
    if (!matrix) return 0;
    const cellValue: Record<string, Record<string, { v: unknown; t: unknown }>> = {};
    let n = 0;
    // the groups with a formula cell on the sheet (read once, only when a member could be put back): the engine computes
    // nothing for a member of any other group, nor for a text `f` with no `si` (ASM-AD153), and there the value stays taken
    let computed: Set<string> | undefined;
    for (const x of taken) {
        if (!sameFormula(x.model, x)) continue;
        if (typeof x.si !== 'string' || x.si === '') continue;
        const now = matrix.getValue(x.r, x.c) as Raw;
        if (!now || !sameFormula(now, x) || present(now.v) || present(now.t)) continue;
        if (!computed) {
            const found = new Set<string>();
            matrix.forValue((_r, _c, cell) => {
                const y = cell as Raw;
                if (typeof y?.si === 'string' && formulaString(y.f)) found.add(y.si);
            });
            computed = found;
        }
        if (!computed.has(x.si)) continue;
        (cellValue[x.r] ??= {})[x.c] = { v: x.v, t: x.t };
        n++;
    }
    if (n > 0) run(h, SET_RANGE_VALUES, { unitId: h.unitId, subUnitId: sheet, cellValue }, { onlyLocal: true, fromFormula: true, applyFormulaCalculationResult: true });
    return n;
}

/**
 * Whether the sheets plugin dropped, in a calculation's result, the result of a cell that shows a value (`dropsResult`,
 * the plugin's own test on the record, ASM-AD159, ASM-AD181, ASM-AD186: a member whose `f` is no formula and not empty, a
 * text, and since round 27 a number or a boolean too, R27A-A2; since round 28 a formula cell whose `si` is there and no
 * formula id, R28A-A2). The engine records the member's formula, `{f: "", si}`, in the result's
 * `sourceFormulaData` when it computed something other than a reference to one cell for it at some point of the
 * calculation (ASM-AD164), and the plugin drops the result there on that record (`f ?? ""` differs): the member goes on
 * showing what it showed. That is the value of a reference of before when its group's result is no reference any more (a
 * peer's sheet removal or rename, structure operation, or an honest write of a value that turns the group's `OFFSET`,
 * `CHOOSE` or `INDIRECT` from a reference into something else: R23A-A1), or the reference of this calculation, which its
 * main loop gave after the engine's pre-calculation of an `OFFSET` or `INDIRECT` range, which reads a mixture of new values
 * and old results, left the record (ASM-AD165, R24A-A1). Either way the member shows what the workbook's history left, as
 * a bare Univer does, and a fresh Univer's stable result need not: capture makes a run of it due (REQ-AD229).
 *
 * Only where the cell is still the one the engine computed (the record is the one the engine makes of the cell now,
 * `recordedNow`; round 27: the same `si` and a member's record): a result of a cell written since the calculation began
 * is no such cell's. Rounds 23 and 24 cleared those members here and told the engine of them at
 * the calculation's end (REQ-AD225, REQ-AD226): the cleared member, read by the pre-calculation of the next calculation
 * next to a copy that still held its value, left a record on the member below, so a chain of them took one calculation a
 * link and the bound of the tells stopped it short (R25A-A1); a member the plugin dropped a scalar on for good, read as
 * nothing by its readers' later calculations, cleared the members below it too (the fix's `probes/x01-variants.test.ts`
 * (a)). Nothing is written now. Reads only; linear in the results of the calculation.
 */
export function resultsDropped(h: UniverHandle, params: unknown): boolean {
    const source = (params as { sourceFormulaData?: Record<string, unknown> } | undefined)?.sourceFormulaData?.[h.unitId];
    if (!source || typeof source !== 'object') return false;
    for (const sheet of Object.keys(source)) {
        const rows = (source as Record<string, unknown>)[sheet];
        const ws = worksheetOf(h, sheet);
        if (!ws || !rows || typeof rows !== 'object') continue;
        const matrix = ws.getCellMatrix();
        for (const r of Object.keys(rows)) {
            const row = (rows as Record<string, unknown>)[r];
            if (!row || typeof row !== 'object') continue;
            for (const c of Object.keys(row)) {
                const s = (row as Record<string, unknown>)[c] as Recorded | null | undefined;
                if (!s || typeof s !== 'object') continue;
                const x = matrix.getValue(Number(r), Number(c)) as Raw;
                const now = recordedNow(x);
                if (!x || !now || !sameFormula(now, s) || !dropsResult(s, x)) continue;
                if (present(x.v) || present(x.t)) return true;
            }
        }
    }
    return false;
}

/** A formula cell of a shared-formula group as `groupFormulas` reads it: its group and its formula text. */
export interface GroupFormula {
    readonly si: string;
    readonly f: string;
}

/**
 * The formula cells of shared-formula groups (`f` a formula, `si` set; ASM-AD153) among the cells a write names, as Univer
 * holds them before it executes the write, and after (`groupsChanged`, REQ-AD228): their group and formula text, by `r,c`.
 * Linear in the cells named.
 */
export function groupFormulas(h: UniverHandle, sheet: string, cells: unknown): Map<string, GroupFormula> {
    const out = new Map<string, GroupFormula>();
    const ws = worksheetOf(h, sheet);
    if (!ws || !cells || typeof cells !== 'object') return out;
    const matrix = ws.getCellMatrix();
    for (const r of Object.keys(cells)) {
        const row = (cells as Record<string, unknown>)[r];
        if (!row || typeof row !== 'object') continue;
        for (const c of Object.keys(row)) {
            const x = matrix.getValue(Number(r), Number(c)) as Raw;
            if (typeof x?.si === 'string' && x.si !== '' && formulaString(x.f)) out.set(`${r},${c}`, { si: x.si, f: x.f });
        }
    }
    return out;
}

/**
 * The groups whose formula cells among the cells a write or a move names changed, from what `groupFormulas` read of those
 * cells before Univer executed it (`before`; nothing read: none of them was one) and after (`now`). The engine computes a
 * group's members by the last of its formula cells on the sheet (ASM-AD153), and computes them anew only when told (a
 * write's dirty range is its own cells, ASM-AD66): a cell that stops or starts being one of them left the members with
 * what the formula of before computed, where a fresh Univer computes them by the cells there are now (REQ-AD228):
 *  - `left`: a cell that was a formula cell of the group and is not now: it holds another `si` or none, its `f` is no
 *    formula any more (a member moved onto it brings its `si` and no `f`, ASM-AD170; R25A-B1), or it is gone (R24A-B2,
 *    R24A-B3);
 *  - `joined`: a cell that is a formula cell of the group now and was not: either side of a move, its undo included (the
 *    undo of a move to another sheet writes the cell back with its `f` and `si`, and nothing else tells the engine of
 *    the members there, ASM-AD170; R25A-B2), or a write that names the `si` over a cell whose `f` Univer's merge keeps
 *    (ASM-AD36; R25A-B4); and a cell that stays a formula cell of the group whose formula text changed: a `move-range`
 *    writes it on either side, its undo and redo included, and the engine is told of the cell only (P26A-C2: the undo of
 *    a move to another sheet writes the formula of before back over a peer's head with another formula). Told as
 *    REQ-AD125 tells a head, on every path: a write that names the cell's `si` is a head already, and one that does not
 *    (Univer's merge keeps the `si`, ASM-AD36) is told as one.
 * Linear in the cells.
 */
export function groupsChanged(before: ReadonlyMap<string, GroupFormula> | undefined, now: ReadonlyMap<string, GroupFormula>): { left: Set<string>; joined: Set<string> } {
    const left = new Set<string>();
    const joined = new Set<string>();
    for (const [key, x] of before ?? []) if (now.get(key)?.si !== x.si) left.add(x.si);
    for (const [key, x] of now) {
        const was = before?.get(key);
        if (!was || !sameFormula(was, x)) joined.add(x.si);
    }
    return { left, joined };
}

/** The shared-formula groups (`si`) of the cells a cell matrix names, on a sheet, as Univer holds them now. */
export function groupsOf(h: UniverHandle, sheet: string, cells: unknown, into: Set<string> = new Set()): Set<string> {
    const ws = worksheetOf(h, sheet);
    if (!ws || !cells || typeof cells !== 'object') return into;
    const matrix = ws.getCellMatrix();
    for (const r of Object.keys(cells)) {
        const row = (cells as Record<string, unknown>)[r];
        if (!row || typeof row !== 'object') continue;
        for (const c of Object.keys(row)) {
            const si = (matrix.getValue(Number(r), Number(c)) as Raw)?.si;
            if (typeof si === 'string' && si !== '') into.add(si);
        }
    }
    return into;
}

type ArrayRanges = Record<string, Record<string, Record<string, Record<string, IRange>>>>;
type ArrayCells = Record<string, Record<string, Record<string, Record<string, unknown>>>>;

/** The engine's whole array state, as a `SET_ARRAYS` carries it (ASM-AD46). */
export interface ArrayState {
    arrayFormulaRange?: Record<string, Record<string, unknown> | undefined>;
    arrayFormulaCellData?: Record<string, Record<string, unknown> | undefined>;
}

/**
 * The engine's array state of some sheets of this workbook dropped (all of them when `sheets` is not given), ranges and
 * spilled values, by its own mutation (`SET_ARRAYS`, which carries the whole state); the other workbooks' and sheets'
 * state is set as it is. `known` is the state the last `SET_ARRAYS` executed carried, which capture keeps (ASM-AD46:
 * the engine's array state changes only by that mutation, or just before it in the same step); with none seen since
 * the editor was made, the state is known to be empty only for a Univer that holds this workbook alone, and is then set
 * empty; with other workbooks it is left as it is (LIM-AD29). Returns whether a `SET_ARRAYS` was executed.
 *
 * The array state is by position and the engine never moves it: Univer's own structure commands rewrite every formula
 * they move, which drops the state at those cells (the formula plugin's `_handleSetRangeValuesMutation`), and the
 * engine computes them anew. A structure mutation the formula plugin does not follow (a remote one, or one an
 * application executes itself, REQ-AD102) leaves it at the positions of before: an array whose primary went on showing
 * its spilled values, or `#SPILL!`, where other cells now are (the coordinator's seed 9018, after the last formula of
 * the workbook went), and an array whose range lies over another array's new spill made that one show `#SPILL!` in the
 * full calculation that follows (the property's seeds 71202, 71209, 71308). A load leaves the state of the workbook it
 * replaced likewise. A fresh Univer has no array state before it computes; the full calculation that follows each of
 * these (REQ-AD85, REQ-AD93) puts every array back (REQ-AD104). Linear in the array state's units and sheets.
 */
export function dropArrays(h: UniverHandle, known: ArrayState | undefined, sheets?: readonly string[]): boolean {
    if (!h.commands.hasCommand(SET_ARRAYS)) return false;
    if (!known) {
        // the editor's own workbook, the object (REQ-AD139)
        const units = h.instances.getAllUnitsForType<Workbook>(UniverInstanceType.UNIVER_SHEET);
        if (units.length !== 1 || units[0] !== workbookOf(h)) return false;
        return run(h, SET_ARRAYS, { arrayFormulaRange: {}, arrayFormulaCellData: {} }, { onlyLocal: true });
    }
    let any = false;
    const without = (state: Record<string, Record<string, unknown> | undefined> | undefined) => {
        const out: Record<string, Record<string, unknown>> = Object.create(null);
        for (const unit of Object.keys(state ?? {})) {
            const bySheet = state![unit];
            if (!bySheet) continue;
            out[unit] = Object.assign(Object.create(null), bySheet);
            if (unit !== h.unitId) continue;
            for (const sheet of Object.keys(bySheet)) {
                if (sheets && !sheets.includes(sheet)) continue;
                const held = bySheet[sheet] as Record<string, unknown> | undefined;
                if (held && Object.keys(held).length > 0) any = true;
                delete out[unit]![sheet];
            }
        }
        return out;
    };
    const arrayFormulaRange = without(known.arrayFormulaRange);
    const arrayFormulaCellData = without(known.arrayFormulaCellData);
    if (!any) return false;
    return run(h, SET_ARRAYS, { arrayFormulaRange, arrayFormulaCellData }, { onlyLocal: true });
}

/**
 * This workbook's part of the engine's array state set to `ranges` and `cells` (copied; nothing when undefined), by the
 * engine's own mutation (`SET_ARRAYS`, the whole state, ASM-AD46); the other workbooks' part is set as `known` holds
 * it, as `dropArrays` does: `known` is a state the engine set (`SET_ARRAYS`), so the other workbooks' part is never
 * guessed (LIM-AD29). Returns whether a `SET_ARRAYS` was executed. Run quietly by the caller. Linear in the part set.
 * What the stable result puts back (REQ-AD127, REQ-AD128) and reseeds (REQ-AD130).
 */
export function setArraysOf(h: UniverHandle, known: ArrayState, ranges: unknown, cells: unknown): boolean {
    if (!h.commands.hasCommand(SET_ARRAYS)) return false;
    const put = (state: Record<string, Record<string, unknown> | undefined> | undefined, part: unknown) => {
        const out: Record<string, Record<string, unknown>> = Object.create(null);
        for (const unit of Object.keys(state ?? {})) {
            const bySheet = state![unit];
            if (unit !== h.unitId && bySheet) out[unit] = Object.assign(Object.create(null), bySheet);
        }
        if (part && typeof part === 'object') out[h.unitId] = Tools.deepClone(part) as Record<string, unknown>;
        return out;
    };
    return run(h, SET_ARRAYS, { arrayFormulaRange: put(known.arrayFormulaRange, ranges), arrayFormulaCellData: put(known.arrayFormulaCellData, cells) }, { onlyLocal: true });
}

/**
 * The ranges of this workbook's arrays that the engine found blocked (their primary holds `#SPILL!` in the spilled
 * values), by sheet, from the array state a calculation sets just before it writes its results (`SET_ARRAYS` with
 * `fromFormula`, engine-formula 1.6.3 `FormulaResultService.applyResult`, ASM-AD47). Linear in the array ranges.
 */
export function blockedRanges(h: UniverHandle, params: unknown): Map<string, IRange[]> | undefined {
    const p = params as { arrayFormulaRange?: ArrayRanges; arrayFormulaCellData?: ArrayCells } | undefined;
    const ranges = p?.arrayFormulaRange?.[h.unitId];
    const cells = p?.arrayFormulaCellData?.[h.unitId];
    if (!ranges) return undefined;
    const out = new Map<string, IRange[]>();
    for (const sheet of Object.keys(ranges)) {
        for (const [r, row] of Object.entries(ranges[sheet] ?? {})) {
            for (const [c, range] of Object.entries(row ?? {})) {
                const primary = cells?.[sheet]?.[r]?.[c] as { v?: unknown } | undefined;
                if (primary?.v !== '#SPILL!') continue;
                let list = out.get(sheet);
                if (!list) out.set(sheet, (list = []));
                list.push(range);
            }
        }
    }
    return out;
}
