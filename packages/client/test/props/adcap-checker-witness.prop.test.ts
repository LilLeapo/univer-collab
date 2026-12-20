/**
 * Batch "adapters-capture", family checker-witness (R2T-8, R3T-own7, R8A-QB5, R11A-B1, R11A-A5, R12A-B3, R12A-B4, R13A-B5,
 * R13A-own2, R13A-own4, R13A-own6, R17A-oracle-keepBare, R19A-diag1, R20A-A3): the criteria of the testkit's checkers,
 * checked on generated witnesses whose answer is known by construction.
 *
 * - CW1 (02 REQ-M37, INV-M3 context): merge lists of non-overlapping rectangles in a generated order: `checkInvariants`
 *   reports `merges not sorted` exactly when the list is not strictly increasing by `compareRect`.
 * - CW2 (03 T-0): a generated workbook, a structure operation on one of its sheets and an opaque (or exclusive) operation
 *   scoped to the workbook or to a sheet: the TP1 witness tells the two orders apart exactly when the opaque operation
 *   could see the structure operation (workbook-wide, or on the same sheet).
 * - CW3 (04 REQ-AD124, REQ-AD142): models with generated volatile formulas (every spelling of `RAND`, `RANDBETWEEN`,
 *   `RANDARRAY`, `NOW`), array states made by hand, `ref` ranges, arrays meeting them, readers (plain and the resizing
 *   `SUMIF`/`AVERAGEIF`/`LOOKUP`), and formulas sharing a resizing formula's reference text on any sheet: `volatileReach`
 *   and `cacheReach` take in each cell the criterion's items say and leave out cells nothing reaches; `maySpill` is true
 *   exactly for formulas with a range, an array constant, a name or a function out of the single-valued list.
 * - CW4 (04 REQ-AD124): a real engine's workbook with a volatile formula that may give an array or one that gives none,
 *   stray spilled values put in the engine's array data at generated places (right of or below the formula, contiguous or
 *   not; above or left of it; on another sheet): a stray right of and below a volatile formula that may spill is reached,
 *   any other stray is not.
 * - CW5 (04 REQ-AD124): a real engine whose array state changes with generated `SEQUENCE` sizes: `arrayHistory` holds
 *   the state of now last after each calculation.
 * - CW6 (04 REQ-AD124): a client with a resizing formula left standing on a wrong value by hand, on a cell outside both
 *   reaches or inside the shared cache's reach, its engine meeting no other calculation: the comparison reports the
 *   first as a failure and counts the second apart.
 * - CW7 (04 REQ-AD111): two Univers of one workbook, a range protection rule set on one of them over generated ranges,
 *   optionally a value written under it: the shown state sees no difference for the rule alone and tells the value apart.
 * - CW8 (04 REQ-AD182, REQ-AD124): the stable oracle of a workbook with `=SUM(Tab1!1:k)` over generated column counts
 *   and `k` around `MAX_AREA_CELLS`: the oracle shows no value exactly when the area exceeds the bound.
 *
 * Engine use (CW4 to CW8): `RAND`, `RANDARRAY`, `SEQUENCE`, `SUMIF`, `SUM` and plain arithmetic; the run alone of CW6
 * compares one client with nothing interleaved (04 LIM-AD41 does not arise). Waits: testkit `engineSettled`.
 */
import type { Book, Op, Rect, Sheet } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, compareRect, emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { applyTracked, checkInvariants, track, trackedToJson } from '../../../testkit/src/check';
import { compare, hostHolds } from '../../../testkit/src/engine-sim';
import { engineSettled, headlessFromData } from '../../../testkit/src/headless';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { arrayHistory, arrayState, cacheReach, maySpill, volatileReach, type ArrayRanges } from '../../../testkit/src/volatile';
import { readBook, UniverEditor } from '../../src/index';
import { MAX_AREA_CELLS } from '../../src/univer/kept';
import { withWorld } from './adcap-world';

const SEED = propsSeed(20271631);

const col = (c: number) => String.fromCharCode(65 + c);
const a1 = (r: number, c: number) => `${col(c)}${r + 1}`;
const key = (sheet: string, r: number, c: number) => `${sheet}!${r},${c}`;

// ---- CW1 ---------------------------------------------------------------------------------------------------------------

const cw1Arb = fc.record({
    merges: fc.array(fc.record({ c0: fc.integer({ min: 0, max: 8 }), w: fc.integer({ min: 0, max: 3 }), h: fc.integer({ min: 0, max: 1 }) }), { minLength: 2, maxLength: 5 }),
    order: fc.array(fc.nat(), { minLength: 5, maxLength: 5 }),
});

// ---- CW2 ---------------------------------------------------------------------------------------------------------------

type Struct = { t: 'rows.insert' | 'cols.insert'; at: number; n: number } | { t: 'rows.remove' | 'cols.remove'; at: number; n: number } | { t: 'rows.move' | 'cols.move'; from: number; n: number; to: number };
const structArb: fc.Arbitrary<Struct> = fc.oneof(
    fc.record({ t: fc.constantFrom('rows.insert' as const, 'cols.insert' as const), at: fc.integer({ min: 0, max: 3 }), n: fc.integer({ min: 1, max: 2 }) }),
    fc.record({ t: fc.constantFrom('rows.remove' as const, 'cols.remove' as const), at: fc.integer({ min: 0, max: 2 }), n: fc.integer({ min: 1, max: 1 }) }),
    fc.record({ t: fc.constantFrom('rows.move' as const, 'cols.move' as const), from: fc.integer({ min: 0, max: 1 }), n: fc.constant(1), to: fc.integer({ min: 3, max: 4 }) }),
);
const cw2Arb = fc.record({
    sheets: fc.integer({ min: 1, max: 3 }),
    on: fc.nat({ max: 2 }),
    struct: structArb,
    kind: fc.constantFrom('opaque', 'exclusive'),
    family: fc.constantFrom('cf', 'dv'),
    scope: fc.constantFrom<'book' | 'same' | 'other'>('book', 'same', 'other'),
});

// ---- CW3 ---------------------------------------------------------------------------------------------------------------

const VOLATILES = ['=RAND()', '=rand()', '=1+RAND()', '=RANDBETWEEN(1,9)', '=_xlfn.RANDARRAY(2,2)', '=RANDARRAY(1,3)', '=randarray(2)', '=NOW()', '=_xlfn.RANDARRAY()'];
const cw3Arb = fc.record({
    vol: fc.constantFrom(...VOLATILES),
    at: fc.record({ r: fc.integer({ min: 0, max: 3 }), c: fc.integer({ min: 0, max: 3 }) }),
    range: fc.record({ h: fc.integer({ min: 0, max: 2 }), w: fc.integer({ min: 0, max: 2 }) }),
    viaRef: fc.boolean(),
    meet: fc.option(fc.record({ dr: fc.integer({ min: -1, max: 2 }), dc: fc.integer({ min: -1, max: 2 }) }), { nil: undefined }),
    reader: fc.record({ fn: fc.constantFrom('SUMIF', 'AVERAGEIF', 'LOOKUP', 'plain'), k: fc.integer({ min: 0, max: 2 }) }),
    cache: fc.record({ fn: fc.constantFrom('SUMIF', 'AVERAGEIF', 'LOOKUP'), sameSheet: fc.boolean(), ref: fc.constantFrom('B30', 'C31', 'D32') }),
});
const SINGLE_FNS = ['ABS', 'INT', 'ROUND', 'MAX', 'MIN', 'SUM', 'IF', 'LEN', 'UPPER', 'N', 'rand', 'NOW', 'Mod'];
const SPILLING = ['SEQUENCE', 'RANDARRAY', 'OFFSET', 'INDIRECT', 'MUNIT', '_xlfn.SEQUENCE', 'HSTACK'];
const spillArb = fc.record({
    parts: fc.array(fc.record({ fn: fc.constantFrom(...SINGLE_FNS), args: fc.array(fc.oneof(fc.integer({ min: 0, max: 99 }).map(String), fc.record({ r: fc.integer({ min: 0, max: 30 }), c: fc.integer({ min: 0, max: 7 }), abs: fc.boolean() }).map((x) => (x.abs ? `$${col(x.c)}$${x.r + 1}` : a1(x.r, x.c))), fc.constantFrom('"a:b"', 'TRUE', '"{1}"')), { maxLength: 2 }) }), { minLength: 1, maxLength: 3 }),
    widen: fc.constantFrom('none', 'range', 'constant', 'spilling', 'name'),
    spilling: fc.constantFrom(...SPILLING),
});

function book(cells: Record<string, Record<number, Record<number, Record<string, unknown>>>>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const id of ['s1', 's2']) {
        b.sheets.set(id, extractSheet({ name: id.toUpperCase(), rowCount: 40, columnCount: 10, cellData: cells[id] ?? {} } as never));
        b.order.push(id);
    }
    return normalizeBook(b);
}
const put = (cells: Record<string, Record<number, Record<number, Record<string, unknown>>>>, s: string, r: number, c: number, x: Record<string, unknown>) => {
    ((cells[s] ??= {})[r] ??= {})[c] = x;
};

// ---- CW4 ---------------------------------------------------------------------------------------------------------------

// where a stray goes: right of and below the formula (from its row and its column on, next to it or two or more cells
// away), above it, left of it, or on the other sheet
const cw4Arb = fc.record({
    f: fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom('=RANDARRAY(1,1)', '=_xlfn.RANDARRAY(1,1)*0+1', '=SEQUENCE(1,1)+RAND()') },
        { weight: 1, arbitrary: fc.constantFrom('=RAND()', '=NOW()', '=RANDBETWEEN(1,1)') },
    ),
    at: fc.record({ r: fc.integer({ min: 2, max: 5 }), c: fc.integer({ min: 2, max: 4 }) }),
    strays: fc.array(fc.record({ where: fc.constantFrom('below', 'below', 'above', 'left', 'other'), dr: fc.integer({ min: 0, max: 4 }), dc: fc.integer({ min: 0, max: 4 }) }), { minLength: 1, maxLength: 4 }),
});
const cw4Place = (at: { r: number; c: number }, s: { where: string; dr: number; dc: number }) =>
    s.where === 'below' ? { sheet: 's1', r: at.r + s.dr, c: at.c + s.dc }
        : s.where === 'above' ? { sheet: 's1', r: at.r - 1 - (s.dr % 2), c: at.c + s.dc - 2 }
            : s.where === 'left' ? { sheet: 's1', r: at.r + s.dr - 2, c: at.c - 1 - (s.dc % 2) }
                : { sheet: 's2', r: at.r + s.dr - 2, c: at.c + s.dc - 2 };

// ---- CW5, CW6, CW7, CW8 ------------------------------------------------------------------------------------------------

const cw5Arb = fc.array(fc.record({ n: fc.integer({ min: 1, max: 4 }), m: fc.integer({ min: 1, max: 3 }) }), { minLength: 1, maxLength: 4 });
const cw6Arb = fc.record({
    resizing: fc.constantFrom('=SUMIF(A1:A3,">1",B1)', '=AVERAGEIF(A1:A3,">1",B1)', '=LOOKUP(2,A1:A3,B1)'),
    plain: fc.constantFrom('=A1+1', '=SUM(A2:A3)', '=A3*2'),
    wrongOn: fc.constantFrom<'plain' | 'resizing'>('plain', 'resizing'),
    wrong: fc.constantFrom(999, -1, 0.5),
});
const cw7Arb = fc.record({
    r0: fc.integer({ min: 0, max: 4 }), dr: fc.integer({ min: 0, max: 3 }), c0: fc.integer({ min: 0, max: 3 }), dc: fc.integer({ min: 0, max: 2 }),
    under: fc.option(fc.record({ r: fc.integer({ min: 0, max: 7 }), c: fc.integer({ min: 0, max: 5 }) }), { nil: undefined }),
});
const cw8Arb = fc.record({ cols: fc.constantFrom(2048, 4096, 8192, 16384), delta: fc.integer({ min: -2, max: 2 }) });

function data(sheets: Record<string, Record<string, unknown>>): Record<string, unknown> {
    const order = Object.keys(sheets);
    const out: Record<string, unknown> = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order, styles: {}, sheets: {} };
    for (const id of order) (out.sheets as Record<string, unknown>)[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: {}, ...sheets[id] };
    return out;
}

describe('adcap checker-witness: the checkers\' criteria hold on generated witnesses [REQ-M37, T-0, REQ-AD124, REQ-AD111, REQ-AD182]', () => {
    it('CW1: merges out of compareRect order are reported, merges in order are not', async () => {
        await checkAsync(SEED, 200, fc.asyncProperty(cw1Arb, async (g) => {
            // one band of two rows per merge: no two overlap
            const rects: Rect[] = g.merges.map((m, i) => ({ r0: 2 * i, r1: 2 * i + m.h, c0: m.c0, c1: m.c0 + m.w })).filter((m) => (m.r1 - m.r0 + 1) * (m.c1 - m.c0 + 1) >= 2);
            if (rects.length < 2) return;
            const order = rects.map((m, i) => ({ m, k: g.order[i]! })).sort((x, y) => x.k - y.k).map((x) => x.m);
            const b0 = emptyBook();
            b0.props.name = 'Book';
            b0.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 20, columnCount: 20 } as never));
            b0.order.push('s1');
            const b = normalizeBook(b0);
            (b.sheets.get('s1') as Sheet).merges = order;
            const sorted = order.every((m, i) => i === 0 || compareRect(order[i - 1]!, m) < 0);
            const why = checkInvariants(b);
            holds((why === 'sheet s1: merges not sorted') === !sorted, 'REQ-M37', () => `merges ${show(order)} (${sorted ? 'in order' : 'out of order'}): checkInvariants says ${show(why)}`);
            if (sorted) holds(why === null, 'REQ-M37', () => `a valid state in order is reported: ${why}`);
        }));
    });

    it('CW2: the TP1 witness tells apart an opaque operation before and after a structure operation it could see', async () => {
        await checkAsync(SEED + 1, 300, fc.asyncProperty(cw2Arb, async (g) => {
            const b = emptyBook();
            b.props.name = 'Book';
            const ids = ['s1', 's2', 's3'].slice(0, g.sheets);
            for (const id of ids) {
                b.sheets.set(id, extractSheet({ name: id.toUpperCase(), rowCount: 6, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
                b.order.push(id);
            }
            const S = normalizeBook(b);
            const on = ids[g.on % ids.length]!;
            const other = ids.find((x) => x !== on);
            if (g.scope === 'other' && other === undefined) return;
            const x: Op = { ...g.struct, sheet: on } as Op;
            const scopeSheet = g.scope === 'book' ? undefined : g.scope === 'same' ? on : other;
            const muts = [{ id: 'sheet.mutation.props-plugin', params: { k: 1 } }];
            const o: Op = g.kind === 'opaque'
                ? (scopeSheet === undefined ? { t: 'opaque', family: g.family, muts } : { t: 'opaque', family: g.family, sheet: scopeSheet, muts })
                : (scopeSheet === undefined ? { t: 'exclusive', muts } : { t: 'exclusive', sheet: scopeSheet, muts });
            const t1 = track(S);
            applyTracked(t1, x, -1);
            applyTracked(t1, o, -2);
            const t2 = track(S);
            applyTracked(t2, o, -2);
            applyTracked(t2, x, -1);
            const differ = JSON.stringify(trackedToJson(t1)) !== JSON.stringify(trackedToJson(t2));
            const sees = scopeSheet === undefined || scopeSheet === on;
            holds(differ === sees, 'T-0', () => `${g.kind} scoped to ${scopeSheet ?? 'the workbook'} and ${x.t} on ${on}: the witness ${differ ? 'tells' : 'does not tell'} the two orders apart (${show(g)})`);
        }));
    });

    it('CW3: the reaches take in what the criterion says and nothing that nothing reaches; maySpill', async () => {
        await checkAsync(SEED + 2, 300, fc.asyncProperty(cw3Arb, spillArb, async (g, sp) => {
            const cells: Record<string, Record<number, Record<number, Record<string, unknown>>>> = {};
            const { r, c } = g.at;
            const range = { sheet: 's1', r0: r, c0: c, r1: r + g.range.h, c1: c + g.range.w };
            const ref = `${a1(range.r0, range.c0)}:${a1(range.r1, range.c1)}`;
            const single = g.range.h === 0 && g.range.w === 0;
            put(cells, 's1', r, c, g.viaRef && !single ? { f: g.vol, ref } : { f: g.vol });
            const states: ArrayRanges[] = [];
            if (!g.viaRef) states.push(new Map([[key('s1', r, c), range]]));
            // an array (anchored far away, at a formula with no volatile function) whose range meets the volatile one's, or not
            const meetAnchor = { r: 14, c: 7 };
            put(cells, 's1', meetAnchor.r, meetAnchor.c, { f: '=SEQUENCE(2,2)' });
            const m0 = g.meet ? { r: Math.max(0, range.r1 + g.meet.dr), c: Math.max(0, range.c1 + g.meet.dc) } : { r: 14, c: 7 };
            const meetRange = { sheet: 's1', r0: m0.r, c0: m0.c, r1: m0.r + 1, c1: m0.c + 1 };
            const meets = meetRange.r0 <= range.r1 && range.r0 <= meetRange.r1 && meetRange.c0 <= range.c1 && range.c0 <= meetRange.c1;
            states.push(new Map([[key('s1', meetAnchor.r, meetAnchor.c), meetRange]]));
            // a reader of a volatile cell put at B20 + k: plain, or a resizing function reading B20 at the size of A20:A22
            put(cells, 's1', 19 + g.reader.k, 1, { f: '=RAND()' });
            const readerF = g.reader.fn === 'plain' ? `=B${20 + g.reader.k}*2` : g.reader.fn === 'LOOKUP' ? '=LOOKUP(2,A20:A22,B20)' : `=${g.reader.fn}(A20:A22,">1",B20)`;
            put(cells, 's1', 25, 5, { f: readerF });
            // far away: a formula reading nothing reached
            put(cells, 's1', 36, 8, { f: '=SUM(J38:J40)' });
            const model = book(cells);
            const reach = volatileReach(model, [], states);
            holds(reach.has(key('s1', r, c)), 'REQ-AD124', () => `the volatile formula ${g.vol} at ${a1(r, c)} is not reached`);
            for (let rr = range.r0; rr <= range.r1; rr++) {
                for (let cc = range.c0; cc <= range.c1; cc++) holds(reach.has(key('s1', rr, cc)), 'REQ-AD124', () => `${a1(rr, cc)} of the volatile anchor's range ${ref} (${g.viaRef ? 'its ref' : 'an array state'}) is not reached (${show(g)})`);
            }
            // a volatile formula with no array range of its own (a 1 x 1 `ref` is no range: ASM-AD83) spills nowhere: unjudged
            const hasRange = !g.viaRef || !single;
            if (meets && hasRange) holds(reach.has(key('s1', meetAnchor.r, meetAnchor.c)) && reach.has(key('s1', meetRange.r1, meetRange.c1)), 'REQ-AD124', () => `an array whose range ${show(meetRange)} meets the reached range ${ref} is not reached, with all its cells (${show(g)})`);
            else if (!meets) holds(!reach.has(key('s1', meetAnchor.r, meetAnchor.c)), 'REQ-AD124', () => `an array whose range ${show(meetRange)} meets nothing reached is reached (${show(g)})`);
            holds(reach.has(key('s1', 25, 5)), 'REQ-AD124, REQ-AD142', () => `${readerF} reads the volatile B${20 + g.reader.k} and is not reached`);
            holds(!reach.has(key('s1', 36, 8)), 'REQ-AD124', () => 'a formula reading nothing reached is reached');
            // the shared cache: a formula writing the resizing formula's reference text, on its sheet or another
            const cc2: Record<string, Record<number, Record<number, Record<string, unknown>>>> = {};
            const resizing = g.cache.fn === 'LOOKUP' ? `=LOOKUP(2,A30:A32,${g.cache.ref})` : `=${g.cache.fn}(A30:A32,">1",${g.cache.ref})`;
            put(cc2, 's2', 2, 2, { f: resizing });
            put(cc2, g.cache.sameSheet ? 's2' : 's1', 5, 5, { f: `=${g.cache.ref}+1` });
            put(cc2, 's1', 8, 8, { f: '=E1+1' });
            const cache = cacheReach(book(cc2), [], []);
            holds(cache.has(key('s2', 2, 2)), 'REQ-AD124', () => `the resizing formula ${resizing} is not in the cache's reach`);
            holds(cache.has(key(g.cache.sameSheet ? 's2' : 's1', 5, 5)), 'REQ-AD124', () => `=${g.cache.ref}+1 on ${g.cache.sameSheet ? 'the resizing formula\'s sheet' : 'another sheet'} writes its reference text and is not in the cache's reach`);
            holds(!cache.has(key('s1', 8, 8)), 'REQ-AD124', () => 'a formula sharing nothing with a resizing one is in the cache\'s reach');
            // maySpill, by construction
            const body = sp.parts.map((p) => `${p.fn}(${p.args.join(',')})`).join('+');
            const widened = sp.widen === 'range' ? `${body}+SUM(A1:B2)` : sp.widen === 'constant' ? `${body}+SUM({1,2})` : sp.widen === 'spilling' ? `${body}+${sp.spilling}(2)` : sp.widen === 'name' ? `${body}+myName` : body;
            holds(maySpill(`=${widened}`) === (sp.widen !== 'none'), 'REQ-AD124', () => `maySpill(=${widened}) is ${maySpill(`=${widened}`)}, by construction ${sp.widen !== 'none'}`);
        }));
    });

    it('CW4: strays right of and below a volatile formula that may spill are reached, no other stray is', async () => {
        await checkAsync(SEED + 3, 30, fc.asyncProperty(cw4Arb, async (g) => {
            await withWorld(async (w) => {
                const h = w.univerOf(data({ s1: { rowCount: 12, columnCount: 10, cellData: { [g.at.r]: { [g.at.c]: { f: g.f } } } }, s2: { rowCount: 12, columnCount: 10 } }), { formula: true });
                holds(await engineSettled([h]), 'generator', () => 'the engine did not come to rest');
                const fdm = (h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaCellData(): Record<string, Record<string, Record<number, Record<number, unknown>>>> }).getArrayFormulaCellData();
                const ranges = arrayState(h);
                const placed: Array<{ sheet: string; r: number; c: number }> = [];
                for (const s of g.strays) {
                    const { sheet, r, c } = cw4Place(g.at, s);
                    if (r < 0 || c < 0 || r >= 12 || c >= 10 || (sheet === 's1' && r === g.at.r && c === g.at.c)) continue;
                    if ([...ranges.values()].some((x) => x.sheet === sheet && r >= x.r0 && r <= x.r1 && c >= x.c0 && c <= x.c1)) continue;
                    ((fdm[h.unitId] ??= {})[sheet] ??= {});
                    (fdm[h.unitId]![sheet]![r] ??= {})[c] = { v: 102, t: 2 };
                    placed.push({ sheet, r, c });
                }
                if (placed.length === 0) return;
                const reach = volatileReach(readBook(h), [h]);
                const spills = maySpill(g.f);
                for (const p of placed) {
                    const below = p.sheet === 's1' && p.r >= g.at.r && p.c >= g.at.c;
                    const want = below && spills;
                    holds(reach.has(key(p.sheet, p.r, p.c)) === want, 'REQ-AD124', () => `a stray at ${p.sheet}!${a1(p.r, p.c)} with ${g.f} at s1!${a1(g.at.r, g.at.c)} (${spills ? 'may spill' : 'gives no array'}): ${want ? 'not reached' : 'reached'} (${show(g)})`);
                }
            });
        }));
    }, 120_000);

    it('CW5: arrayHistory holds the array state of now last, after each calculation', async () => {
        await checkAsync(SEED + 4, 10, fc.asyncProperty(cw5Arb, async (g) => {
            await withWorld(async (w) => {
                const h = w.univerOf(data({ s1: { cellData: { 0: { 0: { f: '=SEQUENCE(2,1)' } } } } }), { formula: true });
                holds(await engineSettled([h]), 'generator', () => 'the engine did not come to rest');
                const hist = arrayHistory(h);
                w.later(hist.dispose);
                const sign = (a: ArrayRanges) => JSON.stringify([...a].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
                for (const [i, s] of g.entries()) {
                    h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue: { 0: { 0: { f: `=SEQUENCE(${s.n},${s.m})` } } } });
                    holds(await engineSettled([h]), 'generator', () => 'the engine did not come to rest');
                    const states = hist.states();
                    holds(sign(states[states.length - 1]!) === sign(arrayState(h)), 'REQ-AD124', () => `after step ${i} (${show(g)}) the history's last state is ${sign(states[states.length - 1]!)}, the engine's ${sign(arrayState(h))}`);
                }
            });
        }));
    }, 120_000);

    it('CW6: a client left on a wrong value outside both reaches is reported; inside the cache\'s reach it is counted apart', async () => {
        await checkAsync(SEED + 5, 8, fc.asyncProperty(cw6Arb, async (g) => {
            await withWorld(async (w) => {
                const cellData = { 0: { 0: { v: 1, t: 2 }, 1: { v: 10, t: 2 }, 3: { f: g.resizing }, 4: { f: g.plain } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } };
                const h = headlessFromData(data({ s1: { cellData } }) as never, { formula: true });
                const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
                hostHolds(ed);
                // compare disposes both itself; the world's second dispose is a no-op
                w.univers.push(h);
                w.editors.push(ed);
                holds(await engineSettled([h]), 'generator', () => 'the engine did not come to rest');
                const at = g.wrongOn === 'plain' ? 4 : 3;
                const cell = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellMatrix().getValue(0, at) as { v?: unknown };
                cell.v = g.wrong;
                const limited: string[] = [];
                const out = await compare([{ h, inner: ed }], limited);
                const reported = out.some((x) => x.includes('run alone changed what neither'));
                if (g.wrongOn === 'plain') holds(reported, 'REQ-AD124', () => `a client left on ${g.wrong} at ${g.plain} (outside both reaches, no other calculation met) is not reported: ${show(out)} limited ${show(limited)}`);
                else holds(!reported && limited.some((x) => x.startsWith('LIM-AD41')), 'REQ-AD124', () => `a client left on ${g.wrong} at ${g.resizing} (the cache's reach): out ${show(out)}, limited ${show(limited)}`);
            });
        }));
    }, 120_000);

    it('CW7: a protection rule on one client is no difference; a value under it is', async () => {
        await checkAsync(SEED + 6, 10, fc.asyncProperty(cw7Arb, async (g) => {
            await withWorld(async (w) => {
                const cellData = { 1: { 1: { v: 'over', t: 1 } }, 2: { 2: { v: 5, t: 2 }, 3: { f: '=C3*2' } }, 3: { 2: { f: '=SEQUENCE(2)' } }, 5: { 4: { v: 7, t: 2 } } };
                const a = w.univerOf(data({ s1: { cellData } }), { formula: true });
                const b = w.univerOf(data({ s1: { cellData } }), { formula: true });
                holds(await engineSettled([a, b]), 'generator', () => 'the engines did not come to rest');
                const ranges = [{ startRow: g.r0, endRow: g.r0 + g.dr, startColumn: g.c0, endColumn: g.c0 + g.dc }];
                await a.commands.executeCommand('sheet.command.add-range-protection', { permissionId: 'r1234', rule: { unitId: a.unitId, subUnitId: 's1', ranges, unitType: 3, description: 'range' } });
                holds(await engineSettled([a, b]), 'generator', () => 'the engines did not come to rest');
                const d0 = shownDiff(shownState(b), shownState(a), 8);
                holds(d0.length === 0, 'REQ-AD111', () => `a protection rule over ${show(ranges)} on one client counts as a difference: ${show(d0)}`);
                if (g.under) {
                    a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: a.unitId, subUnitId: 's1', cellValue: { [g.under.r]: { [g.under.c]: { v: 'under', t: 1 } } } });
                    holds(await engineSettled([a, b]), 'generator', () => 'the engines did not come to rest');
                    const d1 = shownDiff(shownState(b), shownState(a), 8);
                    holds(d1.some((x) => x.startsWith(`s1!${g.under!.r},${g.under!.c}:`)), 'REQ-AD111', () => `a value written at ${a1(g.under!.r, g.under!.c)} (rule over ${show(ranges)}) is not told apart: ${show(d1)}`);
                }
            });
        }));
    }, 120_000);

    it('CW8: the stable oracle holds back a formula whose area exceeds the bound, and only such a formula', async () => {
        await checkAsync(SEED + 7, 4, fc.asyncProperty(cw8Arb, async (g) => {
            await withWorld(async (w) => {
                const rows = MAX_AREA_CELLS / g.cols + g.delta;
                const b = emptyBook();
                b.props.name = 'Book';
                b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows + 4, columnCount: g.cols, cellData: { 0: { 0: { v: 5, t: 2 } } } } as never));
                b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 10, columnCount: 4, cellData: { 0: { 0: { f: `=SUM(Tab1!1:${rows})` } } } } as never));
                b.order.push('s1', 's2');
                const { h, run } = await stableFresh(cloneBook(b));
                w.univers.push(h);
                holds(run.converged, 'generator', () => 'the oracle did not converge');
                const shown = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s2').getCell(0, 0)?.v ?? null;
                const held = rows * g.cols > MAX_AREA_CELLS;
                holds((shown === null) === held, 'REQ-AD182, REQ-AD124', () => `=SUM(Tab1!1:${rows}) over ${g.cols} columns (${rows * g.cols} cells, bound ${MAX_AREA_CELLS}): the oracle shows ${show(shown)}`);
            });
        }));
    }, 300_000);
});
