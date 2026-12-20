/**
 * Family "transform-rule" (6 fixed bugs): the pair rules and the grid of the transform keep TP1 (03 T-0, 08 INV-2) and
 * validity (03 T-2, 08 INV-3) on the cases each rule is for. Each property draws a state and two concurrent sequences
 * valid on it from one of a few scenarios that make the rule's case likely (concurrent merges over the same cells,
 * removing a merge both sides remove, moving and removing one sheet, hiding or removing sheets down to one visible,
 * writing one cell's text group from both sides, sequences long enough for the grid), and checks the whole result
 * with `checkTp1` (both orders, every operation precheck-valid where it lands, the invariants of 02 §2.6 after
 * convergence, the server's path).
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, Json, JsonObject, Op, PropsPatch } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { checkTp1 } from '../../../testkit/src/check';
import { genBook, genSeq, type GenOptions } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { applied, applyOp, canon, emptyBook, extractSheet, flattenStyle, transformSeq, validateOp } from '../../src/index';

const SEED = propsSeed(20261217);
const FAMILIES = { families: new Set(['cf', 'dv']) };

const ONLY = (w: Partial<Record<Op['t'], number>>): GenOptions => ({
    weights: {
        'cells.set': 0, 'rows.set': 0, 'cols.set': 0, 'merges.add': 0, 'merges.remove': 0, 'rows.insert': 0, 'cols.insert': 0, 'rows.remove': 0, 'cols.remove': 0,
        'rows.move': 0, 'cols.move': 0, 'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, opaque: 0, exclusive: 0, ...w,
    },
});

/** A state with merges on small sheets: rectangles of two sides meet often. */
function mergedBook(rng: Rng): Book {
    const book = genBook(rng);
    // genSeq gives operations valid one after the other on the state
    for (const op of genSeq(rng, book, rng.int(0, 6), ONLY({ 'merges.add': 1 }))) applyOp(book, op);
    return book;
}

/** A state of 2 to 4 sheets, of which `visible` are visible (at least 1). */
function sheetsBook(rng: Rng, visible?: number): Book {
    const book = emptyBook();
    book.props.name = 'Book';
    const n = rng.int(2, 4);
    const shown = visible ?? rng.int(1, n);
    for (let i = 0; i < n; i++) {
        const id = `s${i + 1}`;
        book.sheets.set(id, extractSheet({ name: `Tab${i + 1}`, rowCount: 4, columnCount: 4, hidden: i < shown ? 0 : rng.int(1, 2) }));
        book.order.push(id);
    }
    // the visible ones anywhere in the list
    for (let i = book.order.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [book.order[i], book.order[j]] = [book.order[j]!, book.order[i]!];
    }
    return book;
}

/** A text group in normal form (02 REQ-M35): some of a text colour and the decorations, as `flattenStyle` makes it. */
function textGroup(rng: Rng): Json {
    const style: JsonObject = {};
    if (chance(rng, 2, 3)) style.cl = { rgb: pick(rng, ['#111', '#f00', '#0f0']) };
    for (const d of ['ul', 'st', 'ol']) if (chance(rng, 1, 2)) style[d] = { s: 1 };
    if (Object.keys(style).length === 0) style.ul = { s: 1 };
    const flat = flattenStyle(style) as PropsPatch;
    return flat.$tx!;
}

/** cells.set ops on the cells (r, c) of `cells`, each writing a text group and maybe other entries. */
function textWrites(rng: Rng, sheet: string, cells: readonly [number, number][]): Op {
    const patch: { [r: string]: { [c: string]: { s: PropsPatch } } } = {};
    for (const [r, c] of cells) {
        const s: PropsPatch = { $tx: textGroup(rng) };
        if (chance(rng, 1, 3)) s.bl = 1;
        (patch[String(r)] ??= {})[String(c)] = { s };
    }
    return { t: 'cells.set', sheet, cells: patch };
}

type Scenario = 'merges' | 'sheets' | 'visible' | 'text' | 'grid';
const SCENARIOS: readonly Scenario[] = ['merges', 'sheets', 'visible', 'text', 'grid'];

/** A state and two sequences valid on it, for `scenario`. */
function draw(rng: Rng, scenario: Scenario): { S: Book; A: Op[]; B: Op[] } {
    switch (scenario) {
        case 'merges': {
            const S = mergedBook(rng);
            const w = ONLY({ 'merges.add': 6, 'merges.remove': 5, 'cells.set': 1, 'rows.insert': 1, 'cols.remove': 1 });
            return { S, A: genSeq(rng, S, rng.int(1, 3), w), B: genSeq(rng, S, rng.int(1, 3), w) };
        }
        case 'sheets': {
            const S = sheetsBook(rng);
            const w = ONLY({ 'sheet.move': 5, 'sheet.remove': 5, 'sheet.insert': 2, 'sheet.set': 2, 'cells.set': 1 });
            return { S, A: genSeq(rng, S, rng.int(1, 3), w), B: genSeq(rng, S, rng.int(1, 3), w) };
        }
        case 'visible': {
            const S = sheetsBook(rng, chance(rng, 2, 3) ? 2 : 3);
            const shown = S.order.filter((id) => S.sheets.get(id)!.props.hidden === 0);
            const outOfView = (id: string): Op => (chance(rng, 1, 2) ? { t: 'sheet.set', sheet: id, props: { hidden: pick(rng, [1, 2]) } } : { t: 'sheet.remove', sheet: id, index: S.order.indexOf(id) });
            const a = pick(rng, shown);
            const b = chance(rng, 3, 4) ? pick(rng, shown.filter((x) => x !== a)) : a;
            const A = [outOfView(a)];
            const B = [outOfView(b)];
            // and maybe a second one on one side, where it is valid
            if (chance(rng, 1, 3)) A.push(...genSeq(rng, applied(S, A), 1, ONLY({ 'sheet.set': 2, 'sheet.remove': 2, 'cells.set': 1 })));
            return { S, A, B };
        }
        case 'text': {
            const S = genBook(rng);
            const id = S.order[0]!;
            const sh = S.sheets.get(id)!;
            const cells: [number, number][] = [];
            for (let k = rng.int(1, 3); k > 0; k--) cells.push([rng.int(0, Math.min(2, sh.rowCount - 1)), rng.int(0, Math.min(2, sh.colCount - 1))]);
            const A = [textWrites(rng, id, cells)];
            const B = [textWrites(rng, id, chance(rng, 1, 2) ? cells : cells.slice(0, 1))];
            return { S, A, B };
        }
        default: {
            const S = genBook(rng);
            return { S, A: genSeq(rng, S, rng.int(2, 5)), B: genSeq(rng, S, rng.int(1, 5)) };
        }
    }
}

describe(`transform-rule: TP1 and validity on the rules' own cases (seed ${SEED})`, () => {
    it('T-0 / INV-2 / T-2 / INV-3 / T-4 (T-M2, T-M3, T-L5, T-V1, T-C1): two concurrent sequences valid on a state converge, every transformed operation is valid where it lands, and the state after them satisfies INV-M1..INV-M6', () => {
        const seen: Record<string, { converged: number; conflicts: number; skipped: number }> = {};
        check(
            SEED,
            1200,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const scenario = pick(rng, SCENARIOS);
                const tally = (seen[scenario] ??= { converged: 0, conflicts: 0, skipped: 0 });
                const { S, A, B } = draw(rng, scenario);
                if (A.length === 0 || B.length === 0) {
                    tally.skipped++;
                    return;
                }
                for (const op of [...A, ...B]) holds(validateOp(op, FAMILIES) === null, 'generator', () => `${scenario}: malformed ${show(op)}: ${validateOp(op, FAMILIES)}`);
                const r = checkTp1(S, A, B);
                if (!r.ok && r.reason.startsWith('generator:')) {
                    tally.skipped++;
                    return;
                }
                holds(r.ok, 'T-0 / INV-2 / T-2 / INV-3', () => `${scenario}: ${r.ok ? '' : `${r.reason} ${(r.detail ?? '').slice(0, 1500)}`}; A=${show(A, 1500)} B=${show(B, 1500)}`);
                if (r.conflict) tally.conflicts++;
                else tally.converged++;
            })
        );
        // the scenarios reach their cases: most draws are checked, and each converges sometimes
        for (const sc of SCENARIOS) {
            const t = seen[sc] ?? { converged: 0, conflicts: 0, skipped: 0 };
            holds(t.converged > 0 && t.skipped <= (t.converged + t.conflicts) / 2, 'generator', () => `scenario ${sc}: ${show(t)}`);
        }
    });

    it('T-C1 / REQ-M35: a cell\'s text group written by both sides ends as one side\'s group, whole: never colours or decorations of the two mixed', () => {
        check(
            SEED + 1,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const { S, A, B } = draw(rng, 'text');
                const r = transformSeq(A, B);
                if (r.conflict) return;
                const viaA = applied(S, [...A, ...r.B1]);
                const viaB = applied(S, [...B, ...r.A1]);
                const id = S.order[0]!;
                const groups = (ops: readonly Op[], rr: string, cc: string): string[] =>
                    ops.flatMap((op) => (op.t === 'cells.set' ? [(op.cells[rr]?.[cc]?.s as PropsPatch | undefined)?.$tx] : [])).filter((x) => x !== undefined).map((x) => canon(x));
                for (const op of [...A, ...B]) {
                    if (op.t !== 'cells.set') continue;
                    for (const rr of Object.keys(op.cells)) {
                        for (const cc of Object.keys(op.cells[rr]!)) {
                            const written = [...groups(A, rr, cc), ...groups(B, rr, cc)];
                            for (const [path, book] of [['S·A·B1', viaA], ['S·B·A1', viaB]] as const) {
                                const got = book.sheets.get(id)!.cells.get(Number(rr))?.get(Number(cc))?.s?.$tx;
                                holds(got !== undefined && written.includes(canon(got)), 'T-C1 / REQ-M35', () => `on ${path} cell (${rr}, ${cc}) holds the text group ${show(got)}, none of the groups written: ${written.join(' | ')}; A=${show(A)} B=${show(B)}`);
                            }
                        }
                    }
                }
            })
        );
    });
});
