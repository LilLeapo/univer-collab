/**
 * Generators of workbooks whose formulas name generated references (batch "adapters-formula", the `adform-*`
 * properties): every reference shape the engine of Univer 1.6.3 reads as written (a cell, a range with `$` on any end and
 * its ends in either order, whole columns and rows with `$` on neither, the first, the second or both ends), on the own
 * sheet or on another named bare, quoted, in another case or in another script; the texts around them (string literals
 * holding quotes, error literals, address-shaped called words); and shared-formula groups (several cells with formula
 * text, members, members whose `f` is a text but no formula, orphan members) laid out so that no formula reads itself or
 * another formula (no cycle, and none of the engine's own incremental faults with members that read members or
 * themselves, 04 LIM-AD72, LIM-AD73).
 *
 * Each formula cell records the references it names, so that a property can write a cell the engine reads (`targetOf`):
 * the box of each end moved and not moved by the member's offset holds every cell the engine reads for it.
 * Every draw is from an `Rng`, so the workbooks shrink under `rngOf`.
 */
import { chance, pick, type Rng, weighted } from '../rng';

/** The cells holding values on every sheet: rows 0..6, columns G..L. */
export const DATA = { r0: 0, r1: 6, c0: 6, c1: 11 } as const;
/** The formula cells of the own sheet (`s1`): rows 13..17, columns A..D (members at most 4 rows and 3 columns apart). */
export const FORMULAS = { r0: 12, r1: 16, c0: 0, c1: 3 } as const;

export interface NamedSheet {
    id: string;
    name: string;
}

/** A reference as written: its kind, its two ends as written (rows and columns from 0), the sheet it names. */
export interface Ref {
    text: string;
    sheet: string;
    kind: 'cell' | 'range' | 'cols' | 'rows';
    rows: [number, number];
    cols: [number, number];
}

/** A cell of the formula area: what the model holds there, and the references its formula text names. */
export interface FormulaCell {
    r: number;
    c: number;
    cell: { f?: string; si?: string };
    refs: Ref[];
}

/**
 * Sheet names, each with what a reading that rewrote the quoted name would read instead (the second sheet's decoy,
 * R22A-A2): a `"` pair taken for a text, an error literal taken for a value.
 */
export const OTHER_NAMES: readonly (readonly [string, string])[] = [
    ['Tab2', 'Tab3'], ['Tab 2', 'Ünï'], ['a"', 'a""'], ['a"b"c', 'a""c'], ['#N/A', '0'], ["it's", 'its'], ['价格', 'Tab3'],
    ['Ünï', 'Tab3'], ['x_2', '价格'], ['#REF!', '0'], ['q"r"', 'q""'],
];

/** Whether a sheet's name may be written without quotes (the engine reads these bare, probe `forms`). */
export function bareName(name: string): boolean {
    return /^[A-Za-z_À-ɏ一-鿿][A-Za-z0-9_.À-ɏ一-鿿]*$/.test(name);
}

/** The name as a reference writes it: quoted (doubling `'`) or bare when it may be, an ASCII name in any case. */
export function sheetText(rng: Rng, name: string): string {
    let n = name;
    if (/^[\x20-\x7E]*$/.test(n)) n = weighted(rng, [[n, 3], [n.toUpperCase(), 1], [n.toLowerCase(), 1]] as const);
    return bareName(n) && chance(rng, 1, 2) ? n : `'${n.replace(/'/g, "''")}'`;
}

const letters = (c: number): string => {
    let s = '';
    for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
};
const dollar = (rng: Rng): string => (chance(rng, 1, 3) ? '$' : '');
/** The `$` of a coordinate on the two ends of a range: on neither, the first, the second or both, alike often. */
const anchors = (rng: Rng): [string, string] => pick(rng, [['', ''], ['$', ''], ['', '$'], ['$', '$']] as const) as [string, string];

/** A reference of a generated kind on `sheet` (written with its name when `prefix`). */
export function genRef(rng: Rng, sheets: readonly NamedSheet[], own: string): Ref {
    const target = weighted(rng, [[own, 4], [sheets[1]!.id, 4], [sheets[2]!.id, 2]] as const);
    const named = target !== own || chance(rng, 1, 4);
    const prefix = named ? `${sheetText(rng, sheets.find((s) => s.id === target)!.name)}!` : '';
    const kind = weighted(rng, [['cell', 3], ['range', 4], ['cols', 2], ['rows', 2]] as const);
    if (kind === 'cell') {
        const r = rng.int(DATA.r0, DATA.r1);
        const c = rng.int(DATA.c0, DATA.c1);
        return { text: `${prefix}${dollar(rng)}${letters(c)}${dollar(rng)}${r + 1}`, sheet: target, kind, rows: [r, r], cols: [c, c] };
    }
    if (kind === 'range') {
        // ends near each other half the time, so that a member's offset makes a moving end pass an anchored one
        const near = chance(rng, 1, 2);
        const ra = rng.int(DATA.r0, DATA.r1);
        const rb = near ? Math.max(DATA.r0, Math.min(DATA.r1, ra + rng.int(-2, 2))) : rng.int(DATA.r0, DATA.r1);
        const ca = rng.int(DATA.c0, DATA.c1);
        const cb = near ? Math.max(DATA.c0, Math.min(DATA.c1, ca + rng.int(-1, 1))) : rng.int(DATA.c0, DATA.c1);
        const [ra$, rb$] = anchors(rng);
        const [ca$, cb$] = anchors(rng);
        return { text: `${prefix}${ca$}${letters(ca)}${ra$}${ra + 1}:${cb$}${letters(cb)}${rb$}${rb + 1}`, sheet: target, kind, rows: [ra, rb], cols: [ca, cb] };
    }
    if (kind === 'cols') {
        // columns H..L: moved by a member's offset (at most 3) they stay right of the formula area
        const ca = rng.int(7, DATA.c1);
        const cb = rng.int(7, DATA.c1);
        const [a$, b$] = anchors(rng);
        return { text: `${prefix}${a$}${letters(ca)}:${b$}${letters(cb)}`, sheet: target, kind, rows: [DATA.r0, DATA.r1], cols: [ca, cb] };
    }
    // rows 1..4: moved by a member's offset (at most 4) they stay above the formula area
    const ra = rng.int(0, 3);
    const rb = rng.int(0, 3);
    const [a$, b$] = anchors(rng);
    return { text: `${prefix}${a$}${ra + 1}:${b$}${rb + 1}`, sheet: target, kind, rows: [ra, rb], cols: [DATA.c0, DATA.c1] };
}

/**
 * A formula text over generated references: sums and maxima of them, a single cell in arithmetic, texts holding quotes
 * and quoted names, error literals, address-shaped called words (`=H1(2)`, which the engine reads as H1, ASM-AD156), and
 * a reference on a sheet named bare in another script (`=价格!H1*2`).
 */
export function genFormula(rng: Rng, sheets: readonly NamedSheet[], own: string): { f: string; refs: Ref[] } {
    const a = genRef(rng, sheets, own);
    const b = genRef(rng, sheets, own);
    const kind = weighted(rng, [['sum', 3], ['two', 2], ['max', 1], ['cell', 2], ['iferror', 1], ['text', 1], ['called', 2], ['script', 3]] as const);
    switch (kind) {
        case 'sum':
            return { f: `=SUM(${a.text})`, refs: [a] };
        case 'two':
            return { f: `=SUM(${a.text},${b.text})`, refs: [a, b] };
        case 'max':
            return { f: `=MAX(${a.text},${b.text})+1`, refs: [a, b] };
        case 'iferror':
            return { f: `=IFERROR(${pick(rng, ['#N/A', '#REF!', '#DIV/0!'])},SUM(${a.text}))`, refs: [a] };
        case 'text':
            return { f: `=LEN(${pick(rng, [`"x'y"`, `"'a""'!B1"`, `"#N/A"`, `""""`])})+SUM(${a.text})`, refs: [a] };
        case 'called': {
            // an address-shaped word called: the engine reads the address (no function of that name)
            const r = rng.int(DATA.r0, DATA.r1);
            const c = rng.int(DATA.c0, DATA.c1);
            const word = `${letters(c)}${r + 1}`;
            const w = chance(rng, 1, 3) ? word.toLowerCase() : word;
            const ref: Ref = { text: w, sheet: own, kind: 'cell', rows: [r, r], cols: [c, c] };
            return chance(rng, 1, 2) ? { f: `=${w}(2)`, refs: [ref] } : { f: `=SUM(${w}(2),${a.text})`, refs: [ref, a] };
        }
        case 'script': {
            const others = sheets.filter((s) => s.id !== own && /[^\x20-\x7E]/.test(s.name) && bareName(s.name));
            if (!others.length) return { f: `=SUM(${a.text})`, refs: [a] };
            const other = pick(rng, others);
            const r = rng.int(DATA.r0, DATA.r1);
            const c = rng.int(DATA.c0, DATA.c1);
            return { f: `=${other.name}!${letters(c)}${r + 1}*2`, refs: [{ text: `${other.name}!${letters(c)}${r + 1}`, sheet: other.id, kind: 'cell', rows: [r, r], cols: [c, c] }] };
        }
        default:
            // a single cell in arithmetic (a range there would spill)
            return a.kind === 'cell' ? { f: `=${a.text}${pick(rng, ['*2', '+1', '-3'])}`, refs: [a] } : { f: `=SUM(${a.text})*2`, refs: [a] };
    }
}

/**
 * The formula area of the own sheet: a shared group `g` (its formula in one cell, one to four members around it, now and
 * then a second cell with formula text of its own, R21A-A1's shape, and a member whose `f` is a text but no formula,
 * ASM-AD159), sometimes a second group `h`, and plain formulas; now and then a cell whose `f` is a text without `si`.
 * Positions are distinct.
 */
export function genFormulaCells(rng: Rng, sheets: readonly NamedSheet[], own: string): FormulaCell[] {
    const free: Array<[number, number]> = [];
    for (let r = FORMULAS.r0; r <= FORMULAS.r1; r++) for (let c = FORMULAS.c0; c <= FORMULAS.c1; c++) free.push([r, c]);
    const take = (): [number, number] => free.splice(rng.int(0, free.length - 1), 1)[0]!;
    const out: FormulaCell[] = [];
    const formula = (si?: string) => {
        const [r, c] = take();
        const { f, refs } = genFormula(rng, sheets, own);
        out.push({ r, c, cell: si ? { f, si } : { f }, refs });
    };
    const group = (si: string, members: number) => {
        formula(si);
        if (chance(rng, 1, 3)) formula(si);
        for (let k = 0; k < members; k++) {
            const [r, c] = take();
            out.push({ r, c, cell: chance(rng, 1, 4) ? { f: pick(rng, ['B1', '=', 'H3', 'SUM(H1)']), si } : { si }, refs: [] });
        }
    };
    group('g', rng.int(1, 4));
    if (chance(rng, 1, 3)) group('h', rng.int(1, 2));
    for (let k = rng.int(0, 2); k > 0; k--) formula();
    if (chance(rng, 1, 8)) {
        const [r, c] = take();
        out.push({ r, c, cell: { f: pick(rng, ['B1', 'H3']) }, refs: [] });
    }
    return out;
}

const isFormula = (f: unknown): f is string => typeof f === 'string' && f.length > 1 && f.startsWith('=');

/**
 * What each cell of the formula area computes as the engine builds it (`buildSheetFormulaData`, ASM-AD153): its own
 * formula text, or, for a member, the last cell of its group (rows, then columns) with formula text, moved by the
 * member's offset; `undefined` for a member of a group without one. Returns the references and the offset.
 */
export function computed(cells: readonly FormulaCell[]): Array<{ r: number; c: number; refs: Ref[]; dr: number; dc: number }> {
    const ordered = [...cells].sort((x, y) => x.r - y.r || x.c - y.c);
    const primary = new Map<string, FormulaCell>();
    for (const x of ordered) if (isFormula(x.cell.f) && x.cell.si) primary.set(x.cell.si, x);
    const out: Array<{ r: number; c: number; refs: Ref[]; dr: number; dc: number }> = [];
    for (const x of ordered) {
        if (isFormula(x.cell.f)) out.push({ r: x.r, c: x.c, refs: x.refs, dr: 0, dc: 0 });
        else if (x.cell.si) {
            const p = primary.get(x.cell.si);
            if (p) out.push({ r: x.r, c: x.c, refs: p.refs, dr: x.r - p.r, dc: x.c - p.c });
        }
    }
    return out;
}

/**
 * A cell of `ref`'s data the engine may read for a formula moved by (`dr`, `dc`): inside the box of each end moved and not
 * moved (whatever its `$`), within the sheet's data; `undefined` when the box misses the data.
 */
export function targetOf(rng: Rng, ref: Ref, dr: number, dc: number): { sheet: string; r: number; c: number } | undefined {
    const rows = ref.kind === 'cols' ? [DATA.r0, DATA.r1] : [ref.rows[0], ref.rows[0] + dr, ref.rows[1], ref.rows[1] + dr];
    const cols = ref.kind === 'rows' ? [DATA.c0, DATA.c1] : [ref.cols[0], ref.cols[0] + dc, ref.cols[1], ref.cols[1] + dc];
    const r0 = Math.max(DATA.r0, Math.min(...rows));
    const r1 = Math.min(DATA.r1, Math.max(...rows));
    const c0 = Math.max(DATA.c0, Math.min(...cols));
    const c1 = Math.min(DATA.c1, Math.max(...cols));
    if (r0 > r1 || c0 > c1) return undefined;
    // an end, moved or not, half the time: where a reading that moves or anchors an end wrongly differs
    const end = (xs: number[], lo: number, hi: number) => {
        const x = pick(rng, xs);
        return x >= lo && x <= hi && chance(rng, 1, 2) ? x : rng.int(lo, hi);
    };
    return { sheet: ref.sheet, r: end(rows, r0, r1), c: end(cols, c0, c1) };
}

/** The `$` of a coordinate on the two ends: one end only twice as often as neither or both (where the moved ends cross). */
const mixed = (rng: Rng): [string, string] => weighted(rng, [[['', ''], 1], [['$', ''], 2], [['', '$'], 2], [['$', '$'], 1]] as const) as [string, string];

/** `$` on exactly one of the two ends, either one. */
const oneEnd = (rng: Rng): [string, string] => (chance(rng, 1, 2) ? ['$', ''] : ['', '$']);

/** The side of a group's formula cell its members lie on. */
export type Side = 'up' | 'down' | 'left' | 'right';

/**
 * A reference for RA3's group: a range with near ends (so that a member's offset makes a moved end pass an anchored one),
 * whole columns H..L or whole rows 1..4 (in either order, `$` on one end), a cell; on `own` or, one time in four, on
 * another sheet (named as `sheetText` writes it). With `side` (the members all on that side), one drawn to cross: a
 * range whose end away from the members is not anchored and the other is, in that direction (so that the members'
 * offsets move the free end past the anchored one, ASM-AD154), written in either order; or whole rows (members above or
 * below) or columns (left or right), two distinct ends in either order, `$` on exactly one (ASM-AD157).
 */
export function crossingRef(rng: Rng, sheets: readonly NamedSheet[], own: string, side?: Side): Ref {
    const other = chance(rng, 1, 4);
    const sheet = other ? pick(rng, sheets.filter((s) => s.id !== own)).id : own;
    const prefix = other || chance(rng, 1, 5) ? `${sheetText(rng, sheets.find((s) => s.id === sheet)!.name)}!` : '';
    const vertical = side === 'up' || side === 'down';
    const kind = side ? weighted(rng, [['range', 1], [vertical ? 'rows' : 'cols', 1]] as const) : weighted(rng, [['range', 3], ['cols', 2], ['rows', 2], ['cell', 1]] as const);
    const anchors = side ? oneEnd : mixed;
    const pair = (lo: number, hi: number): [number, number] => {
        if (!side) {
            const a = rng.int(lo, hi);
            return [a, chance(rng, 1, 5) ? a : rng.int(lo, hi)];
        }
        const a = rng.int(lo, hi - 1);
        const b = rng.int(a + 1, hi);
        return chance(rng, 1, 2) ? [b, a] : [a, b];
    };
    if (kind === 'cols') {
        const [ca, cb] = pair(7, DATA.c1);
        const [a, b] = anchors(rng);
        return { text: `${prefix}${a}${letters(ca)}:${b}${letters(cb)}`, sheet, kind, rows: [DATA.r0, DATA.r1], cols: [ca, cb] };
    }
    if (kind === 'rows') {
        const [ra, rb] = pair(0, 3);
        const [a, b] = anchors(rng);
        return { text: `${prefix}${a}${ra + 1}:${b}${rb + 1}`, sheet, kind, rows: [ra, rb], cols: [DATA.c0, DATA.c1] };
    }
    const ra = rng.int(DATA.r0, DATA.r1);
    const ca = rng.int(DATA.c0, DATA.c1);
    if (kind === 'cell') {
        const [r$] = mixed(rng);
        const [c$] = mixed(rng);
        return { text: `${prefix}${c$}${letters(ca)}${r$}${ra + 1}`, sheet, kind, rows: [ra, ra], cols: [ca, ca] };
    }
    const near = !chance(rng, 1, 4);
    const rb = near ? Math.max(DATA.r0, Math.min(DATA.r1, ra + rng.int(-2, 2))) : rng.int(DATA.r0, DATA.r1);
    const cb = near ? Math.max(DATA.c0, Math.min(DATA.c1, ca + rng.int(-1, 1))) : rng.int(DATA.c0, DATA.c1);
    // the end away from the members free, the other anchored: `$` on the written end that is the lower (members above or
    // left) or the higher (below or right) one; equal ends take the pattern as written
    const crossing = (a: number, b: number, low: boolean): [string, string] => ((a < b || (a === b && chance(rng, 1, 2))) === low ? ['$', ''] : ['', '$']);
    const [ra$, rb$] = vertical ? crossing(ra, rb, side === 'up') : mixed(rng);
    const [ca$, cb$] = side && !vertical ? crossing(ca, cb, side === 'left') : mixed(rng);
    return { text: `${prefix}${ca$}${letters(ca)}${ra$}${ra + 1}:${cb$}${letters(cb)}${rb$}${rb + 1}`, sheet, kind, rows: [ra, rb], cols: [ca, cb] };
}

export interface GroupSpec {
    /** Four sheets (`s1`..`s4`): `s3` is named like a decoy of `s2`'s quoted name (R22A-A2). */
    sheets: NamedSheet[];
    /** The formula area of each sheet, by sheet id: one shared group (`g1`..`g4`). */
    cells: Map<string, FormulaCell[]>;
    array: boolean;
    /** Data cells inside the box of some member's ends moved and not moved, outside what any formula cell reads itself. */
    only: Array<{ sheet: string; r: number; c: number }>;
}

/**
 * One shared group in the formula area of `own`, its members all above, below, left or right of its formula cell or
 * anywhere (`side`); references drawn to cross for that side when `cross`; now and then a second cell of formula text
 * before it (R21A-A1) or a member whose `f` is a text but no formula after it (ASM-AD153: still a member).
 */
function group(rng: Rng, sheets: readonly NamedSheet[], own: string, si: string, side: Side | 'any', cross: boolean): FormulaCell[] {
    const area: Array<[number, number]> = [];
    for (let r = FORMULAS.r0; r <= FORMULAS.r1; r++) for (let c = FORMULAS.c0; c <= FORMULAS.c1; c++) area.push([r, c]);
    const fits = ([r, c]: [number, number], [pr, pc]: [number, number]) =>
        side === 'up' ? r < pr : side === 'down' ? r > pr : side === 'left' ? c < pc : side === 'right' ? c > pc : r !== pr || c !== pc;
    const homes = area.filter((p) => area.some((q) => fits(q, p)));
    const p = pick(rng, homes);
    const drawn = cross && side !== 'any' ? side : undefined;
    const refs = [crossingRef(rng, sheets, own, drawn)];
    if (chance(rng, 1, 2)) refs.push(crossingRef(rng, sheets, own, drawn));
    const f = refs.length === 1 ? `=SUM(${refs[0]!.text})` : `=SUM(${refs[0]!.text})+SUM(${refs[1]!.text})*2`;
    const cells: FormulaCell[] = [{ r: p[0], c: p[1], cell: { f, si }, refs }];
    const free = area.filter((q) => q[0] !== p[0] || q[1] !== p[1]);
    const take = (ok: (q: [number, number]) => boolean): [number, number] | undefined => {
        const xs = free.filter(ok);
        if (!xs.length) return undefined;
        const q = pick(rng, xs);
        free.splice(free.indexOf(q), 1);
        return q;
    };
    const before = (q: [number, number]) => q[0] < p[0] || (q[0] === p[0] && q[1] < p[1]);
    for (let k = rng.int(1, 3); k > 0; k--) {
        const q = take((x) => fits(x, p));
        if (q) cells.push({ r: q[0], c: q[1], cell: { si }, refs: [] });
    }
    if (chance(rng, 1, 3)) {
        // a member with text but no formula after the formula cell: one that took it for a formula would read by it
        const q = take((x) => !before(x) && fits(x, p));
        if (q) cells.push({ r: q[0], c: q[1], cell: { f: pick(rng, ['B1', 'H3', 'SUM(H1)', '=']), si }, refs: [] });
    }
    if (chance(rng, 1, 3)) {
        const q = take(before);
        if (q) {
            const second = crossingRef(rng, sheets, own);
            cells.push({ r: q[0], c: q[1], cell: { f: `=SUM(${second.text})`, si }, refs: [second] });
        }
    }
    return cells;
}

/**
 * RA3's workbook: four sheets, each with one shared group in its formula area reading its own sheet mostly; each group's
 * references drawn to cross two times in three, the members of those on the four sides one sheet each (a permutation),
 * the others' anywhere or on one side; an array most of the time (so that every write the read list judges read brings a
 * run, REQ-AD122). `only` lists the cells a member may read that no formula cell reads itself.
 */
export function genGroup(rng: Rng): GroupSpec {
    const [n2, n3] = pick(rng, OTHER_NAMES);
    const sheets: NamedSheet[] = [{ id: 's1', name: 'Tab1' }, { id: 's2', name: n2 }, { id: 's3', name: n3 }, { id: 's4', name: 'Tab4' }];
    const sides: Side[] = ['up', 'down', 'left', 'right'];
    for (let i = sides.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [sides[i], sides[j]] = [sides[j]!, sides[i]!];
    }
    const cells = new Map<string, FormulaCell[]>();
    sheets.forEach((s, i) => {
        const cross = !chance(rng, 1, 3);
        const side = cross ? sides[i]! : weighted(rng, [['any', 2], ['up', 1], ['left', 1], ['down', 1], ['right', 1]] as const);
        cells.set(s.id, group(rng, sheets, s.id, `g${i + 1}`, side, cross));
    });
    // what each formula cell reads itself (offset 0, exact), and the boxes the members may read
    const all = [...cells.values()].flat();
    const own = (sheet: string, r: number, c: number) => all.some((x) => x.refs.some((ref) => {
        if (ref.sheet !== sheet) return false;
        const inRows = ref.kind === 'cols' || (r >= Math.min(...ref.rows) && r <= Math.max(...ref.rows));
        const inCols = ref.kind === 'rows' || (c >= Math.min(...ref.cols) && c <= Math.max(...ref.cols));
        return inRows && inCols;
    }));
    const only = new Map<string, { sheet: string; r: number; c: number }>();
    for (const xs of cells.values()) {
        for (const x of computed(xs)) {
            if (x.dr === 0 && x.dc === 0) continue;
            for (const ref of x.refs) {
                const rows = ref.kind === 'cols' ? [DATA.r0, DATA.r1] : [ref.rows[0], ref.rows[0] + x.dr, ref.rows[1], ref.rows[1] + x.dr];
                const cols = ref.kind === 'rows' ? [DATA.c0, DATA.c1] : [ref.cols[0], ref.cols[0] + x.dc, ref.cols[1], ref.cols[1] + x.dc];
                for (let r = Math.max(DATA.r0, Math.min(...rows)); r <= Math.min(DATA.r1, Math.max(...rows)); r++) {
                    for (let c = Math.max(DATA.c0, Math.min(...cols)); c <= Math.min(DATA.c1, Math.max(...cols)); c++) {
                        if (!own(ref.sheet, r, c)) only.set(`${ref.sheet}!${r},${c}`, { sheet: ref.sheet, r, c });
                    }
                }
            }
        }
    }
    return { sheets, cells, array: !chance(rng, 1, 5), only: [...only.values()] };
}

/** Values for the data cells of a sheet: distinct per sheet (`base`), so that a read of the wrong sheet shows. */
export function dataCells(base: number): Record<number, Record<number, { v: number; t: number }>> {
    const out: Record<number, Record<number, { v: number; t: number }>> = {};
    for (let r = DATA.r0; r <= DATA.r1; r++) for (let c = DATA.c0; c <= DATA.c1; c++) (out[r] ??= {})[c] = { v: base + r * 10 + c, t: 2 };
    return out;
}
