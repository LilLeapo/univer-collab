/**
 * The stable result at rest (04 §2.9, REQ-AD116 to REQ-AD124, REQ-AD127 to REQ-AD130): when a client's Univer is at rest,
 * the shown values of its formulas are brought to the stable result of the model, the same on every client and in a
 * fresh Univer made from the model, whatever happened before (the user's decision of round 9, after R9A-B3: a fresh
 * Univer's first and second calculations differ, so "what a fresh Univer shows" was no one value), and whatever else
 * the client's Univer holds (round 10, R10A-A1).
 *
 *  - From no state (REQ-AD117): every formula cell of the workbook loses its result (`v`, `t`), every engine blank left
 *    on a cell that is no formula is taken back, and the engine's array state of the workbook is dropped: what a load
 *    leaves (REQ-AD85, REQ-AD104). Nothing of the model changes.
 *  - A pass (REQ-AD118): a full calculation of the whole workbook by the engine's own trigger, forced and with every
 *    sheet's dependency tree cleared (`calculateAll`, ASM-AD61, ASM-AD62), to the notification that ends it. Before every
 *    pass after the first, the spilled values the array state holds on cells of a `ref` range that hold no formula are
 *    dropped, so the engine reads the `ref` caches as the first pass read them (REQ-AD130, R10A-A2).
 *  - The stop (REQ-AD119): after a pass, the formula cells' results and the workbook's array state are read
 *    (`stableSnapshot`); when they are what the pass before left, the result is stable. Otherwise another pass, up to
 *    `MAX_PASSES` (REQ-AD120): then the state after exactly that many passes is the result (LIM-AD31: an array that reads
 *    its own range drifts with every pass; LIM-AD35: a volatile function changes with every pass).
 *  - Rest (REQ-AD116): nothing is being applied or loaded, no mutation of the workbook waits for its report, the engine
 *    is not calculating, and nothing of the workbook happened for the quiet time, which follows what the last run cost
 *    and how often runs were interrupted (REQ-AD129, R10A-B1).
 *  - Interruption (REQ-AD121): an edit, local or remote, or a load while the procedure runs ends it; what the run took
 *    away and no pass of it wrote yet is put back (REQ-AD128); it starts again from no state at the next rest. Nothing
 *    the procedure writes is a mutation of the document: it is never captured, sent or undone (REQ-AD63).
 *  - Kept (REQ-AD127): the end of the last run is kept until the workbook changes; a calculation that is no pass of a run
 *    of this editor (Univer's engine belongs to the whole Univer and a forced calculation computes every workbook in it,
 *    ASM-AD74) and leaves other results is followed by the end of the run put back, the same way, with no calculation.
 *  - When (REQ-AD122): at the first rest after the editor is made or loads, after an event the engine does not follow
 *    (`need`), and at the rest after any edit while the workbook holds what Univer's engine computes in an order of its
 *    own and from what it held before (ASM-AD65): an array formula, or a circular reference (`orderDependent`; LIM-AD23
 *    and 10 LIM-68 give the cost). A workbook with neither is left to the engine alone (ASM-AD70).
 */
import type { Worksheet } from '@univerjs/core';
import type { UniverHandle } from './handle';
import { Tools } from '@univerjs/core';
import { type ArrayState, CALCULATION_NOTIFICATION, CALCULATION_START, calculateAll, dropArrays, hasNested, setArraysOf } from './engine';
import { AdapterError, triggerStarted, workbookListed, workbookOf } from './handle';

/**
 * Passes at most (REQ-AD120): every workbook of the experiments that converges needs two or three (the shapes of round 9
 * and 200 random workbooks, `adapters.r9.stable.test.ts`); those that do not drift, or hold a volatile function
 * (LIM-AD35). Even, so that a workbook that alternates ends on the state of a second calculation, as a bare Univer's
 * (ASM-AD67).
 */
export const MAX_PASSES = 4;
/** Quiet time before the workbook is at rest at least (REQ-AD116), ms: above the engine's 10 ms debounce (ASM-AD33). */
export const REST_MS = 50;
/**
 * Quiet time at most (REQ-AD129, REQ-AD135), ms, unless twice the base is longer: what interrupted runs double the base
 * to. Above the base, so that the doubling works whatever a run costs (R11A-B6: with the cap at the base, a run of more
 * than 2 s had a quiet time that no interruption lengthened).
 */
export const QUIET_MAX_MS = 60_000;
/** Interrupted runs in a row that double the quiet time, at most (REQ-AD129). */
const BACKOFF_MAX = 6;
/**
 * The engine's debounce (ASM-AD98, e-formula `plugin-DLaNAi0c.js` 45093 `CALCULATION_DEBOUNCE_TIME`), ms: a write the
 * formula plugin passes on starts its calculation this long after the last such write. The quiet time is never shorter
 * (REQ-AD146): a run that begins before an edit's own calculation started would be no run of the stable result (R12A-B7).
 */
export const ENGINE_DEBOUNCE_MS = 10;
/**
 * How long the engine may give no sign while the editor waits for it before it counts as stuck (REQ-AD145), ms: no start,
 * progress or end notification of a calculation since the one that left it calculating, or since the editor's own
 * trigger of a pass. A live calculation gives one at its start and every 500 formulas at most (ASM-AD99).
 */
export const STUCK_MS = 10_000;
/**
 * The second look (REQ-AD145), ms: when the editor's timer finds the engine silent for `STUCK_MS`, it looks again this
 * long later, and the engine counts as stuck only if it gave no sign meanwhile. A live engine that the timer met in the
 * middle of its work (between two of its own steps, ASM-AD99) gives one by then: at its very next step.
 */
const SECOND_LOOK_MS = 50;
/**
 * The longest delay a timer of the host holds, ms (2^31 - 1: Node and the browsers fire a longer one, and `Infinity`, at
 * once). The `rest` and `stuck` options are at most this (REQ-AD156, R13A-B3).
 */
export const MAX_DELAY_MS = 2 ** 31 - 1;

/**
 * An option of time as the editor takes it (REQ-AD156, R13A-B3): not a number (a text, `NaN`, missing) is not given
 * (`fallback`); a number is clamped to `floor` and `MAX_DELAY_MS` (`Infinity` is `MAX_DELAY_MS`, a negative is `floor`).
 */
export function delay(value: unknown, floor: number, fallback: number): number {
    if (typeof value !== 'number' || Number.isNaN(value)) return fallback;
    return Math.min(MAX_DELAY_MS, Math.max(floor, value));
}

/** The `maxPasses` option as the editor takes it (REQ-AD156): a finite number, at least 1, whole; otherwise `MAX_PASSES`. */
export function passesOf(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : MAX_PASSES;
}

/** Milliseconds of the host's monotonic clock: what a run took, for the quiet time (REQ-AD129). */
const clock = (): number => performance.now();

type Raw = { f?: unknown; si?: unknown; v?: unknown; t?: unknown } | null | undefined;

/**
 * The sheets of the workbook in its order, without the ids of the order it holds no sheet for (Univer's `getSheets` maps
 * every id of `sheetOrder`, core 25944: a workbook made from a snapshot whose order names a sheet it lacks, R6A-A2).
 */
export function sheetsOf(h: UniverHandle): Worksheet[] {
    return workbookOf(h).getSheets().filter((ws): ws is Worksheet => ws !== undefined && ws !== null);
}
const formulaOf = (cell: Raw): boolean => !!cell && ((typeof cell.f === 'string' && cell.f !== '') || (typeof cell.si === 'string' && cell.si !== ''));

/**
 * Every formula cell of the workbook (`f` or `si`) without its result (REQ-AD117): `v` and `t` taken off the cell objects
 * the engine reads (ASM-AD63), which the model does not hold on a formula cell (02, `normContent`). No mutation: nothing
 * is captured, undone or computed by it. Returns how many cells held one. Linear in the cells of the workbook.
 */
export function stripResults(h: UniverHandle): number {
    let n = 0;
    for (const ws of sheetsOf(h)) {
        ws.getCellMatrix().forValue((_r, _c, cell) => {
            const raw = cell as Raw;
            if (!formulaOf(raw)) return;
            const live = raw as Record<string, unknown>;
            if ('v' in live || 't' in live) n++;
            delete live.v;
            delete live.t;
        });
    }
    return n;
}

/** A value as text, with what JSON loses kept apart: -0, NaN and the infinities. */
function enc(v: unknown): string {
    if (typeof v === 'number') return Object.is(v, -0) ? '-0' : Number.isFinite(v) ? String(v) : `n:${String(v)}`;
    if (v === undefined) return 'u';
    return JSON.stringify(v) ?? 'u';
}

function encJson(x: unknown): string {
    if (x === null || typeof x !== 'object') return enc(x);
    if (Array.isArray(x)) return `[${x.map(encJson).join(',')}]`;
    const keys = Object.keys(x).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encJson((x as Record<string, unknown>)[k])}`).join(',')}}`;
}

/**
 * What a pass leaves that the next one reads and the user sees (REQ-AD119): the result (`v`, `t`) of every formula cell
 * of the workbook, by sheet and position, and the workbook's part of the engine's array state (ranges and spilled values)
 * as the last `SET_ARRAYS` carried it (ASM-AD46; read at the end of the pass, the engine changes it in place, ASM-AD58).
 * Linear in the cells of the workbook and the array state.
 */
export function stableSnapshot(h: UniverHandle, arrays: ArrayState | undefined): string {
    const out: string[] = [];
    for (const ws of sheetsOf(h)) {
        const id = ws.getSheetId();
        ws.getCellMatrix().forValue((r, c, cell) => {
            const raw = cell as Raw;
            if (!formulaOf(raw)) return;
            out.push(`${id}!${r},${c}=${enc(raw!.v)}|${enc(raw!.t)}`);
        });
    }
    out.push(`ranges ${encJson(arrays?.arrayFormulaRange?.[h.unitId] ?? null)}`);
    out.push(`cells ${encJson(arrays?.arrayFormulaCellData?.[h.unitId] ?? null)}`);
    return out.join('\n');
}

/** What the formula cells of the workbook show and its part of the array state, at one moment (REQ-AD127, REQ-AD128). */
export interface Held {
    /** by `sheet!row,col`, the result of each formula cell that held one (`v`, `t` as the cell object held them) */
    readonly cells: ReadonlyMap<string, { v?: unknown; t?: unknown }>;
    /** this workbook's part of the array state (a copy): ranges and spilled values */
    readonly ranges: unknown;
    readonly spills: unknown;
}

/** The formula cells' results and this workbook's part of `arrays`, copied. Linear in the cells and the part. */
export function holdResults(h: UniverHandle, arrays: ArrayState | undefined): Held {
    const cells = new Map<string, { v?: unknown; t?: unknown }>();
    for (const ws of sheetsOf(h)) {
        const id = ws.getSheetId();
        ws.getCellMatrix().forValue((r, c, cell) => {
            const raw = cell as Raw;
            if (!formulaOf(raw)) return;
            const live = raw as Record<string, unknown>;
            if (!('v' in live) && !('t' in live)) return;
            const kept: { v?: unknown; t?: unknown } = {};
            if ('v' in live) kept.v = live.v;
            if ('t' in live) kept.t = live.t;
            cells.set(`${id}!${r},${c}`, kept);
        });
    }
    const part = (x: unknown) => (x && typeof x === 'object' ? Tools.deepClone(x) : undefined);
    return { cells, ranges: part(arrays?.arrayFormulaRange?.[h.unitId]), spills: part(arrays?.arrayFormulaCellData?.[h.unitId]) };
}

/**
 * The results of `held` written back onto the formula cells, directly on the cell objects as `stripResults` takes them
 * (ASM-AD63; no mutation, nothing computed, ASM-AD78): every formula cell gets exactly what it held. Returns how many
 * cells were written. Linear in the cells.
 */
export function putResults(h: UniverHandle, held: Held): number {
    let n = 0;
    for (const ws of sheetsOf(h)) {
        const id = ws.getSheetId();
        ws.getCellMatrix().forValue((r, c, cell) => {
            const raw = cell as Raw;
            if (!formulaOf(raw)) return;
            const live = raw as Record<string, unknown>;
            const kept = held.cells.get(`${id}!${r},${c}`);
            if (!kept && !('v' in live) && !('t' in live)) return;
            n++;
            delete live.v;
            delete live.t;
            if (kept && 'v' in kept) live.v = kept.v;
            if (kept && 't' in kept) live.t = kept.t;
        });
    }
    return n;
}

/**
 * This workbook's part of the array state set back to what `held` holds, when it differs (`setArraysOf`). The editor's
 * array state is undefined only until the engine first sets one and never again after (capture), and `held` takes its
 * part from it: with none known, `held` holds none either and the two are the same.
 */
function putArrays(h: UniverHandle, known: ArrayState | undefined, held: Held): boolean {
    const same = encJson(known?.arrayFormulaRange?.[h.unitId] ?? null) === encJson(held.ranges ?? null) && encJson(known?.arrayFormulaCellData?.[h.unitId] ?? null) === encJson(held.spills ?? null);
    return !same && !!known && setArraysOf(h, known, held.ranges, held.spills);
}

/** Column letters to a 0-based index ("A" is 0). */
/** Letters to a column index as Univer 1.6.3 reads them (core `Tools.ABCatNum`): NaN for none. */
function lettersToColumn(letters: string): number {
    if (letters.length === 0) return Number.NaN;
    const s = letters.toLowerCase();
    let n = 0;
    for (let i = 0; i < s.length; i++) n += (s.charCodeAt(i) - 96) * 26 ** (s.length - i - 1);
    return n === 0 ? Number.NaN : n - 1;
}

/** A unit qualifier (`[book]`), as the engine finds it (e-formula `UNIT_NAME_REGEX`). */
const UNIT_QUALIFIER = /\[([^[\]/?:"<>|*\\]+)\]/;

/**
 * The range of a cell's `ref` as the engine reads it for the range it seeds (e-formula 1.6.3 `deserializeRangeWithSheet`
 * and `singleReferenceToGrid`, 712-758, ASM-AD76): the unit qualifier taken out, the sheet before the first `!`, each
 * end's row from its digits and column from its letters, start and end ordered; undefined when a bound is not a finite
 * number (a whole row or column, no digits or no letters), where the engine seeds nothing. The engine's parser is not
 * imported (the adapters use `@univerjs/core` only); `adapters.r10.test.ts` compares the two.
 */
export function refRange(ref: string): { r0: number; c0: number; r1: number; c1: number } | undefined {
    let text = ref;
    const unit = UNIT_QUALIFIER.exec(text);
    if (unit) {
        const prefix = text.slice(0, unit.index);
        if (prefix.startsWith("'") && /[\\/]$/.test(prefix)) text = `'${text.slice(unit.index)}`;
        text = text.replace(UNIT_QUALIFIER, '');
    }
    const bang = text.indexOf('!');
    const body = bang > -1 ? text.slice(bang + 1) : text;
    const grid = (x: string) => ({ row: Number.parseInt(x.replace(/[^0-9]/g, ''), 10) - 1, col: lettersToColumn(x.replace(/[^A-Za-z]/g, '')) });
    const colon = body.indexOf(':');
    const a = grid(colon === -1 ? body : body.slice(0, colon));
    const b = colon === -1 ? a : grid(body.slice(colon + 1));
    const r0 = a.row > b.row ? b.row : a.row;
    const c0 = a.col > b.col ? b.col : a.col;
    const r1 = a.row > b.row ? a.row : b.row;
    const c1 = a.col > b.col ? a.col : b.col;
    if (![r0, c0, r1, c1].every(Number.isFinite)) return undefined;
    return { r0, c0, r1, c1 };
}

/** A formula the engine counts as one (core `isFormulaString`): a text that starts with `=` and has more. */
const engineFormula = (f: unknown): boolean => typeof f === 'string' && f.length > 1 && f.startsWith('=');

/**
 * Before every pass after the first (REQ-AD130, R10A-A2): the spilled values this workbook's part of `known` holds on
 * cells that hold no formula (`f` or `si`) inside the `ref` range of a formula the engine seeds an array from (its own
 * `f`, or a member of a group whose primary is on the sheet, ASM-AD76) are dropped, by `SET_ARRAYS`, so the engine
 * copies those cells' own values into the array state again, as it does at the first pass, where the array state is
 * empty. A `ref` that covers values the model holds (the caches of an imported array) is then read alike by every pass:
 * the cached values count as the array's own output, as in a fresh Univer's first calculation, and the array spills its
 * new result over them (LIM-AD36). Without it the second pass read the first pass's result there, found it unlike the
 * cache, and blocked the array: period 2 (R10A-A2). Returns whether a `SET_ARRAYS` was executed. Run quietly by the
 * caller. Linear in the cells of the workbook and the `ref` ranges.
 */
export function reseedRefs(h: UniverHandle, known: ArrayState | undefined): boolean {
    if (!known) return false;
    const spills = known.arrayFormulaCellData?.[h.unitId] as Record<string, Record<string, Record<string, unknown> | undefined> | undefined> | undefined;
    if (!spills) return false;
    let copy: Record<string, Record<string, Record<string, unknown> | undefined> | undefined> | undefined;
    for (const ws of sheetsOf(h)) {
        const sheet = ws.getSheetId();
        if (!spills[sheet]) continue;
        const cells = ws.getCellMatrix();
        const ranges = refSeeds(ws);
        if (ranges.length === 0) continue;
        // by the spilled cells, not by the `ref` ranges: their area has no bound (R11A-A6, REQ-AD136)
        for (const rk of Object.keys(spills[sheet]!)) {
            const r = Number(rk);
            const inRow = ranges.filter((g) => g.r0 <= r && r <= g.r1);
            if (inRow.length === 0) continue;
            for (const ck of Object.keys(spills[sheet]![rk] ?? {})) {
                const c = Number(ck);
                if (!inRow.some((g) => g.c0 <= c && c <= g.c1)) continue;
                if ((copy ?? spills)[sheet]?.[r]?.[c] === undefined) continue;
                if (formulaOf(cells.getValue(r, c) as Raw)) continue;
                copy ??= Tools.deepClone(spills);
                delete copy[sheet]![r]![c];
            }
        }
    }
    return copy !== undefined && setArraysOf(h, known, known.arrayFormulaRange?.[h.unitId], copy);
}

/**
 * The `ref` ranges a sheet's formulas seed arrays from (ASM-AD76, e-formula 4613-4625): a cell with its own formula, or a
 * member of a group whose primary is on the sheet, with a `ref` the engine reads as a finite range (`refRange`). Linear
 * in the cells of the sheet.
 */
export function refSeeds(ws: Worksheet): Array<{ r0: number; c0: number; r1: number; c1: number }> {
    const cells = ws.getCellMatrix();
    const out: Array<{ r0: number; c0: number; r1: number; c1: number }> = [];
    const primaries = new Set<string>();
    cells.forValue((_r, _c, cell) => {
        const x = cell as Raw;
        if (x && engineFormula(x.f) && typeof x.si === 'string' && x.si !== '') primaries.add(x.si);
    });
    cells.forValue((_r, _c, cell) => {
        const x = cell as (Raw & { ref?: unknown });
        const seeds = !!x && (engineFormula(x.f) || (typeof x.si === 'string' && x.si !== '' && primaries.has(x.si)));
        if (!seeds || typeof x!.ref !== 'string' || x!.ref === '') return;
        const g = refRange(x!.ref);
        if (g) out.push(g);
    });
    return out;
}

/**
 * The functions of `UNFOLLOWED`, one list for the adapters and the testkit's `volatileReach` (R12A-B3), with how each reads
 * beyond the references written in it (ASM-AD84): `resized`, every range at the size of another range of the call (the sum
 * range at the criteria range's, the result vector at the lookup vector's); `window`, cells around its reference;
 * `properties`, a cell's width and number format, besides its value.
 */
export const UNFOLLOWED_READS: Readonly<Record<string, 'resized' | 'window' | 'properties'>> = {
    SUMIF: 'resized',
    AVERAGEIF: 'resized',
    LOOKUP: 'resized',
    GETPIVOTDATA: 'window',
    CELL: 'properties',
};

/**
 * Functions whose formulas the engine does not compute again after every edit that changes what they read (REQ-AD134,
 * ASM-AD84): `SUMIF` and `AVERAGEIF` read their sum range at the size of the criteria range, `LOOKUP` its result vector
 * at the size of the lookup vector, `GETPIVOTDATA` a window of cells around its reference, beyond the ranges the engine
 * registers as their dependencies; `CELL` reads a column's width and a cell's number format, which local writes do not
 * always tell the engine of. A name preceded by a letter, a digit, `_` or `.` is another function (`VLOOKUP`, `SUMIFS`).
 *
 * Matched on the formula's text upper-cased, with one of the prefixes `_XLFN.`, `_XLWS.`, `_XLETA.` allowed before the
 * name and white space before its parenthesis: what the engine calls by that name (REQ-AD142, ASM-AD95: it upper-cases
 * a function's token with `toUpperCase`, so `ſumif` is `SUMIF` too, and strips one such prefix; a name it does not
 * know is `#NAME?`). The boundary is wider than the engine's (a name inside a text, or after `$`, a letter of another
 * script or `@`, matches): what that finds in excess only costs a run at rest.
 */
const UNFOLLOWED = new RegExp(String.raw`(?:^|[^A-Z0-9_.])(?:_XL(?:FN|WS|ETA)\.)?(?:${Object.keys(UNFOLLOWED_READS).join('|')})\s*\(`);

/** Whether a formula calls a function of `UNFOLLOWED`, by the engine's reading of function names (REQ-AD142). */
function callsUnfollowed(f: string): boolean {
    return UNFOLLOWED.test(f.toUpperCase());
}

/**
 * Whether the workbook holds a formula the engine does not keep up to date by itself after edits (REQ-AD122 item 2,
 * REQ-AD133, REQ-AD134): one it seeds an array from `ref` before every calculation, in place (`refSeeds`, ASM-AD83:
 * an edit's calculation seeds a `ref` larger than the result again, R11A-B4), or one that reads what the engine does
 * not follow (`UNFOLLOWED`). Stops at the first. Linear in the cells of the workbook.
 */
export function needsRuns(h: UniverHandle): boolean {
    for (const ws of sheetsOf(h)) {
        if (refSeeds(ws).length > 0) return true;
        let found = false;
        ws.getCellMatrix().forValue((_r, _c, cell) => {
            const f = (cell as Raw)?.f;
            if (typeof f === 'string' && callsUnfollowed(f)) found = true;
            return found ? false : undefined;
        });
        if (found) return true;
    }
    return false;
}

/**
 * Whether a mutation's parameters bring such a formula (`needsRuns`): a cell object with a formula or a group id and a
 * `ref`, or a formula of `UNFOLLOWED`, anywhere in them (a written cell, a moved one, an inserted sheet's). Linear in the
 * parameters, at most eight levels deep (a sheet's cells are four).
 */
export function bringsRuns(x: unknown, depth = 0): boolean {
    if (x === null || typeof x !== 'object' || depth > 8) return false;
    const o = x as { f?: unknown; si?: unknown; ref?: unknown };
    if (typeof o.f === 'string' && callsUnfollowed(o.f)) return true;
    if (typeof o.ref === 'string' && o.ref !== '' && ((typeof o.f === 'string' && o.f !== '') || (typeof o.si === 'string' && o.si !== ''))) return true;
    for (const v of Object.values(x)) if (bringsRuns(v, depth + 1)) return true;
    return false;
}

/**
 * Whether an array state (ASM-AD46) holds an array formula of this workbook (REQ-AD122): its range, blocked or not, is
 * in the state from the calculation that found it to the one that finds it gone (ASM-AD65). Stops at the first.
 */
export function holdsArrays(h: UniverHandle, arrays: ArrayState | undefined): boolean {
    const ranges = arrays?.arrayFormulaRange?.[h.unitId] as Record<string, Record<string, Record<string, unknown> | undefined> | undefined> | undefined;
    for (const rows of Object.values(ranges ?? {})) {
        for (const row of Object.values(rows ?? {})) {
            for (const g of Object.values(row ?? {})) if (g) return true;
        }
    }
    return false;
}

/** Whether a calculation's end notification lists a circular reference of this workbook (ASM-AD64). */
export function listsCircular(h: UniverHandle, refs: unknown): boolean {
    return Array.isArray(refs) && refs.some((x) => (x as { unitId?: unknown } | null)?.unitId === h.unitId);
}

/** What capture gives the procedure. */
export interface StableHost {
    quietly(fn: () => void): void;
    /** the engine's array state as the last `SET_ARRAYS` carried it (ASM-AD46) */
    arrays(): ArrayState | undefined;
    /** the engine's blanks on cells that are no formula taken back, wherever they are (REQ-AD117, ASM-AD21) */
    blanks(): void;
    /** remote operations or a load are being written, or a mutation of the workbook waits for its report */
    busy(): boolean;
    /** the procedure runs (true) or ended (false): capture leaves the passes' calculations alone */
    stabilizing(on: boolean): void;
    /** the engine counts as stuck (REQ-AD145): told once each time it comes to count as stuck */
    stuck?(error: AdapterError): void;
}

export interface StableOptions {
    /**
     * quiet time before rest, ms, fixed (REQ-AD116; by default it follows the runs, REQ-AD129); never shorter than the
     * engine's debounce, `ENGINE_DEBOUNCE_MS` (REQ-AD146): a shorter one is taken as that; at most `MAX_DELAY_MS`; not a
     * number, `NaN` included, is not given (REQ-AD156)
     */
    rest?: number;
    /** passes at most (REQ-AD120; default `MAX_PASSES`; at least 1, whole; not a finite number is not given: REQ-AD156) */
    maxPasses?: number;
    /**
     * how long the engine may give no sign before it counts as stuck, ms (REQ-AD145; default `STUCK_MS`, at least `REST_MS`,
     * at most `MAX_DELAY_MS`; not a number, `NaN` included, is not given: REQ-AD156)
     */
    stuck?: number;
}

/** One run of the procedure that came to its end: how many passes, and whether the last two showed the same. */
export interface StableRun {
    passes: number;
    converged: boolean;
}

interface Run {
    pass: number;
    /** the calculation of the pass going on has started (its start mutation came) */
    started: boolean;
    prev: string | undefined;
    /** what the workbook showed when the run began, for an interruption before the first pass wrote (REQ-AD128) */
    before: Held;
    /** the clock when the run began (REQ-AD129) */
    at: number;
    /**
     * the calculation of the pass going on carries the names of sheets inserted or removed (`dirtyNameMap`, ASM-AD39): the
     * dirty data the engine had queued joined the pass's forced calculation (ASM-AD72). REQ-AD230
     */
    named: boolean;
    /** the run began again from no state after such a pass (REQ-AD230): once a run */
    again: boolean;
}

/** The procedure (REQ-AD116 to REQ-AD122, REQ-AD127 to REQ-AD130), one per editor; capture calls it from its listeners. */
export class Stable {
    /** a run is due at the next rest */
    private due = true;
    /** since the last run ended, the workbook held an array or a circular reference, or it was never run (REQ-AD122) */
    private orderDependent = true;
    /** an edit came since the last run ended */
    private edited = false;
    /** the engine is calculating: its start has come and its end notification has not */
    private computing = false;
    private run: Run | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private disposed = false;
    /** synchronisation stopped (REQ-AD131): no run until a load makes one due (`need`) */
    private halted = false;
    /**
     * the end of the last run that came to its end, until an edit or the start of a run (REQ-AD127, REQ-AD137): a run
     * starts from no state (REQ-AD117), so nothing of the last one is put back while it goes on, whatever calculation
     * ends meanwhile (ASM-AD72 says none does in 1.6.3; R11A-A's RB9: the procedure does not rely on it)
     */
    private kept: { held: Held; snapshot: string } | undefined;
    /** how long the last run that came to its end took, by the clock (REQ-AD129) */
    private lastRunMs = 0;
    /** runs ended unfinished, less one for every run that came to its end since (REQ-AD129) */
    private backoff = 0;
    /** the runs that came to their end, and those an edit or a load ended (for the experiments) */
    readonly done: StableRun[] = [];
    interrupted = 0;
    /** how often the end of the last run was put back after a calculation that was no pass (REQ-AD127) */
    restored = 0;
    /** a run came to its end since the last edit and the last load (`current`) */
    private ended = false;
    /** the clock at the engine's last sign (a start, a progress or an end notification) or the editor's last trigger (REQ-AD145) */
    private lastSign = clock();
    /** the timer found the engine silent for the bound once; a sign since clears it (the second look, REQ-AD145) */
    private suspect = false;
    /** the timer that looks for a stuck engine while the editor waits for it (REQ-AD145) */
    private watchdog: ReturnType<typeof setTimeout> | undefined;
    /** the engine counts as stuck (REQ-AD145): why; until it gives a sign again */
    private stuckBy: AdapterError | undefined;

    constructor(private readonly h: UniverHandle, private readonly host: StableHost, private readonly opts: StableOptions = {}) {
        this.arm();
    }

    /**
     * Nothing due and nothing running: what Univer shows is the stable result of what it holds (REQ-AD116); or
     * synchronisation stopped (`halt`, REQ-AD131): nothing will run until a load.
     */
    get settled(): boolean {
        return this.halted || this.stuckBy !== undefined || (!this.due && !this.run);
    }

    /**
     * Why the engine counts as stuck (REQ-AD145): it gave no sign for the bound (`stuck` option, `STUCK_MS`) while the
     * editor waited for it, and none since; undefined otherwise. The editor waits for nothing meanwhile (settled).
     */
    get stuck(): AdapterError | undefined {
        return this.stuckBy;
    }

    /** The bound of REQ-AD145, ms (the `stuck` option as REQ-AD156 takes it). */
    private get stuckMs(): number {
        return delay(this.opts.stuck, REST_MS, STUCK_MS);
    }

    /**
     * The quiet time before rest now (REQ-AD116, REQ-AD129, REQ-AD135), ms: the `rest` option when given; otherwise the
     * base, at least `REST_MS` and twice what the last run that came to its end took, doubled for every interrupted run not
     * yet made up by one that came to its end (`backoff`, at most `BACKOFF_MAX`), at most `QUIET_MAX_MS` or twice the
     * base, whichever is longer: one interruption lengthens it at every run length (R11A-B6).
     */
    get quiet(): number {
        // never shorter than the engine's debounce (REQ-AD146, ASM-AD98, R12A-B7)
        // a number (REQ-AD156): `NaN`, a text, are not given
        if (typeof this.opts.rest === 'number' && !Number.isNaN(this.opts.rest)) return delay(this.opts.rest, ENGINE_DEBOUNCE_MS, REST_MS);
        const base = Math.max(REST_MS, 2 * this.lastRunMs);
        return Math.min(base * 2 ** this.backoff, Math.max(QUIET_MAX_MS, 2 * base));
    }

    /**
     * A run came to its end since the last edit and the last load, and none is due or going on: what Univer shows is the
     * end of a run of the model it holds (for the experiments, LIM-AD41). A value no formula reads is no edit here
     * (`edit(true)`, REQ-AD211): the run's end is that of the model with it. False while synchronisation is stopped.
     */
    get current(): boolean {
        return this.ended && !this.halted && !this.due && !this.run;
    }

    /**
     * A run is due at the next rest, and nothing stops it (a load's, REQ-AD122 point 1): it computes every formula from no
     * state, with full calculations that carry no sheet names, so a follow-up that would do the same before it is not
     * asked for (R18A-B4, REQ-AD196).
     */
    get runDue(): boolean {
        return this.due && !this.run && !this.halted && !this.disposed && !this.stuckBy;
    }

    /**
     * The procedure stopped (`halt`: the stop of REQ-AD131, the runtime's place given up, REQ-AD147 item 2; or `end`): the
     * editor makes its Univer start no calculation until a load or a subscriber that takes the place again (`need`) makes
     * a run due, whose passes compute every formula from no state (REQ-AD200).
     */
    get stopped(): boolean {
        return this.halted;
    }

    /**
     * As `need`, for an event capture follows while the procedure may be stopped (a workbook renamed, a calculation's
     * start whose end came meanwhile): nothing while it is (`stopped`). `need` takes a parked editor's place back, which
     * only a subscriber (`onDirty`) or a load does; from capture it made a run due that computed while another editor
     * might hold the place (R19A-A1, REQ-AD200). The run that the editor's return makes due covers the event.
     */
    needUnlessStopped(): void {
        if (this.halted) return;
        this.need();
    }

    /**
     * An event the engine does not follow (a load, a sheet renamed, inserted or removed, a remote structure change): a run is
     * due. Nothing once the editor ended (`end`). The end of the last run is kept no longer (REQ-AD127): a load's writes
     * reach no `edit` when capture failed before it (its listeners are quiet then), and the load's own calculation must
     * not have the old model's results put back over it (round 12, A's M19).
     */
    need(): void {
        if (this.disposed) return;
        // synchronisation stopped (REQ-AD131) or the editor ended: nothing will run until a load, so nothing is due
        // (R13A-A6: a subscriber that takes the place again after a stop made a run due that never fired)
        if (this.h.ended?.()) {
            this.halt();
            return;
        }
        this.abort();
        this.kept = undefined;
        this.ended = false;
        this.halted = false;
        this.due = true;
        this.arm();
        this.watch();
    }

    /**
     * Synchronisation stopped (REQ-AD131, another workbook came into the Univer), or the editor gave the runtime's place up
     * (REQ-AD147: its last session gone, REQ-AD138): a run going on ends, what it took away comes back (REQ-AD128), and
     * nothing more is run or put back until a load, or a session that takes the place again (`need`). Settled from then on.
     */
    halt(): void {
        if (this.disposed) return;
        this.abort();
        this.halted = true;
        this.due = false;
        this.kept = undefined;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        this.watch();
    }

    /**
     * A mutation of the workbook that is not the engine's (an edit, local or remote, a load): ends a run (REQ-AD121).
     * `unread`: an edit of cells no formula reads, outside every array range (REQ-AD211, `Unread`): the stable result does
     * not change with it, so it makes no run due (the formulas show the end of the last run, and its own calculation
     * computes none of them), and the end of the last run is still kept (REQ-AD127: what a calculation that is no pass
     * leaves is put back, a calculation the host forces or one capture asks for); a run going on ends all the same, and
     * is due again.
     */
    edit(unread = false): void {
        this.abort();
        if (unread) {
            this.arm();
            return;
        }
        this.kept = undefined;
        this.edited = true;
        this.ended = false;
        if (this.orderDependent) this.due = true;
        this.arm();
    }

    /** The workbook holds an array or a circular reference (REQ-AD122): due when an edit came since the last run. */
    private dependent(): void {
        this.orderDependent = true;
        if (this.edited) this.due = true;
    }

    /**
     * A write brought a formula the engine does not keep up to date by itself after edits (`bringsRuns`: one it seeds an
     * array from `ref`, REQ-AD133, or one that reads what the engine does not follow, REQ-AD134): order-dependent from now
     * on, until a run finds the workbook without such formulas.
     */
    unfollowed(): void {
        this.dependent();
        this.arm();
    }

    /** The engine set its array state, not in a run (REQ-AD122). */
    arrays(state: ArrayState | undefined): void {
        if (!this.run && holdsArrays(this.h, state)) this.dependent();
        this.arm();
    }

    /** Anything else of the workbook or the engine happened: rest is later. */
    activity(): void {
        this.arm();
    }

    /** Whether the calculation going on is a pass of the run going on. */
    get passing(): boolean {
        return this.run?.started === true;
    }

    /**
     * A calculation starts; whether it is a pass of the run going on. Univer's trigger service starts every calculation,
     * one at a time, with all the dirty data queued when it starts (ASM-AD72), and a run begins only while no calculation
     * is going on (REQ-AD116): the first start after a run's trigger is its pass, forced, and the next start comes after
     * that pass's end.
     */
    calculationStart(params?: unknown): boolean {
        this.computing = true;
        this.watch();
        if (!this.run) {
            this.arm();
            return false;
        }
        this.run.started = true;
        if (hasNested((params as { dirtyNameMap?: unknown } | undefined)?.dirtyNameMap)) this.run.named = true;
        return true;
    }

    /**
     * The engine gave a sign (REQ-AD145): a calculation started, or a notification of one came (its progress or its end).
     * An engine that counted as stuck is so no longer: a run is due (what it computed meanwhile is no stable result).
     */
    sign(): void {
        this.lastSign = clock();
        this.suspect = false;
        if (this.stuckBy && !this.disposed) {
            this.stuckBy = undefined;
            if (!this.halted) this.due = true;
            this.arm();
        }
        this.watch();
    }

    /** The editor waits for the engine: a calculation going on, or the trigger of a pass whose calculation has not started. */
    private get waiting(): boolean {
        return this.computing || (this.run !== undefined && !this.run.started);
    }

    /**
     * The editor waits for a pass whose calculation the engine cannot start yet: its trigger service has not started
     * (ASM-AD106: a browser's Univer before `LifecycleStages.Rendered`). That is no sign of a stuck engine (REQ-AD155,
     * R13A-B2): the bound of REQ-AD145 counts from the trigger's start. Known only when the host gave the trigger (LIM-AD48).
     */
    private get unstarted(): boolean {
        return !this.computing && !triggerStarted(this.h.engine);
    }

    /**
     * The timer of REQ-AD145 while the editor waits for the engine; none otherwise. While the engine's trigger has not
     * started (`unstarted`), it looks every `SECOND_LOOK_MS` whether it has (REQ-AD155).
     */
    private watch(): void {
        if (this.disposed || this.halted || this.stuckBy || !this.waiting) {
            if (this.watchdog !== undefined) clearTimeout(this.watchdog);
            this.watchdog = undefined;
            return;
        }
        if (this.watchdog !== undefined) return;
        const wait = this.unstarted ? SECOND_LOOK_MS : Math.max(1, this.lastSign + this.stuckMs - clock());
        this.watchdog = setTimeout(() => this.look(), wait);
    }

    /**
     * The timer of REQ-AD145: the engine silent for the bound while the editor waits for it, and again at a second look
     * a moment later, counts as stuck (`stall`). It fires only when the thread is free: a calculation that holds the
     * thread holds it back. A trigger not started yet (`unstarted`) is no silence: the bound starts again (REQ-AD155).
     */
    private look(): void {
        this.watchdog = undefined;
        if (this.disposed || this.halted || this.stuckBy || !this.waiting) return;
        if (this.unstarted) {
            this.lastSign = clock();
            this.suspect = false;
            this.watch();
            return;
        }
        if (clock() - this.lastSign < this.stuckMs) {
            this.watch();
            return;
        }
        if (!this.suspect) {
            this.suspect = true;
            this.watchdog = setTimeout(() => this.look(), SECOND_LOOK_MS);
            return;
        }
        this.stall();
    }

    /**
     * The engine's results do not reach the cells of the workbook (REQ-AD212, `Capture.resultsCut`): it counts as stuck as
     * by `stall`, with `why` as the error's message; a sign of the engine (`sign`) ends it as for a silent engine.
     */
    lost(why: string): void {
        if (this.disposed || this.halted || this.stuckBy) return;
        this.stall(why);
    }

    /**
     * The engine counts as stuck (REQ-AD145): a run going on ends where it is, what it took away put back as by `abort`
     * (REQ-AD128); nothing is due, armed or run until the engine gives a sign again (`sign`); the host and the session are
     * told (`StableHost.stuck`: the host's `onStuck`, once; capture goes on as usual and the session does not load the
     * workbook again, REQ-AD157, R14A-B6). Settled from then on: the editor waits for nothing.
     */
    private stall(why?: string): void {
        const run = this.run;
        const silent = Math.round(clock() - this.lastSign);
        const error = new AdapterError(
            'engine-stuck',
            why ?? `the formula engine gave no sign for ${silent} ms while the editor waited for ${run ? `the calculation of pass ${run.pass} of a run` : 'the end of a calculation'}: it will not compute this workbook again; make a new Univer for the document (04 REQ-AD145)`,
            { silentMs: silent, computing: this.computing, pass: run?.pass }
        );
        this.stuckBy = error;
        if (run) {
            this.run = undefined;
            if (run.pass <= 1) {
                this.host.quietly(() => {
                    putResults(this.h, run.before);
                    putArrays(this.h, this.host.arrays(), run.before);
                });
            }
            this.host.stabilizing(false);
        }
        this.due = false;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        this.host.stuck?.(error);
    }

    /**
     * A start or an end of a calculation that capture, failed, did not pass on (`calculationStart`, `calculationEnd`;
     * REQ-AD155, B's p03): the procedure follows the engine whatever capture's state.
     */
    engine(info: { id: string; params?: unknown }): void {
        if (info.id === CALCULATION_START) {
            this.calculationStart(info.params);
            return;
        }
        const p = (info.params ?? {}) as { functionsExecutedState?: unknown; circularReferences?: unknown };
        if (info.id === CALCULATION_NOTIFICATION && typeof p.functionsExecutedState === 'number') this.calculationEnd(p);
    }

    /** A calculation ends (its notification with the end state, ASM-AD64); whether it was a pass of the run going on. */
    calculationEnd(params: { functionsExecutedState?: unknown; circularReferences?: unknown }): boolean {
        this.computing = false;
        this.watch();
        const run = this.run;
        if (!run || !run.started) {
            if (listsCircular(this.h, params.circularReferences)) this.dependent();
            this.keep();
            this.arm();
            return false;
        }
        if (params.functionsExecutedState === 1) {
            // stopped by a trigger that came while the pass computed: another workbook's edit (an edit of this one ended
            // the run before); the pass wrote nothing, or wrote its results before the stop came (ASM-AD73): either way
            // the run is void and due again
            this.abort();
            this.arm();
            return true;
        }
        if (run.named && !run.again) {
            // the pass carried the names of sheets inserted or removed (ASM-AD39, ASM-AD72): it computed the references to a
            // removed sheet's name as references to an empty sheet, which no pass of a fresh Univer does. A later pass's
            // scalar over such a reference on a text member is dropped by the sheets plugin (ASM-AD159), and the run would
            // keep the reference (B's v01 N3 with an array, once REQ-AD229 left the passes' drops alone). The run begins
            // again from no state, once; the names are spent, its next pass carries none (REQ-AD230)
            this.again(run);
            return true;
        }
        const now = stableSnapshot(this.h, this.host.arrays());
        const max = passesOf(this.opts.maxPasses);
        if ((run.pass >= 2 && now === run.prev) || run.pass >= max) {
            this.finish(now, run.pass >= 2 && now === run.prev, listsCircular(this.h, params.circularReferences));
            return true;
        }
        run.prev = now;
        this.pass();
        return true;
    }

    /**
     * The editor ended (REQ-AD139: its workbook or its Univer disposed, or the editor disposed): a run going on is dropped
     * where it is, and nothing is put back (`abort` would write, and the editor writes nothing into any Univer once it
     * ended); no timer is left, and nothing runs, is put back or is armed again, whatever comes. Settled from then on.
     */
    end(): void {
        this.disposed = true;
        this.halted = true;
        this.due = false;
        this.kept = undefined;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        if (this.watchdog !== undefined) clearTimeout(this.watchdog);
        this.watchdog = undefined;
        const run = this.run;
        this.run = undefined;
        if (run) this.host.stabilizing(false);
    }

    /** As `end`. */
    dispose(): void {
        this.end();
    }

    /** The timer to rest (REQ-AD116); none while stopped (`halt` cleared it, REQ-AD131). */
    private arm(): void {
        if (this.disposed || this.halted || this.stuckBy || !this.due || this.run) return;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.fire(), this.quiet);
    }

    private fire(): void {
        this.timer = undefined;
        if (this.disposed || this.stuckBy || !this.due || this.run) return;
        // the editor ended or stopped (`UniverHandle.ended`, which ends it when its workbook is gone), or, for a handle no
        // editor made, the workbook gone: nothing to bring to rest (REQ-AD139)
        if (this.h.ended?.() || !workbookListed(this.h)) return;
        // an order that names a sheet the workbook does not hold: Univer's engine fails on it at once (R6A-A2, ASM-AD27),
        // and no pass would end. Nothing to compute until a load or an edit makes a run due again
        if (sheetsOf(this.h).length !== workbookOf(this.h).getSheets().length) {
            this.due = false;
            return;
        }
        // the engine's end and a report reset the clock; until then, rest is later
        if (this.computing || this.host.busy()) {
            this.arm();
            return;
        }
        this.start();
    }

    /** From no state (REQ-AD117), then the first pass. */
    private start(): void {
        this.due = false;
        this.kept = undefined;
        this.run = { pass: 0, started: false, prev: undefined, before: holdResults(this.h, this.host.arrays()), at: clock(), named: false, again: false };
        this.host.stabilizing(true);
        this.host.quietly(() => {
            stripResults(this.h);
            this.host.blanks();
            dropArrays(this.h, this.host.arrays());
        });
        this.pass();
    }

    /** The run begins again from no state after a pass that carried sheet names (REQ-AD230); what it holds of before stays. */
    private again(run: Run): void {
        run.pass = 0;
        run.prev = undefined;
        run.named = false;
        run.again = true;
        this.host.quietly(() => {
            stripResults(this.h);
            this.host.blanks();
            dropArrays(this.h, this.host.arrays());
        });
        this.pass();
    }

    private pass(): void {
        // the editor ended meanwhile (a listener of the writes above disposed the workbook): no pass (REQ-AD139)
        const run = this.run;
        if (!run) return;
        run.pass++;
        run.started = false;
        this.host.quietly(() => {
            // the `ref` caches read again as the first pass read them (REQ-AD130)
            if (run.pass > 1) reseedRefs(this.h, this.host.arrays());
            calculateAll(this.h);
        });
        // the editor waits for this pass's calculation to start from now (REQ-AD145)
        if (this.run === run && !run.started) {
            this.lastSign = clock();
            this.suspect = false;
            this.watch();
        }
    }

    private finish(snapshot: string, converged: boolean, circular: boolean): void {
        const run = this.run!;
        this.run = undefined;
        this.host.stabilizing(false);
        this.done.push({ passes: run.pass, converged });
        if (this.done.length > 64) this.done.shift();
        this.edited = false;
        this.ended = true;
        this.orderDependent = circular || holdsArrays(this.h, this.host.arrays()) || needsRuns(this.h);
        this.kept = { held: holdResults(this.h, this.host.arrays()), snapshot };
        this.lastRunMs = clock() - run.at;
        this.backoff = Math.max(0, this.backoff - 1);
    }

    /**
     * A calculation that was no pass of a run of this editor ended, the workbook unchanged since the last run came to its
     * end (REQ-AD127): if it left other results or another array state here (since REQ-AD131 one Univer holds one
     * workbook: a calculation the host forced, `FFormula.executeCalculation`, ASM-AD82, or one this editor's own events
     * asked for), the end of the run is put back, as `stripResults` writes (no mutation, ASM-AD63), and the array state
     * set back (`SET_ARRAYS`, which starts no calculation, ASM-AD78). Nothing is computed. The engine's blanks of that
     * calculation were taken back before this, as its copies came and at its end (`keepResultsOnFormulas`,
     * `blanksLeft`): round 11 took the second sweep out (B's M10, A's RB2). Linear in the cells of the workbook.
     */
    private keep(): void {
        const kept = this.kept;
        if (!kept || stableSnapshot(this.h, this.host.arrays()) === kept.snapshot) return;
        this.restored++;
        this.host.quietly(() => {
            putResults(this.h, kept.held);
            putArrays(this.h, this.host.arrays(), kept.held);
        });
    }

    /**
     * The run going on ends unfinished: it is due again (REQ-AD121), and the quiet time doubles (REQ-AD129). Before its
     * first pass ended (REQ-AD128), what the run took away comes back: the results of the formula cells and this
     * workbook's part of the array state, as they were when the run began (also over results a pass the engine stopped
     * only after writing them left, ASM-AD73: the two go together), so that an interrupted run leaves no formula cell
     * without its value (R10A-B1). Once a pass has ended, its results are shown.
     */
    private abort(): void {
        const run = this.run;
        if (!run) return;
        this.run = undefined;
        this.due = true;
        this.interrupted++;
        this.backoff = Math.min(BACKOFF_MAX, this.backoff + 1);
        if (run.pass <= 1) {
            this.host.quietly(() => {
                putResults(this.h, run.before);
                putArrays(this.h, this.host.arrays(), run.before);
            });
        }
        this.host.stabilizing(false);
    }
}
