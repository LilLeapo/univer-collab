/**
 * Batch "adapters-capture", family checker (and traceability): the testkit's criterion itself, on generated witnesses.
 * The bugs of this family were holes in what the other tests compare with (testkit `check.ts`, `sim.ts`): a state the
 * model forbids that the checker took, an edit lost or reported twice that the accounting did not see, reports the
 * simulation did not count, a simulation that accused the system of its own collisions. Each property plants
 * differences inside and outside the documented reach and asks the criterion to report exactly the first kind.
 *
 * - CK1 (02 INV-M4, INV-M5, INV-M6, REQ-M49; 09 REQ-T2): `checkInvariants` takes every generated state (narrow and wide
 *   generators) and reports each planted violation of one invariant as that invariant: a workbook with no sheet or with
 *   every sheet hidden (INV-M5), two sheet names that the model folds to one (`foldName`: case, and the code points whose
 *   simple case folding is not their `toLowerCase`, such as the final sigma, the long s, the Greek symbol variants), a
 *   chain scoped to a sheet that does not exist (INV-M6). Bugs R2S-11, R8-CHECKNAME.
 * - CK2 (08 INV-10, INV-6; 09 REQ-T2): `checkAccounting` on generated histories and reports: for every mark, how many
 *   times it is committed (0–3), reported discarded (0–2) and reported uncertain (0–2), written into the places the
 *   simulation writes marks into (a cell's content, a row's or column's custom data, a sheet's tab colour, the book's
 *   name, an opaque operation's parameters, an insert's count). Its verdict is INV-10's and INV-6's, checked against a
 *   reference written from 08's text: null exactly when every mark is committed at most once, reported at most once in
 *   all, present in one of the two, and not both committed and reported discarded; otherwise the first such mark is
 *   named. Bug R7P-B9 (K19, K20, K21, K24).
 * - CK3 (08 INV-10, 07 REQ-C29, 09 REQ-T2, 10 LIM-74): `simulate` with the accounting on, generated profiles (clients
 *   1–12, stops after a reject, stops in flight, fatal stops, replacements, re-entry, fragile editors, repeats, lagging
 *   closes): (a) it refuses exactly the runs of more than eight clients (RangeError: the marks are unique for eight
 *   only, R9P-QB4); (b) on the system as it is, a run it accepts reports no failure (no false positive: what a stop
 *   reports, by `close()` or by its `stopped` event, counts as reported, R16P-B4-SIM, R7P-B9's K22); (c) an edit planted
 *   as lost (taken back from the editor before any flush, so nothing diverges) of a kind with a place for a mark (LIM-74:
 *   cell contents, row and column data, sheet and book properties, new sheets, plugin parameters, inserts) is reported
 *   as an INV-10 failure (no false negative; R7P-B9's K23). The planted loss reads and shortens the model editor's
 *   private list of pending operations (a white-box step, noted in the record).
 * - CK4 (none): traceability (R1P-31, 09 §6) is a static scan of the spec and the sources, not a behaviour; no
 *   property is written for it here, and its requirement is not cited (see the batch record).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { SimKit, SimOptions } from '../../../testkit/src/sim';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { chainKeyOpaque, cloneBook, foldName } from '@univer-collab/ot';
import { ModelEditor } from '../../src/index';
import { checkAccounting, checkInvariants } from '../../../testkit/src/check';
import { genBook, genWideBook } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { modelKit, simulate } from '../../../testkit/src/sim';

const SEED = propsSeed(20271501);

/** Pairs of names the model folds to one whose `toLowerCase` differ (the final sigma and its kind). */
const FOLD_PAIRS: ReadonlyArray<readonly [string, string]> = (() => {
    const byFold = new Map<string, string[]>();
    for (let c = 0x41; c < 0x2000; c++) {
        if (c >= 0xd800 && c <= 0xdfff) continue;
        const ch = String.fromCharCode(c);
        const f = foldName(ch);
        if (!byFold.has(f)) byFold.set(f, []);
        byFold.get(f)!.push(ch);
    }
    const pairs: Array<[string, string]> = [];
    for (const group of byFold.values()) {
        for (let i = 0; i < group.length; i++) {
            for (let j = i + 1; j < group.length; j++) {
                if (group[i]!.toLowerCase() !== group[j]!.toLowerCase()) pairs.push([group[i]!, group[j]!]);
            }
        }
    }
    return pairs;
})();

type Plant =
    | { kind: 'none' }
    | { kind: 'no-sheet' }
    | { kind: 'all-hidden' }
    | { kind: 'fold'; pair: readonly [string, string]; prefix: string; suffix: string; upper: boolean }
    | { kind: 'case'; name: string }
    | { kind: 'chain'; family: string; sheet: string; hash: string };

const plantArb: fc.Arbitrary<Plant> = fc.oneof(
    { weight: 1, arbitrary: fc.constant<Plant>({ kind: 'none' }) },
    { weight: 2, arbitrary: fc.constant<Plant>({ kind: 'no-sheet' }) },
    { weight: 1, arbitrary: fc.constant<Plant>({ kind: 'all-hidden' }) },
    {
        weight: 3,
        arbitrary: fc.record({
            kind: fc.constant('fold' as const),
            pair: fc.constantFrom(...FOLD_PAIRS),
            prefix: fc.constantFrom('', 'a', 'Tab', 'Σ', 'x '),
            suffix: fc.constantFrom('', '1', 'b', ' y'),
            upper: fc.boolean(),
        }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('case' as const), name: fc.constantFrom('Data', 'plan', 'Ω', 'straße', 'Sheet1') }) },
    {
        weight: 2,
        arbitrary: fc.record({ kind: fc.constant('chain' as const), family: fc.constantFrom('cf', 'dv', 'x'), sheet: fc.constantFrom('gone', 's9', 'zz', 'S1x'), hash: fc.constantFrom('0000000000000000', 'abc', '1') }),
    }
);

/** What CK1 expects `checkInvariants` to say of the planted state (the first violation is that invariant's). */
const EXPECT: Record<Exclude<Plant['kind'], 'none'>, RegExp> = {
    'no-sheet': /no visible sheet/,
    'all-hidden': /no visible sheet/,
    fold: /share a name/,
    case: /share a name/,
    chain: /belongs to a sheet that does not exist/,
};

/** Plants `p` into `b` (two sheets at least where a name pair is planted); false when it cannot be planted here. */
function plant(b: Book, p: Plant): boolean {
    switch (p.kind) {
        case 'none':
            return true;
        case 'no-sheet':
            b.sheets.clear();
            b.order.length = 0;
            b.opaque.clear();
            return true;
        case 'all-hidden':
            for (const id of b.order) b.sheets.get(id)!.props.hidden = 1;
            return b.order.length > 0;
        case 'fold':
        case 'case': {
            if (b.order.length < 2) return false;
            const [x, y] = p.kind === 'fold' ? p.pair : [p.name, p.name.toUpperCase()];
            const first = p.kind === 'fold' ? `${p.prefix}${x}${p.suffix}` : x;
            // the second spelled in another case around the pair too (INV-M4 is without regard to case)
            const second = p.kind === 'fold' ? (p.upper ? `${p.prefix.toUpperCase()}${y}${p.suffix.toUpperCase()}` : `${p.prefix}${y}${p.suffix}`) : y;
            if (foldName(first) !== foldName(second)) return false;
            b.sheets.get(b.order[0]!)!.props.name = first;
            b.sheets.get(b.order[1]!)!.props.name = second;
            // no third sheet may hold either name
            for (const id of b.order.slice(2)) {
                const n = b.sheets.get(id)!.props.name;
                if (typeof n === 'string' && foldName(n) === foldName(first)) b.sheets.get(id)!.props.name = `${id}-other`;
            }
            return true;
        }
        case 'chain':
            if (b.sheets.has(p.sheet)) return false;
            b.opaque.set(chainKeyOpaque(p.family, p.sheet), p.hash);
            return true;
    }
}

describe('adcap checker: checkInvariants reports exactly the planted violations [02 INV-M4, INV-M5, INV-M6, REQ-M49; 09 REQ-T2]', () => {
    it('CK1: every generated state passes; a planted violation of one invariant is reported as that invariant', () => {
        holds(FOLD_PAIRS.length >= 1 && FOLD_PAIRS.some(([a, b]) => (a === 'σ' && b === 'ς') || (a === 'ς' && b === 'σ')), 'generator', () => `fold pairs ${show(FOLD_PAIRS.slice(0, 20))}`);
        check(
            SEED,
            1500,
            fc.property(fc.boolean(), plantArb, fc.gen(), (wide, p, g) => {
                const rng = rngOf(g);
                const b = wide ? genWideBook(rng) : genBook(rng);
                const before = checkInvariants(b);
                holds(before === null, 'INV-M4,INV-M5,INV-M6,REQ-T2', () => `a generated (valid) state was refused by the checker: ${before}`);
                if (!plant(b, p)) return;
                const got = checkInvariants(b);
                if (p.kind === 'none') {
                    holds(got === null, 'REQ-T2', () => `an unchanged valid state was refused: ${got}`);
                    return;
                }
                const want = EXPECT[p.kind];
                const ids = p.kind === 'chain' ? 'INV-M6,REQ-T2' : p.kind === 'no-sheet' || p.kind === 'all-hidden' ? 'INV-M5,REQ-T2' : p.kind === 'fold' ? 'INV-M4,REQ-M49,REQ-T2' : 'INV-M4,REQ-T2';
                holds(got !== null && want.test(got), ids, () => `planted ${show(p)} into a valid state; the checker said ${show(got)} (expected ${want})`);
            })
        );
    });
});

// ---- CK2: the accounting ---------------------------------------------------------------------------------------------

type Place = 'cell' | 'row' | 'col' | 'sheet' | 'book' | 'opaque' | 'insert';
interface Planted {
    mark: string;
    who: string;
    place: Place;
    times: number;
    discarded: number;
    uncertain: number;
}

/** An operation that carries `mark` in `place` (as the simulation writes them, testkit `sim.ts` `mark`). */
function carrier(mark: string, place: Place, n: number): Op {
    switch (place) {
        case 'cell':
            return { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: mark, t: 1 } } } } } as unknown as Op;
        case 'row':
            return { t: 'rows.set', sheet: 's1', rows: { 2: { custom: { m: mark } } } } as unknown as Op;
        case 'col':
            return { t: 'cols.set', sheet: 's1', cols: { 1: { custom: { m: mark } } } } as unknown as Op;
        case 'sheet':
            return { t: 'sheet.set', sheet: 's1', props: { tabColor: mark } } as unknown as Op;
        case 'book':
            return { t: 'book.set', props: { name: mark } } as unknown as Op;
        case 'opaque':
            return { t: 'opaque', family: 'cf', muts: [{ id: 'x.mutation', params: { m: mark, was: { a: 1 } } }] } as unknown as Op;
        case 'insert':
            return { t: mark.startsWith('cols') ? 'cols.insert' : 'rows.insert', sheet: 's1', at: 0, n } as unknown as Op;
    }
}

/** 08 INV-10 and INV-6 over the counts, in the order of the marks: the first mark that breaks them, or null. */
function reference(planted: readonly Planted[]): string | null {
    for (const p of planted) {
        const reported = p.discarded + p.uncertain;
        if (p.times > 1 || reported > 1 || p.times + reported === 0 || (p.times === 1 && p.discarded === 1)) return p.mark;
    }
    return null;
}

const plantedArb = fc
    .array(
        fc.record({
            place: fc.constantFrom<Place>('cell', 'row', 'col', 'sheet', 'book', 'opaque', 'insert'),
            times: fc.oneof({ weight: 4, arbitrary: fc.constantFrom(0, 1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: 3 }) }),
            discarded: fc.oneof({ weight: 4, arbitrary: fc.constantFrom(0, 1) }, { weight: 1, arbitrary: fc.constant(2) }),
            uncertain: fc.oneof({ weight: 4, arbitrary: fc.constantFrom(0, 1) }, { weight: 1, arbitrary: fc.constant(2) }),
            client: fc.integer({ min: 0, max: 7 }),
        }),
        { minLength: 1, maxLength: 6 }
    )
    .map((xs) =>
        xs.map((x, i): Planted => {
            const who = `c${x.client}`;
            // an insert's mark is its kind and count (unique per client among eight, as the simulation numbers them)
            const mark = x.place === 'insert' ? `${i % 2 ? 'cols' : 'rows'}.insert:${i * 8 + x.client + 1}` : `m${i}_${who}`;
            return { mark, who, place: x.place, times: x.times, discarded: x.discarded, uncertain: x.uncertain };
        })
    );

describe('adcap checker: checkAccounting counts every mark [08 INV-10, INV-6; 09 REQ-T2]', () => {
    it('CK2: the verdict is INV-10 and INV-6 over the counts of each mark in the history and in the reports', () => {
        check(
            SEED + 1,
            4000,
            fc.property(plantedArb, fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 3 }), fc.gen(), (planted, entries, reportsN, g) => {
                const rng = rngOf(g);
                const committed: { ops: Op[] }[] = Array.from({ length: entries }, () => ({ ops: [] }));
                const reports: { discarded: Op[]; uncertain: Op[] }[] = Array.from({ length: reportsN }, () => ({ discarded: [], uncertain: [] }));
                for (const p of planted) {
                    const n = p.place === 'insert' ? Number(p.mark.split(':')[1]) : 1;
                    for (let k = 0; k < p.times; k++) committed[rng.int(0, entries - 1)]!.ops.push(carrier(p.mark, p.place, n));
                    for (let k = 0; k < p.discarded; k++) reports[rng.int(0, reportsN - 1)]!.discarded.push(carrier(p.mark, p.place, n));
                    for (let k = 0; k < p.uncertain; k++) reports[rng.int(0, reportsN - 1)]!.uncertain.push(carrier(p.mark, p.place, n));
                }
                // unmarked operations around them
                committed[0]!.ops.push({ t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 3 } as unknown as Op);
                const marks = new Map(planted.map((p) => [p.mark, p.who] as const));
                const got = checkAccounting(marks, committed, reports);
                const want = reference(planted);
                holds((got === null) === (want === null), 'INV-10,INV-6,REQ-T2', () => `checkAccounting said ${show(got)}, INV-10/INV-6 say ${want === null ? 'no violation' : `the change ${want} breaks them`}; planted ${show(planted)}`);
                if (want !== null) holds(got!.includes(want), 'INV-10,INV-6,REQ-T2', () => `checkAccounting named another change: ${got} (first violating: ${want}); planted ${show(planted)}`);
            })
        );
    });
});

// ---- CK3: the simulation's accounting --------------------------------------------------------------------------------

/** the accounting's condition: no removals (they take a mark away with what they remove) */
const GEN = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 1, exclusive: 1 } };

interface Profile {
    seed: number;
    clients: number;
    steps: number;
    stops: number;
    stopsInFlight: number;
    fatalStops: number;
    reentry: number;
    fragile: number;
    replaceStopped: boolean;
    lagging: boolean;
    repeats: boolean;
}

const profileArb: fc.Arbitrary<Profile> = fc.record({
    seed: fc.integer({ min: 1, max: 1_000_000 }),
    clients: fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 1, max: 4 }) }, { weight: 1, arbitrary: fc.integer({ min: 5, max: 12 }) }),
    steps: fc.integer({ min: 40, max: 400 }),
    stops: fc.constantFrom(0, 0.2, 0.5),
    stopsInFlight: fc.constantFrom(0, 0.02, 0.06),
    fatalStops: fc.constantFrom(0, 0.03, 0.08),
    reentry: fc.constantFrom(0, 0.3),
    fragile: fc.constantFrom(0, 0.03),
    replaceStopped: fc.boolean(),
    lagging: fc.boolean(),
    repeats: fc.boolean(),
});

function optionsOf(p: Profile, kit?: SimKit): SimOptions {
    return {
        seed: p.seed,
        clients: p.clients,
        steps: p.steps,
        accounting: true,
        uncertain: true,
        stops: p.stops,
        stopsInFlight: p.stopsInFlight,
        fatalStops: p.fatalStops,
        reentry: p.reentry,
        fragile: p.fragile,
        replaceStopped: p.replaceStopped,
        lagging: p.lagging,
        weights: p.repeats ? { replayUp: 3, replayDown: 3 } : {},
        gen: GEN,
        ...(kit ? { kit } : {}),
    };
}

/** Whether `op` has a place the simulation's mark goes into (10 LIM-74: the kinds without a payload are not tracked). */
function markable(op: Op): boolean {
    switch (op.t) {
        case 'cells.set':
            return Object.values(op.cells).some((row) => Object.values(row).some((patch) => !!patch.c && typeof patch.c === 'object' && !('f' in patch.c)));
        case 'rows.set':
            return Object.keys(op.rows).length > 0;
        case 'cols.set':
            return Object.keys(op.cols).length > 0;
        case 'rows.insert':
        case 'cols.insert':
        case 'sheet.set':
        case 'book.set':
        case 'sheet.insert':
        case 'opaque':
        case 'exclusive':
            return true;
        default:
            return false;
    }
}

/**
 * The model kit with planted losses: the `k`-th edit of a client whose operation's kind is in `lose` is taken back from
 * its editor right after it was made (book and pending list as before it), so it is in no flush and nowhere in the
 * document, and the run does not diverge. `lost` records each such edit's kind and whether it had a place for a mark.
 */
function lossyKit(lose: ReadonlySet<string>, every: number, lost: { t: string; markable: boolean }[]): SimKit {
    const inner = modelKit(GEN, true);
    return {
        client: (name, i) => {
            const c = inner.client(name, i);
            const editor = c.editor as ModelEditor;
            let seen = 0;
            return {
                ...c,
                edit: (rng, tag) => {
                    const before: Book = cloneBook(editor.book);
                    const pending = (editor as unknown as { pending: Op[] }).pending;
                    const n = pending.length;
                    const m = c.edit(rng, tag) as string | undefined;
                    const op = pending[n];
                    if (op && pending.length === n + 1 && lose.has(op.t) && seen++ % every === 0) {
                        const was = markable(op);
                        editor.book = before;
                        pending.length = n;
                        lost.push({ t: op.t, markable: was });
                    }
                    return m;
                },
            };
        },
    };
}

const LOSABLE = ['cells.set', 'rows.set', 'cols.set', 'sheet.set', 'book.set', 'sheet.insert', 'rows.insert', 'cols.insert', 'opaque', 'exclusive', 'merges.add', 'rows.move'] as const;

describe('adcap checker: the simulation counts what it must and refuses what it cannot count [08 INV-10; 07 REQ-C29; 09 REQ-T2; 10 LIM-74]', () => {
    it('CK3: refused exactly above eight clients; no false failure on the system as it is; a planted loss of a marked kind is reported', async () => {
        const stats = { runs: 0, failed: 0, stops: 0, edits: 0, marked: 0, planted: 0 };
        await checkAsync(
            SEED + 2,
            400,
            fc.asyncProperty(profileArb, fc.option(fc.record({ kinds: fc.subarray([...LOSABLE], { minLength: 1 }), every: fc.integer({ min: 1, max: 3 }) }), { freq: 2 }), async (p, losses) => {
                const lost: { t: string; markable: boolean }[] = [];
                const kit = losses ? lossyKit(new Set(losses.kinds), losses.every, lost) : undefined;
                let failure: unknown;
                try {
                    const r = await simulate(optionsOf(p, kit));
                    stats.runs++;
                    stats.stops += r.stops;
                    stats.edits += r.edits;
                    stats.marked += r.marked;
                } catch (e) {
                    failure = e;
                    stats.failed++;
                }
                stats.planted += lost.filter((l) => l.markable).length;
                const msg = failure instanceof Error ? failure.message : String(failure);
                if (p.clients > 8) {
                    holds(failure instanceof RangeError, 'REQ-T2,INV-10', () => `a run of ${p.clients} clients with the accounting was not refused (the marks are unique among eight only): ${failure === undefined ? 'it ran and passed' : msg.slice(0, 300)}`);
                    return;
                }
                holds(!(failure instanceof RangeError), 'REQ-T2', () => `a run of ${p.clients} clients was refused: ${msg.slice(0, 300)}`);
                const planted = lost.filter((l) => l.markable);
                if (planted.length === 0) {
                    holds(failure === undefined, 'INV-10,REQ-C29,REQ-T2', () => `the simulation reported a failure of the system as it is (no edit was lost): ${msg.slice(0, 600)}; profile ${show(p)}; unmarked losses ${show(lost)}`);
                    return;
                }
                holds(failure !== undefined && /\(INV-10\)/.test(msg), 'INV-10,LIM-74,REQ-T2', () => `${planted.length} edit(s) with a place for a mark were lost (${show(planted.map((l) => l.t))}) and the simulation ${failure === undefined ? 'passed' : `said ${msg.slice(0, 300)}`}; profile ${show(p)}`);
            })
        );
        console.log(`CK3: ${show(stats)}`);
    });
});
