/**
 * The cells a volatile value may reach (04 LIM-AD35, REQ-AD124's only exception, R11A-A5, R11A-B1), computed from the
 * model and the array states the Univers compared hold, not listed by hand:
 *  1. the formula cells that call a function whose value changes from one calculation to the next on every client
 *     (`VOLATILE`: `RAND`, `RANDBETWEEN`, `RANDARRAY`, `NOW`; ASM-AD75 and ASM-AD88), a member of a shared formula whose
 *     primary does included;
 *  2. every cell of the range of an array whose anchor is reached, in any of the Univers (its size and its values may
 *     depend on the volatile value); below and right of the cell of a volatile formula that may give an array (`maySpill`),
 *     on its sheet, contiguous or not, the cells that show a spilled value outside every array range of their Univer
 *     (`strays`: what the first of the engine's two evaluations of a volatile array anchor in one calculation left
 *     beyond a narrower second, ASM-AD148, diag-ad19), whether or not an array range is there in any of the Univers
 *     (`volatileReach` only). Nothing else of a stray: not below or right of a volatile formula that gives no array (a
 *     lone `RAND()`, `NOW()`: one evaluation, no spill), nor of an array whose anchor calls no volatile function (the
 *     engine leaves such an anchor out of its array stage, evaluating it once), nor above or left of the anchor, nor
 *     on another sheet (round 20, R20A-A3, R20A-B5: until then any stray below and right of any reached cell or range,
 *     so that one `=RAND()` in A1 left every stray of its sheet, and what read it on any sheet, uncompared); the range
 *     of an array is also the `ref` it was imported with, from the model (round 12, R12A-B4 at reviewer B's seed 12201349):
 *     the engine seeds it at every calculation start, and a cell there reads blank in a calculation once the anchor is
 *     computed, its own value before (ASM-AD83, ASM-AD100, probe x08-ref-seed of the round-12 fix), while the array state at rest may not hold it;
 *  3. every array whose range, in any of the Univers, meets such a range (it spills or is blocked by where the volatile
 *     one spilled), with every cell of its ranges;
 *  4. every formula cell that reads a reached cell (its references as written, shifted for a shared member; `INDIRECT`
 *     and `OFFSET` read anything; the functions the engine does not follow read as the adapters' list says, R12A-B3,
 *     `UNFOLLOWED_READS`: `SUMIF`, `AVERAGEIF` and `LOOKUP` each range at the size of the largest range of the formula,
 *     from its own first cell, `GETPIVOTDATA` anything), and so on to a fixed point.
 * `TODAY` is not in the list: it is the same on every client of one time zone for a day (04 §4, REQ-AD132; LIM-AD35).
 * Keys as `shownState` writes them (`sheet!row,col`). Linear in the formulas times the rounds to the fixed point.
 * `cacheReach` (round 13, R13A-B5) follows the same way from what the engine's shared cache of references may change
 * (LIM-AD41): the property's run-alone check counts a difference as either only where one of the two reaches.
 * `states`: array states taken earlier (`arrayState`, `arrayHistory`), before the clients settled again.
 */
import type { Book } from '../../ot/src/index';
import type { Headless } from './headless';
import type { Workbook } from '@univerjs/core';
import { UniverInstanceType } from '@univerjs/core';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { UNFOLLOWED_READS } from '../../client/src/univer/stable';
import { shownCell } from './headless';
import { calls } from './names';

/**
 * The functions whose value changes with every calculation (engine-formula 1.6.3: `Math.random` and `new Date()`), by
 * the engine's reading of names (`calls`, REQ-AD142: `_xlfn.RANDARRAY`, `rand` and `ſumif`-like spellings included).
 */
export const VOLATILE = calls(['RAND', 'RANDBETWEEN', 'RANDARRAY', 'NOW']);
/**
 * Functions that give a single value when given single values (engine-formula 1.6.3), by the engine's reading of names
 * (`calls`): a formula that calls only these, with no range, no array constant and no defined name, gives no array
 * (`maySpill`). Any other function may (`SEQUENCE`, `RANDARRAY`, `MUNIT`, `HSTACK`, `INDIRECT`, `OFFSET`, `ROWS` alike: the
 * list errs on the wide side of the reach).
 */
const SINGLE = calls(['RAND', 'RANDBETWEEN', 'NOW', 'TODAY', 'ABS', 'INT', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'TRUNC', 'MOD', 'POWER', 'SQRT', 'EXP', 'LN', 'LOG', 'LOG10', 'SIGN', 'PI', 'SIN', 'COS', 'TAN', 'MAX', 'MIN', 'SUM', 'PRODUCT', 'AVERAGE', 'COUNT', 'COUNTA', 'IF', 'IFERROR', 'IFNA', 'AND', 'OR', 'NOT', 'ISBLANK', 'ISNUMBER', 'ISTEXT', 'ISERROR', 'ISNA', 'LEN', 'LEFT', 'RIGHT', 'MID', 'UPPER', 'LOWER', 'TRIM', 'CONCATENATE', 'TEXT', 'VALUE', 'N', 'DATE', 'YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND']);
/** Every function a formula calls, as `calls` reads names (the engine's prefixes stripped). */
function called(f: string): string[] {
    const out: string[] = [];
    for (const m of f.toUpperCase().matchAll(/[A-Z0-9_.]+(?=\s*\()/g)) out.push(m[0].replace(/^_(?:XLFN|XLWS|XLETA)\./, ''));
    return out;
}

/**
 * Whether a formula may give an array, so that its cell may be an array anchor (R20A-A3, R20A-B5): a range (`:`), an array
 * constant, a defined name (it may name a range) or a function out of `SINGLE`. On the wide side: `=ROWS(RANDARRAY(2,2))`
 * may, by this reading.
 */
export function maySpill(f: string): boolean {
    const text = f.replace(/"(?:[^"]|"")*"/g, '""').replace(/'(?:[^']|'')*'!/g, 'S!');
    if (text.includes(':') || text.includes('{')) return true;
    if (called(text).some((name) => !SINGLE.test(`${name}()`))) return true;
    for (const m of text.matchAll(/(?<![A-Za-z0-9_.$\\])([A-Za-z_\\$][A-Za-z0-9_.$]*)(?![A-Za-z0-9_.$(!])/g)) {
        const id = m[1]!;
        if (/^\$?[A-Za-z]{1,3}\$?\d+$/.test(id) || /^(?:TRUE|FALSE)$/i.test(id)) continue;
        return true;
    }
    return false;
}

/** Functions whose reference is computed: they may read any cell (`calls`, as `VOLATILE`). */
const ANYWHERE = calls(['INDIRECT', 'OFFSET']);
/** The adapters' list of the functions the engine does not follow, by how they read (R12A-B3, ASM-AD84). */
const unfollowed = (how: string) => calls(Object.keys(UNFOLLOWED_READS).filter((n) => UNFOLLOWED_READS[n] === how));
/** They read a cell near their reference, how near unknown: anything. */
const WINDOW = unfollowed('window');
/** They read a range at the size of another range of the call (the sum range at the criteria range's). */
const RESIZED = unfollowed('resized');

interface Rect {
    sheet: string;
    r0: number;
    c0: number;
    r1: number;
    c1: number;
}
/** The array ranges of a Univer's engine at one moment, by anchor key (`arrayState`). */
export type ArrayRanges = Map<string, Rect>;
type Reads = Rect[] | 'all';

const key = (sheet: string, r: number, c: number) => `${sheet}!${r},${c}`;

function column(letters: string): number {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

/** The references of a formula as written, each end shifted by (dr, dc) unless anchored by `$`. */
function readsOf(f: string, sheet: string, names: Map<string, string>, dr: number, dc: number): Reads {
    if (ANYWHERE.test(f) || WINDOW.test(f)) return 'all';
    const out = written(f, sheet, names, dr, dc);
    if (!RESIZED.test(f) || out.length < 2) return out;
    // each range at the size of the largest of the formula, from its own first cell (R12A-B3): what the engine resizes
    // in place reads no more than that
    const rows = Math.max(...out.map((g) => g.r1 - g.r0 + 1));
    const cols = Math.max(...out.map((g) => g.c1 - g.c0 + 1));
    return out.map((g) => ({ ...g, r1: Math.max(g.r1, g.r0 + rows - 1), c1: Math.max(g.c1, g.c0 + cols - 1) }));
}

/** The references written in a formula, as `readsOf` reads them. */
function written(f: string, sheet: string, names: Map<string, string>, dr: number, dc: number): Rect[] {
    const text = f.replace(/"(?:[^"]|"")*"/g, '""');
    const out: Rect[] = [];
    const cell = String.raw`(\$?)([A-Za-z]{1,3})(\$?)(\d+)`;
    const re = new RegExp(String.raw`(?<![A-Za-z0-9_.$])(?:(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!)?(?:${cell}(?::${cell})?|(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})|(\$?)(\d+):(\$?)(\d+))(?![A-Za-z0-9_(])`, 'g');
    for (const m of text.matchAll(re)) {
        const sheetName = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
        const target = sheetName === undefined ? sheet : names.get(sheetName.toLowerCase());
        if (target === undefined) continue;
        const end = (abs: string | undefined, v: number, d: number) => (abs ? v : v + d);
        if (m[4] !== undefined) {
            const ra = end(m[5], Number(m[6]) - 1, dr);
            const ca = end(m[3], column(m[4]), dc);
            const rb = m[10] !== undefined ? end(m[9], Number(m[10]) - 1, dr) : ra;
            const cb = m[8] !== undefined ? end(m[7], column(m[8]), dc) : ca;
            out.push({ sheet: target, r0: Math.min(ra, rb), r1: Math.max(ra, rb), c0: Math.min(ca, cb), c1: Math.max(ca, cb) });
        } else if (m[12] !== undefined) {
            const ca = end(m[11], column(m[12]), dc);
            const cb = end(m[13], column(m[14]!), dc);
            out.push({ sheet: target, r0: 0, r1: Number.POSITIVE_INFINITY, c0: Math.min(ca, cb), c1: Math.max(ca, cb) });
        } else if (m[16] !== undefined) {
            const ra = end(m[15], Number(m[16]) - 1, dr);
            const rb = end(m[17], Number(m[18]) - 1, dr);
            out.push({ sheet: target, r0: Math.min(ra, rb), r1: Math.max(ra, rb), c0: 0, c1: Number.POSITIVE_INFINITY });
        }
    }
    return out;
}

/** Every array range of the workbook `unitId` in a Univer's engine, by anchor key. */
export function arrayState(h: Headless): ArrayRanges {
    return arraysOf(h);
}

/** The engine's mutation that sets its whole array state (engine-formula 1.6.3 `SetArrayFormulaDataMutation`, ASM-AD38). */
const SET_ARRAYS = 'formula.mutation.set-array-formula-data';

/**
 * Every array state the engine of `h` sets from now on (its `SET_ARRAYS`, at the end of each calculation), the last
 * `keep` that differ, the state of now first (round 13, R13A-B5, B's v04, probe v04-states of the fix): what a client
 * shows at rest may hold the trace of an array state older than the run before it, as a spill that a volatile one
 * blocked two runs back (the engine computes it before the volatile one in the next pass, which still finds its old
 * spill) or a value that spill left. The run alone of `engine-sim.ts` follows every one of them, not only the two
 * around the run. A host listener of the command service, as any host may add (04 §4).
 */
export function arrayHistory(h: Headless, keep = 32): { states(): ArrayRanges[]; dispose(): void } {
    const sign = (a: ArrayRanges) => JSON.stringify([...a].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
    const states: ArrayRanges[] = [arrayState(h)];
    let last = sign(states[0]!);
    const sub = h.commands.onCommandExecuted((info) => {
        if (info.id !== SET_ARRAYS) return;
        const now = arrayState(h);
        const s = sign(now);
        if (s === last) return;
        last = s;
        states.push(now);
        if (states.length > keep) states.shift();
    });
    return { states: () => [...states], dispose: () => sub.dispose() };
}

function arraysOf(h: Headless): Map<string, Rect> {
    const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): Record<string, Record<string, Record<string, Record<string, { startRow: number; endRow: number; startColumn: number; endColumn: number } | undefined>>> | undefined> };
    const out = new Map<string, Rect>();
    for (const [sheet, rows] of Object.entries(fdm.getArrayFormulaRange()[h.unitId] ?? {})) {
        for (const [r, cols] of Object.entries(rows ?? {})) {
            for (const [c, g] of Object.entries(cols ?? {})) if (g) out.set(key(sheet, Number(r), Number(c)), { sheet, r0: g.startRow, r1: g.endRow, c0: g.startColumn, c1: g.endColumn });
        }
    }
    return out;
}

/**
 * The cells of a Univer that show a value they do not hold (no value, no formula of their own) outside every array range
 * of that Univer, within the bounds `shownState` compares: a spilled value its array no longer covers. Seen with a
 * volatile spill in the simulation's round-11 group (seed 13030: the stable result showed `102` right of its range
 * C8:D8; seed 13108: a client showed `102` two columns right of a 1 x 1 result, with no range there). Between two
 * calculations a bare Univer's array that shrinks leaves none (probe u05 of the round-11 fix); within one it may: the
 * engine evaluates a volatile anchor twice in one calculation, and a narrower second result leaves the first one's
 * cells beyond it, which a later calculation that knows a smaller range does not clear (ASM-AD148, diag-ad19).
 */
function strays(h: Headless, ranges: Map<string, Rect>): Set<string> {
    const out = new Set<string>();
    const wb = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET);
    for (const ws of wb?.getSheets() ?? []) {
        const sheet = ws.getSheetId();
        const inside = [...ranges.values()].filter((g) => g.sheet === sheet);
        for (let r = 0; r < Math.min(ws.getRowCount(), 64); r++) {
            for (let c = 0; c < Math.min(ws.getColumnCount(), 26); c++) {
                const own = ws.getCellRaw(r, c) as { v?: unknown; f?: unknown; si?: unknown } | null | undefined;
                if (own && (own.f || own.si || (own.v !== undefined && own.v !== null))) continue;
                const shown = shownCell(ws, r, c) as { v?: unknown } | null | undefined;
                if (shown?.v === undefined || shown.v === null) continue;
                if (inside.some((g) => r >= g.r0 && r <= g.r1 && c >= g.c0 && c <= g.c1)) continue;
                out.add(key(sheet, r, c));
            }
        }
    }
    return out;
}

/**
 * The ranges the engine seeds from `ref` at every calculation start (ASM-AD83: a formula cell, its own or a member of a
 * shared formula whose primary the sheet holds, with a `ref` other than its own cell alone unless the formula is an array
 * constant), from the model, by anchor key. The sheet named in a `ref` is not read: the engine seeds in the anchor's sheet.
 */
function seededOf(model: Book): Map<string, Rect> {
    const out = new Map<string, Rect>();
    const one = String.raw`\$?([A-Za-z]{1,3})\$?(\d+)`;
    const re = new RegExp(String.raw`^(?:[^:!]*!)?${one}(?::(?:[^:!]*!)?${one})?$`);
    for (const [sheet, s] of model.sheets) {
        const ids = new Set<string>();
        for (const row of s.cells.values()) for (const x of row.values()) if (typeof x.c?.f === 'string' && x.c.f !== '' && typeof x.c.si === 'string') ids.add(x.c.si);
        for (const [r, row] of s.cells) {
            for (const [c, x] of row) {
                const ref = x.c?.ref;
                const own = typeof x.c?.f === 'string' && x.c.f.startsWith('=');
                if (typeof ref !== 'string' || ref === '' || (!own && !(typeof x.c?.si === 'string' && ids.has(x.c.si)))) continue;
                const m = re.exec(ref.trim());
                if (!m) continue;
                const ra = Number(m[2]) - 1;
                const ca = column(m[1]!);
                const rb = m[4] !== undefined ? Number(m[4]) - 1 : ra;
                const cb = m[3] !== undefined ? column(m[3]) : ca;
                const g = { sheet, r0: Math.min(ra, rb), r1: Math.max(ra, rb), c0: Math.min(ca, cb), c1: Math.max(ca, cb) };
                if (g.r0 === r && g.r1 === r && g.c0 === c && g.c1 === c && !(own && /^=\s*\{/.test(String(x.c!.f)))) continue;
                out.set(key(sheet, r, c), g);
            }
        }
    }
    return out;
}

const meets = (a: Rect, b: Rect) => a.sheet === b.sheet && a.r0 <= b.r1 && b.r0 <= a.r1 && a.c0 <= b.c1 && b.c0 <= a.c1;

/** The formula cells of `model`, a member read as its primary shifted, with what each reads and writes as written. */
function formulasOf(model: Book): { names: Map<string, string>; formulas: Array<{ at: string; sheet: string; f: string; reads: Reads; refs: Rect[] }> } {
    const names = new Map<string, string>();
    for (const [id, s] of model.sheets) names.set(String(s.props.name ?? id).toLowerCase(), id);
    const formulas: Array<{ at: string; sheet: string; f: string; reads: Reads; refs: Rect[] }> = [];
    for (const [sheet, s] of model.sheets) {
        const heads = new Map<string, [number, number, string]>();
        for (const [r, row] of s.cells) for (const [c, x] of row) if (typeof x.c?.f === 'string' && typeof x.c.si === 'string') heads.set(x.c.si, [r, c, x.c.f]);
        for (const [r, row] of s.cells) {
            for (const [c, x] of row) {
                const own = typeof x.c?.f === 'string' && x.c.f !== '' ? x.c.f : undefined;
                const head = own === undefined && typeof x.c?.si === 'string' ? heads.get(x.c.si) : undefined;
                const f = own ?? head?.[2];
                if (f === undefined) continue;
                const dr = head ? r - head[0] : 0;
                const dc = head ? c - head[1] : 0;
                formulas.push({ at: key(sheet, r, c), sheet, f, reads: readsOf(f, sheet, names, dr, dc), refs: written(f, sheet, names, dr, dc) });
            }
        }
    }
    return { names, formulas };
}

/** The cells of `model` a volatile value may reach, given the array states of `univers` (the clients and oracles compared) and `states` (more of them, taken earlier). */
export function volatileReach(model: Book, univers: readonly Headless[], states: readonly ArrayRanges[] = []): Set<string> {
    const { formulas } = formulasOf(model);
    return reachFrom(formulas, new Set(formulas.filter((x) => VOLATILE.test(x.f)).map((x) => x.at)), model, univers, states, true);
}

/**
 * The cells of `model` the engine's shared cache of parsed references may make differ (04 LIM-AD41, ASM-AD89; R13A-B5):
 * the formula cells that call a function the engine resizes a reference of in place (`SUMIF`, `AVERAGEIF`, `LOOKUP`:
 * `UNFOLLOWED_READS` `resized`), those that write a reference one of them writes (the same range, so the same entry of
 * the cache), and what they reach as `volatileReach` follows a volatile value (arrays, readers, to a fixed point). The
 * same range on any sheet: the cache goes by the reference's text, whatever sheet the formula is on (10 LIM-162; the
 * round-11 seed 13089 of the simulation, `AVERAGEIF(…,B1)` on Tab2 and `=B1+1` on Tab1, which the first form of this,
 * by the sheet as well, did not reach: the final run of the round-13 fix).
 */
export function cacheReach(model: Book, univers: readonly Headless[], states: readonly ArrayRanges[] = []): Set<string> {
    const { formulas } = formulasOf(model);
    const resizing = formulas.filter((x) => RESIZED.test(x.f));
    const same = (a: Rect, b: Rect) => a.r0 === b.r0 && a.r1 === b.r1 && a.c0 === b.c0 && a.c1 === b.c1;
    const refs = resizing.flatMap((x) => x.refs);
    const seed = new Set(resizing.map((x) => x.at));
    for (const x of formulas) if (x.refs.some((g) => refs.some((h) => same(g, h)))) seed.add(x.at);
    return reachFrom(formulas, seed, model, univers, states);
}

/**
 * `seed` and the cells it reaches, given the array states of `univers` and `states` (as `volatileReach` describes);
 * `anchors`: the strays below and right of each cell of `seed` whose formula may give an array are reached (item 2;
 * `volatileReach`, diag-ad19, R20A-A3, R20A-B5); without it no stray is (`cacheReach`: the engine's shared cache changes
 * no anchor's evaluations within a calculation).
 */
function reachFrom(formulas: ReadonlyArray<{ at: string; f: string; reads: Reads }>, seed: Set<string>, model: Book, univers: readonly Headless[], states: readonly ArrayRanges[], anchors = false): Set<string> {
    const arrays = [...univers.map(arraysOf), ...states];
    const stray = new Set(univers.flatMap((h) => [...strays(h, arraysOf(h))]));
    // and the ranges the engine seeds from `ref` at each calculation start, as one more array state (ASM-AD83, ASM-AD100)
    arrays.push(seededOf(model));
    const reach = new Set<string>(seed);
    const areas: Rect[] = [];
    const take = (g: Rect) => {
        areas.push(g);
        for (let r = g.r0; r <= g.r1; r++) for (let c = g.c0; c <= g.c1; c++) reach.add(key(g.sheet, r, c));
    };
    // the stray spilled values below the cell `g` of a volatile array anchor and right of it on its sheet, from its row and
    // its column on, contiguous or not (`strays`; diag-ad19, ASM-AD148): the engine evaluates such an anchor in both
    // stages of one calculation, a narrower second result leaves the first one's cells beyond it, and a later calculation
    // clears only the range it then knows (the simulation's seed 13108: `102` two columns right of a 1 x 1 result, the
    // cell between cleared)
    const strayFrom = (g: Rect) => {
        for (const k of stray) {
            const m = /^(.+)!(\d+),(\d+)$/.exec(k);
            if (!m || m[1] !== g.sheet) continue;
            if (Number(m[2]) >= g.r0 && Number(m[3]) >= g.c0) reach.add(k);
        }
    };
    // from each volatile formula's own cell that may give an array, whether or not any of the Univers holds an array range
    // there (at seed 13108 neither the client nor the oracle did); not from one that gives no array, nor from an array whose
    // anchor calls no volatile function: the engine evaluates either once in a calculation (R20A-A3, R20A-B5)
    if (anchors) {
        for (const x of formulas) {
            if (!seed.has(x.at) || !maySpill(x.f)) continue;
            const m = /^(.+)!(\d+),(\d+)$/.exec(x.at);
            if (m) strayFrom({ sheet: m[1]!, r0: Number(m[2]), r1: Number(m[2]), c0: Number(m[3]), c1: Number(m[3]) });
        }
    }
    for (let changed = true; changed;) {
        changed = false;
        const before = reach.size;
        const spilled: Rect[] = [];
        for (const state of arrays) for (const [anchor, g] of state) if (reach.has(anchor)) spilled.push(g);
        for (const g of spilled) if (!areas.some((a) => a === g)) take(g);
        for (const state of arrays) {
            for (const [anchor, g] of state) {
                if (spilled.some((s) => meets(s, g))) {
                    reach.add(anchor);
                    for (const other of arrays) if (other.get(anchor)) take(other.get(anchor)!);
                }
            }
        }
        const cells = [...reach].map((k) => {
            const m = /^(.+)!(\d+),(\d+)$/.exec(k)!;
            return { sheet: m[1]!, r: Number(m[2]), c: Number(m[3]) };
        });
        for (const x of formulas) {
            if (reach.has(x.at)) continue;
            const hit = x.reads === 'all' ? cells.length > 0 : x.reads.some((g) => cells.some((p) => p.sheet === g.sheet && p.r >= g.r0 && p.r <= g.r1 && p.c >= g.c0 && p.c <= g.c1));
            if (hit) reach.add(x.at);
        }
        changed = reach.size !== before;
    }
    return reach;
}
