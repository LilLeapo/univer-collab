/**
 * The oracle of 04 §2.9 since round 9 (REQ-AD124): the stable result of a fresh Univer made from a model, by the
 * procedure of REQ-AD117 to REQ-AD120, written here a second time, apart from the editor's (`packages/client/src/univer/
 * stable.ts`), on a bare Univer with no editor on it, so that the editor's procedure is checked against it and not
 * against itself:
 *  - from no state: every formula cell (`f`, or `si`) without `v` and `t`, the engine's array state of the workbook set
 *    empty (`SET_ARRAYS`, a Univer that holds this workbook alone);
 *  - a pass: the engine's trigger, forced, every sheet's dependency tree cleared, to its end notification; while it runs,
 *    what the engine writes is kept to formula cells (a write onto a cell that holds no formula, or a member of a shared
 *    formula whose group has no primary on the sheet, is dropped, and so is a null), their value and type only, and the
 *    engine's blank (`v: ""` without a type) on a cell that is no formula, where the model holds no empty text, is taken
 *    back at its end: what the adapters keep of a calculation (REQ-AD70, REQ-AD123) and nothing more;
 *  - before every pass after the first, the `ref` caches read again as by the first pass (`reseedBare`, REQ-AD130);
 *  - the stop: the formula cells' `v`, `t` and the workbook's array state after a pass equal to those after the pass
 *    before; at most `MAX_PASSES` passes (the editor's constant, REQ-AD120);
 *  - from the moment it is made, the formulas the engine never ends (REQ-AD144) kept from every calculation as it starts:
 *    their formula keys and their result taken off while the engine reads the workbook (`hideBare`, written here a
 *    second time; the shapes are the editor's own rule, `killing`, shared on purpose: the rule is the specification's,
 *    the oracle checks the procedure).
 */
import type { Book } from '../../ot/src/index';
import type { LocaleType, Workbook } from '@univerjs/core';
import { Tools, UniverInstanceType } from '@univerjs/core';
import { deserializeRangeWithSheet, FormulaDataModel } from '@univerjs/engine-formula';
import { extents, heldSheets, killing } from '../../client/src/univer/kept';
import { MAX_PASSES } from '../../client/src/univer/stable';
import { engineSettled, type Headless, headless, holdRest } from './headless';

const TRIGGER = 'formula.mutation.set-trigger-formula-calculation-start';
const SET_ARRAYS = 'formula.mutation.set-array-formula-data';
const RESULT = 'sheet.mutation.set-range-values';
const NOTIFICATION = 'formula.mutation.set-formula-calculation-notification';
const START = 'formula.mutation.set-formula-calculation-start';

type Raw = { f?: unknown; si?: unknown; v?: unknown; t?: unknown } | null | undefined;
const own = (x: Raw) => typeof x?.f === 'string' && x.f !== '';
const group = (x: Raw) => (typeof x?.si === 'string' && x.si !== '' ? x.si : undefined);

function book(h: Headless): Workbook {
    return h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;
}

function num(v: unknown): string {
    if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
    return JSON.stringify(v ?? null);
}

function deep(x: unknown): string {
    if (x === null || typeof x !== 'object') return num(x);
    if (Array.isArray(x)) return `[${x.map(deep).join(',')}]`;
    return `{${Object.keys(x).sort().map((k) => `${k}:${deep((x as Record<string, unknown>)[k])}`).join(',')}}`;
}

/** The formula cells' results and the workbook's array state (the engine's own model of it). */
export function oracleSnapshot(h: Headless): string {
    const out: string[] = [];
    for (const ws of book(h).getSheets()) {
        const id = ws.getSheetId();
        ws.getCellMatrix().forValue((r, c, v) => {
            const x = v as Raw;
            if (own(x) || group(x)) out.push(`${id}!${r},${c}=${num(x!.v)}|${num(x!.t)}`);
        });
    }
    const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): Record<string, unknown>; getArrayFormulaCellData(): Record<string, unknown> };
    out.push(deep(fdm.getArrayFormulaRange()[h.unitId] ?? null));
    out.push(deep(fdm.getArrayFormulaCellData()[h.unitId] ?? null));
    return out.join('\n');
}

/** Whether a cell is a formula to the engine: its own `f`, or a member of a group whose primary is on the sheet. */
function formulaCell(primaries: ReadonlySet<string>, x: Raw): boolean {
    if (own(x)) return true;
    const g = group(x);
    return g !== undefined && primaries.has(g);
}

function primariesOf(h: Headless, sheet: string): Set<string> {
    const out = new Set<string>();
    book(h).getSheetBySheetId(sheet)?.getCellMatrix().forValue((_r, _c, v) => {
        const x = v as Raw;
        const g = group(x);
        if (g !== undefined && own(x)) out.add(g);
    });
    return out;
}

/**
 * REQ-AD144 on a bare Univer: every cell whose formula the engine never ends (`killing`) loses its formula keys and its
 * result, until the returned function puts the keys back. No mutation. (A member of such a primary's group has no formula
 * for the engine meanwhile, as in the editor.)
 */
function hideBare(h: Headless): (() => void) | undefined {
    const sheets = book(h).getSheets().filter((ws) => !!ws);
    const names = heldSheets(sheets.map((ws) => ws.getName()));
    // the area rule as the editor's read judges it (REQ-AD182): the extents of the sheets now, the formula's own place in them
    const counts = extents(sheets.map((ws) => ({ id: ws.getSheetId(), name: ws.getName(), rows: ws.getRowCount(), cols: ws.getColumnCount() })));
    const taken: Array<{ x: Record<string, unknown>; f: unknown; si: unknown }> = [];
    sheets.forEach((ws, here) => {
        ws.getCellMatrix().forValue((_r, _c, v) => {
            const x = v as Record<string, unknown> | null | undefined;
            if (!x || typeof x.f !== 'string' || !killing(x.f, names, counts, here)) return;
            taken.push({ x, f: x.f, si: x.si });
        });
    });
    if (!taken.length) return undefined;
    for (const { x } of taken) {
        delete x.f;
        delete x.si;
        delete x.v;
        delete x.t;
    }
    return () => {
        for (const { x, f, si } of taken) {
            x.f = f;
            if (si !== undefined) x.si = si;
        }
        taken.length = 0;
    };
}

/** The bare Univers that keep the formulas the engine never ends from it (`keepBare`). */
const keeping = new WeakSet<object>();

/**
 * REQ-AD144 on a bare Univer, for as long as it lives (`guardBare` asks it; its disposer does not undo it): at every
 * calculation's start, from the start's turn to its report, which comes after the engine read the workbook (ASM-AD96),
 * or the next task, `hideBare`.
 */
export function keepBare(h: Headless): void {
    if (keeping.has(h)) return;
    keeping.add(h);
    let back: (() => void) | undefined;
    const putBack = () => {
        back?.();
        back = undefined;
    };
    h.commands.beforeCommandExecuted((info) => {
        if (info.id !== START) return;
        putBack();
        back = hideBare(h);
        if (back) setTimeout(putBack, 0);
    });
    h.commands.onCommandExecuted((info) => {
        if (info.id === START) putBack();
    });
}

export interface OracleRun {
    passes: number;
    converged: boolean;
}

/**
 * What the adapters keep of every calculation of a bare Univer made from `model` (REQ-AD70, REQ-AD123), from the moment
 * it is made, its own first calculation included: the engine's writes kept to formula cells, value and type only, and its
 * blanks on other cells taken back at each end. Without it a bare Univer's first calculation writes over cells of the
 * model (a plain value in the way of an array seeded from `ref` dropped, an empty text typed on a styled cell), which no
 * client does (R9A-A2, B2). `model` says where an empty text is the model's own. Returns the counter of ended
 * calculations and the disposer.
 */
export function guardBare(h: Headless, model: Book): { ended: () => number; dispose: () => void } {
    const ownEmpty = (sheet: string, r: number, c: number) => model.sheets.get(sheet)?.cells.get(r)?.get(c)?.c?.v === '';
    const sub = h.commands.beforeCommandExecuted((info, options) => {
        if (info.id !== RESULT || !options?.applyFormulaCalculationResult) return;
        const p = info.params as { unitId?: string; subUnitId?: string; cellValue?: Record<string, Record<string, unknown>> };
        if (p.unitId !== h.unitId || typeof p.subUnitId !== 'string' || !p.cellValue) return;
        const ws = book(h).getSheetBySheetId(p.subUnitId);
        if (!ws) return;
        const primaries = primariesOf(h, p.subUnitId);
        for (const [rk, row] of Object.entries(p.cellValue)) {
            for (const ck of Object.keys(row ?? {})) {
                const live = ws.getCellMatrix().getValue(Number(rk), Number(ck)) as Raw;
                const write = row![ck] as Record<string, unknown> | null | undefined;
                if (formulaCell(primaries, live) && write && typeof write === 'object') {
                    for (const k of Object.keys(write)) if (k !== 'v' && k !== 't') delete write[k];
                } else {
                    delete row![ck];
                }
            }
        }
    });
    const blanksBack = () => {
        for (const ws of book(h).getSheets()) {
            const id = ws.getSheetId();
            const primaries = primariesOf(h, id);
            ws.getCellMatrix().forValue((r, c, v) => {
                const x = v as Record<string, unknown> | null | undefined;
                if (!x || x.v !== '' || (x.t !== undefined && x.t !== null) || formulaCell(primaries, x as Raw) || ownEmpty(id, r, c)) return;
                delete x.v;
            });
        }
    };
    let ended = 0;
    keepBare(h);
    const end = h.commands.onCommandExecuted((info) => {
        if (info.id === NOTIFICATION && typeof (info.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState === 'number') {
            ended++;
            blanksBack();
        }
    });
    return {
        ended: () => ended,
        dispose: () => {
            sub.dispose();
            end.dispose();
        },
    };
}

/**
 * Before every pass after the first (REQ-AD130): the spilled values the engine's own array model holds for this workbook
 * on cells that hold no formula inside the `ref` range of a formula the engine seeds an array from (its own `f`, or a
 * member whose group's primary is on the sheet) are dropped, by `SET_ARRAYS`, so the engine copies those cells into the
 * array state again as at the first pass. Written apart from the editor's (`reseedRefs`), with the engine's own reader
 * of `ref` (`deserializeRangeWithSheet`).
 */
export function reseedBare(h: Headless): void {
    const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): Record<string, unknown>; getArrayFormulaCellData(): Record<string, Record<string, Record<number, Record<number, unknown>>>> };
    const data = Tools.deepClone(fdm.getArrayFormulaCellData());
    let dropped = false;
    for (const ws of book(h).getSheets()) {
        const id = ws.getSheetId();
        const spilled = data[h.unitId]?.[id];
        if (!spilled) continue;
        // the cells the engine seeds from (e-formula 4613-4625, ASM-AD76): `isFormulaString` own formula, or a member of a
        // group with such a primary on the sheet
        const engineFormula = (f: unknown) => typeof f === 'string' && f.length > 1 && f.startsWith('=');
        const seedPrimaries = new Set<string>();
        const matrix = ws.getCellMatrix();
        matrix.forValue((_r, _c, v) => {
            const x = v as Raw;
            if (x && engineFormula(x.f) && group(x) !== undefined) seedPrimaries.add(group(x)!);
        });
        matrix.forValue((_r, _c, v) => {
            const x = v as (Raw & { ref?: unknown });
            const g = group(x);
            if (!x || !(engineFormula(x.f) || (g !== undefined && seedPrimaries.has(g))) || typeof x.ref !== 'string' || x.ref === '') return;
            const { range } = deserializeRangeWithSheet(x.ref);
            if (![range.startRow, range.endRow, range.startColumn, range.endColumn].every(Number.isFinite)) return;
            for (let r = range.startRow; r <= range.endRow; r++) {
                for (let c = range.startColumn; c <= range.endColumn; c++) {
                    const live = matrix.getValue(r, c) as Raw;
                    if (own(live) || group(live) !== undefined || spilled[r]?.[c] === undefined) continue;
                    delete spilled[r]![c];
                    dropped = true;
                }
            }
        });
    }
    if (dropped) h.commands.syncExecuteCommand(SET_ARRAYS, { arrayFormulaRange: Tools.deepClone(fdm.getArrayFormulaRange()), arrayFormulaCellData: data }, { onlyLocal: true });
}

/** Bring a bare Univer guarded since it was made (`guardBare`) to its stable result. */
export async function stabilizeBare(h: Headless, guard: { ended: () => number }): Promise<OracleRun> {
    if (!(await engineSettled([h], undefined, true))) throw new Error('a formula engine did not come to rest');
    // from no state
    for (const ws of book(h).getSheets()) {
        ws.getCellMatrix().forValue((_r, _c, v) => {
            const x = v as Record<string, unknown> | null | undefined;
            if (!x || !(own(x as Raw) || group(x as Raw))) return;
            delete x.v;
            delete x.t;
        });
    }
    h.commands.syncExecuteCommand(SET_ARRAYS, { arrayFormulaRange: {}, arrayFormulaCellData: {} }, { onlyLocal: true });
    let prev: string | undefined;
    for (let pass = 1; ; pass++) {
        if (pass > 1) reseedBare(h);
        const sheets: Record<string, string> = {};
        for (const ws of book(h).getSheets()) sheets[ws.getSheetId()] = '1';
        const before = guard.ended();
        h.commands.syncExecuteCommand(TRIGGER, { forceCalculation: true, clearDependencyTreeCache: { [h.unitId]: sheets } }, { onlyLocal: true });
        if (!(await engineSettled([h], undefined, true)) || guard.ended() === before) throw new Error(`pass ${pass} did not end`);
        const now = oracleSnapshot(h);
        if (pass >= 2 && now === prev) return { passes: pass, converged: true };
        if (pass >= MAX_PASSES) return { passes: pass, converged: false };
        prev = now;
    }
}

/**
 * A fresh Univer made from `model`, brought to its stable result (`stabilizeBare`): the oracle of 04 §2.9. In the locale
 * of the document's clients (`locale`, default en-US: 04 §4, REQ-AD132) and the process's time zone.
 */
export async function stableFresh(model: Book, opts: { locale?: LocaleType } = {}): Promise<{ h: Headless; run: OracleRun }> {
    const h = headless(model, { formula: true, locale: opts.locale });
    // before its first calculation, which runs a moment later (the engine's debounce)
    const guard = guardBare(h, model);
    try {
        return { h, run: await stabilizeBare(h, guard) };
    } catch (e) {
        h.dispose();
        throw e;
    } finally {
        guard.dispose();
    }
}

/** The runs of `freshStable`, by Univer. */
const runs = new WeakMap<object, OracleRun | Error>();

/**
 * A fresh Univer made from `model` that brings itself to its stable result in the background (`stabilizeBare`), at once
 * and synchronously made: `engineSettled` waits for it (`holdRest`). For the tests whose fresh Univer is made in one
 * place and awaited in another. `oracleRun` tells how it ended (a failure throws there).
 */
export function freshStable(model: Book): Headless {
    const h = headless(model, { formula: true });
    const guard = guardBare(h, model);
    let busy = true;
    holdRest(h, () => busy);
    void stabilizeBare(h, guard)
        .then((run) => void runs.set(h, run), (e: unknown) => void runs.set(h, e instanceof Error ? e : new Error(String(e))))
        .finally(() => {
            busy = false;
            guard.dispose();
            holdRest(h, undefined);
        });
    return h;
}

/** How the stable run of a `freshStable` Univer ended: undefined while it runs. Throws what it failed with. */
export function oracleRun(h: object): OracleRun | undefined {
    const r = runs.get(h);
    if (r instanceof Error) throw r;
    return r;
}
