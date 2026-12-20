/**
 * Family "work-meter" (23 fixed bugs): what the transform's meter and the changeset's work budget charge, and what the
 * code does for it. Each property states one invariant over generated inputs; the spec ids it checks are in its name.
 *
 * Deterministic wherever a count can stand for the cost: the units charged against the spec's own table (05 REQ-P34),
 * the work of an application against 02 REQ-M46 / REQ-M47, the entries copy on write copies (counted at
 * `IndexMap.prototype.copy` and by what the result shares) against what the budget charged (02 REQ-M48, REQ-M51),
 * the code units folded (counted at `String.prototype.charCodeAt`) against the names a check must fold (02 REQ-M54),
 * the sorts and texts a comparison makes (counted at `Array.prototype.sort` and `JSON.stringify`) against none
 * (02 REQ-M53), the objects of a value read (counted at `Object.keys`). Two properties read the engine: one asks V8
 * whether an object is in dictionary mode (REQ-P38, `%HasFastProperties`), one measures this thread's CPU time
 * (REQ-P35: a conflict captures no stack) with a margin of more than ten.
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { ApplyUsage, Book, Json, JsonObject, Op, PropsPatch, Rect, Sheet } from '../../src/index';
import { setFlagsFromString } from 'node:v8';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { genBook, genOp, genSeq, type GenOptions } from '../../../testkit/src/gen';
import { counted, PROBES, type Probe } from '../../../testkit/src/props/count';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { specApplyWork, specGrid } from '../../../testkit/src/props/meter';
import { anyOp, anySeq, bigBook, NAME_POOL, splitThenDrop, STYLE_ENTRIES } from '../../../testkit/src/props/shapes';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import {
    applied, applyOp, applyWork, bookFromJson, bookToJson, bookToRaw, canon, canonEqual, cloneBook, emptyBook, extractBook, extractSheet, foldName, IndexMap, intersectingFlags,
    limitCheck, MAX_APPLY_WORK, normalizeBook, normAxisProps, normStyle, precheck, rectsIntersect, transform, transformSeq, tryApplyOps, validateOp,
} from '../../src/index';

const SEED = propsSeed(20261216);

/**
 * This thread's CPU time in nanoseconds (`process.threadCpuUsage()`, never the wall clock; 09 §1 resources). Here, not
 * in `testkit/src/props/harness.ts`: LIM-130's scan of `packages/<pkg>/src` lists every use of `process` in the sources.
 */
function cpuNs(): number {
    const u = process.threadCpuUsage();
    return (u.user + u.system) * 1000;
}

const FAMILIES = { families: new Set(['cf', 'dv']) };

/** A permutation of `xs` drawn from `rng` (Fisher-Yates). */
function shuffled<T>(rng: Rng, xs: readonly T[]): T[] {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
}

/** Two concurrent sequences: of any operations, dense on one sheet, or reaching the grid's nested case (`splitThenDrop`). */
function pair(rng: Rng): [Op[], Op[]] {
    const k = rng.int(0, 3);
    if (k === 0) return splitThenDrop(rng);
    const dense = k === 1;
    return [anySeq(rng, 1, dense ? 5 : 4, dense), anySeq(rng, 1, dense ? 5 : 4, dense)];
}

const resultText = (r: { A1?: Op[]; B1?: Op[]; conflict?: unknown }): string => canon({ A1: r.A1 ?? null, B1: r.B1 ?? null, conflict: (r.conflict ?? null) as Json } as unknown as Json);

// ---------------------------------------------------------------------------------------------------------------
// The meter of the sequence transform (05 REQ-P25, REQ-P34, REQ-P37; 03 T-4)
// ---------------------------------------------------------------------------------------------------------------

describe(`work-meter: the transform's meter (seed ${SEED})`, () => {
    it('REQ-P25 / REQ-P34 / REQ-P37 / T-4: a metered transform charges exactly SEQ_WORK, the table of REQ-P34 before every pair of the grid and 1 for every operation passed through, and gives the unmetered result', () => {
        check(
            SEED,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const [A, B] = pair(rng);
                for (const op of [...A, ...B]) holds(validateOp(op, FAMILIES) === null, 'generator', () => `malformed ${show(op)}: ${validateOp(op, FAMILIES)}`);
                const plain = transformSeq(A, B);
                const metered = transformSeq(A, B, Number.MAX_SAFE_INTEGER);
                const ref = specGrid(A, B, transform);
                const ctx = () => `A=${show(A, 2000)} B=${show(B, 2000)}`;
                holds(!metered.exceeded, 'REQ-P25', () => `exceeded without a budget: ${ctx()}`);
                holds(metered.work === ref.work, 'REQ-P25 / REQ-P34 / REQ-P37', () => `charged ${metered.work}, the spec's table and grid give ${ref.work}: ${ctx()}`);
                holds(resultText(metered) === resultText(plain), 'REQ-P25 / T-4', () => `metering changed the result: ${resultText(metered).slice(0, 500)} against ${resultText(plain).slice(0, 500)}: ${ctx()}`);
            })
        );
    });

    it('REQ-P25: the budget is a hard stop: a budget of the work charged is enough and gives the same result, one unit less is exceeded', () => {
        check(
            SEED + 1,
            600,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const [A, B] = pair(rng);
                const full = transformSeq(A, B, Number.MAX_SAFE_INTEGER);
                const W = full.work;
                const enough = transformSeq(A, B, W);
                const short = transformSeq(A, B, W - 1);
                const ctx = () => `work ${W}; A=${show(A, 1500)} B=${show(B, 1500)}`;
                holds(!enough.exceeded && enough.work === W && resultText(enough) === resultText(full), 'REQ-P25', () => `a budget of ${W} gave ${show(enough, 300)}: ${ctx()}`);
                holds(short.exceeded === true && short.work > W - 1, 'REQ-P25', () => `a budget of ${W - 1} gave ${show(short, 300)}, not exceeded: ${ctx()}`);
            })
        );
    });

    it('REQ-P35: a transform that ends in a conflict captures no stack: 1 500 frames deep with Error.stackTraceLimit = Infinity it costs less than 20 us and less than ten times one without a conflict (thread CPU)', () => {
        // a fixed mix of pairs of the kinds that conflict (T-L4, T-E2, T-O1, T-O2) and of pairs that converge
        const conflicting: [Op, Op][] = [
            [{ t: 'sheet.move', sheet: 's1', to: 1 }, { t: 'sheet.move', sheet: 's2', to: 0 }],
            [{ t: 'exclusive', muts: [{ id: 'x', params: 1 }] }, { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } }],
            [{ t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'x', params: 1 }] }, { t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'y', params: 2 }] }],
            [{ t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'x', params: 1 }] }, { t: 'rows.insert', sheet: 's1', at: 1, n: 1 }],
        ];
        const converging: [Op, Op][] = [
            [{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } }, { t: 'cells.set', sheet: 's1', cells: { 1: { 1: { c: { v: 2, t: 2 } } } } }],
            [{ t: 'rows.insert', sheet: 's1', at: 1, n: 1 }, { t: 'cols.insert', sheet: 's1', at: 1, n: 1 }],
            [{ t: 'book.set', props: { name: 'a' } }, { t: 'sheet.set', sheet: 's1', props: { tabColor: '#f00' } }],
        ];
        for (const [a, b] of conflicting) holds(transformSeq([a], [b]).conflict !== undefined, 'generator', () => `not a conflict: ${show([a, b])}`);
        for (const [a, b] of converging) holds(transformSeq([a], [b]).conflict === undefined, 'generator', () => `a conflict: ${show([a, b])}`);
        const deep = <T>(d: number, f: () => T): T => (d === 0 ? f() : deep(d - 1, f));
        /** The least CPU time per call over 5 batches of `n` calls (the least is the one least disturbed). */
        const perCall = (pairs: [Op, Op][], n: number): number => {
            let best = Number.POSITIVE_INFINITY;
            for (let round = 0; round < 5; round++) {
                const t0 = cpuNs();
                for (let i = 0; i < n; i++) {
                    const [a, b] = pairs[i % pairs.length]!;
                    transformSeq([a], [b], 1_000_000);
                }
                best = Math.min(best, (cpuNs() - t0) / n);
            }
            return best;
        };
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = Number.POSITIVE_INFINITY;
        try {
            const [c, ok] = deep(1500, () => {
                perCall(conflicting, 200);
                perCall(converging, 200);
                return [perCall(conflicting, 400), perCall(converging, 400)] as const;
            });
            holds(c < 20_000 && c < 10 * ok + 5_000, 'REQ-P35', () => `a conflicting transform 1 500 frames deep took ${(c / 1000).toFixed(2)} us, a converging one ${(ok / 1000).toFixed(2)} us (best of 5 batches of 400): the conflict captured a stack`);
        } finally {
            Error.stackTraceLimit = limit;
        }
    });

    it('REQ-P38: what T-C1 / T-C2 / T-P1 keep of first when second sets some but not all of its keys is a dictionary, not an object with a hidden class for the order of its keys (V8 %HasFastProperties)', () => {
        setFlagsFromString('--allow-natives-syntax');
        // eslint-disable-next-line no-new-func
        const fast = new Function('o', 'return %HasFastProperties(o)') as (o: object) => boolean;
        const SHEET_KEYS = ['hidden', 'tabColor', 'showGridlines', 'gridlinesColor', 'rightToLeft', 'defaultRowHeight', 'defaultColumnWidth'];
        const ROW_KEYS = ['h', 'hd', 'ia', 's', 'custom'];
        check(
            SEED + 2,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const where = rng.int(0, 2);
                const pool: readonly (readonly [string, Json])[] = where === 0 ? STYLE_ENTRIES : (where === 1 ? SHEET_KEYS : ROW_KEYS).map((k) => [k, 1] as const);
                const chosen = shuffled(rng, pool).slice(0, rng.int(2, pool.length));
                const mine: PropsPatch = {};
                for (const [k, v] of chosen) mine[k] = v;
                // second sets a non-empty proper subset of first's keys, and maybe others
                const theirs: PropsPatch = {};
                const taken = shuffled(rng, chosen).slice(0, rng.int(1, chosen.length - 1));
                for (const [k, v] of taken) theirs[k] = v;
                for (const [k, v] of pool) if (!(k in mine) && chance(rng, 1, 4)) theirs[k] = v;
                let kept: object | undefined;
                if (where === 0) {
                    const r = transform({ t: 'cells.set', sheet: 's1', cells: { 3: { 4: { s: mine } } } }, { t: 'cells.set', sheet: 's1', cells: { 3: { 4: { s: theirs } } } });
                    kept = (r.a1?.[0] as { cells?: { [r: string]: { [c: string]: { s?: object } } } } | undefined)?.cells?.[3]?.[4]?.s;
                } else if (where === 1) {
                    const r = transform({ t: 'sheet.set', sheet: 's1', props: mine }, { t: 'sheet.set', sheet: 's1', props: theirs });
                    kept = (r.a1?.[0] as { props?: object } | undefined)?.props;
                } else {
                    const r = transform({ t: 'rows.set', sheet: 's1', rows: { 7: mine } }, { t: 'rows.set', sheet: 's1', rows: { 7: theirs } });
                    kept = (r.a1?.[0] as { rows?: { [i: string]: object } } | undefined)?.rows?.[7];
                }
                holds(kept !== undefined && Object.keys(kept).length === chosen.length - taken.length, 'T-C1 / T-C2 / T-P1', () => `kept ${show(kept)} of ${show(mine)} against ${show(theirs)}`);
                holds(!fast(kept), 'REQ-P38', () => `what was kept, ${show(kept)}, has fast properties: a hidden class built key by key in the order of first`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The work budget of a changeset (02 REQ-M45 .. REQ-M48, REQ-M51; LIM-13)
// ---------------------------------------------------------------------------------------------------------------

/** A state with some weight, or a small one from `genBook` (with indexes far apart half the time). */
function someBook(rng: Rng): Book {
    return chance(rng, 1, 2) ? bigBook(rng, { sheets: 3, maxRows: 30, maxMerges: 12, chains: 5 }) : genBook(rng, { far: chance(rng, 1, 2) });
}

/** Weights of `genSeq` that favour the operations that write the book's list, map and chains, or no sheet at all. */
const BOOK_LEVEL: GenOptions = {
    weights: { 'cells.set': 3, 'rows.set': 1, 'cols.set': 1, 'merges.add': 1, 'merges.remove': 1, 'rows.insert': 1, 'cols.insert': 2, 'rows.remove': 1, 'cols.remove': 1, 'rows.move': 1, 'cols.move': 1, 'sheet.insert': 2, 'sheet.remove': 2, 'sheet.move': 4, 'sheet.set': 3, 'book.set': 4, opaque: 4, exclusive: 3 },
};

const WRITES_NO_SHEET = new Set(['book.set', 'sheet.move', 'opaque', 'exclusive']);

/** A sequence each of whose operations passes `precheck` (`genOp`) and the resource limits (`limitCheck`) where it lands. */
function validSeq(rng: Rng, book: Book, len: number, opts: GenOptions): Op[] {
    const b = cloneBook(book);
    const out: Op[] = [];
    for (let i = 0; i < len; i++) {
        const op = genOp(rng, b, opts);
        if (!op) break;
        if (limitCheck(b, op) !== null) continue;
        out.push(op);
        applyOp(b, op);
    }
    return out;
}

describe(`work-meter: the work budget of a changeset (seed ${SEED})`, () => {
    it('REQ-M46 / REQ-M47: applyWork is the work the spec states: the number of sheets for the operations on the list of sheets (and the chains for sheet.remove), the stored entries a structure operation re-keys, the merges and rectangles of a merge operation, 0 otherwise', () => {
        check(
            SEED + 10,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = someBook(rng);
                for (let k = 0; k < 6; k++) {
                    const op = chance(rng, 1, 2) ? anyOp(rng) : (genSeq(rng, book, 1, { far: true })[0] ?? anyOp(rng));
                    const got = applyWork(book, op);
                    const want = specApplyWork(book, op);
                    holds(got === want, 'REQ-M46 / REQ-M47', () => `applyWork ${got}, the spec ${want}, for ${show(op, 600)} on a book of ${book.order.length} sheets, ${book.opaque.size} chains, sheet ${'sheet' in op && op.sheet !== undefined ? show(sizes(book, op.sheet)) : '-'}`);
                }
            })
        );
    });

    it('REQ-M48 / REQ-M51 / REQ-M45: copy on write: the input is not changed, the result is the in-place application, what no operation wrote is shared, and every operation is charged at least the entries copy on write copies for it', () => {
        const copyProbe: Probe = { name: 'copied', on: IndexMap.prototype, key: 'copy', weight: (self) => (self as Map<number, unknown>).size };
        check(
            SEED + 11,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = someBook(rng);
                const opts: GenOptions = chance(rng, 1, 3) ? { ...BOOK_LEVEL, far: true } : { far: true };
                const ops = validSeq(rng, book, rng.int(1, 8), opts);
                if (ops.length === 0) return;
                const before = canon(bookToJson(book));
                const want = canon(bookToJson(applied(book, ops)));
                interface Step { op: Op; charged: number; at: number; sheets: Map<string, Sheet>; nSheets: number; opaque: Map<string, string>; nOpaque: number; copied?: number }
                const steps: Step[] = [];
                /** the entries copied while the last operation was applied: by `IndexMap.prototype.copy`, and the book's map of sheets and chains when they were replaced */
                const close = (b: Book, copied: number): void => {
                    const s = steps[steps.length - 1];
                    if (!s || s.copied !== undefined) return;
                    s.copied = copied - s.at + (b.sheets !== s.sheets ? s.nSheets : 0) + (b.opaque !== s.opaque ? s.nOpaque : 0);
                };
                const { result: res, counts } = counted(
                    (live) =>
                        tryApplyOps(book, ops, (b, op, usage) => {
                            close(b, live.copied!);
                            const w0 = usage.work;
                            const why = limitCheck(b, op, usage);
                            steps.push({ op, charged: usage.work - w0, at: live.copied!, sheets: b.sheets, nSheets: b.sheets.size, opaque: b.opaque, nOpaque: b.opaque.size });
                            return why;
                        }),
                    [copyProbe]
                );
                holds(res.ok, 'REQ-M45', () => `turned down a sequence each of whose operations is valid where it lands: ${show(res, 300)} for ${show(ops, 1500)}`);
                const out = res.book;
                close(out, counts.copied!);
                holds(canon(bookToJson(book)) === before, 'REQ-M51', () => `tryApplyOps changed its input: ${show(ops, 1500)}`);
                holds(canon(bookToJson(out)) === want, 'REQ-M51', () => `the result differs from the in-place application of ${show(ops, 1500)}`);
                // REQ-M51: the book's map of sheets, list of sheets and chains are shared until an operation writes them
                const wroteMap = ops.some((op) => !WRITES_NO_SHEET.has(op.t));
                const wroteOrder = ops.some((op) => op.t === 'sheet.insert' || op.t === 'sheet.move' || op.t === 'sheet.remove');
                const wroteChains = ops.some((op) => op.t === 'opaque' || op.t === 'exclusive' || op.t === 'sheet.remove');
                holds(wroteMap || out.sheets === book.sheets, 'REQ-M51', () => `the map of sheets was copied, though no operation writes it: ${show(ops, 1500)}`);
                holds(wroteOrder || out.order === book.order, 'REQ-M51', () => `the list of sheets was copied, though no operation writes it: ${show(ops, 1500)}`);
                holds(wroteChains || out.opaque === book.opaque, 'REQ-M51', () => `the chains were copied, though no operation writes them: ${show(ops, 1500)}`);
                for (const [id, s] of book.sheets) {
                    const named = ops.some((op) => 'sheet' in op && op.sheet === id);
                    if (!named && out.sheets.has(id)) holds(out.sheets.get(id) === s, 'REQ-M51', () => `sheet ${id}, which no operation names, was copied: ${show(ops, 1500)}`);
                    // a sheet no operation restructures or writes cells into keeps its matrix; one without structure keeps every row it does not write
                    const o = out.sheets.get(id);
                    if (!o) continue;
                    const struct = ops.some((op) => 'sheet' in op && op.sheet === id && /^(rows|cols)\.(insert|remove|move)$/.test(op.t));
                    const writes = ops.filter((op): op is Extract<Op, { t: 'cells.set' }> => op.t === 'cells.set' && op.sheet === id);
                    if (struct || ops.some((op) => op.t === 'sheet.remove' && op.sheet === id)) continue;
                    if (writes.length === 0) holds(o.cells === s.cells, 'REQ-M48', () => `the cell matrix of sheet ${id} was copied, though no operation writes a cell of it: ${show(ops, 1500)}`);
                    const written = new Set(writes.flatMap((op) => Object.keys(op.cells).map(Number)));
                    s.cells.forEach((row, r) => {
                        if (!written.has(r)) holds(o.cells.get(r) === row, 'REQ-M48', () => `row ${r} of sheet ${id} was copied, though no operation writes it: ${show(ops, 1500)}`);
                    });
                }
                // REQ-M48: what each operation was charged covers what copy on write copied for it
                for (const st of steps) {
                    holds(st.charged >= (st.copied ?? 0), 'REQ-M48 / REQ-M51', () => `${show(st.op, 600)} was charged ${st.charged} units of work, and copy on write copied ${st.copied} entries for it; sequence ${show(ops, 1500)}`);
                }
            })
        );
    });

    it('REQ-M47 / LIM-13: the first operation of a changeset that costs anything is counted whole (its work and copies), however far past MAX_APPLY_WORK it goes', () => {
        check(
            SEED + 12,
            200,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                // a sheet whose rows report how many cells they hold: a stand-in for millions of stored cells, which
                // applyWork counts by the size of each row (only `size` is read; the operation is checked, not applied)
                const book = emptyBook();
                const sheet = extractSheet({ name: 'Big', rowCount: 100_000, columnCount: 200 });
                const rows = new IndexMap<Map<number, never>>();
                const n = rng.int(1, 40);
                for (let r = 0; r < n; r++) rows.set(r, { size: rng.int(1, 400_000) } as unknown as Map<number, never>);
                sheet.cells = rows as unknown as Sheet['cells'];
                for (let c = rng.int(0, 30); c > 0; c--) sheet.cols.set(c, { w: 20 });
                for (let k = rng.int(0, 20); k > 0; k--) sheet.merges.push({ r0: 2 * k, r1: 2 * k, c0: 0, c1: 1 });
                book.sheets.set('s1', sheet);
                book.order.push('s1');
                if (chance(rng, 1, 2)) {
                    book.sheets.set('s2', extractSheet({ name: 'Two' }));
                    book.order.push('s2');
                }
                const op: Op = pick<Op>(rng, [{ t: 'cols.remove', sheet: 's1', at: 3, n: 2 }, { t: 'cols.move', sheet: 's1', from: 1, n: 1, to: 5 }, { t: 'cols.insert', sheet: 's1', at: 2, n: 1 }]);
                const full = applyWork(book, op);
                const usage: ApplyUsage = { work: 0 };
                // a costless operation first does not change that it is the first that costs anything
                if (chance(rng, 1, 2)) limitCheck(book, { t: 'book.set', props: { name: 'B' } }, usage);
                const why = limitCheck(book, op, usage);
                holds(why === null, 'REQ-M47', () => `the first costed operation was turned down: ${why}`);
                holds(usage.work === full + book.sheets.size, 'REQ-M47 / LIM-13', () => `the first costed operation was charged ${usage.work}; its work is ${full} (cells ${total(rows)}, ${sheet.cols.size} columns, ${sheet.merges.length} merges) and copying the map of sheets ${book.sheets.size}`);
                // and an operation after it that costs anything is turned down once the total is past the budget
                if (usage.work > MAX_APPLY_WORK) holds(limitCheck(book, op, usage) !== null, 'REQ-M47 / LIM-13', () => `a second costed operation was admitted at ${usage.work} units`);
            })
        );
    });
});

function total(rows: Map<number, { size: number }>): number {
    let n = 0;
    rows.forEach((r) => {
        n += r.size;
    });
    return n;
}

function sizes(book: Book, id: string): JsonObject {
    const s = book.sheets.get(id);
    if (!s) return { missing: true };
    let cells = 0;
    s.cells.forEach((r) => {
        cells += r.size;
    });
    return { rows: s.cells.size, cells, rowProps: s.rows.size, colProps: s.cols.size, merges: s.merges.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Sheet names are folded where a state is read or made, never by a check (02 REQ-M54, REQ-M46, REQ-M30, INV-M4)
// ---------------------------------------------------------------------------------------------------------------

/** A name of the pool made unique by a suffix (distinct folds), at most 255 code units. */
function uniqueName(rng: Rng, i: number): string {
    const base = pick(rng, NAME_POOL);
    const suffix = String(i);
    const room = 255 - suffix.length;
    let cut = Math.min(base.length, room);
    const high = base.charCodeAt(cut - 1);
    if (high >= 0xd800 && high <= 0xdbff) cut--;
    return base.slice(0, cut) + suffix;
}

function namedBook(rng: Rng, names: readonly string[]): Book {
    const book = emptyBook();
    book.props.name = 'Book';
    names.forEach((nm, i) => {
        book.sheets.set(`s${i + 1}`, extractSheet({ name: nm, rowCount: 5, columnCount: 4, hidden: 0 }));
        book.order.push(`s${i + 1}`);
    });
    return book;
}

const ROUTES = ['made by extractSheet', 'bookFromJson', 'cloneBook', 'extractBook', 'normalizeBook', 'sheet.set without a rename', 'sheet.set renaming', 'tryApplyOps with sheet.set'] as const;

/** The state `route` makes from the names (every route reads or makes a state, 02 REQ-M54). */
function stateBy(rng: Rng, route: (typeof ROUTES)[number], names: string[]): Book {
    switch (route) {
        case 'made by extractSheet':
            return namedBook(rng, names);
        case 'bookFromJson':
            return bookFromJson(bookToJson(namedBook(rng, names)));
        case 'cloneBook':
            return cloneBook(namedBook(rng, names));
        case 'extractBook':
            return extractBook(bookToRaw(namedBook(rng, names)));
        case 'normalizeBook':
            return normalizeBook(namedBook(rng, names));
        case 'sheet.set without a rename': {
            const b = bookFromJson(bookToJson(namedBook(rng, names)));
            for (const id of b.order) applyOp(b, { t: 'sheet.set', sheet: id, props: { tabColor: '#f00' } });
            return b;
        }
        case 'sheet.set renaming': {
            const b = namedBook(rng, names.map((_, i) => `tmp${i}`));
            b.order.forEach((id, i) => applyOp(b, { t: 'sheet.set', sheet: id, props: { name: names[i]! } }));
            return b;
        }
        default: {
            const b = bookFromJson(bookToJson(namedBook(rng, names)));
            const r = tryApplyOps(b, b.order.map((id) => ({ t: 'sheet.set', sheet: id, props: { tabColor: '#0f0' } }) as Op));
            if (!r.ok) throw new Error(`setup: ${r.why}`);
            return r.book;
        }
    }
}

describe(`work-meter: sheet names are folded where a state is read or made (seed ${SEED})`, () => {
    it('REQ-M54 / REQ-M46: on a state just read or made, a rename or sheet.insert check folds the new name and no other sheet\'s name (counted at String.prototype.charCodeAt)', () => {
        check(
            SEED + 20,
            240,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const names = Array.from({ length: rng.int(2, 6) }, (_, i) => uniqueName(rng, i));
                const route = pick(rng, ROUTES);
                const book = stateBy(rng, route, names);
                const ids = book.order;
                const target = pick(rng, ids);
                // a new name: free, or the name of another sheet in another case (turned down)
                const other = book.sheets.get(pick(rng, ids))!.props.name as string;
                const nm = chance(rng, 1, 3) ? other.toUpperCase().slice(0, 255) : uniqueName(rng, 7 + rng.int(0, 9));
                const op: Op = chance(rng, 1, 3)
                    ? { t: 'sheet.insert', sheet: 'n9', index: 0, raw: { name: nm, rowCount: 3, columnCount: 3 } }
                    : { t: 'sheet.set', sheet: target, props: { name: nm } };
                const own = counted(() => foldName(nm), [PROBES.charCodeAt]).counts.charCodeAt!;
                const others = ids.filter((id) => op.t !== 'sheet.set' || id !== op.sheet).map((id) => book.sheets.get(id)!.props.name as string);
                const least = Math.min(...others.map((o) => counted(() => foldName(o), [PROBES.charCodeAt]).counts.charCodeAt!));
                const { result: why, counts } = counted(() => precheck(book, op), [PROBES.charCodeAt]);
                const used = counts.charCodeAt!;
                holds(used - own < least, 'REQ-M54 / REQ-M46', () => `on a state from ${route}, precheck of ${show(op, 400)} read ${used} code units, folding the new name reads ${own} and the shortest fold of another sheet's name ${least}: it folded another name (verdict ${why})`);
                const taken = others.some((o) => foldName(o) === foldName(nm));
                holds((why === 'sheet name already in use') === taken, 'REQ-M30 / INV-M4', () => `on a state from ${route}, precheck of ${show(op, 400)} gave ${why}; another sheet has that name without regard to case: ${taken}`);
            })
        );
    });

    it('REQ-M54 / INV-M4: on a book extractBook made from names that differ only in case (renamed in place after their fold was taken), a rename is turned down exactly when another sheet has the name without regard to case', () => {
        const CASES = ['Data', 'DATA', 'data', 'Plan', 'PLAN', 'ΑΣ', 'ας', 'ασ', 'İx', 'i̇x', 'ß', 'SS', 'ss', 'Data1', 'DATA2', 'data1'];
        check(
            SEED + 21,
            400,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const n = rng.int(2, 6);
                const sheets: JsonObject = {};
                for (let i = 0; i < n; i++) sheets[`s${i + 1}`] = { name: pick(rng, CASES), rowCount: 3, columnCount: 3 };
                const book = extractBook({ sheets, sheetOrder: Object.keys(sheets) });
                const target = pick(rng, book.order);
                const current = book.order.map((id) => book.sheets.get(id)!.props.name as string);
                const nm = chance(rng, 1, 2) ? pick(rng, current) : pick(rng, CASES);
                const variant = chance(rng, 1, 3) ? nm.toLowerCase() : chance(rng, 1, 2) ? nm.toUpperCase() : nm;
                const why = precheck(book, { t: 'sheet.set', sheet: target, props: { name: variant } });
                const taken = book.order.some((id) => id !== target && foldName(book.sheets.get(id)!.props.name as string) === foldName(variant));
                holds((why === 'sheet name already in use') === taken, 'REQ-M54 / INV-M4 / REQ-M30', () => `sheets ${show(current)} (from ${show(sheets)}): renaming ${target} to ${show(variant)} gave ${why}, the name is taken: ${taken}`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Comparisons and normal forms without texts or sorts (02 REQ-M1, REQ-M53, §2.3, §5; REQ-M44)
// ---------------------------------------------------------------------------------------------------------------

type Wild = Json | undefined;

/** A value as the Json type allows it, with what `canon` takes in its own way: undefined, NaN, the infinities, -0. */
function wild(rng: Rng, depth = 0): Wild {
    const k = rng.int(0, depth >= 3 ? 4 : 6);
    switch (k) {
        case 0:
            return null;
        case 1:
            return pick(rng, [0, -0, 1, 2.5, -3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
        case 2:
            return pick(rng, ['', 'a', 'b', 'é', '中文', '0']);
        case 3:
            return chance(rng, 1, 2);
        case 4:
            return undefined;
        case 5:
            return Array.from({ length: rng.int(0, 3) }, () => wild(rng, depth + 1)) as Json;
        default: {
            const o: { [k: string]: Wild } = {};
            for (let i = rng.int(0, 4); i > 0; i--) o[pick(rng, ['a', 'b', 'c', 'dd', 'é', '10', '2', '中'])] = wild(rng, depth + 1);
            return o as Json;
        }
    }
}

/** A value `canon` writes as `v` writes it (members reordered, undefined members dropped or added, NaN for null, 0 for -0), or a small change. */
function variant(rng: Rng, v: Wild, change: boolean): Wild {
    if (change && chance(rng, 1, 4)) return wild(rng, 2);
    if (v === null) return pick<Wild>(rng, [null, Number.NaN, Number.POSITIVE_INFINITY, undefined]);
    if (typeof v === 'number') return Object.is(v, 0) || Object.is(v, -0) ? pick(rng, [0, -0]) : Number.isFinite(v) ? v : pick<Wild>(rng, [null, Number.NaN, Number.NEGATIVE_INFINITY]);
    if (v === undefined) return pick<Wild>(rng, [undefined, null]);
    if (typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => variant(rng, x, change)) as Json;
    const keys = Object.keys(v);
    for (let i = keys.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [keys[i], keys[j]] = [keys[j]!, keys[i]!];
    }
    const o: { [k: string]: Wild } = {};
    for (const k of keys) {
        const x = (v as { [k: string]: Wild })[k];
        if (x === undefined && chance(rng, 1, 2)) continue;
        o[k] = variant(rng, x, change);
    }
    if (chance(rng, 1, 4)) o.zz = undefined;
    return o as Json;
}

describe(`work-meter: comparisons and normal forms without texts or sorts (seed ${SEED})`, () => {
    it('REQ-M1 / REQ-M53: canonEqual(a, b) is canon(a) === canon(b), found without sorting keys or writing JSON text', () => {
        check(
            SEED + 30,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const a = wild(rng);
                const b = variant(rng, a, chance(rng, 1, 3));
                const want = canon(a) === canon(b);
                const { result: got, counts } = counted(() => canonEqual(a, b), [PROBES.sort, PROBES.stringify]);
                holds(got === want, 'REQ-M1', () => `canonEqual gave ${got}, canon ${show(canon(a))} and ${show(canon(b))}`);
                holds(counts.sort === 0 && counts.stringify === 0, 'REQ-M53', () => `canonEqual sorted ${counts.sort} times and wrote ${counts.stringify} JSON texts comparing ${canon(a)} and ${canon(b)}`);
            })
        );
    });

    it('REQ-M53 / REQ-M36: the custom data of a row or column is read a bounded number of times by normAxisProps: compacted once, neither checked again nor copied again (own names listed at most twice per object)', () => {
        const listings = [PROBES.keys, PROBES.getOwnPropertyNames, PROBES.ownKeys, PROBES.entries];
        check(
            SEED + 31,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                let objects = 0;
                const make = (d: number): Json => {
                    objects++;
                    const o: JsonObject = {};
                    for (let i = rng.int(1, 8); i > 0; i--) o[`${pick(rng, ['k', '中', 'x'])}${rng.int(0, 99)}`] = d < 3 && chance(rng, 1, 3) ? make(d + 1) : rng.int(0, 9);
                    return o;
                };
                const custom = make(0);
                const axis = chance(rng, 1, 2) ? 'row' : 'col';
                const raw: JsonObject = { custom, [axis === 'row' ? 'h' : 'w']: 20 };
                const { result, counts } = counted(() => normAxisProps(raw, axis), listings);
                const listed = listings.reduce((n, p) => n + counts[p.name]!, 0);
                holds(result !== undefined && canon(result.custom) === canon(custom), 'REQ-M36', () => `normAxisProps lost the custom data ${show(custom)}`);
                holds(listed <= 2 * objects + 2, 'REQ-M53', () => `normAxisProps listed own names ${listed} times (${show(counts)}) for custom data of ${objects} objects: read again after compact`);
            })
        );
    });

    it('REQ-M53 / REQ-M35: validating the style entries of a cells.set sorts no keys and writes no JSON text; the normal form shares one text colour object with every decoration (§2.3)', () => {
        check(
            SEED + 32,
            400,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const s: PropsPatch = {};
                for (const [k, v] of STYLE_ENTRIES) if (chance(rng, 1, 3)) s[k] = v;
                const colour: JsonObject = {};
                for (let i = rng.int(1, 6); i > 0; i--) colour[pick(rng, ['rgb', 'th', '中a', 'xy'])] = pick<Json>(rng, ['#123', 1, '中']);
                if (chance(rng, 1, 2)) s.bg = { rgb: '#abc' };
                const op: Op = { t: 'cells.set', sheet: 's1', cells: { 0: { [rng.int(0, 3)]: { s } } } };
                const { result: why, counts } = counted(() => validateOp(op), [PROBES.sort, PROBES.stringify]);
                holds(counts.sort === 0 && counts.stringify === 0, 'REQ-M53', () => `validating ${show(op, 800)} (verdict ${why}) sorted ${counts.sort} times and wrote ${counts.stringify} JSON texts`);
                // the text colour goes into every decoration that is set, as one object
                const style: JsonObject = { cl: { rgb: '#111' } };
                for (const d of ['ul', 'st', 'ol']) if (chance(rng, 2, 3)) style[d] = { s: 1 };
                const ns = normStyle(style) as { [k: string]: { cl?: unknown } } | undefined;
                for (const d of ['ul', 'st', 'ol']) if (ns?.[d]) holds(ns[d]!.cl === ns.cl, 'REQ-M53 / REQ-M35', () => `normStyle(${show(style)}) gave decoration ${d} a colour of its own: ${show(ns)}`);
            })
        );
    });

    it('REQ-M44: intersectingFlags tells, for every rectangle, whether it meets one of the other list (or another of its own), as testing every pair does, for lists of any order and coordinates up to 2^16', () => {
        check(
            SEED + 33,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const span = pick(rng, [300, 5000, 65000]);
                const rect = (): Rect => {
                    const r0 = rng.int(0, span);
                    const c0 = rng.int(0, span);
                    return { r0, r1: r0 + rng.int(0, pick(rng, [0, 3, 400])), c0, c1: c0 + rng.int(0, pick(rng, [1, 3, 400])) };
                };
                const a = Array.from({ length: rng.int(0, 80) }, rect);
                const b = chance(rng, 1, 3) ? null : Array.from({ length: rng.int(0, 80) }, rect);
                const got = intersectingFlags(a, b);
                const want = a.map((r, i) => (b === null ? a.some((q, j) => j !== i && rectsIntersect(r, q)) : b.some((q) => rectsIntersect(r, q))));
                const bad = want.findIndex((w, i) => w !== got[i]);
                holds(got.length === a.length && bad < 0, 'REQ-M44', () => `rectangle ${bad} ${show(a[bad])}: flagged ${got[bad]}, meets ${want[bad]}; a=${show(a, 1500)} b=${show(b, 1500)}`);
            })
        );
    });
});
