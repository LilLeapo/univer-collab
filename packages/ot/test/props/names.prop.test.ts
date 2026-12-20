/**
 * Families "sheet-name-rule" and "case-insensitive-names" (2 fixed bugs each), under their common invariant: sheet
 * names are unique without regard to case (02 INV-M4), by the model's fold (REQ-M49), wherever a name is made: by a
 * concurrent rename or insertion (03 T-P3, with `dedupeName` keeping the result a valid name), by extraction
 * (REQ-M23, Univer's counter), by precheck (REQ-M30), and by the checker of the invariants.
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, JsonObject, Op } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { checkInvariants, checkTp1 } from '../../../testkit/src/check';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { NAME_POOL, newSheetRaw } from '../../../testkit/src/props/shapes';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { emptyBook, extractBook, extractSheet, foldName, precheck, sameName } from '../../src/index';

const SEED = propsSeed(20261220);

/** Names in a few spellings each, without regard to case; long ones near the limit, with a surrogate pair at the cut. */
const SPELLINGS: readonly (readonly string[])[] = [
    ['Data', 'DATA', 'data', 'dAtA'],
    ['ασ', 'ας', 'ΑΣ', 'Ας'],
    ['Straße', 'STRAßE'],
    ['L'.repeat(255), 'l'.repeat(255)],
    [`${'a'.repeat(249)}\u{10400}x`, `${'A'.repeat(249)}\u{10428}X`],
    [`${'😀'.repeat(127)}x`, `${'😀'.repeat(127)}X`],
    ['Σ'.repeat(254) + 'ς', 'σ'.repeat(255)],
    ['Plan', 'PLAN'],
];

const spelling = (rng: Rng): string => pick(rng, pick(rng, SPELLINGS));

/** A state of 2 to 4 visible sheets with distinct names (without regard to case). */
function namedState(rng: Rng): Book {
    const book = emptyBook();
    book.props.name = 'Book';
    const groups = [...SPELLINGS];
    for (let i = 0, n = rng.int(2, 4); i < n; i++) {
        const k = rng.int(0, groups.length - 1);
        const nm = pick(rng, groups[k]!);
        groups.splice(k, 1);
        book.sheets.set(`s${i + 1}`, extractSheet({ name: nm, rowCount: 4, columnCount: 4, hidden: 0 }));
        book.order.push(`s${i + 1}`);
    }
    return book;
}

/** An operation giving a sheet a name: a rename of an existing sheet or a new sheet, with a name from the spellings. */
function naming(rng: Rng, book: Book, nm: string): Op {
    if (chance(rng, 1, 2)) return { t: 'sheet.set', sheet: pick(rng, book.order), props: { name: nm } };
    const id = pick(rng, ['n1', 'n2']);
    return { t: 'sheet.insert', sheet: id, index: rng.int(0, book.order.length), raw: newSheetRaw(rng, id, nm) };
}

describe(`names: concurrent names (seed ${SEED})`, () => {
    it('T-P3 / T-0 / T-2 / INV-M4: two concurrent operations that give names equal without regard to case (renames, insertions, names of 255 code units) converge to valid operations and distinct names', () => {
        let converged = 0;
        check(
            SEED,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const S = namedState(rng);
                const group = pick(rng, SPELLINGS);
                const a = naming(rng, S, pick(rng, group));
                let b = naming(rng, S, pick(rng, group));
                if (a.t === 'sheet.insert' && b.t === 'sheet.insert' && a.sheet === b.sheet) b = { ...b, sheet: a.sheet === 'n1' ? 'n2' : 'n1', raw: { ...b.raw } };
                if (b.t === 'sheet.insert' && a.t === 'sheet.insert') b = { ...b, raw: newSheetRaw(rng, b.sheet, (b.raw as JsonObject).name as string) };
                if (precheck(S, a) !== null || precheck(S, b) !== null) return;
                const r = checkTp1(S, [a], [b]);
                if (!r.ok && r.reason.startsWith('generator:')) return;
                holds(r.ok, 'T-P3 / T-0 / T-2 / INV-M4', () => `${r.ok ? '' : `${r.reason} ${(r.detail ?? '').slice(0, 1200)}`}; a=${show(a, 800)} b=${show(b, 800)}`);
                if (!r.conflict) converged++;
            })
        );
        holds(converged > 500, 'generator', () => `only ${converged} pairs converged`);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Extraction (REQ-M23), written from the spec's pseudo-code
// ---------------------------------------------------------------------------------------------------------------

function specWithCounter(base: string, n: number): string {
    const suffix = String(n);
    let cut = Math.min(base.length, 255 - suffix.length);
    if (cut < base.length) {
        const high = base.charCodeAt(cut - 1);
        if (high >= 0xd800 && high <= 0xdbff) cut--;
    }
    return base.slice(0, cut) + suffix;
}

function specNames(sheets: JsonObject): Map<string, string> {
    const taken = new Set<string>();
    const names = new Map<string, string>();
    let count = 1;
    for (const id of Object.keys(sheets)) {
        const raw = sheets[id];
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
        const n = (raw as JsonObject).name;
        const base = typeof n === 'string' && n.length >= 1 && n.length <= 255 ? n : 'Sheet1';
        let name = base;
        while (taken.has(foldName(name))) name = specWithCounter(base, count++);
        taken.add(foldName(name));
        names.set(id, name);
    }
    return names;
}

describe(`names: extraction and checks (seed ${SEED})`, () => {
    it('REQ-M23 / INV-M4: extractBook names the sheets of a snapshot as Univer does: in key order, a name taken without regard to case gets the workbook\'s counter, cut to stay a valid name', () => {
        check(
            SEED + 1,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const sheets: JsonObject = {};
                for (let i = 0, n = rng.int(1, 6); i < n; i++) {
                    const raw: JsonObject = { rowCount: 3, columnCount: 3 };
                    const k = rng.int(0, 9);
                    if (k < 7) raw.name = spelling(rng);
                    else if (k === 7) raw.name = pick(rng, ['Sheet1', 'sheet1', 'SHEET12']);
                    else if (k === 8) raw.name = pick(rng, NAME_POOL);
                    // k === 9: no name, which is "Sheet1"
                    sheets[pick(rng, ['a', 'b', 'c', 'd', 'e', 'f', '1', '2'])] = raw;
                }
                const book = extractBook({ sheets });
                const want = specNames(sheets);
                for (const [id, nm] of want) {
                    const got = book.sheets.get(id)?.props.name;
                    holds(got === nm, 'REQ-M23', () => `sheet ${id} is named ${show(got)}, the spec names it ${show(nm)}; sheets ${show(Object.fromEntries(Object.entries(sheets).map(([k, v]) => [k, (v as JsonObject).name ?? null])))}`);
                }
                const folds = book.order.map((id) => foldName(book.sheets.get(id)!.props.name as string));
                holds(new Set(folds).size === folds.length, 'INV-M4', () => `two sheets share a name: ${show(book.order.map((id) => book.sheets.get(id)!.props.name))}`);
            })
        );
    });

    it('REQ-M30 / INV-M4: precheck turns down a rename or insertion exactly when another sheet has the name without regard to case, and the checker of the invariants turns down a state where two sheets have one', () => {
        check(
            SEED + 2,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const S = namedState(rng);
                const nm = chance(rng, 1, 2) ? pick(rng, SPELLINGS.find((grp) => grp.some((x) => sameName(x, S.sheets.get(pick(rng, S.order))!.props.name as string))) ?? SPELLINGS[0]!) : spelling(rng);
                const op = naming(rng, S, nm);
                const except = op.t === 'sheet.set' ? op.sheet : '';
                const isTaken = S.order.some((id) => id !== except && foldName(S.sheets.get(id)!.props.name as string) === foldName(nm));
                const why = precheck(S, op);
                if (op.t === 'sheet.insert' && why !== null && why !== 'sheet name already in use') return;
                holds((why === 'sheet name already in use') === isTaken, 'REQ-M30 / INV-M4', () => `precheck of ${show(op, 600)} gave ${show(why)}; the name is taken without regard to case: ${isTaken}; names ${show(S.order.map((id) => S.sheets.get(id)!.props.name))}`);
                // a state with two names that differ only in case is not valid (built directly, as no valid operation reaches it)
                const twin = emptyBook();
                const group = pick(rng, SPELLINGS.filter((grp) => grp.length > 1));
                const [x, y] = [group[0]!, group[1]!];
                twin.sheets.set('s1', extractSheet({ name: x, rowCount: 3, columnCount: 3, hidden: 0 }));
                twin.sheets.set('s2', extractSheet({ name: y, rowCount: 3, columnCount: 3, hidden: 0 }));
                twin.order.push('s1', 's2');
                // the checker names INV-M4 (it would also see that normalizeBook renames one, a different finding)
                const inv = checkInvariants(twin);
                holds(inv === 'two sheets share a name', 'INV-M4', () => `checkInvariants gave ${show(inv)} for two sheets named ${show(x)} and ${show(y)}`);
            })
        );
    });

    it('REQ-M49: the fold is, code point by code point, the lowercase mapping with ς as σ (and U+0130 as i + U+0307): spellings that differ only so are one name, and fold(a + b) = fold(a) + fold(b)', () => {
        const LETTERS = ['A', 'a', 'Z', 'z', 'ä', 'Ä', 'é', 'É', 'ς', 'σ', 'Σ', 'Ω', 'ω', 'Ж', 'ж', 'ſ', 's', 'S', 'İ', 'I', 'i', '\u0307', '1', ' ', '\u{10400}', '\u{10428}'];
        /** 02 REQ-M49's definition, for code points whose lowercase mapping this engine and Unicode 15.0 agree on */
        const specFold = (x: string): string => [...x].map((c) => (c === 'ς' ? 'σ' : c === 'İ' ? 'i\u0307' : c.toLowerCase())).join('');
        const respell = (c: string, rng: Rng): string => (c === 'ς' || c === 'σ' || c === 'Σ' ? pick(rng, ['ς', 'σ', 'Σ']) : pick(rng, [c, c.toUpperCase().length === c.length ? c.toUpperCase() : c, c.toLowerCase().length === c.length ? c.toLowerCase() : c]));
        check(
            SEED + 3,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const word = Array.from({ length: rng.int(1, 8) }, () => pick(rng, LETTERS));
                const a = word.join('');
                const b = word.map((c) => respell(c, rng)).join('');
                holds(foldName(a) === specFold(a) && foldName(b) === specFold(b), 'REQ-M49', () => `fold(${show(a)}) = ${show(foldName(a))}, fold(${show(b)}) = ${show(foldName(b))}; the definition gives ${show(specFold(a))} and ${show(specFold(b))}`);
                holds(sameName(a, b) === (specFold(a) === specFold(b)), 'REQ-M49', () => `sameName(${show(a)}, ${show(b)}) is ${sameName(a, b)}`);
                const cut = rng.int(0, word.length);
                const left = word.slice(0, cut).join('');
                const right = word.slice(cut).join('');
                holds(foldName(a) === foldName(left) + foldName(right), 'REQ-M49', () => `fold(${show(a)}) = ${show(foldName(a))}, but the folds of ${show(left)} and ${show(right)} are ${show(foldName(left))} and ${show(foldName(right))}`);
            })
        );
    });
});
