/**
 * A scan of the bare engine against `killing` (04 REQ-AD144, R13A-B7; reviewer B's x01, made part of the tests): formulas
 * generated from the engine's own list of functions and from a palette of argument shapes, loaded in batches into a bare
 * Univer (the formula plugin only, no editor), which must come to rest; a batch that does not is cut in two down to the
 * formula, which is checked again alone with five times the turns. A formula `killing` keeps is not loaded (it would hold
 * the batch): the scan finds the formulas the engine never ends that `killing` does not keep (under-kept, REQ-AD145 the only
 * net). It does not use the list of shapes `killing` is written from: the engine is the judge. Deterministic.
 *
 * Round 14 (R14A-A2): the first shape of `killing` reads `LOOKUP`'s lookup vector and result vector; the scans of round
 * 13 never put a call there. `lookupVectorFormulas` puts every function's call there, its arguments from `PALETTE` and
 * from `REFERENCE_CALLS` (so a call that returns a reference is also nested, in each argument position, in every
 * function); `nestedReferenceCalls` nests the calls that return a reference in each other, two and three deep, in each
 * argument position they read. `letPlaceFormulas` (R14A-B4) puts what is no name in the place of a variable.
 *
 * Round 16 (R16A-A2, B2, B4, B5, B6; REQ-AD177, REQ-AD180): the palette gained the range ends the engine reads otherwise
 * than an application writes them (a row with a leading zero, a row past the last, words and columns past `XFD` as
 * columns, `@` before a call at a range's end) and a unary operator before `LAMBDA`; each workbook, once at rest, has a
 * cell edited and must come to rest again (the engine registers its dependency tree anew: B's f12 hang appears only then).
 * No watchdog here (a first version had one, a worker thread: the record of round 16 says why it was taken out): a formula
 * that holds the thread in a synchronous loop holds the scan's process, as before.
 *
 * Round 17 (R17A-A4, R17A-B2, REQ-AD190): the scan's workbook may hold more sheets, with names that read as words or
 * columns (`WORD_SHEETS`: `Sales`, `Mid`, `Tax`, `Jan`, `Mar`, `AB`), and `THREE_D_PALETTE` puts three-dimensional
 * references between them (whole rows, whole columns, cells, ranges; with and without unary operators) in every place;
 * `SHEETS_PALETTE` gained such spans between `Tab1` and `Tab2`.
 *
 * Round 18 (R18A-A2, REQ-AD194): sheets named as numbers, truth values, cell addresses, a column, a function, an error
 * (`TOKEN_SHEETS`), and the three-dimensional references from and to them (`tokenSpans`): round 17's scan had sheets
 * named as words only, and the reader's other tokens were never a span's first sheet.
 */
import type { Book } from '../../ot/src/index';
import * as engine from '@univerjs/engine-formula';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { type Extents, extents, heldSheets, killing } from '../../client/src/univer/kept';
import { engineSettled, headless } from './headless';

/** The sheets of the scan's workbook (`scanBook`). */
export const SCAN_SHEETS = heldSheets(['Tab1', 'Tab2']);

/**
 * Round 17 (REQ-AD190): sheets after Tab1 and Tab2 whose names read as words or columns, held, between which the three-
 * dimensional references of `THREE_D_PALETTE` span (`scanBook(formulas, WORD_SHEETS)`); each 12 rows and 6 columns.
 */
export const WORD_SHEETS = ['Sales', 'Mid', 'Tax', 'Jan', 'Mar', 'AB'] as const;

/** The sheets of the scan's workbook with `WORD_SHEETS`. */
export const WORD_SCAN_SHEETS = heldSheets(['Tab1', 'Tab2', ...WORD_SHEETS]);

/**
 * The extents of the scan's workbook (`scanBook`) for `n` formulas (the area rule, REQ-AD182): Tab1 of 16 rows and one more
 * a formula, 8 columns; Tab2 of 12 rows and 6 columns. The formulas stand on Tab1 (`here` 0). REQ-AD184.
 */
export function scanExtents(n = 0, more: readonly string[] = []): Extents {
    return extents([{ id: 's1', name: 'Tab1', rows: 16 + n, cols: 8 }, { id: 's2', name: 'Tab2', rows: 12, cols: 6 }, ...more.map((name, i) => ({ id: `w${i}`, name, rows: 12, cols: 6 }))]);
}

/** Functions left out: their value changes with every calculation, or they make large arrays (the scan would not rest for them). */
const SKIP = new Set(['RAND', 'RANDBETWEEN', 'RANDARRAY', 'NOW', 'TODAY', 'SEQUENCE', 'MAKEARRAY']);

/** Every function the engine lists (`FUNCTION_NAMES_*` of `@univerjs/engine-formula` 1.6.3, but cube and web functions), sorted. */
export function engineFunctionNames(): string[] {
    const out = new Set<string>();
    for (const [k, v] of Object.entries(engine)) {
        if (!k.startsWith('FUNCTION_NAMES_') || k === 'FUNCTION_NAMES_CUBE' || k === 'FUNCTION_NAMES_WEB') continue;
        for (const n of Object.values(v as Record<string, unknown>)) if (typeof n === 'string' && /^[A-Z][A-Z0-9.]*$/.test(n)) out.add(n);
    }
    return [...out].filter((n) => !SKIP.has(n)).sort();
}

/**
 * Argument shapes: references, whole columns and rows, nothing, numbers, texts, truth values, errors, an array, operations,
 * calls, names. Round 15 (R15A-A2): a unary `-`, `+` and `@` at either end of a range (`A1:-A3` never ends in 510 of 513
 * functions when another argument follows it; the palette never put an operator next to a `:`).
 */
export const PALETTE = ['A1', 'A1:A3', 'A1:C3', 'A:A', '2:3', '', '0', '-1', '2', '1.5', '""', '"x"', '"2"', 'TRUE', '#N/A', '#REF!', '{1,2;3,4}', 'A1:A3*2', 'Tab2!A1:A3', 'INDIRECT("A1:A3")', 'OFFSET(A1,0,0,3,1)', 'IF(TRUE,A1:A3,1)', '(A1:A3,B1:B3)', 'A1:A3 B1:B3', 'Nope', 'D9', 'ROW(A1:A3)', 'B3',
    '-A1:A3', 'A1:-A3', '+A1:A3', 'A1:+A3', '@A1:A3', 'A1:@A3',
    // round 16 (R16A-A2, B2, B4, B5, B6): a leading zero, rows past the last, words and columns past `XFD` as columns, `@`
    // before a call at a range's end (and the call without it, let through), a unary operator before `LAMBDA` (and an
    // invoked one, let through); `A1:A1048576` is not here: let through, it allocates about 120 MB (B's f04 control)
    'B01', 'B01:B03', '01:03', 'A1:A1048577', 'XFE:XFF', 'Sales:Tax', '@INDEX(A1:A3,1):B1', '@FOO(A1):B1', 'INDEX(A1:A3,1):B1', '-LAMBDA(x,x)', '@LAMBDA(x,x)', '-LAMBDA(x,x)(1)'];

/**
 * The area triage (REQ-AD182, REQ-AD184): references whose area is over the bound on the scan's workbook (`scanExtents`): written out,
 * one row or column past the bound, whole rows (a whole row is Tab1's 8 columns wide), three-dimensional, the parts of a
 * union and of an intersection summed, a range of three operands, `$` and lower case. Not in `PALETTE`: the scans of
 * rounds 13 to 16 pin their counts, and a form at the bound, let through, takes the engine most of a second (the record's
 * area probes); the rule holds each of these whatever the function and the argument's place (`adapters.area.test.ts`).
 */
export const AREA_PALETTE = ['A1:XFD1048576', 'Tab2!A1:XFD1048576', 'A1:BL65537', 'A1:BM65536', '$A$1:$BL$65537', '1:1048576', 'Tab2!1:1048576', '1:524289', 'Tab1:Tab2!A1:XFD1048576', 'Tab1:Tab2!A1:C1048576',
    'tab1:TAB2!a1:c1048576', '(A1:AF65536,AG1:BL65537)', 'A1:AF65536 AG1:BL65537', 'A1:B2:BL65537', 'Tab2!A1:Tab2!BL65537'];

/**
 * Round 17 (R17A-A4, R17A-B2, REQ-AD190): three-dimensional references between held sheets of `WORD_SHEETS` (a scan with
 * them): whole rows, whole columns, one cell, a range, reversed, in lower case, with `$`, and each of the first four after
 * a unary `-`, `--`, `+-` and `@`. The whole rows are held (REQ-AD190); the scan finds what the others do.
 */
export const THREE_D_PALETTE = ['Sales:Tax!2:3', 'Jan:Mar!1:2', 'Sales:Tax!A:B', 'Jan:Mar!A:A', 'Sales:Tax!A1', 'Jan:Mar!B2', 'Sales:Tax!A1:C3', 'Tax:Sales!A1:B2', 'sales:TAX!a1:b2', 'Sales:Tax!$A$1:$B$2', 'Mid:AB!A1:A3', 'AB:Jan!A:A',
    ...['Sales:Tax!2:3', 'Sales:Tax!A:B', 'Sales:Tax!A1', 'Sales:Tax!A1:C3'].flatMap((r) => [`-${r}`, `--${r}`, `+-${r}`, `@${r}`])];

/**
 * Round 18 (R18A-A2, REQ-AD194): sheets after Tab1 and Tab2 whose names the rule's reader reads as other tokens: numbers
 * (`1`, `2024`, `1E3`), a truth value (`TRUE`), cell addresses (`A1`, `R1C1`), a column (`XFD`), a function's name (`SUM`),
 * an error's text (`#REF!`); each 12 rows and 6 columns (`scanBook(formulas, TOKEN_SHEETS)`). The engine takes the text
 * of the token before a `:` for the first sheet's name whatever it reads as (ASM-AD127).
 */
export const TOKEN_SHEETS = ['1', '2024', 'TRUE', '1E3', 'A1', 'R1C1', 'XFD', 'SUM', '#REF!'] as const;

/** The sheets of the scan's workbook with `TOKEN_SHEETS`. */
export const TOKEN_SCAN_SHEETS = heldSheets(['Tab1', 'Tab2', ...TOKEN_SHEETS]);

/**
 * Round 18 (R18A-A2, REQ-AD194): three-dimensional references from (and to) a sheet of `sheet`'s name, written as it is:
 * whole rows (with `$`, with white space beside the `:`), whole columns, a cell, a range, in lower case, and after a
 * unary `-`, `--`, `+-` and `@`.
 */
export function tokenSpans(sheet: string): string[] {
    const s = sheet;
    return [`${s}:Tab2!1:2`, `${s}:Tab2!$1:$2`, `${s} : Tab2!1:2`, `${s}:Tab2!A:B`, `${s}:Tab2!A1`, `${s}:Tab2!A1:B3`, `${s.toLowerCase()}:tab2!1:2`, `Tab2:${s}!1:2`, `Tab2:${s}!A1`,
        `-${s}:Tab2!1:2`, `--${s}:Tab2!A:B`, `+-${s}:Tab2!A1`, `@${s}:Tab2!1:2`, `-${s}:Tab2!A1:B3`];
}

/**
 * References that name a sheet the workbook does not hold, or does in another spelling, with a workbook's name, three-dimensional.
 * Round 17 (REQ-AD190): spans between the held sheets too, whole rows and columns, after a unary operator or `@`.
 */
export const SHEETS_PALETTE = ['Tab1:Tab2!1:2', 'Tab1:Tab2!A:B', '-Tab1:Tab2!1:2', '-Tab1:Tab2!A:B', '--Tab1:Tab2!A1:A3', '@Tab1:Tab2!A1', 'Nope!A1', 'Nope!A1:A3', "'Nope'!A1:A3", "'No pe'!A1:A3", 'Nope!A:A', 'Nope!1:1', 'Nope!A1:Nope!A3', 'Tab1:Nope!A1:A3', 'Tab1:Tab2!A1:A3', 'Tab1:Tab2!A1', "'Tab1:Tab2'!A1", '[Book]Nope!A1', '[Other]Tab1!A1', "'[Book]Nope'!A1", '[Book]Tab1!A1:A3', 'tab2!a1:a3', "'TAB2'!A1", 'Tab1!A1:Nope', 'Nope!A1:A3 Tab1!A1', '(Nope!A1,Tab1!A1)', 'Nope!A1#', 'Tab2!A1:A3#', "'Tab2'!A1:A3", "'Tab 1'!A1", 'Nope1!A1:B2', 'Tab1!Nope', 'Tab1!A1:A3!B1', 'A1:Nope!A3', "'A!B'!A1:A3", "'Tab2!x'!A1"];

/**
 * Calls whose result is a reference in the engine of 1.6.3 (the functions of ASM-AD113 and an invocation of `LAMBDA`),
 * with arguments that make them return one, in the spellings the engine reads alike (`_xlfn.`, lower case): the inner
 * calls of the round-14 scans. The scans call every function, not only these: the list only gives the nested calls
 * arguments that are references.
 */
export const REFERENCE_CALLS = ['ANCHORARRAY(A1)', '_xlfn.ANCHORARRAY(A1:A3)', 'anchorarray(A1:A3)', 'CHOOSE(1,A1:A3)', 'CHOOSE(2,1,B1:B3)', 'IFERROR(A1:A3,1)', 'IFERROR(#N/A,A1:A3)', 'INDEX(A1:C3,0,1)', 'INDEX((A1:A3,B1:B3),0,1,2)', 'INDIRECT("A1:A3")', 'OFFSET(A1,0,0,3,1)', 'OFFSET(A1:A3,0,1)', 'LET(x,A1:A3,x)', 'LAMBDA(x,x)(A1:A3)', 'LAMBDA(x,y,y)(1,A1:A3)', 'LAMBDA(x,INDEX(x,0,1))(A1:C3)'];

/** Each of `inner` in each argument position a call that may return a reference passes on (`ANCHORARRAY(x)`, `CHOOSE(1,x)`, ...). */
export function inReferenceCalls(inner: readonly string[]): string[] {
    const wraps = [(x: string) => `ANCHORARRAY(${x})`, (x: string) => `CHOOSE(1,${x})`, (x: string) => `CHOOSE(2,1,${x})`, (x: string) => `IFERROR(${x},1)`, (x: string) => `IFERROR(#N/A,${x})`, (x: string) => `INDEX(${x},1,1)`, (x: string) => `INDEX(${x},0,1)`, (x: string) => `OFFSET(${x},0,0)`, (x: string) => `LET(x,${x},x)`, (x: string) => `LET(x,1,${x})`, (x: string) => `LAMBDA(x,x)(${x})`, (x: string) => `LAMBDA(x,${x})(1)`, (x: string) => `(${x})`];
    return inner.flatMap((x) => wraps.map((w) => w(x)));
}

/**
 * Every function's call as `LOOKUP`'s lookup vector, the result vector a number (`=LOOKUP(2,F(...),5)`), its arguments
 * the lists of `argumentLists(palette, max)`; and each of `vectors` in the lookup vector against each of them in the result
 * vector (`=LOOKUP(2,x,y)`).
 */
export function lookupVectorFormulas(palette: readonly string[], max: number, vectors: readonly string[]): string[] {
    const lists = argumentLists(palette, max);
    const out = engineFunctionNames().flatMap((fn) => lists.map((a) => `=LOOKUP(2,${fn}(${a}),5)`));
    for (const x of vectors) for (const y of vectors) out.push(`=LOOKUP(2,${x},${y})`);
    return out;
}

/** The calls that return a reference nested two and three deep (`inReferenceCalls`), alone and in either vector of `LOOKUP`. */
export function nestedReferenceCalls(): string[] {
    const two = inReferenceCalls(REFERENCE_CALLS);
    const three = inReferenceCalls(two);
    const out: string[] = [];
    for (const x of [...two, ...three]) out.push(`=${x}`, `=LOOKUP(2,${x},5)`, `=LOOKUP(2,A1:A3,${x})`, `=LOOKUP(2,${x},B1:B3)`);
    return out;
}

/**
 * Round 14 (R14A-B4): what stands in a variable's place of `LET` and `LAMBDA`, names and what is no name (references,
 * ranges, operations, calls, numbers, texts, truth values, errors, parentheses), with values and bodies whose tokens are
 * those of the places (reviewer B's q04: the engine never ends some of these when a value's text is a token of the
 * place). The scans of round 13 put names only there.
 */
export const LET_PLACES = ['x', '2', '5', 'A1', 'A1:A3', 'A1:A3*2', 'A1*2', 'MAX(2,3)', 'MAX(5,6)', 'SUM(A1:A3)', 'IF(1,2,3)', 'ROW(2)', 'ROW(5)', '-2', '2+2', '(2)', '"2"', 'TRUE', '#REF!', 'Tab2!A1', 'Tab2!A1:A3', 'x+1', 'x*2', 'N(2)', 'ABS(2)', 'INT(5)', '(x)', ' x ', 'MAX(2:3,2,2)', 'UNIQUE(tab2!a1:a3,2,2)', ''];
export const LET_VALUES = ['2', '5', 'x', 'A1', 'MAX(2,3)', 'y'];
export const LET_BODIES = ['2', '5', 'x', 'y', 'A1'];

/** Each place of `LET_PLACES` as a variable of `LET` (alone and in a call) and of `LAMBDA` invoked, bound to each value, with each body. */
export function letPlaceFormulas(): string[] {
    const out: string[] = [];
    for (const n of LET_PLACES) {
        for (const v of LET_VALUES) {
            for (const b of LET_BODIES) out.push(`=LET(${n},${v},${b})`, `=SUM(LET(${n},${v},${b}))`, `=LAMBDA(${n},${b})(${v})`);
            out.push(`=LET(x,1,${n},${v},x)`, `=LAMBDA(x,${n},x)(1,${v})`);
        }
    }
    return out;
}

/**
 * Argument lists of 0 to `max` arguments from `palette`: every shape alone; for 2 or more, every position the same, and
 * one position varying against a few base lists (as reviewer B's x01).
 */
export function argumentLists(palette: readonly string[], max: number): string[] {
    const out = new Set<string>(['']);
    for (const s of palette) out.add(s);
    for (let n = 2; n <= max; n++) {
        for (const s of palette) out.add(Array(n).fill(s).join(','));
        const bases = n === 2 ? [['A1:A3', 'B1:B3'], ['2', 'A1:A3'], ['A1:A3', '2'], ['A1', 'A2']] : [['A1:A3', 'B1:B3', '2', '2'], ['2', 'A1:A3', 'B1:B3', '2'], ['2', 'A1:A3', '2', 'A1:A3']];
        for (const base of bases) {
            for (let pos = 0; pos < n; pos++) {
                for (const s of palette) {
                    const a = base.slice(0, n);
                    a[pos] = s;
                    out.add(a.join(','));
                }
            }
        }
    }
    return [...out];
}

/**
 * Tab1 (values in A1:C10, a text in B3, a truth value in A6, C5 empty; the formulas in column F from row 13) and Tab2; then
 * each sheet of `more` (round 17: `WORD_SHEETS`), as Tab2, its values shifted by 100 more for each.
 */
export function scanBook(formulas: readonly string[], more: readonly string[] = []): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cells = (shift: number): Record<number, Record<number, unknown>> => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 10; r++) {
            for (let c = 0; c < 3; c++) {
                if (r === 4 && c === 2) continue;
                (d[r] ??= {})[c] = r === 2 && c === 1 ? { v: 'x', t: 1 } : r === 5 && c === 0 ? { v: 1, t: 3 } : { v: r * 3 + c + 1 + shift, t: 2 };
            }
        }
        return d;
    };
    const c1 = cells(0);
    formulas.forEach((f, i) => {
        (c1[12 + i] ??= {})[5] = { f };
    });
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 16 + formulas.length, columnCount: 8, cellData: c1 } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 12, columnCount: 6, cellData: cells(100) } as never));
    b.order.push('s1', 's2');
    more.forEach((name, i) => {
        b.sheets.set(`w${i}`, extractSheet({ name, rowCount: 12, columnCount: 6, cellData: cells(200 + 100 * i) } as never));
        b.order.push(`w${i}`);
    });
    return b;
}

/**
 * Whether a bare Univer holding these formulas comes to rest within `turns`, and again within `turns` after a cell they
 * read (`Tab1!A1`, 1) is edited (to 2: a small value, as the values of the scan workbook are, so that no function sized by
 * its arguments' values allocates more than with the load; round 16: the engine registers its dependency tree anew,
 * REQ-AD180).
 */
export async function scanSettles(formulas: readonly string[], turns: number, more: readonly string[] = []): Promise<boolean> {
    const h = headless(scanBook(formulas, more), { formula: true, checkRuntime: false });
    try {
        if (!(await engineSettled([h], turns))) return false;
        h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { v: 2, t: 2 } });
        return await engineSettled([h], turns);
    } finally {
        h.dispose();
    }
}

async function bisect(fs: readonly string[], turns: number, hung: string[], more: readonly string[] = []): Promise<void> {
    if (fs.length === 1) {
        if (!(await scanSettles(fs, turns * 5, more))) hung.push(fs[0]!);
        return;
    }
    const mid = fs.length >> 1;
    for (const part of [fs.slice(0, mid), fs.slice(mid)]) if (!(await scanSettles(part, turns, more))) await bisect(part, turns, hung, more);
}

/** What a scan found: the formulas the engine never ends and `killing` does not keep (`hung`), how many it kept and loaded. */
export interface ScanResult {
    hung: string[];
    kept: number;
    loaded: number;
    batches: number;
}

/**
 * The scan of `formulas` (`killing` with `SCAN_SHEETS`, and the extents of a batch's workbook, `scanExtents`: the area rule
 * judges as an editor's read does, REQ-AD182), in batches of `batch`, `turns` each.
 */
export async function scanKilling(formulas: readonly string[], batch = 500, turns = 300, more: readonly string[] = []): Promise<ScanResult> {
    const free: string[] = [];
    let kept = 0;
    const book = scanExtents(batch, more);
    const sheets = more.length ? heldSheets(['Tab1', 'Tab2', ...more]) : SCAN_SHEETS;
    for (const f of formulas) {
        if (killing(f, sheets, book)) kept++;
        else free.push(f);
    }
    const hung: string[] = [];
    let batches = 0;
    for (let i = 0; i < free.length; i += batch) {
        const part = free.slice(i, i + batch);
        batches++;
        if (!(await scanSettles(part, turns, more))) await bisect(part, turns, hung, more);
    }
    return { hung, kept, loaded: free.length, batches };
}
