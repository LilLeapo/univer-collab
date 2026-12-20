/**
 * Round 22 of the Univer adapters (docs/reviews/2026-12-17-r22-triage-adapters.md), R22A-A4 in a Turkish runtime
 * (REQ-AD220, ASM-AD160, REQ-AD197, ASM-AD127): the engine looks a sheet up by its exact name first, then the first sheet
 * in the workbook's order whose `toLocaleLowerCase()` (no argument: the runtime's default language) is the name's
 * (engine-formula 1.6.3 `setForcedSheetId`). Every client of a document uses one case mapping, a Turkish browser allowed
 * (REQ-AD132). In it `'I'.toLocaleLowerCase()` is `ı`: with sheets `ı` and `i` the engine reads `='I'!H1` from `ı`; the
 * reading took `toLowerCase()` and the last sheet, read `i`, judged a write of `ı!H1` unread, and REQ-AD127 put the old
 * value back (A's q13).
 *
 * Node's `toLocaleLowerCase()` does not follow `LANG`; the browser's default is emulated as A's q13 does: this file (its
 * own worker) makes `toLocaleLowerCase()` without an argument use `tr`, and puts it back after.
 */
import type { Book } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { formulaReads } from '../src/univer/reads';

const original = String.prototype.toLocaleLowerCase;
beforeAll(() => {
    // eslint-disable-next-line no-extend-native
    String.prototype.toLocaleLowerCase = function (this: string, ...locales: unknown[]) {
        return original.apply(this, (locales.length && locales[0] !== undefined ? locales : ['tr']) as never);
    };
});
afterAll(() => {
    // eslint-disable-next-line no-extend-native
    String.prototype.toLocaleLowerCase = original;
});

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(book: Book, name: string): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
    open.push(ed);
    ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, name };
}

async function compareSides(sides: Side[], max = 4): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push(`(oracle: ${run.passes} passes, not converged)`);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));
const num = (v: number) => ({ v, t: 2 });
type Cells = Record<number, Record<number, unknown>>;
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v;

function bookOf(sheets: Array<{ id: string; name: string; cells: Cells }>): Book {
    const raw: Record<string, unknown> = {};
    for (const s of sheets) raw[s.id] = { id: s.id, name: s.name, rowCount: 20, columnCount: 12, cellData: s.cells };
    return extractBook({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: sheets.map((s) => s.id), sheets: raw } as never);
}

type Fixed = [boolean, boolean, boolean, boolean];
const read = (f: string, names: ReadonlyMap<string, string>) => {
    const x = formulaReads(f, 's1', names);
    return x === 'all' ? 'all' : x.map((g) => ({ sheet: g.sheet, r0: g.r0, r1: g.r1, c0: g.c0, c1: g.c1, fixed: g.fixed }));
};
const cell = (sheet: string) => [{ sheet, r0: 0, r1: 0, c0: 7, c1: 7, fixed: [false, false, false, false] as Fixed }];

describe('R22A-A4 in a Turkish runtime: a sheet is looked up by the runtime\'s case mapping, the first in the workbook\'s order [REQ-AD220, ASM-AD160, REQ-AD197, ASM-AD127]', () => {
    it('the runtime is Turkish here: `I` lower-cases to `ı`', () => {
        expect(['I'.toLocaleLowerCase(), 'I'.toLowerCase(), 'İ'.toLocaleLowerCase()]).toEqual(['ı', 'i', 'i']);
    });

    it('sheets ı and i: =\'I\'!H1 reads ı (the engine\'s sheet), =\'i\'!H1 reads i, =\'ı\'!H1 reads ı', () => {
        const names = new Map([['Tab1', 's1'], ['ı', 's3'], ['i', 's4']]);
        expect(read("='I'!H1", names)).toEqual(cell('s3'));
        expect(read("='i'!H1", names)).toEqual(cell('s4'));
        expect(read("='ı'!H1", names)).toEqual(cell('s3'));
    });

    it('a name two sheets match in lower case: the first in the workbook\'s order', () => {
        expect(read("='TİN'!H1", new Map([['Tab1', 's1'], ['tin', 's3'], ['Tin', 's4']]))).toEqual(cell('s3'));
        expect(read("='TİN'!H1", new Map([['Tab1', 's1'], ['Tin', 's4'], ['tin', 's3']]))).toEqual(cell('s4'));
    });

    // A's q13 (2): A and B present, B renames two sheets to ı and i with Univer's command, a joiner C, B writes ı!H1
    const VALUES: Cells = {};
    for (let r = 0; r < 4; r++) VALUES[r] = { 7: num(2 ** r) };
    for (const array of [false, true]) {
        it(`A's q13: Tab1!D1 ='I'!H1+0, B renames Tab3 and Tab4 to ı and i, a joiner C, B writes ı!H1${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const s1: Cells = { ...structuredClone(VALUES), 0: { ...structuredClone(VALUES[0]!), 3: { f: "='I'!H1+0" } } };
            if (array) s1[2] = { ...structuredClone(VALUES[2]!), 9: { f: '=SEQUENCE(2)' } };
            const model = bookOf([{ id: 's1', name: 'Tab1', cells: s1 }, { id: 's3', name: 'Tab3', cells: structuredClone(VALUES) }, { id: 's4', name: 'Tab4', cells: structuredClone(VALUES) }]);
            const A = joiner(model, 'A');
            const B = joiner(model, 'B');
            await rest(A, B);
            expect(await B.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's3', name: 'ı' })).toBe(true);
            expect(await B.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's4', name: 'i' })).toBe(true);
            await rest(B);
            A.ed.apply(B.ed.flush());
            await rest(A, B);
            const C = joiner(cloneBook(B.ed.model), 'C');
            await rest(A, B, C);
            expect(await compareSides([A, B, C])).toEqual([]);
            await B.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's3', range: { startRow: 0, endRow: 0, startColumn: 7, endColumn: 7 }, value: num(1000) });
            await rest(B);
            const ops = B.ed.flush();
            A.ed.apply(ops);
            C.ed.apply(ops);
            await rest(A, B, C);
            expect([A, B, C].map((s) => shown(s.h, 's1', 0, 3)), 'D1 reads ı!H1').toEqual([1000, 1000, 1000]);
            expect(await compareSides([A, B, C])).toEqual([]);
        }, 120_000);
    }

    // names the model folds apart (`foldName`: `İ` is `i̇`) that are the same in the Turkish lower case: the exact name
    // first (sheets i and İ, ='İ'!H1 reads İ), else the first in the workbook's order (sheets TİN and tin, ='Tin'!H1
    // reads TİN). A peer's write of the sheet the engine reads; the joiner C loads after it
    for (const [what, order, f, target] of [
        ['the exact name first: sheets i, İ; =\'İ\'!H1+0', [['s4', 'i'], ['s3', 'İ']], "='İ'!H1+0", 's3'],
        ['the first in the workbook\'s order: sheets TİN, tin; =\'Tin\'!H1+0', [['s3', 'TİN'], ['s4', 'tin']], "='Tin'!H1+0", 's3'],
        ['the first in the workbook\'s order: sheets tin, TİN; =\'Tin\'!H1+0', [['s4', 'tin'], ['s3', 'TİN']], "='Tin'!H1+0", 's4'],
    ] as Array<[string, Array<[string, string]>, string, string]>) {
        for (const array of [false, true]) {
            it(`${what}, a peer writes ${target}!H1${array ? ', an array in the workbook' : ''}: the same at rest, D1 reads the engine's sheet`, async () => {
                const s1: Cells = { ...structuredClone(VALUES), 0: { ...structuredClone(VALUES[0]!), 3: { f } } };
                if (array) s1[2] = { ...structuredClone(VALUES[2]!), 9: { f: '=SEQUENCE(2)' } };
                const model = bookOf([{ id: 's1', name: 'Tab1', cells: s1 }, ...order.map(([id, name]) => ({ id, name, cells: structuredClone(VALUES) }))]);
                const A = joiner(model, 'A');
                const B = joiner(model, 'B');
                await rest(A, B);
                expect(await compareSides([A, B])).toEqual([]);
                const op = [{ t: 'cells.set', sheet: target, cells: { 0: { 7: { c: num(1000) } } } }] as never;
                A.ed.apply(structuredClone(op));
                B.ed.apply(structuredClone(op));
                await rest(A, B);
                const C = joiner(cloneBook(A.ed.model), 'C');
                await rest(A, B, C);
                expect([A, B, C].map((s) => shown(s.h, 's1', 0, 3)), `D1 reads ${target}!H1`).toEqual([1000, 1000, 1000]);
                expect(await compareSides([A, B, C])).toEqual([]);
            }, 120_000);
        }
    }
});
