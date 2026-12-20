/**
 * The shown-value oracle of the seventh adapter round (04 REQ-AD96): what a Univer SHOWS, compared with what a fresh
 * Univer made from the model shows, once both formula engines are at rest. The rule it checks is 04 §2.9 (REQ-AD64,
 * REQ-AD76; 10 LIM-1): every replica, the author included, shows what a fresh Univer made from the model and computed by
 * its own engine shows.
 *
 * Unlike `shownOf` / `viewDiff` (testkit `headless.ts`), which compare through `canon` and so take `-0` for 0 and `NaN`
 * or `±Infinity` for null (R7A-B8), every value here is a token that keeps numbers apart by `Object.is` and every type
 * apart (`token`). And where the engine can tell two cells apart that show alike (an empty text and no value, `-0` and
 * 0), readers are evaluated in both Univers (`readersDiff`): formulas such as `TYPE`, `ISBLANK`, `ATAN2(-1, x)`, `1/x`
 * over every cell either side holds, in a sheet of probes added to both at the end.
 *
 * What is compared (`shownState`): the workbook's name as Univer holds it (a number is not a text), its date system and
 * calculation settings (what its engine reads besides the sheets, R7A-A1), the order; for every sheet its name, row and
 * column counts as held (2.5 is not 1000, R7A-A6), visibility and merges; for every cell inside the counts (up to a
 * bound, for the small sheets of the simulations) the value `getCell` shows, interceptors and spilled arrays included,
 * with its type `t`; the interceptors of protection rules left out (they are not replicated, 04 LIM-AD12: `shownCell`).
 */
import type { Workbook, Worksheet } from '@univerjs/core';
import { mergeWorksheetSnapshotWithDefault, UniverInstanceType } from '@univerjs/core';
import { engineSettled, type Headless, shownCell } from './headless';

/** A value as text that keeps apart what `Object.is` keeps apart: `-0` and 0, `NaN`, `±Infinity`, a number and a text. */
export function token(v: unknown): string {
    if (v === undefined || v === null) return '';
    switch (typeof v) {
        case 'number':
            return Object.is(v, -0) ? 'n:-0' : `n:${String(v)}`;
        case 'string':
            return `s:${JSON.stringify(v)}`;
        case 'boolean':
            return `b:${String(v)}`;
        default:
            try {
                return `o:${JSON.stringify(v)}`;
            } catch {
                return `o:?`;
            }
    }
}

function workbook(h: Headless): Workbook {
    return h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;
}

export interface ShownBounds {
    rows: number;
    cols: number;
}

const DEFAULT_BOUNDS: ShownBounds = { rows: 64, cols: 26 };

/**
 * What a cell shows: its value and type through `getCell` (interceptors included, not those of protection rules:
 * `shownCell`, QB5), as tokens; '' for nothing.
 */
export function cellToken(ws: Worksheet, r: number, c: number): string {
    const cell = shownCell(ws, r, c) as { v?: unknown; t?: unknown } | null | undefined;
    if (!cell || ((cell.v === undefined || cell.v === null) && (cell.t === undefined || cell.t === null))) return '';
    return `${token(cell.v)}|${cell.t ?? ''}`;
}

/** Everything a Univer shows that the rule covers, by path (see the head of this file). */
export function shownState(h: Headless, bounds: ShownBounds = DEFAULT_BOUNDS): Map<string, string> {
    const wb = workbook(h);
    const out = new Map<string, string>();
    const snapshot = wb.getSnapshot() as unknown as Record<string, unknown>;
    out.set('book.name', token(snapshot.name));
    out.set('book.dateSystem', String(wb.getDateSystem()));
    out.set('book.calculation', JSON.stringify(wb.getCalculationSettings()));
    out.set('book.order', JSON.stringify(wb.getSheetOrders()));
    for (const ws of wb.getSheets()) {
        const id = ws.getSheetId();
        const rows = ws.getRowCount();
        const cols = ws.getColumnCount();
        out.set(`${id}.name`, token(ws.getName()));
        out.set(`${id}.size`, `${token(rows)} x ${token(cols)}`);
        out.set(`${id}.hidden`, String(ws.isSheetHidden()));
        out.set(`${id}.merges`, ws.getMergeData().map((m) => `${m.startRow}:${m.endRow}:${m.startColumn}:${m.endColumn}`).sort().join(' '));
        for (let r = 0; r < Math.min(rows, bounds.rows); r++) {
            for (let c = 0; c < Math.min(cols, bounds.cols); c++) {
                const t = cellToken(ws, r, c);
                if (t) out.set(`${id}!${r},${c}`, t);
            }
        }
    }
    return out;
}

/** The differences between two shown states, as `path: a vs b`, at most `max`. */
export function shownDiff(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>, max = 32): string[] {
    const out: string[] = [];
    for (const k of new Set([...a.keys(), ...b.keys()])) {
        const x = a.get(k) ?? '';
        const y = b.get(k) ?? '';
        if (x !== y) out.push(`${k}: ${x || '(nothing)'} vs ${y || '(nothing)'}`);
        if (out.length >= max) break;
    }
    return out;
}

/**
 * The readers evaluated over every cell either side holds (`readersDiff`): the engine tells an empty text from no value
 * (`TYPE`, `ISBLANK`, `ISTEXT`, `COUNTA`, `COUNTBLANK`), and a signed zero from 0 (`ATAN2(-1, x)`, `1/x`).
 */
export const READERS: readonly string[] = ['TYPE(#)', 'ISBLANK(#)', 'ISTEXT(#)', 'COUNTA(#)', 'COUNTBLANK(#)', 'ATAN2(-1,#)', '1/#', 'N(#)'];

const PROBE = '~probe';

/** A sheet name as a formula writes it, quoted. */
export function quoted(name: string): string {
    return `'${name.replace(/'/g, "''")}'`;
}

function column(c: number): string {
    let s = '';
    for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
}

/**
 * The positions the readers look at: every cell inside the bounds that one of the Univers holds (`getCellRaw`) or shows
 * a value on, by sheet id, at most `max` in all (in a fixed order).
 */
function positions(hs: readonly Headless[], bounds: ShownBounds, max: number): Array<[string, number, number]> {
    const seen = new Set<string>();
    const out: Array<[string, number, number]> = [];
    for (const h of hs) {
        for (const ws of workbook(h).getSheets()) {
            const id = ws.getSheetId();
            if (id === PROBE) continue;
            for (let r = 0; r < Math.min(ws.getRowCount(), bounds.rows); r++) {
                for (let c = 0; c < Math.min(ws.getColumnCount(), bounds.cols); c++) {
                    if (!ws.getCellRaw(r, c) && !cellToken(ws, r, c)) continue;
                    const k = `${id}!${r},${c}`;
                    if (seen.has(k)) continue;
                    seen.add(k);
                    out.push([id, r, c]);
                }
            }
        }
    }
    out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1] || a[2] - b[2]));
    return out.slice(0, max);
}

/** What the readers read in each Univer (`readersOf`): the positions, and for each Univer a token per position and reader. */
export interface Readings {
    at: Array<[string, number, number]>;
    read: string[][][];
}

/**
 * Evaluate the readers over the cells the Univers hold, in each of them (`Readings`; a text when the engines do not come
 * to rest). Each Univer gets a sheet of probes (`~probe`), inserted and written by mutations: call this last, on Univers
 * nothing is attached to any more (their editors disposed), after the shown states were compared (a sheet inserted
 * changes what the engine knows of the sheet list). Sheets are named in the formulas by the first Univer's names, which
 * the others hold too when their models are equal (a difference of names is a difference of the shown states).
 */
export async function readersOf(hs: readonly Headless[], bounds: ShownBounds = DEFAULT_BOUNDS, max = 160): Promise<Readings | string> {
    const at = positions(hs, bounds, max);
    if (at.length === 0 || hs.length === 0) return { at, read: hs.map(() => []) };
    const names = new Map(workbook(hs[0]!).getSheets().map((ws) => [ws.getSheetId(), ws.getName()]));
    // a new object for each Univer: Univer keeps what it is given
    const cellValue = (): Record<number, Record<number, { f: string }>> => {
        const out: Record<number, Record<number, { f: string }>> = {};
        at.forEach(([sheet, r, c], i) => {
            const name = names.get(sheet);
            if (name === undefined) return;
            const ref = `${quoted(name)}!${column(c)}${r + 1}`;
            READERS.forEach((reader, j) => {
                (out[i] ??= {})[j] = { f: `=${reader.replace(/#/g, ref)}` };
            });
        });
        return out;
    };
    // one Univer at a time, each at rest before the next computes (round 12, R12A-B4): the engines of one runtime share
    // the cache of parsed references, which `SUMIF`, `AVERAGEIF` and `LOOKUP` resize in place (04 ASM-AD89, LIM-AD41); a
    // reader computed while another Univer computes may read a range resized there
    if (!(await engineSettled(hs))) return 'a formula engine did not come to rest (readers)';
    for (const h of hs) {
        const wb = workbook(h);
        if (wb.getSheetBySheetId(PROBE)) continue;
        h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', {
            unitId: h.unitId,
            index: wb.getSheets().length,
            sheet: mergeWorksheetSnapshotWithDefault({ id: PROBE, name: PROBE, rowCount: at.length, columnCount: READERS.length }),
        });
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: PROBE, cellValue: cellValue() });
        if (!(await engineSettled([h]))) return 'a formula engine did not come to rest (readers)';
    }
    const read = (h: Headless) => {
        const ws = workbook(h).getSheetBySheetId(PROBE);
        return at.map((_, i) => READERS.map((__, j) => (ws ? cellToken(ws, i, j) : 'no probe sheet')));
    };
    return { at, read: hs.map(read) };
}

/** The differences of the readers between Univer `a` and Univer `b` of `readings`, as `h<b> <sheet>!r,c READER: a vs b`. */
export function readingsDiff(readings: Readings, a: number, b: number): string[] {
    const out: string[] = [];
    const x = readings.read[a]!;
    const y = readings.read[b]!;
    readings.at.forEach(([sheet, r, c], i) => {
        READERS.forEach((reader, j) => {
            if (x[i]![j] !== y[i]![j]) out.push(`h${b} ${sheet}!${r},${c} ${reader}: ${x[i]![j] || '(nothing)'} vs ${y[i]![j] || '(nothing)'}`);
        });
    });
    return out;
}

/**
 * Evaluate the readers over the cells the Univers hold, in each of them (`readersOf`), and return the differences
 * between the first and each other one (`h<i> <sheet>!r,c READER: a vs b`).
 */
export async function readersDiff(hs: readonly Headless[], bounds: ShownBounds = DEFAULT_BOUNDS, max = 160): Promise<string[]> {
    if (hs.length < 2) return [];
    const readings = await readersOf(hs, bounds, max);
    if (typeof readings === 'string') return [readings];
    const out: string[] = [];
    for (let k = 1; k < hs.length; k++) out.push(...readingsDiff(readings, 0, k));
    return out;
}
