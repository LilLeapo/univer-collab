/**
 * Formulas the formula engine of Univer 1.6.3 throws on, and never ends the calculation of (ASM-AD97, R12A-B5): kept
 * from the engine (REQ-AD144). Univer's engine reads the formulas of a calculation from the workbook itself, once, as the
 * calculation starts: its `CalculateController._calculate` collects them with `FormulaDataModel.getFormulaData`, in one
 * synchronous scan of every workbook's cells, before anything else happens (ASM-AD96, ASM-AD102). So, inside that scan
 * and only there (`watchReads`), each cell of such a formula has its formula keys taken off, and its result with them,
 * and the keys are put back as the scan returns. No command, listener or host code runs inside the scan: whoever reads
 * the workbook, at any other moment, reads the formula (R13A-A4). The model, the operations and what Univer holds keep
 * the formula; the engine never computes it: the cell shows no value, and reads as an empty cell to every formula that
 * reads it.
 *
 * The shapes, on the formula's text (`killing`), read as the engine reads them (REQ-AD142, ASM-AD95, ASM-AD103):
 * function names upper-cased (`toUpperCase`, so `ſ` and `ı` are `S` and `I`), one prefix `_XLFN.`, `_XLWS.` or `_XLETA.`
 * stripped, white space of JavaScript's `trim` (`\s`: U+00A0, U+3000, U+2028, U+FEFF included) around names and
 * references allowed, a unary `+` dropped; sheet names as `toLocaleLowerCase` (ASM-AD97); a reference's sheet up to its
 * FIRST `!`, a workbook's `[name]` taken off before (`refParts`, ASM-AD108, R13A-B10). Where the engine's failure
 * depends on values (what a call returns), the shape is the one that may fail: some formulas the engine would compute are
 * kept too (LIM-AD43).
 *  1. `LOOKUP` with three arguments, the second of which may be a reference (`maybeReference`: a reference, a name, a
 *     call of a function whose result can be a reference, `REFERENCES`, ASM-AD113, or an invocation of `LAMBDA`) and the
 *     third of which is not surely one (`surelyReference`): a number, a text, a truth value, an error (`#REF!`, what
 *     Univer writes for a removed result vector), an array constant, an empty argument, an operation (`B1:B3*1`,
 *     `-B1:B3`, an intersection `B1:B3 B2:B3`), a union `(B1:B3,C1:C3)`, a range of three operands, a name, a structured
 *     reference, a reference beyond `XFD1048576`, to a sheet the workbook does not hold, or with a workbook's name, a
 *     call of any function (`INDEX`, `OFFSET`, `INDIRECT`, `IF`, ... included: they may return no reference), a range
 *     one end of which is a call;
 *  2. `SWITCH()`, without arguments;
 *  3. a range (`:`) one operand of which names a sheet the workbook does not hold (`Nope!A1:A3`, `Nope!A:A`), anywhere
 *     in the formula; and `INDIRECT` of a text that names such a sheet;
 *  4. `DROP` whose first argument is not surely a reference or an array constant (it may be one value) and whose other
 *     arguments may all be 0 (empty, a literal that truncates to 0, or anything not a literal);
 *  5. (round 13, R13A-B6) `LET` with an odd count of three or more arguments, or an invocation `LAMBDA(...)(...)`,
 *     whose variables alias each other in a cycle (`aliasCycle`, ASM-AD107): `LET(x,x,1)`, `LET(x,y,y,x,1)`,
 *     `LAMBDA(x,x)(x)`, used or not; and (round 14, R14A-B4, ASM-AD115) `LET` or `LAMBDA` with a variable that is not
 *     one name (`oneName`: a reference, a range, an operation, a call, a literal, nothing): `LET(A1:A3*2,2,2)`,
 *     `LET(MAX(2,3),2,2)`, `LAMBDA(x,1,x)`, whatever the count, invoked or not;
 *  6. (round 13, R13A-B6) `CELL` or `FORMULATEXT` with a three-dimensional reference anywhere in its arguments
 *     (`threeD`: `Tab1:Tab2!A1`, `'Tab1:Tab2'!A1`); since round 16 (R16A-A5) a call of either with such a reference
 *     anywhere in the formula (it reaches the call through `LET` and `LAMBDA`: `LET(x,Tab1:Tab2!A1,CELL("address",x))`).
 *     A `:` whose right operand has a sheet and whose left one is a number or a literal (`1:Tab2!A1`: the engine takes
 *     the left token's text for the first sheet, ASM-AD127) is no range of one kind, kept by shape 9 in any formula.
 *  7. (round 15, R15A-A2, R15A-A3, R15A-B7) any formula the rule does not read as a well-formed expression (`odd`,
 *     REQ-AD169): a range end with an operator next to its `:` (`A1:-A3`, `A1:+A3`, `A1:@A3`, `A1-:A3`), an operand
 *     after an operand with no operator between (`{}y`, `{1}y`, `#REF!LOOKUP(...)`; white space between two references
 *     is the intersection, `A1:A3 B1:B3`), a
 *     binary operator where an operand is due (`*y`, `&y`, `%y`), parentheses holding nothing that are no call's
 *     (`SWITCH:()`), a call of no argument next to a `:` (`Tab1():Tab2!A1`), an error that is none of the engine's
 *     (`#REF!y`), an expression or a range that ends in an operator; and a call of `LAMBDA` written with a prefix
 *     (`_xlfn.LAMBDA(...)`, which the engine types as no `LAMBDA` and then calls as one, ASM-AD119). The engine's
 *     lexer reads some of these otherwise than the rule would (it drops characters, or reads a call where the rule
 *     reads a range, ASM-AD118), and five rounds found a shape there; the rule does not follow the lexer's corners:
 *     what it cannot read as an expression is kept (LIM-AD43 (2), LIM-AD53); since round 16 (R16A-B5, ASM-AD128) a
 *     unary `-` or `@` before a `LAMBDA(…)` not invoked (`-LAMBDA(x,x)`, `@LAMBDA(x,x)`);
 *  8. (round 15, R15A-B2) a formula deeper than the engine's own stack takes (`odd`, REQ-AD170, LIM-AD54): along
 *     some path of nested calls, three units a call and two an operator of each expression on the path, more than
 *     `DEEP_COST` (the engine recurses for calls and for operators, not for parentheses, ASM-AD120); since round 16
 *     (R16A-A6, ASM-AD129) two units a `:` and an intersection too;
 *  9. (round 16, R16A-A2, B2, B4, B6, REQ-AD177) a `:` anywhere whose operands are not two in-bounds references of one
 *     kind (cells, columns or rows, a row written without a leading zero) or a call that may return a reference
 *     (`badColon`, `rangeEnd`): `B01:B03`, `A1:A1048577`, `XFE:XFF`, `LOOKA:AUP`, `Sales:Tax`, `@NAME(A1):B1`. The engine
 *     reads such a `:` as a reference of millions of rows or as a union spanning columns by the billions, and its
 *     calculation allocates or loops synchronously, without end (ASM-AD125 to ASM-AD127).
 * A variable of `LET` and `LAMBDA` is matched with a trailing `#` dropped, as the engine's lexer drops it (`x#` is `x`,
 * ASM-AD118). A reference's sheet whose name the engine's reference pattern cannot read (`[ ] / ? * \`, a line break,
 * a leading `@`, ASM-AD121) counts as a sheet the workbook does not hold (R15A-B4).
 * A member of a shared formula whose primary is of these shapes has no formula for the engine while the primary is taken
 * off: it is computed by nobody, and shows no result, as the primary.
 *
 * The scan (round 14, R14A-B1 to B3, REQ-AD164) reads the formula once, keeps what is open on a stack of its own (no
 * recursion of JavaScript, whatever the nesting), walks every expression once, and takes a step for each character and
 * each token: linear in the formula's length, and bounded (`MAX_SCAN_STEPS`). A formula over the bound, and one whose
 * scan throws, is taken away: `killing` never throws (an exception there failed capture at every calculation's start).
 */
import type { EngineReads, UniverHandle } from './handle';
import { formulaString } from './engine';
import { sheetsOf } from './stable';

type Tok = (
    | { k: 'str'; text: string }
    | { k: 'arr' }
    | { k: 'err' }
    | { k: 'bool'; value: boolean }
    | { k: 'num'; text: string }
    | { k: 'name'; text: string }
    | { k: 'call'; name: string; args: Tok[][] }
    | { k: 'paren'; items: Tok[][] }
    | { k: 'colon' }
    | { k: 'ws' }
    | { k: 'op'; ch: string }
) & {
    /** the token's text as written (a variable of `LET` and `LAMBDA` is matched on it, ASM-AD107) */
    raw?: string;
};

/**
 * The functions whose result can be a reference in the engine of Univer 1.6.3 (`maybeReference`), derived from its source
 * (ASM-AD113, R14A-A2), not from examples: a function gets its arguments as values (references made arrays) unless it
 * asks for references (`needsReferenceObject`), and of the functions that ask, only these return one: `ANCHORARRAY`
 * (its argument), `CHOOSE` (the argument chosen), `IFERROR` (either argument), `INDEX` (a part of its reference),
 * `INDIRECT` and `OFFSET` (a reference they make); `LET` and `LAMBDA` give their body's value as it is. Not `IF`, `IFS`,
 * `IFNA`, `SWITCH`, `XLOOKUP` (in the list until round 14): their arguments are values, and the engine's lazy `IF`
 * makes a value of the argument it selects. An invocation `LAMBDA(...)(...)` is read in `maybeReference`.
 */
const REFERENCES: ReadonlySet<string> = new Set(['ANCHORARRAY', 'CHOOSE', 'IFERROR', 'INDEX', 'INDIRECT', 'OFFSET', 'LET', 'LAMBDA']);

/**
 * Characters that end a name (a function's, a reference's, a defined name's): the engine's separators, and white space
 * as JavaScript's `trim` takes it, which is what the engine strips from every token (`\s`, ASM-AD103).
 */
const STOP = new Set([...'"\'{}(),:;+-*/^&=<>%@']);
const isStop = (ch: string): boolean => STOP.has(ch) || /\s/.test(ch);

/** One prefix the engine strips from a function's name (ASM-AD95). */
const PREFIX = /^_XL(?:FN|WS|ETA)\./;

/** The last column and row a reference may name (the engine's `EXCEL_MAX_COLUMNS`, `EXCEL_MAX_ROWS`). */
const MAX_COLUMN = 16384;
const MAX_ROW = 1048576;

/**
 * The bound of one formula's scan (REQ-AD164, R14A-B2): `killing` takes a step for each character it reads and for each
 * token of each expression it walks, linear in the formula's length; a formula whose scan would take more steps counts
 * as one the engine never ends, and is taken away (LIM-AD43 (2)): a formula of some hundreds of thousands of characters
 * or more (Excel's own limit is 8 192). The bound makes no formula's scan cost more than it, whatever the text.
 */
export const MAX_SCAN_STEPS = 1 << 21;

/**
 * The depth `odd` keeps beyond (REQ-AD170, LIM-AD54): three units a nested call, two an operator. The engine of 1.6.3
 * ran out of its stack in Node 24 at about 2 556 nested calls and 4 736 operators in a bare Univer, and at about 2 000
 * calls and 3 500 operators under the editor, the threshold moving with the JIT's state (reviewer B's p10 to p12, QB2);
 * 3 000 units is 1 000 calls or 1 500 operators, at most half of those. Excel's own 64 levels are far below it.
 */
export const DEEP_COST = 3000;

/** A formula shorter than this cannot go over `DEEP_COST` (a call takes three characters at least, an operator one). */
const DEEP_CHARS = DEEP_COST / 2;

/** The engine's errors (engine-formula 1.6.3 `ErrorType`, ASM-AD118): an error token that is none of them is irregular. */
const ERRORS: ReadonlySet<string> = new Set(['#DIV/0!', '#NAME?', '#VALUE!', '#NUM!', '#N/A', '#CYCLE!', '#REF!', '#SPILL!', '#CALC!', '#ERROR!', '#GETTING_DATA', '#NULL!']);

/** Operators that may stand before an operand (`irregularExpression`). */
const UNARY: ReadonlySet<string> = new Set(['-', '+', '@']);

/** Operators between two operands (`irregularExpression`; `<=`, `>=`, `<>` are two of them written together). */
const BINARY: ReadonlySet<string> = new Set(['+', '-', '*', '/', '^', '&', '=', '<', '>']);

/**
 * A sheet's name the engine's reference pattern cannot read (engine-formula 1.6.3 `SHEET_NAME_REGEX`
 * `((?![\[\]\/?*\\]).)*!`, whose `.` takes no line break, and a leading `@`, ASM-AD121; reviewer B's n02, n04):
 * such a reference is no reference to the engine, and counts as one to a sheet the workbook does not hold (R15A-B4).
 */
const UNREADABLE_SHEET = /[[\]/?*\\\n\r\u2028\u2029]|^@/;

/**
 * The area bound (REQ-AD182, the area triage of 2026-12-14): a formula whose references name more cells than this, summed
 * over them, is held back. The engine of 1.6.3 reads every cell of a reference's area, synchronously (ASM-AD135): a `SUM`
 * of 2^22 cells took 0.63 to 0.72 s of thread CPU in the bare engine, one of 2^23 1.3 s (the record's area probes). A
 * formula at the bound is let through.
 */
export const MAX_AREA_CELLS = 2 ** 22;

/** A sheet as the area rule reads it: its id, its name as `killing` takes names (`toLocaleLowerCase`), its row and column count now. */
export interface Extent {
    readonly id: string;
    readonly name: string;
    readonly rows: number;
    readonly cols: number;
}

/** The workbook's sheets in their order now (`extents`), and the place of each name in it. */
export interface Extents {
    readonly sheets: readonly Extent[];
    readonly at: ReadonlyMap<string, number>;
}

/** The extents of sheets given in the workbook's order (a name given twice: the later place, as the engine's map of names takes it). */
export function extents(list: Iterable<{ id: string; name: string; rows: number; cols: number }>): Extents {
    const sheets: Extent[] = [];
    const at = new Map<string, number>();
    for (const s of list) {
        const name = s.name.toLocaleLowerCase();
        at.set(name, sheets.length);
        sheets.push({ id: s.id, name, rows: s.rows, cols: s.cols });
    }
    return { sheets, at };
}

/** The extents of the editor's workbook now: its sheets in their order, with the counts Univer holds (the model's, at rest). */
export function extentsOf(h: UniverHandle): Extents {
    return extents(sheetsOf(h).map((ws) => ({ id: ws.getSheetId(), name: ws.getName(), rows: ws.getRowCount(), cols: ws.getColumnCount() })));
}

/**
 * The cells the last `killing` counted (REQ-AD182); the sheets whose counts it read (their ids: a whole column or row on
 * them), and whether it read the workbook's order (a three-dimensional range). A verdict that read either is judged again
 * when they change (REQ-AD183).
 */
let cells = 0;
const counted = new Set<string>();
let spanned = false;

/** The area of the last `killing`: the cells it counted, and whether that count reads the sheets' counts or order (`sized`). */
export function lastArea(): { cells: number; sized: boolean } {
    return { cells, sized: spanned || counted.size > 0 };
}

/** A range's rows and columns, from 0, both ends in; NaN for the rows of whole columns and the columns of whole rows. */
interface Box {
    r1: number;
    r2: number;
    c1: number;
    c2: number;
}

/** The box of an address `addressKind` reads as a cell, a column or a row. */
function boxOf(address: string): Box {
    const a = address.replace(/\$/g, '');
    const letters = /^[A-Za-z]*/.exec(a)![0];
    const c = letters ? columnNumber(letters) - 1 : Number.NaN;
    const r = a.length > letters.length ? Number(a.slice(letters.length)) - 1 : Number.NaN;
    return { r1: r, r2: r, c1: c, c2: c };
}

/** The bounding box of two boxes of one kind (the engine joins columns and rows so, ASM-AD136). */
function join(a: Box, b: Box): Box {
    return { r1: Math.min(a.r1, b.r1), r2: Math.max(a.r2, b.r2), c1: Math.min(a.c1, b.c1), c2: Math.max(a.c2, b.c2) };
}

/** The cells of a box on a sheet: a whole column has the sheet's rows now, a whole row its columns (ASM-AD135). */
function cellsOn(box: Box, s: Extent): number {
    if (Number.isNaN(box.r1) || Number.isNaN(box.c1)) counted.add(s.id);
    return (Number.isNaN(box.r1) ? s.rows : box.r2 - box.r1 + 1) * (Number.isNaN(box.c1) ? s.cols : box.c2 - box.c1 + 1);
}

/** The steps of the scan going on (`killing`), its bound (none outside a scan), and whether the last scan went over it. */
let steps = 0;
let limit = Number.POSITIVE_INFINITY;
let over = false;
const OVER = new Error('the scan of a formula went over its bound (04 REQ-AD164)');
function step(n: number): void {
    steps += n;
    if (steps > limit) throw OVER;
}

/** The last scan of `killing`: its steps, and whether it went over `MAX_SCAN_STEPS` (the tests of REQ-AD164). */
export function lastScan(): { steps: number; over: boolean } {
    return { steps, over };
}

/**
 * Whether a name's text is a number (`1`, `1.`, `.5`, `1.5E3`, `2e`; what `/^(?:\d+\.?\d*|\.\d+)(?:E\d*)?$/i` accepts),
 * reading each character once (R14A-B2: that expression, round 13's, backtracked over every split of a run of digits
 * followed by anything else, quadratic in the run).
 */
export function isNumber(text: string): boolean {
    let i = 0;
    const digits = (): number => {
        const from = i;
        while (i < text.length && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
        return i - from;
    };
    if (digits() > 0) {
        if (text[i] === '.') {
            i++;
            digits();
        }
    } else {
        if (text[i] !== '.') return false;
        i++;
        if (digits() === 0) return false;
    }
    if (text[i] === 'E' || text[i] === 'e') {
        i++;
        digits();
    }
    step(i);
    return i === text.length;
}

/** A list of expressions being read: the token of the call or parentheses it fills, and where that token began. */
interface Open {
    tok: Extract<Tok, { k: 'call' }> | Extract<Tok, { k: 'paren' }>;
    out: Tok[][];
    cur: Tok[];
    start: number;
}

class Reader {
    i = 0;
    /** the token just read opens a list: a call with arguments, or parentheses */
    private opening = false;
    constructor(private readonly s: string) {}

    /**
     * Expressions separated by `,` up to a `)` that closes nothing (taken) or the end; a call's arguments and what
     * parentheses hold are read alike, each list open until its `)` or the end. The lists open are kept on a stack of
     * their own, not on JavaScript's (R14A-B1: round 13 read each nested list by a call of its own, and a formula nested
     * a few thousand deep ran out of the stack): any nesting is read, a step for each character.
     */
    list(): Tok[][] {
        const s = this.s;
        const root = { out: [] as Tok[][], cur: [] as Tok[] };
        const open: Open[] = [];
        const top = () => open[open.length - 1] ?? root;
        // the innermost list ends: its expressions are its token's, which goes into the list around it
        const close = (): void => {
            const o = open.pop()!;
            o.out.push(o.cur);
            if (o.tok.k === 'call') o.tok.args = o.out;
            else o.tok.items = o.out;
            o.tok.raw = s.slice(o.start, this.i);
            top().cur.push(o.tok);
        };
        while (this.i < s.length) {
            const ch = s[this.i]!;
            if (ch === ')') {
                this.i++;
                step(1);
                if (open.length === 0) {
                    root.out.push(root.cur);
                    return root.out;
                }
                close();
                continue;
            }
            if (ch === ',') {
                this.i++;
                step(1);
                const t = top();
                t.out.push(t.cur);
                t.cur = [];
                continue;
            }
            const start = this.i;
            this.opening = false;
            const tok = this.token();
            step(this.i - start + 1);
            if (this.opening) {
                open.push({ tok: tok as Open['tok'], out: [], cur: [], start });
                continue;
            }
            tok.raw = s.slice(start, this.i);
            top().cur.push(tok);
        }
        while (open.length > 0) close();
        root.out.push(root.cur);
        return root.out;
    }

    /** Past a quoted run that starts at `i` (`"` or `'`, the quote doubled inside); what it holds. */
    private quoted(q: string): string {
        this.i++;
        let text = '';
        while (this.i < this.s.length) {
            const ch = this.s[this.i]!;
            if (ch === q) {
                if (this.s[this.i + 1] === q) {
                    text += q;
                    this.i += 2;
                    continue;
                }
                this.i++;
                return text;
            }
            text += ch;
            this.i++;
        }
        return text;
    }

    /** One token; a call with arguments and parentheses are opened (`opening`), their lists read by `list`. */
    private token(): Tok {
        const s = this.s;
        const ch = s[this.i]!;
        if (ch === '"') return { k: 'str', text: this.quoted('"') };
        if (ch === '{') {
            while (this.i < s.length && s[this.i] !== '}') {
                if (s[this.i] === '"') this.quoted('"');
                else this.i++;
            }
            this.i++;
            return { k: 'arr' };
        }
        if (ch === '#') {
            this.i++;
            while (this.i < s.length && /[A-Za-z0-9/!?_]/.test(s[this.i]!)) this.i++;
            return { k: 'err' };
        }
        if (/\s/.test(ch)) {
            while (this.i < s.length && /\s/.test(s[this.i]!)) this.i++;
            return { k: 'ws' };
        }
        if (ch === '(') {
            this.i++;
            this.opening = true;
            return { k: 'paren', items: [] };
        }
        if (ch === ':') {
            this.i++;
            return { k: 'colon' };
        }
        if (ch === "'" || !isStop(ch)) {
            const start = this.i;
            if (ch === "'") this.quoted("'");
            let error = false;
            while (this.i < s.length && !isStop(s[this.i]!)) {
                if (s[this.i] === '[') {
                    // a structured reference's brackets, nested ones included, or a workbook's name
                    let depth = 0;
                    do {
                        if (s[this.i] === '[') depth++;
                        else if (s[this.i] === ']') depth--;
                        this.i++;
                    } while (this.i < s.length && depth > 0);
                    // `[Book]'My tab'!A1`
                    if (s[this.i] === "'") this.quoted("'");
                    continue;
                }
                // an error after a sheet's name (`Tab2!#REF!`)
                if (s[this.i] === '#' && s[this.i - 1] === '!') error = true;
                this.i++;
            }
            const text = s.slice(start, this.i);
            let j = this.i;
            while (j < s.length && /\s/.test(s[j]!)) j++;
            if (s[j] === '(' && ch !== "'" && !text.includes('!')) {
                this.i = j + 1;
                const name = text.toUpperCase().replace(PREFIX, '');
                // `NAME()`: no argument at all; `NAME( )` is one argument, white space (x07: `SWITCH( )` is `#NAME?`)
                if (s[this.i] === ')') {
                    this.i++;
                    return { k: 'call', name, args: [] };
                }
                this.opening = true;
                return { k: 'call', name, args: [] };
            }
            if (error) return { k: 'err' };
            if (isNumber(text)) return { k: 'num', text };
            const upper = text.toUpperCase();
            if (upper === 'TRUE' || upper === 'FALSE') return { k: 'bool', value: upper === 'TRUE' };
            return { k: 'name', text };
        }
        this.i++;
        return { k: 'op', ch };
    }
}

function trimmed(e: readonly Tok[]): Tok[] {
    let a = 0;
    let b = e.length;
    while (a < b && e[a]!.k === 'ws') a++;
    while (b > a && e[b - 1]!.k === 'ws') b--;
    return e.slice(a, b);
}

/**
 * An argument as the engine reads it for a reference (ASM-AD103): white space at both ends dropped, every unary `+` before
 * the operand dropped (the engine's lexer deletes a `+` that follows nothing or an operator), and the white space either
 * side of a `:` dropped (the engine trims each operand of a range). A unary `-` stays: it makes a value of what follows.
 */
function asOperand(arg: readonly Tok[]): Tok[] {
    step(arg.length + 1);
    let t = trimmed(arg);
    let a = 0;
    while (a < t.length && (t[a]!.k === 'ws' || (t[a]!.k === 'op' && (t[a] as { ch: string }).ch === '+'))) a++;
    t = t.slice(a);
    return t.filter((x, i) => x.k !== 'ws' || (t[i - 1]?.k !== 'colon' && t[i + 1]?.k !== 'colon'));
}

/**
 * Whether an argument may evaluate to a reference: a reference or a range of them (`A1`, `A1:B3`, `A:A`, `1:3`,
 * `Tab2!A1:B3`, `A1:INDEX(...)`), a name, one of these in parentheses, a call of a function of `REFERENCES`, or an
 * invocation `LAMBDA(...)(...)` (white space between allowed; the engine gives it its body's value, which a variable bound
 * to a reference keeps: `LAMBDA(x,x)(A1:A3)`, R14A-A2). Not: an empty argument, a number, a text, `TRUE`/`FALSE`, an
 * error, an array constant, an operation (white space between two operands is one, the intersection), a union in
 * parentheses, a call of another function.
 */
export function maybeReference(arg: readonly Tok[]): boolean {
    let t = asOperand(arg);
    // parentheses round one expression peeled in a loop, at any depth (R14A-B1: not by a call for each)
    for (;;) {
        if (t.length === 0) return false;
        const solid = t.filter((x) => x.k !== 'ws');
        if (solid.length === 2 && solid[0]!.k === 'call' && solid[0]!.name === 'LAMBDA' && solid[1]!.k === 'paren') return true;
        if (t.length !== 1) break;
        const x = t[0]!;
        switch (x.k) {
            case 'name':
                return true;
            case 'call':
                return REFERENCES.has(x.name);
            case 'paren':
                if (x.items.length !== 1) return false;
                t = asOperand(x.items[0]!);
                continue;
            default:
                return false;
        }
    }
    // operands joined by `:` alone
    let operand = true;
    for (const x of t) {
        if (operand) {
            if (x.k !== 'name' && x.k !== 'num' && x.k !== 'call' && x.k !== 'paren') return false;
            operand = false;
        } else {
            if (x.k !== 'colon') return false;
            operand = true;
        }
    }
    return !operand;
}

/**
 * A reference's text split as the engine splits it (`handleRefStringInfo`, ASM-AD108): a workbook's name at the start
 * taken off first (`[Book]`, after a quote too), then the sheet up to the FIRST `!` (R13A-B10: a sheet whose name holds a
 * `!` is one the engine never finds, `'A!B'!A1` names the sheet `'A`), unquoted when quoted at both ends; the address
 * after it. The engine takes the first `[...]` anywhere off as a workbook's name (`'Tab[1]'!A1:A3` asks for a workbook
 * `1`, which it does not find: an error, no throw); read here as a sheet `Tab[1]`, such a reference is kept when that
 * sheet is missing, which the engine would end (LIM-AD43 (2)), and given to the engine when it is held, which it ends.
 * (Not tried: a `[...]` inside a sheet's name that names this workbook, the name without it no sheet, in a range.)
 */
function refParts(text: string): { sheet: string | undefined; book: boolean; address: string } {
    let rest = text;
    const book = /^('?)\[[^\]]*\]/.exec(rest);
    if (book) rest = book[1]! + rest.slice(book[0].length);
    const bang = rest.indexOf('!');
    if (bang < 0) return { sheet: undefined, book: !!book, address: rest };
    let sheet = rest.slice(0, bang);
    if (sheet.startsWith("'") && sheet.endsWith("'") && sheet.length >= 2) sheet = sheet.slice(1, -1);
    return { sheet: sheet.replace(/''/g, "'"), book: !!book, address: rest.slice(bang + 1) };
}

function columnNumber(letters: string): number {
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n;
}

/**
 * What an address names: one cell, columns, rows, or none of these (a name, a structured reference, beyond the last cell).
 * A row is written without a leading zero, as the engine's reference pattern reads rows (`[1-9][0-9]*`, ASM-AD125, R16A-A2):
 * `B01` is no reference to the engine, which reads it as a name.
 */
export function addressKind(address: string): 'cell' | 'column' | 'row' | undefined {
    let m = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(address);
    if (m) return columnNumber(m[1]!) <= MAX_COLUMN && Number(m[2]) <= MAX_ROW ? 'cell' : undefined;
    m = /^\$?([A-Za-z]{1,3})$/.exec(address);
    if (m) return columnNumber(m[1]!) <= MAX_COLUMN ? 'column' : undefined;
    m = /^\$?([1-9]\d{0,6})$/.exec(address);
    if (m) return Number(m[1]) <= MAX_ROW ? 'row' : undefined;
    return undefined;
}

/** An operand of a reference: its kind, and whether it names a sheet the workbook holds (or none). */
function operandOf(x: Tok, sheets: ReadonlySet<string>): { kind: 'cell' | 'column' | 'row' | undefined; held: boolean; book: boolean } | undefined {
    if (x.k === 'num') return { kind: addressKind(x.text), held: true, book: false };
    if (x.k !== 'name') return undefined;
    const { sheet, book, address } = refParts(x.text);
    // a sheet whose name the engine cannot read is none it holds (R15A-B4)
    return { kind: addressKind(address), held: sheet === undefined || (!UNREADABLE_SHEET.test(sheet) && sheets.has(sheet.toLocaleLowerCase())), book };
}

/**
 * Whether an argument surely evaluates to a reference (the engine's reference objects): one cell, or a range of two
 * operands of the same kind (cells, columns, rows), on the formula's sheet or one the workbook holds, with no workbook's
 * name, in parentheses or not. Not: anything `maybeReference` refuses, a name, a call, a range with a call or three
 * operands, a reference beyond the last cell.
 */
export function surelyReference(arg: readonly Tok[], sheets: ReadonlySet<string>): boolean {
    let t = asOperand(arg);
    for (let x = t[0]; t.length === 1 && x?.k === 'paren'; x = t[0]) {
        if (x.items.length !== 1) return false;
        t = asOperand(x.items[0]!);
    }
    if (t.length === 1) {
        const o = operandOf(t[0]!, sheets);
        return !!o && o.kind === 'cell' && o.held && !o.book;
    }
    if (t.length !== 3 || t[1]!.k !== 'colon') return false;
    const a = operandOf(t[0]!, sheets);
    const b = operandOf(t[2]!, sheets);
    return !!a && !!b && a.kind !== undefined && a.kind === b.kind && a.held && b.held && !a.book && !b.book;
}

/** Whether a name token next to a `:` (white space between allowed) names a sheet the workbook does not hold. */
function missingRange(es: readonly (readonly Tok[])[], sheets: ReadonlySet<string>): boolean {
    for (const e of expressions(es)) {
        const t = e.filter((x) => x.k !== 'ws');
        for (let i = 0; i < t.length; i++) {
            const x = t[i]!;
            if (x.k !== 'name' || (t[i - 1]?.k !== 'colon' && t[i + 1]?.k !== 'colon')) continue;
            const { sheet } = refParts(x.text);
            if (sheet !== undefined && !sheets.has(sheet.toLocaleLowerCase())) return true;
        }
    }
    return false;
}

/** A literal's number as the engine reads `DROP`'s rows and columns (`Math.trunc(+value)`); undefined for no literal. */
function literalNumber(arg: readonly Tok[]): number | undefined {
    const t = trimmed(arg);
    if (t.length === 0) return 0;
    let sign = 1;
    let i = 0;
    while (i < t.length - 1 && t[i]!.k === 'op' && ((t[i] as { ch: string }).ch === '-' || (t[i] as { ch: string }).ch === '+')) {
        if ((t[i] as { ch: string }).ch === '-') sign = -sign;
        i++;
    }
    if (i !== t.length - 1) return undefined;
    const x = t[i]!;
    if (x.k === 'num') return Math.trunc(sign * Number(x.text));
    if (x.k === 'bool') return sign * (x.value ? 1 : 0);
    if (x.k === 'str' && i === 0) return Math.trunc(+x.text);
    return undefined;
}

/**
 * The text the engine matches a variable of `LET` or `LAMBDA` on (ASM-AD107): the argument trimmed, every unary `+`
 * before it dropped, parentheses round one expression taken off (any depth); what is left as written, case kept.
 * Undefined for nothing left.
 */
function aliasText(arg: readonly Tok[], lengths?: ReadonlySet<number>): string | undefined {
    const t = peeled(arg);
    if (t === undefined || t.length === 0) return undefined;
    let n = 0;
    for (const x of t) n += (x.raw ?? '').length;
    // a name's trailing `#`s, which the engine's lexer drops (`x#` is `x`, ASM-AD118, R15A-A3)
    const last = t[t.length - 1]!;
    let hashes = 0;
    if (t.length === 1 && last.k === 'name') while (hashes < last.text.length - 1 && last.text[last.text.length - 1 - hashes] === '#') hashes++;
    n -= hashes;
    // a value whose text is as long as no variable's names none (the text is not made: linear, R14A-B3)
    if (lengths !== undefined && !lengths.has(n)) return undefined;
    step(n);
    const text = t.map((x) => x.raw ?? '').join('');
    return hashes ? text.slice(0, text.length - hashes) : text;
}

/**
 * An argument trimmed (`asOperand`) and its parentheses round one expression taken off, at any depth, in a loop
 * (R14A-B1); undefined for parentheses round more than one.
 */
function peeled(arg: readonly Tok[]): Tok[] | undefined {
    let t = asOperand(arg);
    for (let x = t[0]; t.length === 1 && x?.k === 'paren'; x = t[0]) {
        if (x.items.length !== 1) return undefined;
        t = asOperand(x.items[0]!);
    }
    return t;
}

/**
 * Whether an argument is one name, as an application writes a variable of `LET` or `LAMBDA` (R14A-B4, REQ-AD144 item 5):
 * a name or reference token alone, in parentheses or not. Not: a call, an operation, a range, a number, a text, a truth
 * value, an error, an array, nothing. The engine reads the tokens of such a "variable" in the values bound and may bind
 * the variable to itself, and never ends (B's q04: `LET(MAX(2,3),2,2)`, `LET(A1:A3*2,2,2)`); in Excel it is an error.
 */
function oneName(arg: readonly Tok[]): boolean {
    const t = peeled(arg);
    return t !== undefined && t.length === 1 && t[0]!.k === 'name';
}

/**
 * Whether variables and the values bound to them make a cycle of aliases, which the engine never ends (ASM-AD107,
 * R13A-B6): the engine binds the i-th value to the i-th distinct name (a name given twice is one variable, and the values
 * after the last distinct name bind none); a value whose text (`aliasText`) is a variable's name is that variable (an
 * operation, `-x`, `x+1`, `@x`, `x%`, a call, is not). `LET(x,x,1)`, `LET(x,y,y,x,1)`, `LAMBDA(x,y,x)(y,x)`: a cycle,
 * used or not. A name of no text (an empty argument) is the engine's `#VALUE!`: none. Linear in the variables.
 */
function aliasCycle(names: readonly (readonly Tok[])[], values: readonly (readonly Tok[])[]): boolean {
    const keys: string[] = [];
    const known = new Set<string>();
    for (const n of names) {
        const k = aliasText(n);
        if (k === undefined) return false;
        if (!known.has(k)) keys.push(k);
        known.add(k);
    }
    const next = new Map<string, string>();
    const lengths = new Set(keys.map((k) => k.length));
    for (let i = 0; i < values.length && i < keys.length; i++) {
        const v = aliasText(values[i]!, lengths);
        if (v !== undefined && known.has(v)) next.set(keys[i]!, v);
    }
    // 1: on the path being followed, 2: followed to its end
    const state = new Map<string, 1 | 2>();
    for (const start of keys) {
        const path: string[] = [];
        let k: string | undefined = start;
        while (k !== undefined && !state.has(k)) {
            state.set(k, 1);
            path.push(k);
            k = next.get(k);
        }
        if (k !== undefined && state.get(k) === 1) return true;
        for (const p of path) state.set(p, 2);
    }
    return false;
}

/**
 * Whether the expressions hold, anywhere, a three-dimensional reference (`Tab1:Tab2!A1`, `'My 1':'My 2'!A1:B3`,
 * `'Tab1:Tab2'!A1`): a `:` between a name without a sheet and a reference with one, or a sheet's name with a `:`
 * (R13A-B6). Ranges of one sheet (`Tab1!A1:B3`, and `Tab1!A1:Tab1!B3`) are not.
 */
function threeD(es: readonly (readonly Tok[])[]): boolean {
    for (const e of expressions(es, seen3D)) {
        seen3D.add(e);
        const t = e.filter((x) => x.k !== 'ws');
        for (let i = 0; i < t.length; i++) {
            const x = t[i]!;
            // the sheets quoted together, `'Tab1:Tab2'!A1`
            if (x.k === 'name' && refParts(x.text).sheet?.includes(':')) return true;
            if (x.k !== 'colon') continue;
            const a = t[i - 1];
            const b = t[i + 1];
            // a name before the `:` is the first sheet's name to the engine (ASM-AD127), and so is a number or a truth value
            // as written (`1:Tab2!A1` with a sheet `1`, R18A-A2, REQ-AD194; taken as one whether the workbook holds such a
            // sheet or not: without it shape 9 keeps the formula, or its union, in `CELL` as well). A call that may return a
            // reference there (`INDEX(A1:A3,1):Tab2!A1`) ends in the bare engine, in `CELL` too (the record's a5 probe)
            if (((a?.k === 'name' && !a.text.includes('!')) || a?.k === 'num' || a?.k === 'bool') && b?.k === 'name' && b.text.includes('!')) return true;
        }
    }
    return false;
}

/**
 * Every expression of the lists, the nested ones included (a call's arguments, what parentheses hold), each once: from
 * a stack of its own, not JavaScript's (R14A-B1), a step for each token (R14A-B3: round 13's nested generators passed a
 * call up through each level it was deep, quadratic in the nesting). Expressions in `skip` are left out, with what they
 * hold.
 */
function* expressions(es: readonly (readonly Tok[])[], skip?: ReadonlySet<readonly Tok[]>): Generator<readonly Tok[]> {
    const stack: Array<readonly (readonly Tok[])[]> = [es];
    while (stack.length > 0) {
        for (const e of stack.pop()!) {
            if (skip?.has(e)) continue;
            step(e.length + 1);
            yield e;
            for (const x of e) {
                if (x.k === 'call') stack.push(x.args);
                else if (x.k === 'paren') stack.push(x.items);
            }
        }
    }
}

/**
 * The functions whose call the engine may take as a range's end (`REFERENCES` without `LET` and `LAMBDA`: a range end of
 * theirs is no form an application writes, and is kept).
 */
const RANGE_CALLS: ReadonlySet<string> = new Set(['ANCHORARRAY', 'CHOOSE', 'IFERROR', 'INDEX', 'INDIRECT', 'OFFSET']);

/**
 * Of `RANGE_CALLS`, those let through with `@` before them at a range's end (`@INDEX(A1:A3,1):B1`, as Excel writes a
 * legacy formula): with `@` the engine also reads the name's letters as a column and registers a dependency range that
 * wide (ASM-AD127, B's f13: `@SUM(A1):B1` to column 13 402 and `@NOSUCH(A1):B1` to 173 542 129 end,
 * `@ROrngUNDBANK(A1):B1` to 6.8 x 10^16 never ends). These three read as at most 181 080 945 (`OFFSET`, which B's n10
 * measured ending); `IFERROR` (2.9 x 10^9), `INDIRECT` and `ANCHORARRAY` are past what was measured, and stay kept.
 */
const AT_RANGE_CALLS: ReadonlySet<string> = new Set(['CHOOSE', 'INDEX', 'OFFSET']);

/**
 * What an operand of a `:` is to the rule (shape 9, REQ-AD177): an in-bounds cell, column or row (`addressKind`: a column
 * `A` to `XFD`, a row 1 to 1 048 576 written without a leading zero, on a sheet or not), a call of `RANGE_CALLS`, of
 * `AT_RANGE_CALLS` when `@` is before it (`before`, R16A-B4: `@NAME(…):` makes the engine read the name's letters as a
 * column, B's f13), or nothing it takes (undefined). A call of no argument next to a `:` is shape 7's
 * (`irregularExpression`, `Tab1():Tab2!A1`), whatever its name.
 */
function rangeEnd(x: Tok | undefined, before: Tok | undefined): 'cell' | 'column' | 'row' | 'call' | undefined {
    if (x === undefined) return undefined;
    if (x.k === 'call') return (before?.k === 'op' && before.ch === '@' ? AT_RANGE_CALLS : RANGE_CALLS).has(x.name) ? 'call' : undefined;
    if (x.k === 'num') return addressKind(x.text);
    if (x.k === 'name') return addressKind(refParts(x.text).address);
    return undefined;
}

/**
 * What a token before a `:` is to the engine as the first sheet of a three-dimensional reference, lower-cased as the
 * engine compares sheets' names (ASM-AD127): a name's text, and a number's or a truth value's text as written
 * (`1:Tab2!1:2`, `2024:Tab3!A1`, `TRUE:Tab2!A1` on a workbook holding sheets of those names; the reader makes `num` and
 * `bool` tokens of them, which round 17 never took for a sheet: R18A-A2, REQ-AD194). Undefined for any other token: an
 * error's text (`#REF!`) is no range end, and shape 9 keeps a `:` beside it.
 */
function spanStart(x: Tok | undefined): string | undefined {
    if (x?.k === 'name') return x.text.toLocaleLowerCase();
    if (x?.k === 'num' || x?.k === 'bool') return x.raw?.toLocaleLowerCase();
    return undefined;
}

/**
 * Shape 9 (round 16, R16A-A2, B2, B4, B6, REQ-AD177): a `:` anywhere whose operands are not both in-bounds references
 * of one kind (cells, columns, rows), or a call the engine may take as a reference (`rangeEnd`). The engine's reference
 * pattern takes any run of letters for a column and any digits for a row (ASM-AD125); its lexer joins `x:y` into one
 * reference when the end column is inside the sheet, whatever the rows (ASM-AD126: `A1:A10000000` allocates about 70
 * bytes a row, past 2^32 throws), and otherwise makes the `:` a union of what the two sides evaluate to (ASM-AD127:
 * `LOOKA:AUP`, `Sales:Tax`, `@NAME(A1):B1` span columns by the billions, synchronously). White space beside the `:` is
 * the engine's to drop (it trims each operand). A range of two calls, or a call and a reference, is let through. Read on
 * each expression of `odd`'s walk (no walk of its own: the steps stay those of round 15).
 * A name the workbook holds as a sheet (`sheets`) before a `:` whose right operand names a sheet is the first sheet of a
 * three-dimensional reference to the engine, not a column (ASM-AD127: both sheets held, the union is never taken):
 * `Sheet1:Sheet3!A1`, `Jan:Mar!B2`; only the right operand's kind is read then (the round's final probes: r15b's c07).
 * Round 17 (REQ-AD190): such a reference whose right operand is whole rows (`Tab1:Tab2!1:2`) is held, whatever function
 * reads it (over-keeping `=SUM(Tab1:Tab2!1:2)`, which the engine computes: LIM-AD58).
 */
function badColon(e: readonly Tok[], sheets: ReadonlySet<string>): boolean {
    // the two tokens before, white space passed over
    let p1: Tok | undefined;
    let p2: Tok | undefined;
    for (let i = 0; i < e.length; i++) {
        const x = e[i]!;
        if (x.k === 'ws') continue;
        if (x.k === 'colon') {
            let j = i + 1;
            while (e[j]?.k === 'ws') j++;
            const y = e[j];
            const b = rangeEnd(y, x);
            const first = spanStart(p1);
            const span = first !== undefined && sheets.has(first) && y?.k === 'name' && y.text.includes('!');
            const a = span ? b : rangeEnd(p1, p2);
            if (a === undefined || b === undefined || (a !== 'call' && b !== 'call' && a !== b)) return true;
            // whole rows of a three-dimensional reference, in any place (REQ-AD190, R17A-A4, R17A-B2): the engine makes
            // no array of them, and many functions throw on it in their calculation, which never ends (ASM-AD140)
            if (span && b === 'row') return true;
        }
        p2 = p1;
        p1 = x;
    }
    return false;
}

/**
 * Whether every `:` of the formula's text joins two plain in-bounds addresses of one kind (`A1:B3`, `A:C`, `1:3`, with
 * `$`), with no quote, bracket or `!` in the text: such a formula has no range of shape 9 and is not read for it
 * (`killing`'s quick look). Linear in the text.
 * With the workbook's extents (`book`, REQ-AD182), the ranges' cells on the formula's sheet (`here`) are counted as
 * `wide` counts them (addresses joined by `:` written together are one range, of their bounding box): a formula over
 * `MAX_AREA_CELLS` is no plain one, and is read in full.
 */
function plainRanges(f: string, book?: Extents, here = 0): boolean {
    let i = f.indexOf(':');
    if (i < 0) return true;
    if (/["'[\]!#]/.test(f)) return false;
    const sheet = book?.sheets[here];
    // the range being counted, and where its last address ends
    let box: Box | undefined;
    let end = -1;
    while (i >= 0) {
        let a = i;
        while (a > 0 && !isStop(f[a - 1]!)) a--;
        let b = i + 1;
        while (b < f.length && !isStop(f[b]!)) b++;
        const left = addressKind(f.slice(a, i));
        if (left === undefined || left !== addressKind(f.slice(i + 1, b)) || f[b] === '(') return false;
        if (sheet !== undefined) {
            const right = boxOf(f.slice(i + 1, b));
            if (box !== undefined && i === end) box = join(box, right);
            else {
                if (box !== undefined) cells += cellsOn(box, sheet);
                box = join(boxOf(f.slice(a, i)), right);
            }
            end = b;
        }
        i = f.indexOf(':', i + 1);
    }
    if (box !== undefined && sheet !== undefined) cells += cellsOn(box, sheet);
    return cells <= MAX_AREA_CELLS;
}

/**
 * Whether the references of the formula name more than `MAX_AREA_CELLS` cells, summed over them (REQ-AD182): each run of
 * operands joined by `:` (white space beside a `:` passed over) is one range, of the operands' bounding box, on each
 * sheet its operands name (and the formula's own when its first operand names none), a whole column with the sheet's
 * rows now and a whole row with its columns (ASM-AD135, ASM-AD136); a three-dimensional one (`Tab1:Tab3!A1:B2`, read as
 * `badColon` reads it: a held sheet's name, then a reference on a sheet) on each sheet from the first to the last in the
 * workbook's order now, each with its own counts. A run with an operand of no kind or of another kind, or a call, counts
 * nothing (shape 9 keeps the first two, LIM-AD59 has the third); a sheet the workbook does not hold counts nothing (shape
 * 3 keeps a range on it); one cell not in a range counts nothing. Its own walk from a stack, no steps taken: linear in the
 * tokens, which the reading has bounded (REQ-AD164).
 */
function wide(all: readonly (readonly Tok[])[], book: Extents, here: number): boolean {
    const stack: Array<readonly (readonly Tok[])[]> = [all];
    while (stack.length > 0) {
        for (const e of stack.pop()!) {
            const t = e.filter((x) => x.k !== 'ws');
            for (const x of t) {
                if (x.k === 'call') {
                    stack.push(x.args);
                    // the reference `INDIRECT` makes of a literal text (REQ-AD189)
                    if (x.name === 'INDIRECT') cells += indirectCells(x.args, book, here);
                } else if (x.k === 'paren') stack.push(x.items);
            }
            if (cells > MAX_AREA_CELLS) return true;
            for (let i = 0; i < t.length; i++) {
                let j = i;
                while (t[j + 1]?.k === 'colon' && t[j + 2] !== undefined) j += 2;
                if (j === i) continue;
                cells += runCells(t, i, j, book, here);
                if (cells > MAX_AREA_CELLS) return true;
                i = j;
            }
        }
    }
    return false;
}

/** The cells of the run `t[i]`, `t[i + 2]`, ... `t[j]` (operands joined by `:`), as `wide` counts them. */
function runCells(t: readonly Tok[], i: number, j: number, book: Extents, here: number): number {
    const x = t[i]!;
    const y = t[i + 2]!;
    const start = spanStart(x);
    const span = start !== undefined && book.at.has(start) && y.k === 'name' && y.text.includes('!');
    let box: Box | undefined;
    let kind: string | undefined;
    const on = new Set<number>();
    for (let k = span ? i + 2 : i; k <= j; k += 2) {
        const o = t[k]!;
        if (o.k !== 'name' && o.k !== 'num') return 0;
        const { sheet, address } = o.k === 'name' ? refParts(o.text) : { sheet: undefined, address: o.text };
        const kk = addressKind(address);
        if (kk === undefined || (kind !== undefined && kk !== kind)) return 0;
        kind = kk;
        box = box === undefined ? boxOf(address) : join(box, boxOf(address));
        if (sheet !== undefined) {
            const s = book.at.get(sheet.toLocaleLowerCase());
            if (s !== undefined) on.add(s);
        } else if (k === i) on.add(here);
    }
    if (span) {
        // the sheets from the first to the last named, in the workbook's order now (ASM-AD135)
        spanned = true;
        const first = book.at.get(start!)!;
        const last = book.at.get(refParts((y as { text: string }).text).sheet!.toLocaleLowerCase());
        if (last !== undefined) for (let s = Math.min(first, last); s <= Math.max(first, last); s++) on.add(s);
    }
    let n = 0;
    for (const s of on) {
        const sheet = book.sheets[s];
        if (sheet !== undefined) n += cellsOn(box!, sheet);
    }
    return n;
}

/**
 * The engine's patterns of an `INDIRECT` text (e-formula 1.6.3 407-428, ASM-AD139): a workbook's and a sheet's name before
 * the reference, then one cell (a `#` after it allowed), whole rows, or whole columns. Copied as the engine writes them.
 */
const TEXT_UNIT = '\\[([^\\[\\]\\/?:"<>|*\\\\]+)\\]';
const TEXT_PREFIX = `(?:'(?:[^'\\[]|'')*[\\\\/]|'?)(${TEXT_UNIT})?(((?![\\[\\]\\/?*\\\\]).)*!)?'?`;
const TEXT_CELL = new RegExp(`^${TEXT_PREFIX}\\s*?\\$?[A-Za-z]+\\$?[1-9][0-9]*(#)?$`);
const TEXT_ROWS = new RegExp(`^${TEXT_PREFIX}\\$?[1-9][0-9]*\\s*?:\\s*?\\$?[1-9][0-9]*$`);
const TEXT_COLUMNS = new RegExp(`^${TEXT_PREFIX}\\$?[A-Za-z]+\\s*?:\\s*?\\$?[A-Za-z]+$`);
const TEXT_UNIT_FIRST = new RegExp(TEXT_UNIT);
/** The error literals whose presence in the text makes `INDIRECT` that error (e-formula 1.6.3 33738). */
const TEXT_ERRORS = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#CYCLE!', '#CALC!'];
/** The longest text read (REQ-AD189): a longer literal text of `INDIRECT` is held back (no reference is written so). */
export const MAX_INDIRECT_TEXT = 1024;

/** What a literal text of `INDIRECT` gives in one reading: no reference (an error), a reference (`sheet` '' the formula's own), or one held back. */
type TextRead = 'none' | 'held' | { sheet: string; box: Box };

/** The engine's `handleRefStringInfo` (ASM-AD139): the sheet's name (none: '') and the reference after it. */
function textParts(text: string): { sheet: string; body: string } {
    let rest = text;
    const unit = TEXT_UNIT_FIRST.exec(rest);
    if (unit) {
        const before = rest.slice(0, unit.index);
        if (before.startsWith("'") && /[\\/]$/.test(before)) rest = `'${rest.slice(unit.index)}`;
        rest = rest.replace(TEXT_UNIT_FIRST, '');
    }
    const mark = rest.indexOf('!');
    if (mark < 0) return { sheet: '', body: rest };
    let sheet = rest.substring(0, mark);
    if (sheet[0] === "'" && sheet[sheet.length - 1] === "'") sheet = sheet.substring(1, sheet.length - 1);
    return { sheet: sheet.replace(/''/g, "'"), body: rest.substring(mark + 1) };
}

/** The engine's column of letters (`Tools.ABCatNum`, core 1.6.3 784): from 0; NaN for none. */
function letterColumn(a: string): number {
    if (a.length === 0) return Number.NaN;
    const s = a.toLowerCase();
    let n = 0;
    for (let i = 0; i < s.length; i++) n += (s.charCodeAt(i) - 96) * 26 ** (s.length - i - 1);
    return n === 0 ? Number.NaN : n - 1;
}

/** Whether `a..b` is a span of indexes of a sheet (integers, `0 <= a <= b < max`). */
const within = (a: number, b: number, max: number): boolean => Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= b && b < max;

/**
 * What the engine makes of a literal text of `INDIRECT` read as A1 (`Indirect._handleSingleObject`, e-formula 1.6.3
 * 33776-33797, ASM-AD139): its range is `deserializeRangeWithSheet`'s (the digits of each end its row, the letters its
 * column, the two ends ordered); one cell, whole rows and whole columns (the three patterns) become references with no
 * check of the sheet's bounds, any other text a range that is an error when it starts nowhere or ends past the last row or
 * column. So: one cell, rows or columns past the bounds are held back, as shape 9 holds them written (REQ-AD177); a range
 * the engine checks is let through; one it makes of an end with no row or column (`A1:B`) or before the first is held.
 */
function a1Text(text: string): TextRead {
    if (text.trim() === '' || TEXT_ERRORS.some((e) => text.toUpperCase().includes(e))) return 'none';
    const { sheet, body } = textParts(text);
    const point = (s: string) => ({ r: Number.parseInt(s.replace(/[^0-9]/g, ''), 10) - 1, c: letterColumn(s.replace(/[^A-Za-z]/g, '')) });
    const colon = body.indexOf(':');
    const s = point(colon < 0 ? body : body.slice(0, colon));
    const e = colon < 0 ? s : point(body.slice(colon + 1));
    const box: Box = { r1: s.r > e.r ? e.r : s.r, r2: s.r > e.r ? s.r : e.r, c1: s.c > e.c ? e.c : s.c, c2: s.c > e.c ? s.c : e.c };
    if (TEXT_CELL.test(text)) return within(box.r1, box.r2, MAX_ROW) && within(box.c1, box.c2, MAX_COLUMN) ? { sheet, box } : 'held';
    if (TEXT_ROWS.test(text)) return within(box.r1, box.r2, MAX_ROW) ? { sheet, box: { ...box, c1: Number.NaN, c2: Number.NaN } } : 'held';
    if (TEXT_COLUMNS.test(text)) return within(box.c1, box.c2, MAX_COLUMN) ? { sheet, box: { ...box, r1: Number.NaN, r2: Number.NaN } } : 'held';
    // the engine's check: an error
    if (Number.isNaN(box.r1) || box.r2 + 1 > MAX_ROW || Number.isNaN(box.c1) || box.c2 + 1 > MAX_COLUMN) return 'none';
    return within(box.r1, box.r2, MAX_ROW) && within(box.c1, box.c2, MAX_COLUMN) ? { sheet, box } : 'held';
}

/**
 * The same, read as R1C1 (`deserializeRangeForR1C1`, e-formula 1.6.3 17040-17090, ASM-AD139): each end split at `R` and
 * `C`, `Number` of each part less one, no check of bounds, the ends not ordered. Let through: ends of in-bounds rows and
 * columns, in order. Held: anything else, a relative part (`R[1]C`) included (the engine reads it against row and column
 * 0, by a regular expression whose state carries over from one call to the next).
 */
function r1c1Text(text: string): TextRead {
    if (text.trim() === '' || TEXT_ERRORS.some((e) => text.toUpperCase().includes(e))) return 'none';
    const { sheet, body } = textParts(text);
    const point = (s: string): { r: number; c: number } | undefined => {
        const parts = s.toLocaleUpperCase().split(/[RC]/);
        if (/[[\]]/.test(`${parts[1]}${parts[2]}`)) return undefined;
        return { r: Number(parts[1]) - 1, c: Number(parts[2]) - 1 };
    };
    const colon = body.indexOf(':');
    const s = point(colon < 0 ? body : body.substring(0, colon));
    const e = colon < 0 ? s : point(body.substring(colon + 1));
    if (!s || !e || !within(s.r, e.r, MAX_ROW) || !within(s.c, e.c, MAX_COLUMN)) return 'held';
    return { sheet, box: { r1: s.r, r2: e.r, c1: s.c, c2: e.c } };
}

/**
 * The references a call of `INDIRECT` makes of its text (REQ-AD189, R17A-A1), when the text is a literal (in parentheses
 * or not): read as A1 when the second argument is none or a literal true or non-zero number or a text, as R1C1 when it is
 * a literal false or 0 (`getZeroOrOneByOneDefault`), both ways otherwise. A literal longer than `MAX_INDIRECT_TEXT`, and an
 * array constant (the engine takes its first value), are held. A text built at run time (`"1:"&"9"`, a cell's value, a
 * variable) is not read here (LIM-AD64).
 */
function indirectRefs(args: readonly (readonly Tok[])[]): TextRead[] {
    const t = args[0] ? peeled(args[0]) : undefined;
    const x = t?.length === 1 ? t[0] : undefined;
    if (x?.k === 'arr') return ['held'];
    if (x?.k !== 'str') return [];
    if (x.text.length > MAX_INDIRECT_TEXT) return ['held'];
    step(x.text.length);
    const how = args.length < 2 ? [] : trimmed(args[1]!);
    const y = how.length === 1 ? how[0] : undefined;
    const a1 = args.length < 2 || y?.k === 'str' || (y?.k === 'bool' && y.value) || (y?.k === 'num' && Number(y.text) !== 0);
    const r1c1 = y !== undefined && ((y.k === 'bool' && !y.value) || (y.k === 'num' && Number(y.text) === 0));
    const out: TextRead[] = [];
    if (!r1c1) out.push(a1Text(x.text));
    if (!a1) out.push(r1c1Text(x.text));
    return out;
}

/** The cells the references of a call of `INDIRECT` name (REQ-AD189, REQ-AD182): the larger of its readings, on the sheet named or the formula's own. */
function indirectCells(args: readonly (readonly Tok[])[], book: Extents, here: number): number {
    let n = 0;
    for (const r of indirectRefs(args)) {
        if (typeof r !== 'object') continue;
        const s = book.sheets[r.sheet === '' ? here : (book.at.get(r.sheet.toLocaleLowerCase()) ?? -1)];
        if (s !== undefined) n = Math.max(n, cellsOn(r.box, s));
    }
    return n;
}

/** The expressions `threeD` has read in the scan going on: one in `CELL` within `CELL` is read once (R14A-B3). */
const seen3D = new Set<readonly Tok[]>();

/** Every invocation `LAMBDA(params..., body)(values...)` in the expressions: its parameters and values. */
function* invocations(es: readonly (readonly Tok[])[]): Generator<{ names: Tok[][]; values: Tok[][] }> {
    for (const e of expressions(es)) {
        for (let i = 0; i < e.length; i++) {
            const x = e[i]!;
            if (x.k !== 'call' || x.name !== 'LAMBDA') continue;
            let j = i + 1;
            while (e[j]?.k === 'ws') j++;
            const y = e[j];
            if (y?.k === 'paren') yield { names: x.args.slice(0, -1), values: y.items };
        }
    }
}

/** Every call in the expressions. */
function* calls(es: readonly (readonly Tok[])[]): Generator<{ name: string; args: Tok[][] }> {
    for (const e of expressions(es)) {
        for (const x of e) if (x.k === 'call') yield x;
    }
}

/**
 * Whether an expression is not one the rule reads as well formed (shape 7, REQ-AD169, R15A-A2, R15A-A3): operands joined
 * by binary operators, each with unary operators before it (`-`, `+`, `@`) and `%`s after it, an operand being a range
 * (`:` between two operands with no operator next to the `:`), a literal, an engine error, a name, a call, parentheses
 * holding something, or an invocation (a call or parentheses followed by parentheses). White space is passed over; between
 * two references (names, calls, parentheses) it is the intersection, between anything else two operands side by side.
 * Linear in the expression.
 */
function irregularExpression(e: readonly Tok[]): boolean {
    let operand = true;
    // the token before was a `:`
    let colon = false;
    // white space since the last operand
    let gap = false;
    // the last operand: a call of no argument may stand next to no `:`
    let prev: Tok | undefined;
    // a unary `-` or `@` before the operand due (the engine's lexer drops a unary `+`)
    let signed = false;
    const reference = (x: Tok | undefined): boolean => x?.k === 'name' || x?.k === 'call' || x?.k === 'paren';
    for (let i = 0; i < e.length; i++) {
        const x = e[i]!;
        if (x.k === 'ws') {
            gap = true;
            continue;
        }
        if (operand) {
            if (x.k === 'op') {
                // an operator next to the `:`, after it (`A1:-A3`, R15A-A2), or one that needs an operand before it (`*y`)
                if (colon || !UNARY.has(x.ch)) return true;
                if (x.ch !== '+') signed = true;
                continue;
            }
            // a unary `-` or `@` before a `LAMBDA(…)` that is not invoked: the engine's interpreter asks the prefix's node for
            // what only a function's node has, and throws (ASM-AD128, R16A-B5: `=-LAMBDA(x,x)`, `=SUM(@LAMBDA(x,x))`)
            if (signed && x.k === 'call' && x.name === 'LAMBDA') {
                let j = i + 1;
                while (e[j]?.k === 'ws') j++;
                if (e[j]?.k !== 'paren') return true;
            }
            signed = false;
            if (x.k === 'colon') return true;
            if (x.k === 'paren' && x.items.every((it) => it.every((y) => y.k === 'ws'))) return true;
            if (x.k === 'err' && !ERRORS.has((x.raw ?? '').slice((x.raw ?? '').lastIndexOf('#')).toUpperCase())) return true;
            if (colon && x.k === 'call' && x.args.length === 0) return true;
            colon = false;
            operand = false;
            gap = false;
            prev = x;
            continue;
        }
        if (x.k === 'op') {
            if (x.ch === '%') continue;
            if (!BINARY.has(x.ch)) return true;
            // `<=`, `>=`, `<>` written together
            const y = e[i + 1];
            if ((x.ch === '<' || x.ch === '>') && y?.k === 'op' && (y.ch === '=' || (x.ch === '<' && y.ch === '>'))) i++;
            operand = true;
            continue;
        }
        if (x.k === 'colon') {
            // an operator before the `:` (`A1-:A3`) left the operand due, above; a call of no argument before it
            if (prev?.k === 'call' && prev.args.length === 0) return true;
            operand = true;
            colon = true;
            continue;
        }
        // an invocation: `LAMBDA(x,x)(1)`, `(LAMBDA(x,x))(1)`
        if (x.k === 'paren' && !gap && (prev?.k === 'call' || prev?.k === 'paren')) {
            prev = x;
            continue;
        }
        // the intersection of two references, white space between: `A1:A3 B1:B3`
        if (gap && reference(prev) && reference(x) && !(x.k === 'paren' && x.items.every((it) => it.every((y) => y.k === 'ws')))) {
            gap = false;
            prev = x;
            continue;
        }
        // an operand after an operand
        return true;
    }
    // an expression of nothing is an empty argument; one that ends in an operator or a `:` is irregular
    return operand && e.some((x) => x.k !== 'ws');
}

/**
 * Whether the formula is of shape 7 or 8, in one walk from a stack of its own (a step for each token): an expression the
 * rule does not read as well formed (`irregularExpression`, REQ-AD169), a call of `LAMBDA` written with a prefix
 * (`_xlfn.LAMBDA(...)`: the engine's lexer types it by the name as written, its factory by the name without the prefix,
 * ASM-AD119, R15A-B7), or a path of nested calls deeper than the engine's own stack takes (REQ-AD170): three units a call
 * and two an operator of each expression on the path, more than `DEEP_COST`. Parentheses cost nothing (the engine reads
 * them in a loop: 20 000 levels end, ASM-AD120).
 */
function odd(all: readonly (readonly Tok[])[], sheets: ReadonlySet<string>): boolean {
    const stack: Array<{ es: readonly (readonly Tok[])[]; cost: number }> = [{ es: all, cost: 0 }];
    while (stack.length > 0) {
        const { es, cost } = stack.pop()!;
        for (const e of es) {
            step(e.length + 1);
            if (irregularExpression(e) || badColon(e, sheets)) return true;
            // two units an operator, a `:` and an intersection (white space between two references): the engine recurses for
            // each of them as for an operator (ASM-AD129, R16A-A6: chains of 3 000 `:` or intersections never ended)
            let here = cost;
            let before: Tok | undefined;
            let gap = false;
            for (const x of e) {
                if (x.k === 'ws') {
                    gap = true;
                    continue;
                }
                if (x.k === 'op' || x.k === 'colon') here += 2;
                else if (gap && before !== undefined && before.k !== 'op' && before.k !== 'colon') here += 2;
                gap = false;
                before = x;
            }
            if (here > DEEP_COST) return true;
            for (const x of e) {
                if (x.k === 'call') {
                    if (x.name === 'LAMBDA' && PREFIX.test((x.raw ?? '').toUpperCase())) return true;
                    stack.push({ es: x.args, cost: here + 3 });
                } else if (x.k === 'paren') stack.push({ es: x.items, cost: here });
            }
        }
    }
    return false;
}

/**
 * A quick look before the reading: only formulas that name one of the functions of the shapes, or a sheet, can be of
 * them. On the upper-cased text, as the engine reads names (`toUpperCase`: `ſ` is `S`, `ı` is `I`; R13A-A1). Round 15:
 * also one long enough to be too deep (`DEEP_CHARS`, shape 8). Round 16: also one with a `:` that does not join two plain
 * addresses of one kind (`plainRanges`, shape 9). That takes in round 15's formula with an operator, a comma or a
 * parenthesis next to a `:` (shape 7: `=SUM(A1:-A3,1)` names none of the functions, R15A-A2): one side of such a `:` is
 * empty, which is no address, so the regular expression that looked for it is gone.
 */
const NAMES = /LOOKUP|SWITCH|DROP|INDIRECT|LET|LAMBDA|CELL|FORMULATEXT|!/;

/** The names of sheets as `killing` takes them (`toLocaleLowerCase`, as the engine matches a reference's sheet: ASM-AD97). */
export function heldSheets(names: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const n of names) out.add(n.toLocaleLowerCase());
    return out;
}

/**
 * Whether the engine may throw on this formula and never end its calculation (REQ-AD144, the shapes above). `sheets`:
 * the names of the workbook's sheets (`heldSheets`). Linear in the formula's length, and bounded (REQ-AD164): a scan
 * that would take more than `MAX_SCAN_STEPS` steps, and anything thrown during the scan, make the formula one taken
 * away (LIM-AD43 (2)), never an exception (R14A-B1: a throw here failed capture at every calculation's start, the load's
 * included, and the session loaded the workbook again without end). Nothing it does depends on the JavaScript stack.
 * With the workbook's extents (`book`, `extents`; `here` the place of the formula's sheet in them), also a formula whose
 * references name more than `MAX_AREA_CELLS` cells (REQ-AD182, `wide`); without them, no area is counted.
 */
export function killing(f: string, sheets: ReadonlySet<string>, book?: Extents, here = 0): boolean {
    steps = 0;
    over = false;
    cells = 0;
    counted.clear();
    spanned = false;
    if (!f.startsWith('=') || (!NAMES.test(f.toUpperCase()) && f.length < DEEP_CHARS && plainRanges(f, book, here))) return false;
    limit = MAX_SCAN_STEPS;
    try {
        // each character read is a step at least
        if (f.length > MAX_SCAN_STEPS) throw OVER;
        const all = new Reader(f.slice(1)).list();
        // the quick look may have counted a part
        cells = 0;
        counted.clear();
        spanned = false;
        if (book !== undefined && wide(all, book, here)) return true;
        return odd(all, sheets) || kills(all, sheets);
    } catch (e) {
        over = e === OVER;
        return true;
    } finally {
        limit = Number.POSITIVE_INFINITY;
        seen3D.clear();
    }
}

/** The shapes, on the formula's expressions. */
function kills(all: readonly (readonly Tok[])[], sheets: ReadonlySet<string>): boolean {
    if (missingRange(all, sheets)) return true;
    for (const call of calls(all)) {
        const args = call.args;
        switch (call.name) {
            case 'LOOKUP':
                if (args.length === 3 && maybeReference(args[1]!) && !surelyReference(args[2]!, sheets)) return true;
                break;
            case 'SWITCH':
                if (args.length === 0) return true;
                break;
            case 'LET':
                // a variable that is not one name (R14A-B4), whatever the count
                if (args.some((a, i) => i % 2 === 0 && i < args.length - 1 && !oneName(a))) return true;
                // the engine makes `LET(n1, v1, ..., body)` the invocation `LAMBDA(n1, ..., body)(v1, ...)`, for an odd count
                if (args.length >= 3 && args.length % 2 === 1 && aliasCycle(args.filter((_a, i) => i % 2 === 0 && i < args.length - 1), args.filter((_a, i) => i % 2 === 1))) return true;
                break;
            case 'LAMBDA':
                // a parameter that is not one name (R14A-B4), invoked or not
                if (args.slice(0, -1).some((a) => !oneName(a))) return true;
                break;
            case 'CELL':
            case 'FORMULATEXT':
                // a three-dimensional reference anywhere in the formula: it reaches the call through `LET` or `LAMBDA` as well
                // (R16A-A5: `=LET(x,Tab1:Tab2!A1,CELL("address",x))`)
                if (threeD(all)) return true;
                break;
            case 'INDIRECT': {
                const t = args[0] ? trimmed(args[0]) : [];
                const x = t[0];
                if (t.length === 1 && x?.k === 'str') {
                    const { sheet } = refParts(x.text);
                    if (sheet !== undefined && !sheets.has(sheet.toLocaleLowerCase())) return true;
                }
                // a literal text the engine makes a reference of with no check of the bounds: past them (REQ-AD189)
                if (indirectRefs(args).includes('held')) return true;
                break;
            }
            case 'DROP': {
                if (args.length < 2 || args.length > 3) break;
                const first = trimmed(args[0]!);
                if (first.length === 0 || (first.length === 1 && (first[0]!.k === 'arr' || first[0]!.k === 'err'))) break;
                if (surelyReference(first, sheets)) break;
                if (args.slice(1).every((a) => {
                    const n = literalNumber(a);
                    return n === undefined || n === 0;
                })) return true;
                break;
            }
        }
    }
    // after the calls: the parameters of every invocation are one name each by now
    for (const { names, values } of invocations(all)) if (aliasCycle(names, values)) return true;
    return false;
}

type Raw = Record<string, unknown> & { f?: unknown; si?: unknown };

/** The names of the workbook's sheets, as `killing` takes them (`heldSheets`). */
export function sheetNames(h: UniverHandle): Set<string> {
    return heldSheets(sheetsOf(h).map((ws) => ws.getName()));
}

/**
 * The cells of the editor's workbook whose formula is of the shapes (`killing`): each one's formula keys (`f`, `si`)
 * taken off, and its result (`v`, `t`), as the engine reads the workbook at the start of a calculation (ASM-AD96); no
 * mutation (as `stripResults`, ASM-AD63). A member of a shared formula (`si` alone, or an `f` that is no formula) whose
 * group's formula cells on its sheet are all taken off has no formula for the engine then (ASM-AD153): it computes nothing
 * for it, and the member shows no result: its result of before (`v`, `t`) is taken off in the same way, as a fresh Univer
 * made from the model holds none there (R23A-B1, REQ-AD222; `adapters.r12b.test.ts`, the members; their formula keys are
 * not taken off). Returns what puts the formula keys back (once, whenever called), or undefined when there is none.
 * Linear in the cells of the workbook, and once more in those of a sheet where a group lost every formula cell.
 * The area (REQ-AD182) is counted with the workbook's extents as the read finds them; the verdicts that read the sheets'
 * counts or order (`lastArea().sized`) are given to `judged`, which judges them again when those change (REQ-AD183).
 */
export function hideKept(h: UniverHandle, judged?: Judged): (() => void) | undefined {
    const names = sheetNames(h);
    const book = extentsOf(h);
    const verdicts: Verdict[] = [];
    const taken: Array<{ cell: Raw; f: unknown; si: unknown }> = [];
    // by sheet, the shared-formula groups whose formula cells are all taken off (REQ-AD222)
    const orphaned: Array<{ ws: ReturnType<typeof sheetsOf>[number]; groups: Set<string> }> = [];
    sheetsOf(h).forEach((ws, here) => {
        const home = book.sheets[here]!.id;
        // a text once a sheet
        const mine = new Set<string>();
        // the groups (`si`) of the formula cells taken off, and of those left
        const off = new Set<string>();
        const on = new Set<string>();
        ws.getCellMatrix().forValue((_r, _c, v) => {
            const x = v as Raw | null | undefined;
            if (!x || typeof x.f !== 'string') return;
            const held = killing(x.f, names, book, here);
            if ((spanned || counted.size > 0) && !mine.has(x.f)) {
                mine.add(x.f);
                verdicts.push({ home, f: x.f, held, on: [...counted], span: spanned });
            }
            if (held) taken.push({ cell: x, f: x.f, si: x.si });
            if (formulaString(x.f) && typeof x.si === 'string' && x.si !== '') (held ? off : on).add(x.si);
        });
        const groups = new Set([...off].filter((si) => !on.has(si)));
        if (groups.size) orphaned.push({ ws, groups });
    });
    judged?.read(book, verdicts);
    if (!taken.length) return undefined;
    for (const { ws, groups } of orphaned) {
        ws.getCellMatrix().forValue((_r, _c, v) => {
            const x = v as Raw | null | undefined;
            // the group's formula cells are all taken off below, `v` and `t` with the rest
            if (!x || typeof x.si !== 'string' || !groups.has(x.si)) return;
            delete x.v;
            delete x.t;
        });
    }
    for (const { cell } of taken) {
        delete cell.f;
        delete cell.si;
        delete cell.v;
        delete cell.t;
    }
    let back = false;
    return () => {
        if (back) return;
        back = true;
        for (const { cell, f, si } of taken) {
            cell.f = f;
            if (si !== undefined) cell.si = si;
        }
    };
}

/**
 * A verdict of a read that read the sheets' counts or the workbook's order (REQ-AD183): the formula's sheet (`home`, its
 * id), its text, whether it was held, the sheets whose counts it read (ids), whether it read the order.
 */
export interface Verdict {
    readonly home: string;
    readonly f: string;
    readonly held: boolean;
    readonly on: readonly string[];
    readonly span: boolean;
}

/**
 * The verdicts of the last read that depend on the sheets' counts or order, judged again when those change (REQ-AD183).
 * The engine computes nothing anew for a formula whose text did not change when a sheet grows or moves (ASM-AD137): a
 * whole column on a sheet that grows past the bound would go on being computed on the client that grew it, and be held on
 * one that loads the workbook. So capture asks `changed` after each mutation that can change the counts or the order
 * without a full calculation of its own (rows or columns inserted or removed by a command the formula plugin follows, a
 * sheet's row or column count set, a sheet moved; `capture.ts`, `EXTENTS`), and a verdict changed is a full calculation,
 * whose read judges every formula with the extents of then. Sheets inserted, removed or renamed, remote structure and
 * a load are full calculations already (REQ-AD102, REQ-AD93, REQ-AD85).
 * The cost: nothing for a workbook with no such verdict; otherwise the sheets' extents read (linear in the sheets), and
 * `killing` again on the texts that read the counts of a sheet whose counts changed, and on every text of a
 * three-dimensional range (any change: the sheets it spans, and their counts, may change), each distinct text of a sheet
 * once, until one verdict differs; none after that until the next read (`asked`).
 */
export class Judged {
    /** the extents of the last read, or of the last mutation judged since */
    private book: Extents = extents([]);
    /** the verdicts that read the counts of a sheet (by its id) */
    private byCounts = new Map<string, Verdict[]>();
    /** the verdicts of three-dimensional ranges */
    private spans: Verdict[] = [];
    /** a full calculation asked for since the last read */
    private asked = false;

    /** The verdicts of a read (`hideKept`), with the extents it judged them with. */
    read(book: Extents, verdicts: readonly Verdict[]): void {
        this.book = book;
        this.asked = false;
        this.byCounts = new Map();
        this.spans = [];
        for (const v of verdicts) {
            if (v.span) this.spans.push(v);
            for (const id of v.on) {
                let list = this.byCounts.get(id);
                if (list === undefined) this.byCounts.set(id, (list = []));
                list.push(v);
            }
        }
    }

    /** Whether a verdict of the last read differs with the workbook's extents now (then a full calculation is due). */
    changed(h: UniverHandle): boolean {
        if (this.asked || (this.byCounts.size === 0 && this.spans.length === 0)) return false;
        const book = extentsOf(h);
        const was = this.book;
        this.book = book;
        const before = new Map(was.sheets.map((s) => [s.id, s]));
        const again = new Set<Verdict>();
        let grown = false;
        for (const s of book.sheets) {
            const b = before.get(s.id);
            if (b !== undefined && b.rows === s.rows && b.cols === s.cols) continue;
            grown = true;
            for (const v of this.byCounts.get(s.id) ?? []) again.add(v);
        }
        const moved = book.sheets.length !== was.sheets.length || book.sheets.some((s, i) => s.id !== was.sheets[i]!.id || s.name !== was.sheets[i]!.name);
        if (moved || grown) for (const v of this.spans) again.add(v);
        if (again.size === 0) return false;
        const names = new Set(book.at.keys());
        const place = new Map(book.sheets.map((s, i) => [s.id, i]));
        for (const v of again) {
            const here = place.get(v.home);
            if (here === undefined || killing(v.f, names, book, here) === v.held) continue;
            this.asked = true;
            return true;
        }
        return false;
    }
}

/**
 * The engine's methods wrapped here take at most one argument (`_calculate(formulaDirtyData)`, `getFormulaData()`;
 * engine-formula 1.6.3 16361, 4116, 5043): passed on with `call`, never spread (05 REQ-P32, `spread.r6.test.ts`; the
 * first form here passed `...args` on with `apply`, which the whole unit project's last run of the round-13 fix found).
 */
type Method = (this: unknown, arg?: unknown) => unknown;

/**
 * Whether a calculation is completed with the text members (REQ-AD234; round 27, R27A-A1): every one that is not a full
 * one (`forceCalculation`), whatever its argument names. The engine makes formulas dirty from more than its argument
 * (ASM-AD179, ASM-AD180: the sheet order and sizes it compares with its last completed calculation, volatile functions,
 * the targets of address functions), so no predicate on the argument is taken: round 26's (`cellWork`: dirty ranges,
 * sheet or defined names, tables, iterating units) left out Univer's own calculation of a sheet order change or a count
 * set, which names the unit's references only and in which the engine computes every `INDIRECT`, `OFFSET`, `SHEETS`,
 * `SHEET` and three-dimensional formula, and those that reach a changed bound (ASM-AD176 as corrected).
 */
function completes(arg: unknown): arg is object {
    return arg !== null && typeof arg === 'object' && !(arg as { forceCalculation?: unknown }).forceCalculation;
}

/** Put `wrap` in place of `obj[key]` on the object itself; returns what takes it out again (or makes it inert, should another wrapper sit on it now). */
function wrapMethod(obj: object, key: string, wrap: (inner: Method) => Method): (() => void) | undefined {
    const o = obj as Record<string, unknown>;
    const inner = o[key];
    if (typeof inner !== 'function') return undefined;
    const own = Object.prototype.hasOwnProperty.call(o, key);
    let active = true;
    const wrapped = wrap(inner as Method);
    const outer: Method = function (this: unknown, arg?: unknown) {
        return active ? wrapped.call(this, arg) : (inner as Method).call(this, arg);
    };
    o[key] = outer;
    return () => {
        active = false;
        if (o[key] !== outer) return;
        if (own) o[key] = inner;
        else delete o[key];
    };
}

/**
 * The formulas the engine never ends kept from its read at a calculation's start, and from nothing else (REQ-AD144,
 * REQ-AD148): the engine's `_calculate` reads the calculation's formulas with one call of `getFormulaData`, its first
 * statement that reads the workbook (engine-formula 1.6.3 16361-16366, ASM-AD102). That call, and only that one, sees the
 * cells `hide` takes off (`hideKept`), which are back as it returns. Any other call of `getFormulaData` (the formula
 * plugin's rewrite of references when rows move, its dirty ranges, a query of dependencies, and whatever a listener of a
 * command the calculation runs synchronously calls after the read) sees every formula. No listener of Univer is involved,
 * so a listener skipped (ASM-AD93) or a command run in between changes nothing (R13A-A2, R13A-A4). Returns what undoes
 * it (the editor's end, REQ-AD139); undefined when the Univer has no engine that computes, or one whose shape is not
 * 1.6.3's (`_calculate`, `getFormulaData` no functions; ASM-AD102).
 *
 * Round 26 (REQ-AD234): the same read completes a calculation that is not a full one with what `complete` finds in the
 * formulas it read (`complete(formulaData, true)`: the text members, `textMembersOf`). `_calculate` takes the dirty ranges
 * out of its argument before that read and hands the same array to the engine after it (ASM-AD174), so the calculation
 * gets a copy of its argument with its own array of dirty ranges, and what `complete` gives is added to that array as the
 * read returns: the engine computes it in this calculation, whatever made the calculation start. The trigger service's
 * own dirty data, which the argument shares, is not touched. A full calculation (`forceCalculation`) computes everything:
 * for it `complete(formulaData, false)` is told of the start only (what it gives is not used; REQ-AD235 reads the sheet
 * names there).
 *
 * Round 27 (R27A-A1): every calculation that is not a full one is completed (`completes`), not only one whose argument
 * names cell work: the engine computes formulas in a calculation for reasons its argument does not carry (ASM-AD179,
 * ASM-AD180; a sheet move's calculation names the unit's references only, and the engine computes every `INDIRECT`,
 * `OFFSET`, `SHEETS`, `SHEET` and three-dimensional formula in it).
 *
 * Round 27, R27A-E1, and round 28, R28A-A1 (REQ-AD239): a calculation that computes a formula writes the records of the
 * engine's pre-calculation too (ASM-AD169), and those can differ from a fresh Univer's; one that computes none writes
 * nothing. So the completion must not make a calculation compute when the engine, without it, would compute nothing.
 * Round 27 held that for a calculation whose argument named cells only (an enumeration of the argument's kinds, which
 * left out a count set and back and a sheet move and back: R28A-A1). Now the members are not added at the read: they
 * wait (`waiting`, by the calculation's array of dirty ranges) for the engine's own selection of the calculation's
 * first pass (`joinSelection`), which the engine makes from its own state, as a bare Univer's, and join it only when it
 * selects at least one formula. Whatever made the engine select (cells, names, features, references, the sheets' order
 * or sizes, volatile functions, a change a stopped calculation carried over), the decision is the engine's own; no kind
 * of argument is named here. Without that hook (a generator not of 1.6.3's shape) the members are added at the read, as
 * in round 27 before REQ-AD239: every completed calculation computes them (REQ-AD239's remaining path).
 */
export function watchReads(engine: EngineReads | undefined, hide: () => (() => void) | undefined, complete?: (formulaData: unknown, completing: boolean) => readonly unknown[]): (() => void) | undefined {
    if (!engine) return undefined;
    // the completed calculations whose text members wait for the engine's selection (REQ-AD239): their array of dirty
    // ranges, which the engine holds as the calculation's (ASM-AD174), and the members found at the read
    const waiting = new WeakMap<object, readonly unknown[]>();
    // the next call of `getFormulaData` is the engine's own read of a calculation (set by `_calculate`, taken by that read)
    let armed = false;
    // the dirty ranges of the calculation whose read is armed, when it is to be completed (the copy `_calculate` was given);
    // undefined for a full calculation
    let into: unknown[] | undefined;
    const offCalc = wrapMethod(engine.calculation, '_calculate', (inner) => function (this: unknown, arg?: unknown) {
        const was = armed;
        const wasInto = into;
        armed = true;
        into = undefined;
        let given = arg;
        if (complete && completes(arg)) {
            const ranges = (arg as { dirtyRanges?: unknown }).dirtyRanges;
            into = Array.isArray(ranges) ? [...(ranges as unknown[])] : [];
            given = { ...(arg as object), dirtyRanges: into };
        }
        try {
            return inner.call(this, given);
        } finally {
            armed = was;
            into = wasInto;
        }
    });
    if (!offCalc) return undefined;
    const offSelect = complete ? joinSelection(engine, waiting) : undefined;
    const offRead = wrapMethod(engine.formulas, 'getFormulaData', (inner) => function (this: unknown, arg?: unknown) {
        const ours = armed;
        armed = false;
        const ranges = ours ? into : undefined;
        into = undefined;
        const back = ours ? hide() : undefined;
        try {
            const data = inner.call(this, arg);
            if (ours && complete) {
                const found = complete(data, ranges !== undefined);
                if (ranges) {
                    // REQ-AD239: the members wait for the engine's own selection of this calculation; a generator not of
                    // 1.6.3's shape takes them here, whatever the engine then selects
                    if (offSelect) waiting.set(ranges, found);
                    else for (const x of found) ranges.push(x);
                }
            }
            return data;
        } finally {
            back?.();
        }
    });
    if (!offRead) {
        offSelect?.();
        offCalc();
        return undefined;
    }
    return () => {
        offSelect?.();
        offRead();
        offCalc();
    };
}

/** A tree of the engine's dependency generator, as its selection reads it (engine-formula 1.6.3 14379-14480, 14509-14580). */
interface Tree {
    treeId: unknown;
    unitId: string;
    subUnitId: string;
    row: number;
    column: number;
    /** the tree's formula: "" for a feature's tree; a member's is its group's (`FormulaDependencyTreeVirtual`) */
    formula?: unknown;
    inRangeData?(range: unknown): boolean;
    isExcludeRange?(excluded: unknown): boolean;
    /** the cells whose change makes the tree's readers dirty: its own cell (a feature's, its dirty ranges); 14449, 14612 */
    toRTreeItem?(): unknown;
}
/** A dirty range as the engine holds it (`IUnitRange`). */
interface DirtyCells {
    unitId: string;
    sheetId: string;
    range: unknown;
}
/** The engine's runtime records of a calculation, by unit and sheet (`FormulaRuntimeService.getUnitData`, its `_runtimeData`). */
type Records = Record<string, Record<string, { forValue?(fn: (r: number, c: number, v: unknown) => unknown): void } | undefined> | undefined>;
/** The engine's dependency generator (`FormulaDependencyGenerator`, engine-formula 1.6.3 14806-15645), the members the join reads. */
interface DependencyGenerator {
    _currentConfigService?: { getDirtyRanges?(): unknown; getExcludedRange?(): unknown; getUnitData?(): Record<string, Record<string, { cellData?: { getValue?(r: number, c: number): unknown } } | undefined> | undefined> | undefined };
    _dependencyManagerService?: { searchDependency?(search: unknown): Set<unknown> };
    _dependencyRTreeCacheForAddressFunction?: { bulkSearch?(search: unknown): Set<unknown> };
    _dependencyTreeCache?: Map<unknown, Tree>;
    _runtimeService?: { getUnitData?(): Records | undefined };
}

/**
 * REQ-AD239 (round 27, R27A-E1; round 28, R28A-A1, R28A-E1): what the completion adds to a calculation, and what it
 * must not do. Three constraints, held here in one place:
 *
 *  - (ii) the completion adds no calculation to one that computes nothing. The engine writes the result of a
 *    calculation only when it computed at least one formula, and then it writes every record of the calculation, the
 *    records the address functions' pre-calculation made of formulas the calculation does not compute among them
 *    (ASM-AD169, ASM-AD165); a calculation that computes no formula writes nothing (ASM-AD185). So the members are not in
 *    the calculation's dirty ranges when the engine builds its trees and selects (`watchReads` keeps them in `waiting`):
 *    the engine's selection of the first pass (`_getUpdateTreeListAndMakeDependency`, called once in each pass,
 *    ASM-AD184) is its own, from its own state, as a bare Univer's for the same calculation (cells, names, features,
 *    references, the sheets' order or sizes against its last completed calculation, volatile functions). When it
 *    selects nothing, nothing is added (R28A-A1: a count set and back, a sheet moved away and back, round 27 having held
 *    this for an argument that named cells only).
 *  - (i) when it selects a formula, the members join the selection as the engine selects for dirty ranges (ASM-AD184):
 *    each tree with a formula whose cell lies in a member range (`inRangeData`, unless the cell is excluded), and each
 *    tree the engine's two searches find over the member ranges (the dependency search and the address functions'
 *    search, unless it reads an excluded range); in the engine's own order (that of its tree cache). The member ranges
 *    are then added to the calculation's dirty ranges, for what reads them later in the pass (a feature's dirty data).
 *  - (iii) (R28A-E1, a recurrence of R27A-E1; FOLLOWUP-RE1b) in any calculation the completion takes part in, it leaves
 *    no cell of any client farther from the oracle than a bare Univer given the same commands or operations. What it
 *    adds is computed from what the engine holds as the calculation runs; among that are the records the engine's
 *    pre-calculation made of formulas it does not compute in this calculation (ASM-AD169), which can be wrong (LIM-AD85)
 *    and which the main loop reads in place of the cells (the runtime data first). A member the completion adds that
 *    reads such a record is computed from a value the engine itself left wrong, and carries it on into its readers, on
 *    every client that runs the calculation: R28A-E1, after a reorder, a write of an empty cell that only a text member
 *    of Tab3 reads (the host's or a peer's, written and cleared or written), and the member D7 `OFFSET(H7,N(D6)-1,0)`
 *    computed from the engine's record of D6 (600 where a fresh Univer computes 0), giving 0 in D7 and in
 *    `INDIRECT("D7")` on every present client, where the bare Univer, which does not compute D7, keeps 600. So every tree
 *    whose cell holds a record of this calculation (the engine's runtime data as the selection is made: what the
 *    pre-calculation recorded, ASM-AD187) that is not the value the cell holds as the calculation reads the workbook (the
 *    engine's configuration's cell data, ASM-AD188), and that something the completion added reads (the trees it added,
 *    and every tree downstream of them, by the engine's two searches as its traversal walks them), joins the calculation
 *    too, and the trees downstream of it are read for in turn, until no such record is read: the main loop computes each
 *    such formula before its readers, and what it writes is what it computed (REQ-AD243). A record that is the cell's
 *    value is read as the cell would be, and its formula is not added: computing a formula the engine does not compute
 *    in this calculation moves a client that is on the oracle off it in the engine's own stale state (10 LIM-238 (5),
 *    R27A-D1's control: with every record joined, B showed 500 where A and the oracle show 300). The other way, keeping
 *    the members off the records (the record taken out of what they read), was tried and left: it split the present
 *    clients in R26A-E5's seed 29043 (A 800, B 0). Records only the engine's own selection reads are left as they are,
 *    as in a bare Univer (LIM-AD85, lane D's QD1): the completion does not reach them.
 *
 * No kind of argument, function or command is named: which trees the engine selects, which it pre-calculated, and who
 * reads whom, are the engine's own. The array pass of each calculation (its own array of ranges) and a full calculation
 * are not touched.
 *
 * Cost (R28A-A4): (ii) the engine's own selection; (i) two searches over the member ranges and one pass over the tree
 * cache (S × M, the trees by the member ranges of their sheet); (iii) only when the engine's records of the calculation
 * hold a value no cell holds (a workbook with address functions whose targets hold formulas the engine left behind): a
 * pass over the records and the tree cache, the walk downstream of the added trees (two searches a tree, as the engine's
 * own traversal), and two searches for each such record not computed.
 *
 * Returns what takes the wrapper off; undefined when the generator is not the shape of 1.6.3's
 * (`_calculateFormulaService._formulaDependencyGenerator` of the controller, with its tree cache, its two searches and its
 * configuration's dirty ranges): then `watchReads` adds the members at the read, and every completed calculation computes
 * them (REQ-AD239's remaining path, as round 27 before REQ-AD239). Without the runtime service's records (another
 * shape), (iii) adds nothing.
 */
function joinSelection(engine: EngineReads, waiting: WeakMap<object, readonly unknown[]>): (() => void) | undefined {
    const service = (engine.calculation as { _calculateFormulaService?: { _formulaDependencyGenerator?: DependencyGenerator } })._calculateFormulaService;
    const gen = service?._formulaDependencyGenerator;
    if (!gen || !(gen._dependencyTreeCache instanceof Map) || typeof gen._currentConfigService?.getDirtyRanges !== 'function' || typeof gen._dependencyManagerService?.searchDependency !== 'function' || typeof gen._dependencyRTreeCacheForAddressFunction?.bulkSearch !== 'function') return undefined;
    return wrapMethod(gen, '_getUpdateTreeListAndMakeDependency', (inner) => function (this: unknown, arg?: unknown) {
        const g = this as DependencyGenerator;
        const ranges = g._currentConfigService?.getDirtyRanges?.();
        const members = Array.isArray(ranges) ? waiting.get(ranges) : undefined;
        if (members === undefined) return inner.call(this, arg);
        waiting.delete(ranges as object);
        // an exclusion reads the range lists the selection empties: then the readers are searched before it
        const excluded = g._currentConfigService?.getExcludedRange?.();
        const early = members.length > 0 && excluded !== null && typeof excluded === 'object' && Object.keys(excluded).length > 0;
        let readers = early ? readersOf(g, members as DirtyCells[], excluded) : undefined;
        const own = inner.call(this, arg) as Tree[];
        // (ii) the engine selects nothing for this calculation by itself: it computes nothing, as a bare Univer's
        if (!Array.isArray(own) || own.length === 0) return own;
        if (members.length === 0) return own;
        readers ??= readersOf(g, members as DirtyCells[], undefined);
        // (i)
        const list = joined(g, own, members as DirtyCells[], readers, excluded);
        for (const x of members) (ranges as unknown[]).push(x);
        if (list === own) return own;
        // (iii)
        const more = recordsRead(g, own, list);
        if (more.length === 0) return list;
        for (const t of more) (ranges as unknown[]).push({ unitId: t.unitId, sheetId: t.subUnitId, range: { startRow: t.row, endRow: t.row, startColumn: t.column, endColumn: t.column } });
        const chosen = new Set<unknown>(list.map((t) => t.treeId));
        for (const t of more) chosen.add(t.treeId);
        const all: Tree[] = [];
        for (const [id, t] of g._dependencyTreeCache!) if (chosen.has(id)) all.push(t);
        return all;
    });
}

/** The trees the engine's two searches find over `search` (`_getUpdateTreeListAndMakeDependency`'s `treeIds`), less those that read an excluded range (when `excluded` is given). */
function readersOf(g: DependencyGenerator, search: unknown, excluded: unknown): Set<unknown> {
    const ids = new Set<unknown>(g._dependencyManagerService!.searchDependency!.call(g._dependencyManagerService, search));
    for (const id of g._dependencyRTreeCacheForAddressFunction!.bulkSearch!.call(g._dependencyRTreeCacheForAddressFunction, search)) ids.add(id);
    if (excluded !== undefined) for (const id of [...ids]) if (g._dependencyTreeCache!.get(id)?.isExcludeRange?.(excluded) === true) ids.delete(id);
    return ids;
}

/**
 * The engine's own selection `own` with what the member ranges add to it, in the engine's order: the trees `readers`
 * holds, and each tree with a formula whose cell lies in a member range of its sheet (`_includeTree`'s last test,
 * `inRangeData`), unless the cell is excluded (the test before it).
 */
function joined(g: DependencyGenerator, own: Tree[], members: DirtyCells[], readers: Set<unknown>, excluded: unknown): Tree[] {
    const cache = g._dependencyTreeCache!;
    const bySheet = new Map<string, Map<string, unknown[]>>();
    for (const x of members) {
        let unit = bySheet.get(x.unitId);
        if (!unit) bySheet.set(x.unitId, (unit = new Map()));
        let sheet = unit.get(x.sheetId);
        if (!sheet) unit.set(x.sheetId, (sheet = []));
        sheet.push(x.range);
    }
    const out = excluded as Record<string, Record<string, { getValue?(r: number, c: number): unknown } | undefined> | undefined> | null | undefined;
    const chosen = new Set<unknown>(own.map((t) => t.treeId));
    let more = false;
    for (const [id, t] of cache) {
        if (chosen.has(id)) continue;
        const lies = (): boolean => {
            const sheet = bySheet.get(t.unitId)?.get(t.subUnitId);
            if (!sheet || !t.formula || out?.[t.unitId]?.[t.subUnitId]?.getValue?.(t.row, t.column) != null) return false;
            return sheet.some((r) => t.inRangeData!(r) === true);
        };
        if (readers.has(id) || lies()) {
            chosen.add(id);
            more = true;
        }
    }
    if (!more) return own;
    const list: Tree[] = [];
    for (const [id, t] of cache) if (chosen.has(id)) list.push(t);
    return list;
}

/** Add to `into` every tree downstream of `from` (the trees the engine's two searches find over each one's cell, transitively), as the engine's traversal reaches them. */
function downstream(g: DependencyGenerator, from: Iterable<Tree>, into: Set<unknown>): void {
    const cache = g._dependencyTreeCache!;
    const stack = [...from];
    while (stack.length > 0) {
        const t = stack.pop()!;
        const item = typeof t.toRTreeItem === 'function' ? t.toRTreeItem() : undefined;
        if (item === undefined) continue;
        for (const id of readersOf(g, item, undefined)) {
            if (into.has(id)) continue;
            into.add(id);
            const next = cache.get(id);
            if (next) stack.push(next);
        }
    }
}

/**
 * (iii): the trees not in `list` whose cell holds a record of this calculation (the engine's runtime data as the
 * selection is made, what its pre-calculation recorded, ASM-AD169) that is not the value the cell holds as the
 * calculation reads the workbook (the engine's configuration's cell data, `getUnitData`, ASM-AD188: the record is a value
 * the engine made in this calculation and nobody shows), and that something the completion added to the engine's own
 * selection `own` reads: the added trees and every tree downstream of them, and, as such a tree joins, every tree
 * downstream of it. In the order they join. A record that is the cell's value is read as the cell would be.
 */
function recordsRead(g: DependencyGenerator, own: Tree[], list: Tree[]): Tree[] {
    const data = typeof g._runtimeService?.getUnitData === 'function' ? g._runtimeService.getUnitData() : undefined;
    if (!data || typeof data !== 'object') return [];
    // the cells as the calculation reads the workbook (ASM-AD188); another shape: every record counts
    const config = typeof g._currentConfigService?.getUnitData === 'function' ? g._currentConfigService.getUnitData() : undefined;
    const at = new Set<string>();
    for (const unitId of Object.keys(data)) {
        const sheets = data[unitId];
        if (!sheets || typeof sheets !== 'object') continue;
        for (const sheetId of Object.keys(sheets)) {
            const m = sheets[sheetId];
            if (typeof m?.forValue !== 'function') continue;
            const cells = config?.[unitId]?.[sheetId]?.cellData;
            m.forValue((r, c, v) => {
                const x = typeof cells?.getValue === 'function' ? ((cells.getValue(r, c) ?? null) as { v?: unknown; t?: unknown } | null) : undefined;
                const y = v as { v?: unknown; t?: unknown } | null | undefined;
                if (x !== undefined && (x?.v ?? null) === (y?.v ?? null) && (x?.t ?? null) === (y?.t ?? null)) return;
                at.add(`${unitId}\u0000${sheetId}\u0000${r}\u0000${c}`);
            });
        }
    }
    if (at.size === 0) return [];
    const listed = new Set<unknown>(list.map((t) => t.treeId));
    const recorded: Tree[] = [];
    for (const [id, t] of g._dependencyTreeCache!) {
        if (listed.has(id) || !t.formula) continue;
        if (at.has(`${t.unitId}\u0000${t.subUnitId}\u0000${t.row}\u0000${t.column}`)) recorded.push(t);
    }
    if (recorded.length === 0) return [];
    const mine = new Set<unknown>(own.map((t) => t.treeId));
    const added = list.filter((t) => !mine.has(t.treeId));
    const reached = new Set<unknown>(added.map((t) => t.treeId));
    downstream(g, added, reached);
    const waiting = recorded.map((t) => ({ t, readers: readersOf(g, typeof t.toRTreeItem === 'function' ? t.toRTreeItem() : [], undefined) }));
    const more: Tree[] = [];
    for (let again = true; again;) {
        again = false;
        for (let i = 0; i < waiting.length; i++) {
            const w = waiting[i]!;
            let read = false;
            for (const id of w.readers) {
                if (reached.has(id)) {
                    read = true;
                    break;
                }
            }
            if (!read) continue;
            waiting.splice(i--, 1);
            more.push(w.t);
            reached.add(w.t.treeId);
            downstream(g, [w.t], reached);
            again = true;
        }
    }
    return more;
}
