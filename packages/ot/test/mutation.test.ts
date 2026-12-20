/**
 * Do the tests test? (spec 09 §6)
 *
 * Each mutant below is the real transform with ONE rule deliberately broken. The convergence checker must
 * reject every one of them within a bounded number of random cases. A mutant that survives means the
 * generators or the checker have a blind spot, which is a defect of the test suite.
 */
import type { Op, PairTransform, TransformResult } from '../src/index';
import { describe, expect, it } from 'vitest';
import { sweepTp1 } from '../../testkit/src/fuzz';
import type { GenOptions } from '../../testkit/src/gen';
import { FAMILIES } from '../../testkit/src/gen';
import { createTransformSeq, isStructOp, rectsIntersect, sheetOf, sheetTakenOutOfView, transform, validateOp } from '../src/index';
import { MUST_NOT_CONFLICT, R2_BAD_OPS } from './cases';

const same = (a: Op, b: Op): TransformResult => ({ a1: [a], b1: [b] });
const sameSheet = (a: Op, b: Op): boolean => sheetOf(a) !== undefined && sheetOf(a) === sheetOf(b);
const isIns = (o: Op): o is Extract<Op, { t: 'rows.insert' | 'cols.insert' }> => o.t === 'rows.insert' || o.t === 'cols.insert';
const isRem = (o: Op): o is Extract<Op, { t: 'rows.remove' | 'cols.remove' }> => o.t === 'rows.remove' || o.t === 'cols.remove';
const axis = (o: Op): string => o.t.slice(0, 4);

interface Mutant {
    name: string;
    /** generator profile for rules that the default mix reaches too rarely to rely on */
    gen?: GenOptions;
    /** when this holds the mutant answers instead of the real transform */
    when: (a: Op, b: Op) => boolean;
    then: (a: Op, b: Op) => TransformResult;
}

/** mostly sheet-level operations: visibility, names, the sheet list */
const SHEETS: GenOptions = { weights: { 'cells.set': 4, 'rows.set': 0, 'cols.set': 0, 'merges.add': 0, 'merges.remove': 0, 'rows.insert': 1, 'cols.insert': 0, 'rows.remove': 1, 'cols.remove': 0, 'rows.move': 0, 'cols.move': 0, 'sheet.insert': 6, 'sheet.remove': 8, 'sheet.move': 4, 'sheet.set': 30, 'book.set': 1, 'opaque': 0, 'exclusive': 0 } };

/** mostly plugin data and structure: workbook-wide and sheet-scoped opaque operations meet row/column changes */
const PLUGINS: GenOptions = { weights: { 'cells.set': 4, 'rows.set': 0, 'cols.set': 0, 'merges.add': 0, 'merges.remove': 0, 'rows.insert': 6, 'cols.insert': 6, 'rows.remove': 6, 'cols.remove': 6, 'rows.move': 0, 'cols.move': 0, 'sheet.insert': 1, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, 'opaque': 30, 'exclusive': 0 } };
/** exclusive operations, mostly sheet-scoped, among cell edits */
const EXCLUSIVE: GenOptions = { weights: { 'cells.set': 4, 'rows.set': 0, 'cols.set': 0, 'merges.add': 0, 'merges.remove': 0, 'rows.insert': 0, 'cols.insert': 0, 'rows.remove': 0, 'cols.remove': 0, 'rows.move': 0, 'cols.move': 0, 'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, 'opaque': 0, 'exclusive': 20 } };
/** row properties only */
const ROW_PROPS: GenOptions = { weights: { 'cells.set': 2, 'rows.set': 30, 'cols.set': 4, 'merges.add': 0, 'merges.remove': 0, 'rows.insert': 1, 'cols.insert': 0, 'rows.remove': 1, 'cols.remove': 0, 'rows.move': 0, 'cols.move': 0, 'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, 'opaque': 0, 'exclusive': 0 } };

const hiddenOf = (o: Op): unknown => (o.t === 'sheet.set' ? o.props.hidden : undefined);
const newName = (o: Op): unknown => (o.t === 'sheet.set' ? o.props.name : o.t === 'sheet.insert' ? o.raw.name : undefined);
const differInCaseOnly = (x: unknown, y: unknown): boolean => typeof x === 'string' && typeof y === 'string' && x !== y && x.toLowerCase() === y.toLowerCase();

const mutants: Mutant[] = [
    { name: 'cells.set x cells.set: no last-writer-wins', when: (a, b) => a.t === 'cells.set' && b.t === 'cells.set' && sameSheet(a, b), then: same },
    { name: 'rows.set x rows.set: no last-writer-wins', when: (a, b) => a.t === 'rows.set' && b.t === 'rows.set' && sameSheet(a, b), then: same },
    { name: 'cols.set x cols.set: no last-writer-wins', when: (a, b) => a.t === 'cols.set' && b.t === 'cols.set' && sameSheet(a, b), then: same },
    { name: 'sheet.set x sheet.set: no last-writer-wins', when: (a, b) => a.t === 'sheet.set' && b.t === 'sheet.set' && sameSheet(a, b), then: same },
    { name: 'book.set x book.set: no last-writer-wins', when: (a, b) => a.t === 'book.set' && b.t === 'book.set', then: same },
    { name: 'structure x cells.set: cells are not remapped', when: (a, b) => sameSheet(a, b) && ((isStructOp(a) && b.t === 'cells.set') || (a.t === 'cells.set' && isStructOp(b))), then: same },
    { name: 'structure x rows/cols.set: properties are not remapped', when: (a, b) => sameSheet(a, b) && ((isStructOp(a) && (b.t === 'rows.set' || b.t === 'cols.set')) || ((a.t === 'rows.set' || a.t === 'cols.set') && isStructOp(b))), then: same },
    { name: 'structure x merges: rectangles are not adjusted', when: (a, b) => sameSheet(a, b) && ((isStructOp(a) && b.t.startsWith('merges.')) || (a.t.startsWith('merges.') && isStructOp(b))), then: same },
    {
        name: 'insert x insert: second is never shifted',
        when: (a, b) => isIns(a) && isIns(b) && sameSheet(a, b) && axis(a) === axis(b),
        then: (a, b) => {
            const r = transform(a, b);
            return { a1: r.a1!, b1: [b] };
        },
    },
    {
        name: 'insert x insert: same gap, neither side shifts (second ends up in front)',
        when: (a, b) => isIns(a) && isIns(b) && sameSheet(a, b) && axis(a) === axis(b) && a.at === b.at,
        then: same,
    },
    {
        name: 'insert x insert: same gap, both sides shift',
        when: (a, b) => isIns(a) && isIns(b) && sameSheet(a, b) && axis(a) === axis(b) && a.at === b.at,
        then: (a, b) => ({ a1: [{ ...a, at: (a as { at: number }).at + (b as { n: number }).n } as Op], b1: transform(a, b).b1! }),
    },
    {
        name: 'insert inside a removed range: removal is not split',
        when: (a, b) => sameSheet(a, b) && axis(a) === axis(b) && ((isIns(a) && isRem(b) && a.at > b.at && a.at < b.at + b.n) || (isRem(a) && isIns(b) && b.at > a.at && b.at < a.at + a.n)),
        then: (a, b) => {
            const r = transform(a, b);
            return isIns(a) ? { a1: r.a1!, b1: [b] } : { a1: [a], b1: r.b1! };
        },
    },
    {
        name: 'insert inside a removed range: split applied low part first',
        when: (a, b) => sameSheet(a, b) && axis(a) === axis(b) && isIns(a) && isRem(b) && a.at > b.at && a.at < b.at + b.n,
        then: (a, b) => {
            const r = transform(a, b);
            return { a1: r.a1!, b1: [...r.b1!].reverse() };
        },
    },
    {
        name: 'insert x remove: removal after the insert is not shifted',
        when: (a, b) => sameSheet(a, b) && axis(a) === axis(b) && isIns(a) && isRem(b) && a.at <= b.at,
        then: same,
    },
    {
        name: 'remove x remove: overlap is removed twice',
        when: (a, b) => isRem(a) && isRem(b) && sameSheet(a, b) && axis(a) === axis(b),
        then: same,
    },
    {
        name: 'remove x remove: first is not shifted by an earlier disjoint removal',
        when: (a, b) => isRem(a) && isRem(b) && sameSheet(a, b) && axis(a) === axis(b) && b.at + b.n <= a.at,
        then: (a, b) => ({ a1: [a], b1: transform(a, b).b1! }),
    },
    { name: 'move x insert on one axis is allowed through', when: (a, b) => sameSheet(a, b) && axis(a) === axis(b) && ((a.t.endsWith('.move') && isIns(b)) || (isIns(a) && b.t.endsWith('.move'))), then: same },
    { name: 'move x remove on one axis is allowed through', when: (a, b) => sameSheet(a, b) && axis(a) === axis(b) && ((a.t.endsWith('.move') && isRem(b)) || (isRem(a) && b.t.endsWith('.move'))), then: same },
    { name: 'move x move on one axis is allowed through', when: (a, b) => sameSheet(a, b) && a.t === b.t && (a.t === 'rows.move' || a.t === 'cols.move'), then: same },
    {
        name: 'merges.add x merges.add: overlapping merges both kept',
        when: (a, b) => a.t === 'merges.add' && b.t === 'merges.add' && sameSheet(a, b) && a.rects.some((r) => b.rects.some((q) => rectsIntersect(r, q))),
        then: same,
    },
    { name: 'merges.remove x merges.remove: double removal kept', when: (a, b) => a.t === 'merges.remove' && b.t === 'merges.remove' && sameSheet(a, b), then: same },
    { name: 'sheet.insert x sheet.insert: second is never shifted', when: (a, b) => a.t === 'sheet.insert' && b.t === 'sheet.insert' && a.sheet !== b.sheet, then: (a, b) => ({ a1: transform(a, b).a1!, b1: [b] }) },
    { name: 'sheet.insert x sheet.insert: same id allowed', when: (a, b) => a.t === 'sheet.insert' && b.t === 'sheet.insert' && a.sheet === b.sheet, then: same },
    { name: 'sheet.insert x sheet.remove: indexes not adjusted', when: (a, b) => (a.t === 'sheet.insert' && b.t === 'sheet.remove') || (a.t === 'sheet.remove' && b.t === 'sheet.insert'), then: same },
    { name: 'sheet.remove x sheet.remove of different sheets allowed', when: (a, b) => a.t === 'sheet.remove' && b.t === 'sheet.remove' && a.sheet !== b.sheet, then: same },
    { name: 'sheet.remove x same sheet removed twice', when: (a, b) => a.t === 'sheet.remove' && b.t === 'sheet.remove' && a.sheet === b.sheet, then: same },
    { name: 'sheet.remove: operations on the removed sheet are kept', when: (a, b) => (a.t === 'sheet.remove' && b.t !== 'sheet.remove' && sheetOf(b) === a.sheet) || (b.t === 'sheet.remove' && a.t !== 'sheet.remove' && sheetOf(a) === b.sheet), then: same },
    {
        name: 'two different sheets hidden concurrently allowed',
        gen: SHEETS,
        when: (a, b) => a.t === 'sheet.set' && b.t === 'sheet.set' && a.sheet !== b.sheet && !!a.props.hidden && !!b.props.hidden,
        then: (a, b) => ({ a1: [a], b1: [b] }),
    },
    {
        name: 'hide one sheet while another is deleted allowed',
        gen: SHEETS,
        when: (a, b) => (a.t === 'sheet.set' && !!a.props.hidden && b.t === 'sheet.remove' && a.sheet !== b.sheet) || (b.t === 'sheet.set' && !!b.props.hidden && a.t === 'sheet.remove' && a.sheet !== b.sheet),
        then: same,
    },
    { name: 'sheet.move x sheet.move allowed', when: (a, b) => a.t === 'sheet.move' && b.t === 'sheet.move' && a.sheet !== b.sheet, then: same },
    { name: 'sheet.move x sheet.insert allowed', when: (a, b) => (a.t === 'sheet.move' && b.t === 'sheet.insert') || (a.t === 'sheet.insert' && b.t === 'sheet.move'), then: same },
    { name: 'sheet.move x sheet.remove of another sheet allowed', when: (a, b) => (a.t === 'sheet.move' && b.t === 'sheet.remove' && a.sheet !== b.sheet) || (a.t === 'sheet.remove' && b.t === 'sheet.move' && a.sheet !== b.sheet), then: same },
    {
        name: 'renames to one name are not disambiguated',
        gen: SHEETS,
        when: (a, b) => a.t === 'sheet.set' && b.t === 'sheet.set' && a.sheet !== b.sheet && typeof a.props.name === 'string' && a.props.name === b.props.name,
        then: same,
    },
    {
        name: 'new sheet and rename to one name are not disambiguated',
        when: (a, b) => (a.t === 'sheet.insert' && b.t === 'sheet.set' && a.raw.name === b.props.name) || (a.t === 'sheet.set' && b.t === 'sheet.insert' && b.raw.name === a.props.name),
        then: same,
    },
    // T-P3 as it was before R3T-6: names compared with regard to case
    {
        name: 'renames to names that differ only in case are not disambiguated (R3T-6)',
        gen: { ...SHEETS, wide: true },
        when: (a, b) => a.t === 'sheet.set' && b.t === 'sheet.set' && a.sheet !== b.sheet && differInCaseOnly(a.props.name, b.props.name),
        then: same,
    },
    {
        name: 'a new sheet and a sheet or rename whose names differ only in case are not disambiguated (R3T-6)',
        gen: { ...SHEETS, wide: true },
        when: (a, b) => (a.t === 'sheet.insert' || b.t === 'sheet.insert') && (a.t === 'sheet.insert' || a.t === 'sheet.set') && (b.t === 'sheet.insert' || b.t === 'sheet.set') && a.sheet !== b.sheet && differInCaseOnly(newName(a), newName(b)),
        then: (a, b) => {
            if (a.t !== 'sheet.insert' || b.t !== 'sheet.insert') return same(a, b);
            // two new sheets: the list positions as T-L1 gives them, the names as written
            const r = transform(a, { ...b, raw: { ...b.raw, name: '\u0000unique' } });
            const b1 = r.b1![0] as Extract<Op, { t: 'sheet.insert' }>;
            return { a1: r.a1!, b1: [{ ...b1, raw: { ...b1.raw, name: b.raw.name! } }] };
        },
    },
    { name: 'opaque x opaque of one family and sheet allowed', when: (a, b) => a.t === 'opaque' && b.t === 'opaque' && a.family === b.family && a.sheet === b.sheet, then: same },
    { name: 'opaque x structure of its sheet allowed', when: (a, b) => (a.t === 'opaque' && isStructOp(b) && a.sheet === b.sheet) || (isStructOp(a) && b.t === 'opaque' && a.sheet === b.sheet), then: same },
    { name: 'exclusive x cells.set on its sheet allowed', when: (a, b) => (a.t === 'exclusive' && b.t === 'cells.set' && a.sheet === b.sheet) || (a.t === 'cells.set' && b.t === 'exclusive' && a.sheet === b.sheet), then: same },
    { name: 'exclusive x structure on its sheet allowed', when: (a, b) => (a.t === 'exclusive' && isStructOp(b) && a.sheet === b.sheet) || (isStructOp(a) && b.t === 'exclusive' && a.sheet === b.sheet), then: same },
    { name: 'exclusive x exclusive on one sheet allowed', gen: EXCLUSIVE, when: (a, b) => a.t === 'exclusive' && b.t === 'exclusive' && a.sheet === b.sheet, then: same },
    { name: 'workbook-wide exclusive x cells.set allowed', when: (a, b) => (a.t === 'exclusive' && a.sheet === undefined && b.t === 'cells.set') || (b.t === 'exclusive' && b.sheet === undefined && a.t === 'cells.set'), then: same },
    { name: 'workbook-wide exclusive x sheet.set allowed', when: (a, b) => (a.t === 'exclusive' && a.sheet === undefined && b.t === 'sheet.set') || (b.t === 'exclusive' && b.sheet === undefined && a.t === 'sheet.set'), then: same },
    // R2T-8 / R2T-9: mutants that survived the whole suite in review r2-ot (.review-scratch/r2-ot/mut/mut-index.ts)
    {
        name: 'tv1-ignores-hidden-2: T-V1 forgets that hidden 2 also takes a sheet out of view',
        gen: SHEETS,
        when: (a, b) => (hiddenOf(a) === 2 || hiddenOf(b) === 2) && sheetTakenOutOfView(a) !== undefined && sheetTakenOutOfView(b) !== undefined && sheetTakenOutOfView(a) !== sheetTakenOutOfView(b),
        then: same,
    },
    {
        name: 'book-opaque-x-insert-remove-allowed: workbook-wide plugin data commutes with row/column inserts and removals',
        gen: PLUGINS,
        when: (a, b) => {
            const op = a.t === 'opaque' ? a : b.t === 'opaque' ? b : undefined;
            const o = op === a ? b : a;
            return !!op && op.t === 'opaque' && op.sheet === undefined && isStructOp(o) && !o.t.endsWith('.move');
        },
        then: same,
    },
    {
        name: 'opaque-book-x-sheet-other-sheet-allowed: one family, workbook-wide x sheet-scoped on a sheet other than s1',
        gen: PLUGINS,
        when: (a, b) => a.t === 'opaque' && b.t === 'opaque' && a.family === b.family && (a.sheet === undefined) !== (b.sheet === undefined) && (a.sheet ?? b.sheet) !== 's1',
        then: same,
    },
    {
        name: 'rowprops-coarse-lww-rare-keys: a row entry of first with ia/s/custom is dropped whole when second touches that row',
        gen: ROW_PROPS,
        when: (a, b) => a.t === 'rows.set' && b.t === 'rows.set' && a.sheet === b.sheet && Object.values(a.rows).some((p) => Object.keys(p).some((k) => ['ia', 's', 'custom'].includes(k))),
        then: (a, b) => {
            const ar = (a as Extract<Op, { t: 'rows.set' }>).rows;
            const br = (b as Extract<Op, { t: 'rows.set' }>).rows;
            const rows: typeof ar = {};
            for (const i of Object.keys(ar)) if (!(i in br)) rows[i] = ar[i]!;
            return { a1: Object.keys(rows).length ? [{ ...(a as Extract<Op, { t: 'rows.set' }>), rows }] : [], b1: [b] };
        },
    },
];

/**
 * Over-conflicts cannot break TP1, so the convergence checker cannot see them (R2T-10). They are killed by the table
 * of pairs that must be transformed.
 */
const overConflicts: Mutant[] = [
    {
        name: 'overconflict-disjoint-merges: two disjoint merges.add on one sheet conflict',
        when: (a, b) => a.t === 'merges.add' && b.t === 'merges.add' && a.sheet === b.sheet && !a.rects.some((r) => b.rects.some((q) => rectsIntersect(r, q))),
        then: (a, b) => ({ conflict: { rule: 'MUT', a: a.t, b: b.t, reason: 'mutant' } }),
    },
];

/** Validation mutants are killed by the table of malformed operations. */
const validationMutants: { name: string; validate: (op: unknown) => string | null }[] = [
    {
        name: 'validate-long-names-accepted: names longer than 255 characters are accepted',
        validate: (op) => {
            const o = op as Op;
            const families = new Set<string>(FAMILIES);
            if (o && typeof o === 'object' && o.t === 'sheet.set' && typeof o.props?.name === 'string' && o.props.name.length > 255) return validateOp({ ...o, props: { ...o.props, name: 'x' } }, { families });
            if (o && typeof o === 'object' && o.t === 'sheet.insert' && typeof o.raw?.name === 'string' && o.raw.name.length > 255) return validateOp({ ...o, raw: { ...o.raw, name: 'x' } }, { families });
            return validateOp(op, { families });
        },
    },
];

describe('mutants are killed', () => {
    for (const m of mutants) {
        // `sweepTp1` runs the cases of one `fuzzTp1` call and lets the worker answer the runner between chunks (D4 of round 5)
        it(m.name, async () => {
            let used = 0;
            const pair: PairTransform = (a, b) => {
                if (m.when(a, b)) {
                    used++;
                    return m.then(a, b);
                }
                return transform(a, b);
            };
            const { failure, stats } = await sweepTp1({ seed: 99, runs: 60000, maxLen: 4, xform: createTransformSeq(pair), save: false, gen: m.gen }, 1000);
            expect(used, 'the mutated rule was never exercised').toBeGreaterThan(0);
            expect(failure, `mutant survived ${stats.cases} cases (rule used ${used} times)`).toBeDefined();
        });
    }
    for (const m of overConflicts) {
        it(m.name, () => {
            const pair: PairTransform = (a, b) => (m.when(a, b) ? m.then(a, b) : transform(a, b));
            const caught = MUST_NOT_CONFLICT.filter(([, , a, b]) => pair(a, b).conflict !== undefined || pair(b, a).conflict !== undefined);
            expect(caught.length, 'no pair of the no-conflict table notices the mutant').toBeGreaterThan(0);
        });
    }
    for (const m of validationMutants) {
        it(m.name, () => {
            const caught = R2_BAD_OPS.filter(([, op]) => m.validate(op) === null);
            expect(caught.length, 'no malformed operation of the table notices the mutant').toBeGreaterThan(0);
        });
    }
});
