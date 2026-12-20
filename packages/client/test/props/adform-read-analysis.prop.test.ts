/**
 * Batch "adapters-formula", family read-analysis: the read list of REQ-AD211 (`reads.ts`) judges a value write unread only
 * when no formula of the workbook reads it as the engine of Univer 1.6.3 builds and reads its formulas, so that the
 * result kept at rest (REQ-AD127) is never one the write changed.
 *
 * Invariants:
 *  - RA1 (04 REQ-AD211, REQ-AD213, REQ-AD214, REQ-AD217, REQ-AD218, REQ-AD220, REQ-AD124; ASM-AD153, ASM-AD154,
 *    ASM-AD156, ASM-AD157, ASM-AD158): over generated workbooks (testkit `props/formula-refs.ts`: references of every
 *    shape, `$` on any end, ends in either order, whole columns and rows, on the own sheet or on another one named bare,
 *    quoted, in another case or in another script, with quotes and error literals in its name; texts holding quotes and
 *    quoted names, error literals, address-shaped called words; shared-formula groups with one to three cells of formula
 *    text, members, members whose `f` is a text but no formula, orphan members; with an array or not), a sequence of
 *    writes of cells the engine reads (by either client's host, by a third client's operations applied to both, or a host
 *    writing `{f, si}` into the formula area, REQ-AD125's shape): at rest after each step both clients hold the same
 *    model, each Univer holds its model, and each shows what a fresh Univer of the model at its stable result shows.
 *    In a workbook without the array, a difference that a bare Univer given the same commands shows too is the engine's
 *    own (04 LIM-AD71) and not counted; how many were set aside is printed at the end of the file. With the array
 *    nothing is set aside: every edit brings a run (REQ-AD122), and LIM-AD71 says the limitation does not apply there.
 *  - RA3 (REQ-AD211, REQ-AD213, REQ-AD217, REQ-AD124; ASM-AD153, ASM-AD154, ASM-AD157, ASM-AD161): four sheets, each
 *    with one shared group whose formula names one or two references (testkit `genGroup`: two groups in three drawn to
 *    cross for the side their members lie on, those sides a permutation of above, below, left and right; ranges with near
 *    ends, whole columns and rows, `$` on one end, ends in either order, on the own sheet or another), now and then a
 *    second cell of formula text before the formula cell or a member whose `f` is a text but no formula after it; host
 *    writes and a third client's operations of the cells inside the box of a member's ends moved and not moved that no
 *    formula cell reads itself (now and then any data cell): at rest after each, the editor's Univer holds its model and
 *    shows what the fresh Univer of the model at its stable result shows, with RA1's rule for what is set aside.
 *  - RA2 (REQ-AD214, REQ-AD211; ASM-AD155; 10 LIM-67): a workbook holding a defined name the host wrote, named like an
 *    address (`AB1`), in another script, or a LAMBDA called by name, with a formula using it: after a write of a cell the
 *    name stands for, the editor shows what a bare Univer given the same name and commands shows (names are not in the
 *    model, so the fresh Univer of the model cannot hold it).
 *
 * Several Univers in one process: no formula here calls SUMIF, AVERAGEIF or LOOKUP (04 LIM-AD41 is not met).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { FormulaCell, GroupSpec, NamedSheet } from '../../../testkit/src/props/formula-refs';
import type { Side } from './adflow-world';
import { cloneBook, digestBook, extractBook } from '@univer-collab/ot';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import fc from 'fast-check';
import { afterAll, describe, it } from 'vitest';
import { checkAsync } from '../../../testkit/src/props/async';
import { computed, DATA, dataCells, FORMULAS, genFormula, genFormulaCells, genGroup, OTHER_NAMES, targetOf } from '../../../testkit/src/props/formula-refs';
import { holds, propsSeed, rngOf, show, Violation } from '../../../testkit/src/props/harness';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { readBook } from '../../src/index';
import { rest, withWorld, type World } from './adcap-world';
import { joiner, pass, range } from './adflow-world';

const SEED = propsSeed(0xad_f0_a1);
/** Shrinks tried at most for a failing case of an end-to-end property: each reruns Univers (a failure still prints the seed and the case shrunk so far). */
const SHRINKS = 30;
const IDS = 'REQ-AD211 REQ-AD213 REQ-AD214 REQ-AD217 REQ-AD218 REQ-AD124';
/** RA3's runs (`PROPS_RUNS` scales them as the harness does). */
const RA3_RUNS = 60;
/** Differences set aside because a bare Univer given the same commands showed them too (printed at the end). */
const setAside: string[] = [];
afterAll(() => {
    console.log(`adform-read-analysis: ${setAside.length} difference(s) a bare Univer showed too${setAside.length ? `:\n${setAside.slice(0, 6).join('\n')}` : ''}`);
});

interface Spec {
    sheets: NamedSheet[];
    cells: FormulaCell[];
    array: boolean;
}

function genSpec(rng: Rng): Spec {
    const [n2, n3] = pick(rng, OTHER_NAMES);
    const sheets: NamedSheet[] = [{ id: 's1', name: 'Tab1' }, { id: 's2', name: n2 }, { id: 's3', name: n3 }];
    return { sheets, cells: genFormulaCells(rng, sheets, 's1'), array: chance(rng, 1, 2) };
}

/** RA3's workbook: four sheets of data (distinct per sheet) and their groups; the array on the third (rows 10..11). */
function groupsBook(spec: GroupSpec): Book {
    const sheets: Record<string, unknown> = {};
    spec.sheets.forEach((s, i) => {
        const data: Record<number, Record<number, unknown>> = dataCells(1000 * i);
        for (const x of spec.cells.get(s.id) ?? []) (data[x.r] ??= {})[x.c] = { ...x.cell };
        if (s.id === 's3' && spec.array) (data[9] ??= {})[0] = { f: '=SEQUENCE(2)' };
        sheets[s.id] = { id: s.id, name: s.name, rowCount: 20, columnCount: 16, cellData: data };
    });
    return extractBook({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: spec.sheets.map((s) => s.id), sheets } as never);
}

function bookOf(spec: Spec): Book {
    const s1: Record<number, Record<number, unknown>> = dataCells(0);
    for (const x of spec.cells) (s1[x.r] ??= {})[x.c] = { ...x.cell };
    const s3: Record<number, Record<number, unknown>> = dataCells(2000);
    // an array nobody reads (rows 10..11 of the third sheet): every write a formula may read brings a run (REQ-AD122)
    if (spec.array) (s3[9] ??= {})[0] = { f: '=SEQUENCE(2)' };
    return extractBook({
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: ['s1', 's2', 's3'],
        sheets: {
            s1: { id: 's1', name: spec.sheets[0]!.name, rowCount: 20, columnCount: 16, cellData: s1 },
            s2: { id: 's2', name: spec.sheets[1]!.name, rowCount: 14, columnCount: 16, cellData: dataCells(1000) },
            s3: { id: 's3', name: spec.sheets[2]!.name, rowCount: 14, columnCount: 16, cellData: s3 },
        },
    } as never);
}

const num = (v: number) => ({ v, t: 2 });
type Rect = ReturnType<typeof range>;
const cellsOf = (g: Rect, cell: (r: number, c: number) => Record<string, unknown>) => {
    const out: Record<number, Record<number, Record<string, unknown>>> = {};
    for (let r = g.startRow; r <= g.endRow; r++) for (let c = g.startColumn; c <= g.endColumn; c++) (out[r] ??= {})[c] = cell(r, c);
    return out;
};
const command = (h: Headless, sheet: string, g: Rect, value: Record<number, Record<number, unknown>>) =>
    h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: g, value });

/**
 * Both sides against the fresh Univer of the first's model at its stable result; a difference the bare Univer (given
 * the same commands) shows too is set aside when `limited`: only a workbook without an array or a circular reference
 * shows the engine's own stale members on the clients present (04 LIM-AD71: one that holds an array runs after every
 * edit, REQ-AD122, and the limitation does not apply), so a workbook with the array sets nothing aside.
 */
async function compare(w: World, sides: readonly Side[], bare: Headless, where: string, log: readonly string[], limited: boolean): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push(`${where}: digests differ`);
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${where}: ${s.name}'s Univer is not its model`);
    let o: Headless;
    try {
        o = (await stableFresh(cloneBook(sides[0]!.ed.model))).h;
        w.univers.push(o);
    } catch (e) {
        throw new Violation(IDS, `${where}: the oracle's bare Univer did not come to rest: ${show(String((e as Error).message), 200)}`);
    }
    const os = shownState(o);
    const bs = shownState(bare);
    for (const s of sides) {
        const ss = shownState(s.h);
        for (const d of shownDiff(os, ss, 64)) {
            const k = d.slice(0, d.indexOf(': '));
            if (limited && (bs.get(k) ?? '') === (ss.get(k) ?? '')) setAside.push(`${where} ${s.name} ${d} :: ${log.join(' / ').slice(0, 1500)}`);
            else out.push(`${where}: stable~${s.name} ${d} (bare ${bs.get(k) || '(nothing)'})`);
        }
    }
    return out;
}

/** A cell the engine reads for some formula of `cells` (or any data cell, now and then). */
function target(rng: Rng, spec: Spec): { sheet: string; r: number; c: number } {
    const reading = computed(spec.cells).filter((x) => x.refs.length);
    if (reading.length && !chance(rng, 1, 6)) {
        const x = pick(rng, reading);
        const t = targetOf(rng, pick(rng, x.refs), x.dr, x.dc);
        if (t) return t;
    }
    return { sheet: pick(rng, ['s1', 's2', 's3']), r: rng.int(DATA.r0, DATA.r1), c: rng.int(DATA.c0, DATA.c1) };
}

describe('adform read-analysis: a write judged unread is one no formula reads as the engine reads it', () => {
    it('RA1: generated references and shared groups, writes of the cells they read by either client, a third client or a host formula; at rest both equal the fresh Univer of the model', async () => {
        await checkAsync(SEED, 26, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const spec = genSpec(rng);
            const model = bookOf(spec);
            const A = joiner(w, model, 'A', { rest: 10 });
            const B = joiner(w, model, 'B', { rest: 10 });
            for (const s of [A, B]) w.later(s.ed.onDirty(() => undefined));
            const bare = w.univer(cloneBook(model), { formula: true });
            await rest([A.h, B.h, bare]);
            const log: string[] = [`sheets ${show(spec.sheets.map((s) => s.name))} array ${spec.array} cells ${show(spec.cells.map((x) => [x.r, x.c, x.cell]))}`];
            const found = await compare(w, [A, B], bare, 'after the load', log, !spec.array);
            holds(found.length === 0, IDS, () => `${found.join('\n')}\n${log.join('\n')}`);
            const steps = rng.int(3, 6);
            for (let i = 0; i < steps; i++) {
                const kind = pick(rng, ['A', 'A', 'B', 'peer', 'formula'] as const);
                if (kind === 'formula') {
                    // REQ-AD125's shape: the host writes {f, si} (or {f}) into a cell of the formula area
                    const r = rng.int(FORMULAS.r0, FORMULAS.r1);
                    const c = rng.int(FORMULAS.c0, FORMULAS.c1);
                    const old = spec.cells.find((x) => x.r === r && x.c === c);
                    const { f, refs } = genFormula(rng, spec.sheets, 's1');
                    const si = old?.cell.si ?? (chance(rng, 1, 2) ? pick(rng, ['g', 'h']) : undefined);
                    const cell = si ? { f, si } : { f };
                    log.push(`A writes s1!${r},${c} ${show(cell)}`);
                    await command(A.h, 's1', range(r, r, c, c), { [r]: { [c]: cell } });
                    await command(bare, 's1', range(r, r, c, c), { [r]: { [c]: cell } });
                    spec.cells = [...spec.cells.filter((x) => x !== old), { r, c, cell, refs }];
                    await rest([A.h]);
                    pass(A, B);
                } else {
                    const t = target(rng, spec);
                    const wide = chance(rng, 1, 4);
                    const g = range(t.r, t.r + (wide && t.r < DATA.r1 ? 1 : 0), t.c, t.c);
                    const v = 100 + 10 * i + rng.int(0, 9);
                    const value = cellsOf(g, () => num(v));
                    log.push(`${kind} writes ${t.sheet}!${t.r},${t.c}${wide ? ' and the cell below' : ''} = ${v}`);
                    if (kind === 'peer') {
                        const op: Op = { t: 'cells.set', sheet: t.sheet, cells: cellsOf(g, () => ({ c: num(v) })) } as Op;
                        A.ed.apply([structuredClone(op)]);
                        B.ed.apply([structuredClone(op)]);
                    } else {
                        const [from, to] = kind === 'A' ? [A, B] : [B, A];
                        await command(from.h, t.sheet, g, value);
                        await rest([from.h]);
                        pass(from, to);
                    }
                    await command(bare, t.sheet, g, value);
                }
                await rest([A.h, B.h, bare]);
                // what the clients flush once at rest (a stable run writes no operation, REQ-AD116) goes to the other
                pass(A, B);
                pass(B, A);
                await rest([A.h, B.h]);
                const diffs = await compare(w, [A, B], bare, `step ${i + 1}`, log, !spec.array);
                holds(diffs.length === 0, IDS, () => `${diffs.join('\n')}\n${log.join('\n')}`);
            }
        })));
    }, 600_000);

    it('RA3: a shared group on each of four sheets whose formula names references drawn to cross (`$` on one end, ends in either order, whole columns and rows), members on each side, a second formula cell or a member with text no formula; writes of the cells only members may read; at rest the editor shows what the fresh Univer shows', async () => {
        const ids = 'REQ-AD211 REQ-AD213 REQ-AD217 REQ-AD124';
        await checkAsync(SEED + 2, RA3_RUNS, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const spec = genGroup(rng);
            const model = groupsBook(spec);
            const log: string[] = [`sheets ${show(spec.sheets.map((s) => s.name))} array ${spec.array} cells ${show([...spec.cells].map(([s, xs]) => [s, xs.map((x) => [x.r, x.c, x.cell])]))}`];
            const A = joiner(w, model, 'A', { rest: 10 });
            w.later(A.ed.onDirty(() => undefined));
            const bare = w.univer(cloneBook(model), { formula: true });
            await rest([A.h, bare]);
            const check = async (where: string) => {
                holds(digestBook(readBook(A.h)) === digestBook(A.ed.model), ids, () => `${where}: A's Univer is not its model\n${log.join('\n')}`);
                const sa = shownState(A.h);
                const sb = shownState(bare);
                // without the array, what A shows like the bare Univer is set aside (04 LIM-AD71) and the fresh one is
                // needed only where they differ; with it, A shows the stable result whatever the bare Univer shows
                if (!spec.array && !shownDiff(sb, sa, 1).length) return;
                const o = (await stableFresh(cloneBook(A.ed.model))).h;
                w.univers.push(o);
                const bad: string[] = [];
                for (const x of shownDiff(shownState(o), sa, 64)) {
                    const k = x.slice(0, x.indexOf(': '));
                    if (!spec.array && (sb.get(k) ?? '') === (sa.get(k) ?? '')) setAside.push(`RA3 ${where} ${x} :: ${log.join(' / ').slice(0, 1500)}`);
                    else bad.push(`${where}: stable~A ${x} (bare ${sb.get(k) || '(nothing)'})`);
                }
                holds(bad.length === 0, ids, () => `${bad.join('\n')}\n${log.join('\n')}`);
            };
            await check('after the load');
            const steps = rng.int(4, 9);
            for (let i = 0; i < steps; i++) {
                const t = chance(rng, 1, 6) || !spec.only.length ? { sheet: pick(rng, spec.sheets).id, r: rng.int(DATA.r0, DATA.r1), c: rng.int(DATA.c0, DATA.c1) } : pick(rng, spec.only);
                const v = 100 + 10 * i + rng.int(0, 9);
                const peer = chance(rng, 1, 3);
                log.push(`${peer ? 'peer' : 'A'} writes ${t.sheet}!${t.r},${t.c} = ${v}`);
                if (peer) A.ed.apply([{ t: 'cells.set', sheet: t.sheet, cells: { [t.r]: { [t.c]: { c: num(v) } } } } as Op]);
                else await command(A.h, t.sheet, range(t.r, t.r, t.c, t.c), { [t.r]: { [t.c]: num(v) } });
                await command(bare, t.sheet, range(t.r, t.r, t.c, t.c), { [t.r]: { [t.c]: num(v) } });
                await rest([A.h, bare]);
                A.ed.flush();
                await rest([A.h, bare]);
                await check(`step ${i + 1}`);
            }
        })));
    }, 600_000);

    const SET_NAME = 'formula.mutation.set-defined-name';
    const letters = (c: number) => String.fromCharCode(65 + c);
    it('RA2: a defined name the host wrote (shaped like an address, in another script, a LAMBDA called by name) and a formula using it; after a write of what it names the editor shows what a bare Univer given the same shows', async () => {
        const ids = 'REQ-AD214 REQ-AD211 ASM-AD155';
        await checkAsync(SEED + 1, 14, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const spec: Spec = { sheets: [{ id: 's1', name: 'Tab1' }, { id: 's2', name: 'Tab2' }, { id: 's3', name: 'Tab3' }], cells: [], array: chance(rng, 1, 2) };
            const model = bookOf(spec);
            const sheet = pick(rng, ['s1', 's2']);
            const r0 = rng.int(DATA.r0, DATA.r1 - 2);
            const c = rng.int(DATA.c0, DATA.c1);
            const tall = chance(rng, 1, 2) ? rng.int(1, 2) : 0;
            const ref = `${sheet === 's1' ? 'Tab1' : 'Tab2'}!$${letters(c)}$${r0 + 1}${tall ? `:$${letters(c)}$${r0 + 1 + tall}` : ''}`;
            const kind = pick(rng, ['address', 'address', 'script', 'plain', 'lambda', 'lambda'] as const);
            const name = kind === 'address' ? pick(rng, ['AB1', 'Q7', 'ZZ9']) : kind === 'script' ? pick(rng, ['价格', 'Précio']) : kind === 'plain' ? 'Price' : pick(rng, ['dbl', 'Twice']);
            const stands = kind === 'lambda' ? `=LAMBDA(x,x*SUM(${ref}))` : ref;
            const use = kind === 'lambda' ? pick(rng, [`=${name}(2)`, `=${name}(3)+1`, `=SUM(${name}(2),1)`]) : pick(rng, [`=SUM(${name})*2`, `=SUM(${name})+1`, `=MAX(${name},0)`]);
            const at = { r: rng.int(FORMULAS.r0, FORMULAS.r1), c: rng.int(FORMULAS.c0, FORMULAS.c1) };
            const log = `name ${name} = ${stands}; s1!${at.r},${at.c} ${use}; array ${spec.array}`;
            const A = joiner(w, model, 'A', { rest: 10 });
            w.later(A.ed.onDirty(() => undefined));
            const bare = w.univer(cloneBook(model), { formula: true });
            await rest([A.h, bare]);
            for (const h of [bare, A.h]) {
                const ok = h.commands.syncExecuteCommand(SET_NAME, { unitId: 'wb', id: 'n1', name, formulaOrRefString: stands, localSheetId: 'AllDefaultWorkbook' }, { onlyLocal: true });
                holds(ok === true, ids, () => `generator: the name was not set (${log})`);
            }
            await rest([A.h, bare]);
            const same = (where: string) => {
                const d = shownDiff(shownState(bare), shownState(A.h), 8);
                holds(d.length === 0, ids, () => `${where}: bare~A ${d.join('; ')} (${log})`);
            };
            for (const h of [bare, A.h]) await command(h, 's1', range(at.r, at.r, at.c, at.c), { [at.r]: { [at.c]: { f: use } } });
            await rest([A.h, bare]);
            A.ed.flush();
            await rest([A.h, bare]);
            same('after the formula');
            const writes = rng.int(1, 2);
            for (let i = 0; i < writes; i++) {
                const r = r0 + rng.int(0, tall);
                const v = 50 + 10 * i + rng.int(0, 9);
                for (const h of [bare, A.h]) await command(h, sheet, range(r, r, c, c), { [r]: { [c]: num(v) } });
                await rest([A.h, bare]);
                A.ed.flush();
                await rest([A.h, bare]);
                same(`after ${sheet}!${r},${c} = ${v}`);
            }
        })));
    }, 600_000);
});
