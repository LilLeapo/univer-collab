/**
 * Batch "adapters-formula", family case-insensitive-names: names compared without case are compared as the model and
 * the engine of Univer 1.6.3 compare them, never by exact text and never by another fold.
 *
 * Invariants:
 *  - CN1 (02 INV-M4, REQ-M49; 04 REQ-AD65, REQ-AD101): over generated workbooks whose sheet names hold capitals and
 *    letters whose fold is not ASCII (`İ`, `Σ`, `Ü`), a sequence of local renames by the mutation (an application's,
 *    a replay's) and by the command, sheet insertions by the mutation, and swaps in other case, each name drawn as a
 *    spelling of another sheet's name, of the sheet's own, or new: every flush is a list of operations the model takes
 *    one after the other (`validateOp`, `precheck`, `limitCheck`), never a failure; the Univer holds its model, its names
 *    are unique by `foldName`; and the names are the ones REQ-AD65 and REQ-AD101 give: the sheet the model knows under a
 *    name keeps it, a sheet renamed by the mutation to a name another holds goes back to its own, a sheet inserted under
 *    a held name gets `<name> (k)`, a rename by the command to a held name is refused and changes nothing.
 *  - CN2 (REQ-AD142, REQ-AD134, REQ-AD211, ASM-AD95): every spelling of a listed function that the engine calls by
 *    that name (checked on a bare Univer: the spelling computes what the plain name computes) — any case, a letter whose
 *    `toUpperCase` is the name's (`ſ`, `ı`), one prefix `_xlfn.`, `_xlws.`, `_xleta.` in any case, white space before the
 *    parenthesis, in any context — is found by every list: `bringsRuns` (stable.ts, `UNFOLLOWED_READS`), the testkit's
 *    `calls` and `VOLATILE`, and the read list (`formulaReads` reads everything).
 *  - CN3 (REQ-AD144, REQ-AD142, ASM-AD103, ASM-AD95): `killing` gives every spelling of a shape the verdict of the
 *    shape: names in any case and with `ſ`/`ı`, a prefix, white space of any kind after a name, a unary `+` before a
 *    reference argument, white space either side of a range's `:` and after a separator; shapes the engine never ends
 *    and controls it ends.
 *  - CN4 (REQ-AD220, ASM-AD160): over Univers made from raw workbook data holding sheets of one family of spellings
 *    (`tab`/`TAB`, `ı`/`i`/`I`, `tİn`/`tin`/`TIN`, `σx`/`ΣX`/`ςx`; Univer's load renames one that is another's in
 *    lower case, so it holds what it holds), a reference to a sheet in any spelling of the family reads, by the read
 *    list, the sheet the engine reads (the engine's value tells which), or everything.
 *
 * No SUMIF or AVERAGEIF runs in two Univers at once (04 LIM-AD41): CN2's bare Univer is the only one of its run.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import { digestBook, emptyBook, extractSheet, foldName } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { SetWorksheetNameCommand } from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { engineSettled } from '../../../testkit/src/headless';
import { calls } from '../../../testkit/src/names';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { cellToken } from '../../../testkit/src/shown';
import { VOLATILE } from '../../../testkit/src/volatile';
import { readBook } from '../../src/index';
import { heldSheets, killing } from '../../src/univer/kept';
import { formulaReads } from '../../src/univer/reads';
import { bringsRuns, sheetsOf, UNFOLLOWED_READS } from '../../src/univer/stable';
import { attempt, replay, replicated, sheet as sheetOf, withWorld, workbook } from './adcap-world';

const SEED = propsSeed(0xad_f0_c1);
/** Shrinks tried at most for a failing case of an end-to-end property: each reruns Univers (a failure still prints the seed and the case shrunk so far). */
const SHRINKS = 30;
const ch = (...codes: number[]) => String.fromCharCode(...codes);

// ---------------------------------------------------------------------------------------------------------------
// spellings

/** For each capital A..Z, the characters whose `toUpperCase` is that capital alone (a..z, `ſ` for S, `ı` for I). */
const PREIMAGES = new Map<string, string[]>();
for (let x = 0; x < 0x10000; x++) {
    if (x >= 0xd800 && x <= 0xdfff) continue;
    const c = ch(x);
    const u = c.toUpperCase();
    if (u.length === 1 && u !== c && /^[A-Z]$/.test(u)) {
        const list = PREIMAGES.get(u) ?? [];
        list.push(c);
        PREIMAGES.set(u, list);
    }
}
/** White space JavaScript's `\s` (and `trim`) takes, the engine's trim (ASM-AD103). */
const SPACES = [' ', ch(0xa0), ch(0x3000), ch(0x2003), ch(0xfeff), '\t', ch(0x205f)];

/** A name in a spelling the engine upper-cases to it: each letter itself or a character whose `toUpperCase` it is. */
function spellName(rng: Rng, name: string): string {
    let out = '';
    for (const c of name) {
        const pre = PREIMAGES.get(c);
        out += pre && chance(rng, 1, 2) ? pick(rng, pre) : c;
    }
    return out;
}
const PREFIXES = ['_XLFN.', '_XLWS.', '_XLETA.'];
function spellCall(rng: Rng, name: string): string {
    const prefix = chance(rng, 1, 2) ? spellName(rng, pick(rng, PREFIXES)) : '';
    const space = chance(rng, 1, 2) ? '' : pick(rng, SPACES);
    return `${prefix}${spellName(rng, name)}${space}`;
}

// ---------------------------------------------------------------------------------------------------------------
// CN1

const BASE_NAMES = ['Data', 'Tab1', `${ch(0x130)}stanbul`, `${ch(0x3a3, 0x391, 0x3a3)}`, `${ch(0xdc)}n${ch(0xef)}`, 'Report', 'B0', 'Q2x'];
/** A spelling of `name` the model folds alike (each character itself, in upper or in lower case), else `name` upper-cased. */
function sameSpelling(rng: Rng, name: string): string {
    for (let k = 0; k < 4; k++) {
        let out = '';
        for (const c of name) out += pick(rng, [c, c.toUpperCase(), c.toLowerCase()]);
        if (out !== name && foldName(out) === foldName(name) && out.length <= 255) return out;
    }
    return foldName(name.toUpperCase()) === foldName(name) ? name.toUpperCase() : name;
}

function namesOf(h: Headless): Array<[string, string]> {
    return workbook(h).getSheets().map((ws) => [ws.getSheetId(), ws.getName()]);
}

type Step =
    | { t: 'mutRename'; id: string; name: string }
    | { t: 'cmdRename'; id: string; name: string }
    | { t: 'mutInsert'; id: string; index: number; name: string }
    | { t: 'swap'; a: string; b: string; na: string; nb: string };

describe('adform case-insensitive-names: names compared without case are compared as the model and the engine compare them', () => {
    it('CN1: local renames (mutation and command), insertions and swaps in other case; every flush is valid, the Univer is its model, the names are those of REQ-AD65 and REQ-AD101', async () => {
        const ids = 'INV-M4 REQ-M49 REQ-AD65 REQ-AD101';
        await checkAsync(SEED, 60, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const n = rng.int(2, 4);
            const pool = [...BASE_NAMES];
            const book: Book = emptyBook();
            book.props.name = 'Book';
            for (let i = 0; i < n; i++) {
                const name = pool.splice(rng.int(0, pool.length - 1), 1)[0]!;
                book.sheets.set(`s${i + 1}`, extractSheet({ name, rowCount: 4, columnCount: 3 }));
                book.order.push(`s${i + 1}`);
            }
            const h = w.univer(book);
            const ed = w.editor(h);
            const log: string[] = [`sheets ${show(namesOf(h))}`];
            const steps = rng.int(1, 4);
            let made = 0;
            for (let i = 0; i < steps; i++) {
                const now = namesOf(h);
                const held = (name: string, except: string) => now.some(([id, n2]) => id !== except && foldName(n2) === foldName(name));
                const [x, xn] = pick(rng, now);
                const others = now.filter(([id]) => id !== x);
                const nameFor = () => {
                    const kind = pick(rng, ['other', 'other', 'own', 'new'] as const);
                    if (kind === 'other' && others.length) return sameSpelling(rng, pick(rng, others)[1]);
                    if (kind === 'own') return sameSpelling(rng, xn);
                    return `${pick(rng, ['New', 'nEW', `${ch(0x131)}x`])}${rng.int(1, 9)}`;
                };
                const kind = pick(rng, ['mutRename', 'mutRename', 'cmdRename', 'mutInsert', 'swap'] as const);
                let step: Step;
                if (kind === 'swap' && others.length) {
                    const [y, yn] = pick(rng, others);
                    step = { t: 'swap', a: x, b: y, na: sameSpelling(rng, yn), nb: sameSpelling(rng, xn) };
                } else if (kind === 'mutInsert') step = { t: 'mutInsert', id: `n${++made}`, index: rng.int(0, now.length), name: nameFor() };
                else {
                    // a name the sheet has already, letter for letter, is no rename
                    const name = nameFor();
                    step = { t: kind === 'cmdRename' ? 'cmdRename' : 'mutRename', id: x, name: name === xn ? `Other${rng.int(1, 9)}` : name };
                }
                log.push(show(step));
                // the names REQ-AD65 and REQ-AD101 give
                const want = new Map(now);
                let refused: boolean | undefined;
                if (step.t === 'mutRename') want.set(step.id, held(step.name, step.id) ? xn : step.name);
                else if (step.t === 'cmdRename') {
                    refused = held(step.name, step.id);
                    if (!refused) want.set(step.id, step.name);
                } else if (step.t === 'mutInsert') {
                    let name = step.name;
                    if (held(name, '')) {
                        let k = 2;
                        while (held(`${step.name} (${k})`, '')) k++;
                        name = `${step.name} (${k})`;
                    }
                    want.set(step.id, name);
                } else {
                    want.set(step.a, step.na);
                    want.set(step.b, step.nb);
                }
                const before = structuredClone(ed.model);
                if (step.t === 'mutRename') h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: step.id, name: step.name });
                else if (step.t === 'cmdRename') {
                    const r = await h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: step.id, name: step.name }).catch(() => false);
                    holds(r === !refused, ids, () => `the command ${refused ? 'ran' : 'was refused'} (result ${String(r)})\n${log.join('\n')}`);
                } else if (step.t === 'mutInsert') {
                    h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: step.index, sheet: mergeWorksheetSnapshotWithDefault({ id: step.id, name: step.name, rowCount: 4, columnCount: 3 } as never) });
                } else {
                    h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: step.a, name: step.na });
                    h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: step.b, name: step.nb });
                }
                const flushed = attempt(() => ed.flush());
                holds(flushed.thrown === undefined, ids, () => `flush threw ${flushed.thrown}\n${log.join('\n')}`);
                const ops = flushed.value as Op[];
                const r = replay(before, ops);
                holds(r.refused === undefined, ids, () => `the model refuses the flush: ${r.refused}\n${log.join('\n')}`);
                holds(replicated(r.book!) === replicated(ed.model), ids, () => `the flush does not lead to the editor's model\n${log.join('\n')}`);
                holds(digestBook(readBook(h)) === digestBook(ed.model), ids, () => `the Univer is not its model: ${show(namesOf(h))} vs ${show([...ed.model.sheets].map(([id, s]) => [id, s.props.name]))}\n${log.join('\n')}`);
                const got = namesOf(h);
                const folds = got.map(([, n2]) => foldName(n2));
                holds(new Set(folds).size === folds.length, ids, () => `two names fold alike: ${show(got)}\n${log.join('\n')}`);
                const wanted = [...want].sort();
                holds(show([...got].sort()) === show(wanted), ids, () => `names ${show(got)}, REQ-AD65/REQ-AD101 give ${show(wanted)}\n${log.join('\n')}`);
            }
        })));
    }, 600_000);

    // -----------------------------------------------------------------------------------------------------------
    // CN2

    /** The listed functions with arguments that compute in the workbook below, and the lists that must find them. */
    const LISTED: ReadonlyArray<[string, string]> = [
        ['SUMIF', '(H1:H3,">1",I1:I3)'], ['AVERAGEIF', '(H1:H3,">1",I1:I3)'], ['LOOKUP', '(2,H1:H3,I1:I3)'], ['GETPIVOTDATA', '("x",H1)'],
        ['CELL', '("row",H2)'], ['RAND', '()'], ['RANDBETWEEN', '(4,4)'], ['RANDARRAY', '(1,1,5,5,TRUE)'], ['NOW', '()'], ['INDIRECT', '("H2")'],
        ['OFFSET', '(H1,1,0)'], ['TODAY', '()'],
    ];
    const VOLATILE_NAMES = new Set(['RAND', 'RANDBETWEEN', 'RANDARRAY', 'NOW']);
    const CONTEXTS: ReadonlyArray<(call: string) => string> = [(c) => `=${c}`, (c) => `=1+${c}`, (c) => `=IF(TRUE,${c},0)`, (c) => `=(${c})`, (c) => `=-${c}*1`];

    it('CN2: every spelling the engine calls by a listed name is found by every list (stable.ts, the testkit, the read list)', async () => {
        const ids = 'REQ-AD142 REQ-AD134 REQ-AD211';
        await checkAsync(SEED + 1, 40, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const cases = Array.from({ length: 4 }, () => {
                const [name, args] = pick(rng, LISTED);
                const ctx = pick(rng, CONTEXTS);
                return { name, plain: ctx(`${name}${args}`), spelled: ctx(`${spellCall(rng, name)}${args}`) };
            });
            const cells: Record<number, Record<number, unknown>> = { 0: { 7: { v: 1, t: 2 }, 8: { v: 10, t: 2 } }, 1: { 7: { v: 2, t: 2 }, 8: { v: 20, t: 2 } }, 2: { 7: { v: 3, t: 2 }, 8: { v: 30, t: 2 } } };
            cases.forEach((c, i) => ((cells[5 + 2 * i] ??= {})[0] = { f: c.plain }, (cells[5 + 2 * i] ??= {})[1] = { f: c.spelled }));
            const book: Book = emptyBook();
            book.props.name = 'Book';
            book.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 16, columnCount: 10, cellData: cells } as never));
            book.order.push('s1');
            const h = w.univer(book, { formula: true });
            await engineSettled([h]);
            const ws = sheetOf(h, 's1')!;
            const names = new Map([['Tab1', 's1']]);
            for (const [i, c] of cases.entries()) {
                const plain = cellToken(ws, 5 + 2 * i, 0);
                const spelled = cellToken(ws, 5 + 2 * i, 1);
                // the engine calls the spelling by the name: it computes what the plain name computes (a volatile one: a number)
                const known = !plain.includes('#NAME?') && (spelled === plain || (VOLATILE_NAMES.has(c.name) && spelled.startsWith('n:')) || (c.name === 'TODAY' && spelled.startsWith('n:')));
                if (!known) continue;
                const at = `${show(c.spelled)} (the engine: ${spelled}, the plain name ${plain})`;
                if (c.name in UNFOLLOWED_READS) holds(bringsRuns({ f: c.spelled }), ids, () => `stable.ts: bringsRuns misses ${at}`);
                holds(calls([c.name]).test(c.spelled), ids, () => `testkit calls([${c.name}]) misses ${at}`);
                if (VOLATILE_NAMES.has(c.name)) holds(VOLATILE.test(c.spelled), ids, () => `testkit VOLATILE misses ${at}`);
                holds(formulaReads(c.spelled, 's1', names) === 'all', ids, () => `the read list does not read everything for ${at}: ${show(formulaReads(c.spelled, 's1', names))}`);
            }
        })));
    }, 600_000);

    // -----------------------------------------------------------------------------------------------------------
    // CN3

    type Part = string | { name: string } | { ref: [string, string]; plus?: boolean } | { sep: true };
    const KILLING: ReadonlyArray<readonly Part[]> = [
        [{ name: 'SWITCH' }, '()'],
        [{ name: 'LOOKUP' }, '(2', { sep: true }, { ref: ['A1', 'A6'], plus: true }, { sep: true }, '5)'],
        [{ name: 'LOOKUP' }, '(2', { sep: true }, '(', { ref: ['A1', 'A6'], plus: true }, ')', { sep: true }, '5)'],
        [{ name: 'DROP' }, '(""', { sep: true }, '"")'],
        [{ name: 'TRANSPOSE' }, '(', { name: 'INDIRECT' }, '("Nope!A1:A3"))'],
        [{ name: 'SUM' }, '(', { ref: ['Nope!A1', 'A3'] }, ')'],
    ];
    const COMPUTED: ReadonlyArray<readonly Part[]> = [
        [{ name: 'LOOKUP' }, '(2', { sep: true }, { ref: ['A1', 'A6'], plus: true }, { sep: true }, { ref: ['B1', 'B6'], plus: true }, ')'],
        [{ name: 'SWITCH' }, '(1', { sep: true }, '1', { sep: true }, '2)'],
        [{ name: 'LOOKUP' }, '(2', { sep: true }, '{1,2,3}', { sep: true }, '5)'],
        [{ name: 'LOOKUP' }, '(2', { sep: true }, '-', { ref: ['A1', 'A6'] }, { sep: true }, '5)'],
        [{ name: 'SUM' }, '(', { ref: ['Tab2!A1', 'A3'], plus: true }, ')'],
    ];
    const plainText = (parts: readonly Part[]) => `=${parts.map((p) => (typeof p === 'string' ? p : 'name' in p ? p.name : 'ref' in p ? `${p.ref[0]}:${p.ref[1]}` : ',')).join('')}`;
    function spelled(rng: Rng, parts: readonly Part[]): string {
        let out = '=';
        for (const p of parts) {
            if (typeof p === 'string') out += p;
            else if ('name' in p) out += spellCall(rng, p.name);
            else if ('ref' in p) {
                const plus = p.plus ? '+'.repeat(pick(rng, [0, 0, 1, 2])) : '';
                const around = () => (chance(rng, 1, 2) ? '' : pick(rng, SPACES));
                out += `${plus}${p.ref[0]}${around()}:${around()}${p.ref[1]}`;
            } else out += `,${chance(rng, 1, 2) ? '' : pick(rng, SPACES)}`;
        }
        return out;
    }

    it('CN3: killing gives every spelling of a shape (case, ſ and ı, prefixes, white space of any kind, unary +, spaces around :) the shape\'s verdict', () => {
        const ids = 'REQ-AD144 REQ-AD142';
        const sheets = heldSheets(['Tab1', 'Tab2']);
        const shapes = [...KILLING.map((p) => [p, true] as const), ...COMPUTED.map((p) => [p, false] as const)];
        check(SEED + 2, 400, fc.property(fc.gen(), (g) => {
            const rng = rngOf(g);
            const [parts, kills] = pick(rng, shapes);
            holds(killing(plainText(parts), sheets) === kills, 'generator', () => ` the plain spelling ${plainText(parts)} is not ${kills ? 'kept' : 'computed'}`);
            const f = spelled(rng, parts);
            holds(killing(f, sheets) === kills, ids, () => `${show(f)} (a spelling of ${plainText(parts)}) is ${kills ? 'not kept' : 'kept'}`);
        }));
    });

    // -----------------------------------------------------------------------------------------------------------
    // CN4

    const FAMILIES: ReadonlyArray<readonly string[]> = [
        ['tab', 'TAB', 'Tab'], ['data', 'DATA', 'Data', 'dAtA'], [`${ch(0x131)}`, 'i', 'I'], [`t${ch(0x130)}n`, 'tin', 'TIN'], [`${ch(0x3c3)}x`, `${ch(0x3a3)}X`, `${ch(0x3c2)}x`],
        // a capital sigma that ends a word lower-cases to the final sigma (`toLowerCase` is context-sensitive): `xς` and
        // `xσ` are two names to Univer and its engine, one to the model (02 REQ-M49 folds ς to σ); `XΣ` is `xς`'s
        [`x${ch(0x3c2)}`, `X${ch(0x3a3)}`, `x${ch(0x3c3)}`], [`${ch(0x391, 0x3a3)}`, `${ch(0x3b1, 0x3c2)}`, `${ch(0x3b1, 0x3c3)}`],
    ];

    it('CN4: sheets of one family of spellings (as Univer holds them); a reference in any spelling reads, by the read list, the sheet the engine reads', async () => {
        const ids = 'REQ-AD220 REQ-AD211';
        await checkAsync(SEED + 3, 30, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const family = [...pick(rng, FAMILIES)];
            const n = rng.int(2, family.length);
            const chosen: string[] = [];
            while (chosen.length < n) chosen.push(family.splice(rng.int(0, family.length - 1), 1)[0]!);
            const spellings = [...chosen, ...family, chosen[0]!.toUpperCase(), chosen[0]!.toLowerCase()];
            const refs = Array.from({ length: 4 }, () => pick(rng, spellings));
            const sheets: Record<string, unknown> = {};
            const order = ['s1'];
            const s1: Record<number, Record<number, unknown>> = {};
            refs.forEach((r, i) => ((s1[i] ??= {})[0] = { f: `='${r.replace(/'/g, "''")}'!H1*1` }));
            sheets.s1 = { id: 's1', name: 'Main', rowCount: 8, columnCount: 10, cellData: s1 };
            chosen.forEach((name, i) => {
                const id = `t${i}`;
                order.push(id);
                sheets[id] = { id, name, rowCount: 8, columnCount: 10, cellData: { 0: { 7: { v: 1000 * (i + 1), t: 2 } } } };
            });
            const h = w.univerOf({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: order, sheets }, { formula: true });
            await engineSettled([h]);
            const held = sheetsOf(h).map((ws) => [ws.getName(), ws.getSheetId()] as [string, string]);
            // Univer's load renames a sheet whose name is another's in lower case (`TAB` beside `tab` is held as `TAB1`): the
            // names it holds are the ones the engine finds, whatever they became
            holds(held.length === 1 + chosen.length, 'generator', () => ` the Univer holds ${show(held)}, not ${show(chosen)}`);
            const names = new Map<string, string>();
            for (const [nm, id] of held) names.set(nm, id);
            const ws = sheetOf(h, 's1')!;
            for (const [i, r] of refs.entries()) {
                const f = `='${r.replace(/'/g, "''")}'!H1*1`;
                const shown = cellToken(ws, i, 0);
                const m = /^n:(\d+)\|/.exec(shown);
                const engineReads = m ? `t${Number(m[1]) / 1000 - 1}` : undefined;
                const reads = formulaReads(f, 's1', names);
                if (reads === 'all') continue;
                holds(engineReads !== undefined && reads.length === 1 && reads[0]!.sheet === engineReads, ids, () => `${show(f)} over sheets ${show(held)}: the read list reads ${show(reads.map((x) => x.sheet))}, the engine shows ${shown} (${engineReads ?? 'no sheet'})`);
            }
        })));
    }, 600_000);
});
