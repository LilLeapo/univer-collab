/**
 * What the formulas of a workbook read, as written (round 20, R20A-B2, REQ-AD211): whether an edit writes only cells that
 * no formula of the workbook reads, none of them a formula or in an array's range, so that the stable result at rest
 * (04 §2.9) cannot change with it and the run of REQ-AD122 item 2 is not due for it.
 *
 * The reading errs on the side of "reads": a formula reads everything (`all`) when it calls a function whose reference is
 * computed (`INDIRECT`, `OFFSET`) or that reads beyond what it names in a way not bounded here (`GETPIVOTDATA`, `CELL`),
 * names a defined name, a table, a spill (`A1#`), another workbook, a three-dimensional span, a sheet the workbook does
 * not have, or puts a range operator anywhere but between two addresses; or calls a function of `UNFOLLOWED_READS` (their
 * resize leaks to other formulas, LIM-AD41) or one whose value is new at every calculation or day (`RAND`, `NOW`, `TODAY`).
 * Round 21 (REQ-AD213 to REQ-AD216): the formulas are taken as the engine builds them (`buildSheetFormulaData`, ASM-AD153):
 * every cell with a formula reads what its own text names, a member of a shared formula what the last cell of its group
 * with a formula reads, moved by every offset of the members; a token that is not an address, a number, an operator, `TRUE`,
 * `FALSE` or a function's name reads everything, in any script (R21A-A2), and so does every formula of a workbook that
 * holds a defined name (ASM-AD155); the reading is linear in the text (R21A-B2) and the check of a write linear in the
 * write and the areas, with a budget past which the write counts as read (R21A-B1).
 * Round 22 (REQ-AD217 to REQ-AD220): a whole row or column range is anchored as the engine unites its two ends (R22A-A1);
 * texts and quoted sheet names are read in one pass, each whole (R22A-A2, R22A-B1); a sheet is found by its exact name,
 * then by the runtime's lower case, the first in the workbook's order (R22A-A4).
 * Round 23 (REQ-AD221): a quoted sheet name that holds `!` names a sheet the workbook does not have (R23A-A3).
 */
import type { IRange } from '@univerjs/core';
import type { ArrayState } from './engine';
import type { UniverHandle } from './handle';
import { holdsNames } from './engine';
import { worksheetOf } from './handle';
import { refRange, sheetsOf, UNFOLLOWED_READS } from './stable';

interface Area {
    sheet: string;
    r0: number;
    c0: number;
    r1: number;
    c1: number;
}
interface Written extends Area {
    /** whether each end is anchored by `$`: the row and column of the first end, then of the second */
    fixed: [boolean, boolean, boolean, boolean];
}

/** Errors as a formula writes them: no reference among them. */
const ERRORS = /#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|SPILL!|CALC!|CYCLE!|GETTING_DATA)/gi;
/**
 * The functions that read what this reading does not bound: computed references (`INDIRECT`, `OFFSET`) and every function
 * of `UNFOLLOWED_READS` (ASM-AD84): `GETPIVOTDATA`'s window, `CELL`'s properties, and `SUMIF`, `AVERAGEIF`, `LOOKUP`, whose
 * resize of a reference is shared by every formula of the process that writes the same reference (LIM-AD41, ASM-AD89), so
 * that another formula reads beyond what it names.
 */
const UNBOUNDED = new Set(['INDIRECT', 'OFFSET', ...Object.keys(UNFOLLOWED_READS)]);
/**
 * The functions whose value is new at every calculation (the volatile ones, ASM-AD75, ASM-AD88) or at every day (`TODAY`):
 * a workbook's own edit brings their new value to the stable result (R10A-A3, R11A-A2), whatever cell it writes, so a
 * formula with one reads everything.
 */
const NEW_EVERY_TIME = new Set(['RAND', 'RANDBETWEEN', 'RANDARRAY', 'NOW', 'TODAY']);
/** At most this many cells in one write are looked at; a larger write counts as read (the check stays small). */
const MAX_CELLS = 100_000;
/**
 * A longer formula reads everything (REQ-AD215): the reading is linear in the text, this bounds it per formula. Excel's
 * own bound on a formula's length.
 */
const MAX_TEXT = 8192;
/**
 * The cells of a write times the areas that meet its box, past which the write counts as read (REQ-AD216): a write's
 * check costs at most this many comparisons beside what is linear in the write and the areas.
 */
const MAX_WORK = 1_000_000;

function column(letters: string): number {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

/**
 * The functions a formula calls, upper-cased, one engine prefix stripped (REQ-AD142, ASM-AD95). A name starts where no
 * letter, digit, `_` or `.` is before it: linear in the text (R21A-B2; without it every start inside a long name scanned
 * the rest of the name).
 */
function called(text: string): string[] {
    const out: string[] = [];
    for (const m of text.toUpperCase().matchAll(/(?<![A-Z0-9_.])[A-Z0-9_.]+(?=\s*\()/g)) out.push(m[0].replace(/^_XL(?:FN|WS|ETA)\./, ''));
    return out;
}

const CELL = String.raw`(\$?)([A-Za-z]{1,3})(\$?)(\d+)`;
/**
 * An address, a range or a whole column or row, with a sheet before it or not. None starts after a `'` (R21A-B2: a run of
 * quotes made every one of them start a quoted sheet's name to the end of the run); a reference that would is left in
 * the text, where its `'` reads everything.
 */
const REF = new RegExp(String.raw`(?<![A-Za-z0-9_.$'])(?:(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!)?(?:${CELL}(?::${CELL})?|(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})|(\$?)(\d+):(\$?)(\d+))(?![A-Za-z0-9_(!])`, 'g');
/**
 * What may be left of a formula once its texts, errors and references are taken out, one token at a time: spaces (the
 * engine's intersection, which reads less), a number, an operator or separator, an empty text, a word (REQ-AD214).
 */
const TOKEN = /( +)|((?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?)|([-+*/^&=<>%,;(){}]|"")|([A-Za-z_][A-Za-z0-9_.]*)/y;
/** A word called: spaces, then `(`. */
const CALL = / *\(/y;
/**
 * The engine's functions whose name is shaped like a cell's address (engine-formula 1.6.3 `FUNCTION_NAMES_MATH`, 1891):
 * the engine takes a called word for a function when it has one of that name, and a word shaped like an address for a
 * reference otherwise (its function node factory before its reference node factory, 11625-11660, 13102-13140, 13588-13600;
 * ASM-AD156).
 */
const ADDRESS_LIKE_FUNCTIONS = new Set(['LOG10']);

/**
 * Whether what is left of a formula holds a token this reading does not know (REQ-AD214): anything but `TOKEN`'s, a word
 * that is neither `TRUE`, `FALSE` nor called, or a called word shaped like a cell's address that is no function of the
 * engine (`A1(2)` reads A1). Any other word is a defined name, a table, a `LET` or `LAMBDA` variable, and any other
 * character (a letter of another script, `!`, `:`, `'`, `$`, a lone `"`, a tab) may begin one: such a token may name any
 * range. Linear in the text.
 */
function unknownToken(rest: string): boolean {
    for (let i = 0; i < rest.length; ) {
        TOKEN.lastIndex = i;
        const m = TOKEN.exec(rest);
        if (!m) return true;
        i = TOKEN.lastIndex;
        const word = m[4];
        if (word === undefined || /^(?:TRUE|FALSE)$/i.test(word)) continue;
        CALL.lastIndex = i;
        if (!CALL.test(rest)) return true;
        if (/^[A-Za-z]{1,3}\d+$/.test(word) && !ADDRESS_LIKE_FUNCTIONS.has(word.toUpperCase())) return true;
    }
    return false;
}

/**
 * A formula with every text emptied (`""`) and every error outside quotes made `0`, each quoted sheet name kept whole
 * (R22A-A2, R22A-B1, REQ-AD218): one pass from the left, the quotes taken as the engine's lexer takes them (ASM-AD158): a
 * `"` opens a text only outside a quoted name, a `'` opens a quoted name only outside a text, each closed by the next of
 * its kind that is not doubled; a `"` or an error inside a quoted name is part of the name. A quote that is not closed
 * keeps the rest as it is (the quote then reads everything). Linear in the text.
 */
function emptied(f: string): string {
    let out = '';
    let from = 0;
    let i = 0;
    while (i < f.length) {
        const q = f[i];
        if (q !== '"' && q !== "'") {
            i++;
            continue;
        }
        let j = i + 1;
        while (j < f.length && (f[j] !== q || f[j + 1] === q)) j += f[j] === q ? 2 : 1;
        if (j >= f.length) return out + f.slice(from, i).replace(ERRORS, '0') + f.slice(i);
        out += f.slice(from, i).replace(ERRORS, '0') + (q === '"' ? '""' : f.slice(i, j + 1));
        i = from = j + 1;
    }
    return out + f.slice(from).replace(ERRORS, '0');
}

/** A lower-cased copy of each map of sheet names (`sheetNamed`), made once. */
const LOWER = new WeakMap<ReadonlyMap<string, string>, Map<string, string>>();
/**
 * The sheet a reference names, as the engine finds it (engine-formula 1.6.3 `setForcedSheetId`, ASM-AD160, R22A-A4,
 * REQ-AD220): the sheet of that exact name, else the first in the workbook's order whose name is the same in the
 * runtime's lower case (`toLocaleLowerCase()` without a language: one case mapping on every client, REQ-AD197).
 */
function sheetNamed(names: ReadonlyMap<string, string>, name: string): string | undefined {
    const exact = names.get(name);
    if (exact !== undefined) return exact;
    let lower = LOWER.get(names);
    if (!lower) {
        lower = new Map();
        for (const [k, id] of names) {
            const key = k.toLocaleLowerCase();
            if (!lower.has(key)) lower.set(key, id);
        }
        LOWER.set(names, lower);
    }
    return lower.get(name.toLocaleLowerCase());
}

/**
 * What a formula on `sheet` reads as written, or `all` (see the head). `names`: the workbook's sheet names, as they are,
 * in the workbook's order, to their ids (`sheetNamed`).
 */
export function formulaReads(f: string, sheet: string, names: ReadonlyMap<string, string>): Written[] | 'all' {
    if (f.length > MAX_TEXT) return 'all';
    const text = emptied(f);
    if (/[[#@\\]/.test(text)) return 'all';
    const fns = called(text);
    if (fns.some((n) => UNBOUNDED.has(n))) return 'all';
    if (fns.some((n) => NEW_EVERY_TIME.has(n))) return 'all';
    const out: Written[] = [];
    let unknownSheet = false;
    const rest = text.replace(REF, (...m: unknown[]) => {
        const g = m as Array<string | undefined>;
        const name = g[1] !== undefined ? g[1].replace(/''/g, "'") : g[2];
        // a quoted name that holds `!`: the engine splits a reference at its first `!` (ASM-AD162), so `'a!b'!A1` reads the
        // sheet `'a`, cell BA1; read as a sheet the workbook does not have, which reads everything (R23A-A3, REQ-AD221)
        const target = name === undefined ? sheet : name.includes('!') ? undefined : sheetNamed(names, name);
        if (target === undefined) {
            unknownSheet = true;
            return ' ';
        }
        if (g[4] !== undefined) {
            const ra = Number(g[6]) - 1;
            const ca = column(g[4]);
            const rb = g[10] !== undefined ? Number(g[10]) - 1 : ra;
            const cb = g[8] !== undefined ? column(g[8]) : ca;
            const fa: [boolean, boolean] = [!!g[5], !!g[3]];
            const fb: [boolean, boolean] = g[10] !== undefined ? [!!g[9], !!g[7]] : fa;
            out.push({ sheet: target, r0: Math.min(ra, rb), r1: Math.max(ra, rb), c0: Math.min(ca, cb), c1: Math.max(ca, cb), fixed: [ra <= rb ? fa[0] : fb[0], ca <= cb ? fa[1] : fb[1], ra <= rb ? fb[0] : fa[0], ca <= cb ? fb[1] : fa[1]] });
        } else if (g[12] !== undefined) {
            // whole columns and rows are one range in the engine (`unionBy`, ASM-AD157, R22A-A1): its ends sorted, the start
            // anchored by the `$` of the end written first, the end by the second's, or the first's when the second has
            // none or names the same column
            const ca = column(g[12]);
            const cb = column(g[14]!);
            out.push({ sheet: target, r0: 0, r1: Number.POSITIVE_INFINITY, c0: Math.min(ca, cb), c1: Math.max(ca, cb), fixed: [true, !!g[11], true, ca !== cb && !!g[13] ? true : !!g[11]] });
        } else if (g[16] !== undefined) {
            const ra = Number(g[16]) - 1;
            const rb = Number(g[18]) - 1;
            out.push({ sheet: target, r0: Math.min(ra, rb), r1: Math.max(ra, rb), c0: 0, c1: Number.POSITIVE_INFINITY, fixed: [!!g[15], true, ra !== rb && !!g[17] ? true : !!g[15], true] });
        }
        return ' ';
    });
    if (unknownSheet || unknownToken(rest)) return 'all';
    return out;
}

/**
 * The areas a formula's reads cover for every offset of `[dr0, dr1] x [dc0, dc1]` (a shared formula's members): each end
 * that is not anchored moves by the offset and the other stays (core's `moveRangeByOffset`, ASM-AD154), so an end may pass
 * the other; the box of both ends over every offset holds every range they make (R21A-A1). Below row or column 0 the
 * engine reads nothing (`isExceedRange`).
 */
function shifted(reads: readonly Written[], dr0: number, dr1: number, dc0: number, dc1: number): Area[] {
    return reads.map((g) => {
        const [fr0, fc0, fr1, fc1] = g.fixed;
        return {
            sheet: g.sheet,
            r0: Math.max(0, Math.min(fr0 ? g.r0 : g.r0 + dr0, fr1 ? g.r1 : g.r1 + dr0)),
            c0: Math.max(0, Math.min(fc0 ? g.c0 : g.c0 + dc0, fc1 ? g.c1 : g.c1 + dc0)),
            r1: Math.max(fr0 ? g.r0 : g.r0 + dr1, fr1 ? g.r1 : g.r1 + dr1),
            c1: Math.max(fc0 ? g.c0 : g.c0 + dc1, fc1 ? g.c1 : g.c1 + dc1),
        };
    });
}

interface Index {
    /** some formula reads everything */
    all: boolean;
    /** by sheet: what the formulas read, and the `ref` ranges of formula cells (ASM-AD83) */
    read: Map<string, Area[]>;
}

const has = (list: readonly Area[] | undefined, r: number, c: number) => !!list && list.some((g) => r >= g.r0 && r <= g.r1 && c >= g.c0 && c <= g.c1);

/** A formula as the engine takes one (core 1.6.3 `isFormulaString`, ASM-AD153): a text that starts with `=` and has more. */
const formulaString = (f: unknown): f is string => typeof f === 'string' && f.length > 1 && f.startsWith('=');
/** A shared formula's id as the engine takes one (core `isFormulaId`): a text that is not empty. */
const formulaId = (si: unknown): si is string => typeof si === 'string' && si !== '';

/**
 * The reads of every formula of the workbook (`Index`), as the engine builds its formulas at every calculation
 * (`buildSheetFormulaData`, ASM-AD153, REQ-AD213): sheet by sheet, a cell whose `f` is a formula computes its own, with an
 * `si` or not; a cell with an `si` and no formula (a member) computes the formula of the last cell of this sheet with that
 * `si` and a formula (in `forValue`'s order, rows then columns ascending), moved by its offset, and nothing when there is
 * none. That cell's reads are moved over the box of the members. Linear in the cells of the workbook.
 */
function indexOf(h: UniverHandle): Index {
    const sheets = sheetsOf(h);
    const names = new Map<string, string>();
    for (const ws of sheets) names.set(ws.getName(), ws.getSheetId());
    const read = new Map<string, Area[]>();
    const add = (g: Area) => {
        let list = read.get(g.sheet);
        if (!list) read.set(g.sheet, (list = []));
        list.push(g);
    };
    for (const ws of sheets) {
        const sheet = ws.getSheetId();
        const own: Array<{ r: number; c: number; f: string; si: string | undefined }> = [];
        const members = new Map<string, { r0: number; r1: number; c0: number; c1: number }>();
        let all = false;
        ws.getCellMatrix().forValue((r, c, cell) => {
            const x = cell as { f?: unknown; si?: unknown; ref?: unknown } | null | undefined;
            if (!x) return;
            const f = formulaString(x.f) ? x.f : undefined;
            const si = formulaId(x.si) ? x.si : undefined;
            if (f === undefined && si === undefined) return;
            if (typeof x.ref === 'string' && x.ref !== '') {
                const g = refRange(x.ref);
                if (g) add({ sheet, ...g });
                else all = true;
            }
            if (f !== undefined) own.push({ r, c, f, si });
            else {
                const b = members.get(si!);
                if (!b) members.set(si!, { r0: r, r1: r, c0: c, c1: c });
                else {
                    b.r0 = Math.min(b.r0, r);
                    b.r1 = Math.max(b.r1, r);
                    b.c0 = Math.min(b.c0, c);
                    b.c1 = Math.max(b.c1, c);
                }
            }
        });
        if (all) return { all: true, read };
        const primaries = new Map<string, { r: number; c: number; reads: Written[] }>();
        for (const { r, c, f, si } of own) {
            const reads = formulaReads(f, sheet, names);
            if (reads === 'all') return { all: true, read };
            for (const g of reads) add(g);
            // `own` is in the engine's order (`forValue`): the last cell of a group with a formula is the one its members take
            if (si !== undefined) primaries.set(si, { r, c, reads });
        }
        for (const [si, b] of members) {
            const p = primaries.get(si);
            if (p) for (const g of shifted(p.reads, b.r0 - p.r, b.r1 - p.r, b.c0 - p.c, b.c1 - p.c)) add(g);
        }
    }
    return { all: false, read };
}

/** Every array range of this workbook in `state`, by sheet (ASM-AD46: an array blocked keeps its range). */
function arrayRanges(h: UniverHandle, state: unknown): Map<string, Area[]> {
    const out = new Map<string, Area[]>();
    const ranges = (state as ArrayState | undefined)?.arrayFormulaRange?.[h.unitId] as Record<string, Record<string, Record<string, IRange | undefined> | undefined> | undefined> | undefined;
    for (const [sheet, rows] of Object.entries(ranges ?? {})) {
        for (const row of Object.values(rows ?? {})) {
            for (const g of Object.values(row ?? {})) {
                if (!g) continue;
                let list = out.get(sheet);
                if (!list) out.set(sheet, (list = []));
                list.push({ sheet, r0: g.startRow, r1: g.endRow, c0: g.startColumn, c1: g.endColumn });
            }
        }
    }
    return out;
}

/**
 * Whether a write of `cellValue` on `sheet` is one no formula of the workbook reads (REQ-AD211): every cell it names is no
 * formula before it (`f`, `si`) and gets none (`f`, `si`, `ref` in the write), is in no array range of the engine's state
 * (`arrays`, the one capture keeps, and the engine's own model, `UniverHandle.engine.formulas`, ASM-AD152), in no `ref`
 * range of a formula cell, and no formula reads it as written (`formulaReads`); the workbook holds no defined name
 * (REQ-AD214). The reads are kept between calls until `dirty` (a mutation that may change a formula, a sheet's name or the
 * list of sheets).
 */
export class Unread {
    private index: Index | undefined;

    /** A mutation that may change what the formulas read: the reads are taken again at the next question. */
    dirty(): void {
        this.index = undefined;
    }

    /** Whether the write changes or brings a formula (and so what the formulas read). */
    static writesFormula(h: UniverHandle, sheet: string | undefined, cellValue: unknown): boolean {
        if (sheet === undefined || cellValue === null || typeof cellValue !== 'object') return true;
        const cells = worksheetOf(h, sheet)?.getCellMatrix();
        for (const [r, row] of Object.entries(cellValue as Record<string, unknown>)) {
            if (row === null || typeof row !== 'object') continue;
            for (const [c, write] of Object.entries(row as Record<string, unknown>)) {
                const w = write as { f?: unknown; si?: unknown; ref?: unknown } | null | undefined;
                if (w && (w.f != null || w.si != null || w.ref != null)) return true;
                const live = cells?.getValue(Number(r), Number(c)) as { f?: unknown; si?: unknown } | null | undefined;
                if (live && ((typeof live.f === 'string' && live.f !== '') || (typeof live.si === 'string' && live.si !== ''))) return true;
            }
        }
        return false;
    }

    /**
     * Linear in the cells of the write and the areas of its sheet (REQ-AD216, R21A-B1): only the areas that meet the box of
     * the written cells can hold one; each cell is looked up in those, unless that is more than `MAX_WORK` comparisons,
     * where the write counts as read. A write that fills its box is read as soon as one area meets it.
     */
    unread(h: UniverHandle, sheet: string | undefined, cellValue: unknown, arrays: ArrayState | undefined): boolean {
        if (sheet === undefined || !worksheetOf(h, sheet) || Unread.writesFormula(h, sheet, cellValue)) return false;
        const box = { r0: Number.POSITIVE_INFINITY, r1: Number.NEGATIVE_INFINITY, c0: Number.POSITIVE_INFINITY, c1: Number.NEGATIVE_INFINITY };
        let n = 0;
        for (const [rk, row] of Object.entries(cellValue as Record<string, unknown>)) {
            if (row === null || typeof row !== 'object') continue;
            const r = Number(rk);
            for (const ck of Object.keys(row)) {
                const c = Number(ck);
                if (!Number.isInteger(r) || !Number.isInteger(c)) return false;
                if (++n > MAX_CELLS) return false;
                box.r0 = Math.min(box.r0, r);
                box.r1 = Math.max(box.r1, r);
                box.c0 = Math.min(box.c0, c);
                box.c1 = Math.max(box.c1, c);
            }
        }
        // a defined name may stand for any range, whatever token names it (ASM-AD155)
        if (holdsNames(h)) return false;
        this.index ??= indexOf(h);
        if (this.index.all) return false;
        const engine = (h.engine?.formulas as { getArrayFormulaRange?: () => unknown } | undefined)?.getArrayFormulaRange?.();
        const near: Area[] = [];
        for (const list of [this.index.read.get(sheet), arrayRanges(h, arrays).get(sheet), arrayRanges(h, { arrayFormulaRange: engine }).get(sheet)]) {
            for (const g of list ?? []) if (g.r0 <= box.r1 && g.r1 >= box.r0 && g.c0 <= box.c1 && g.c1 >= box.c0) near.push(g);
        }
        if (near.length === 0) return true;
        if (n * near.length > MAX_WORK) return false;
        for (const [rk, row] of Object.entries(cellValue as Record<string, unknown>)) {
            if (row === null || typeof row !== 'object') continue;
            const r = Number(rk);
            for (const ck of Object.keys(row)) if (has(near, r, Number(ck))) return false;
        }
        return true;
    }
}

