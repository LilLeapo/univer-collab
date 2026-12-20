/**
 * Round 15 of the Univer adapters: `killing` (REQ-AD144) after five rounds of shapes missed one at a time
 * (docs/reviews/2026-12-14-r15-triage-adapters.md).
 *
 * The rule now keeps what it does not read as a well-formed expression (shape 7, `odd`, REQ-AD169), a call of `LAMBDA`
 * written with a prefix (R15A-B7, ASM-AD119), and a path of nested calls and operators deeper than the engine's own stack
 * takes (shape 8, REQ-AD170, ASM-AD120); a sheet name the engine's reference pattern does not read is no sheet the
 * workbook holds (R15A-B4, ASM-AD121); a name's trailing `#` is read as the engine reads it (ASM-AD118). The quick filter
 * lets through a formula with an operator, a comma or a parenthesis next to a `:` and one long enough to be too deep.
 *
 * - R15A-A2: A's P07c (26 forms), P07b (all of it: every function the engine lists, both of its forms), P05 (3) end to end.
 * - R15A-A3: the 33 forms of A's P03 (d) and P09.
 * - R15A-B4: B's n02, the plain set here (the escaped set in adapters.r15d.test.ts, a process of its own).
 * - R15A-B7: B's n05 (its scan, its formulas one by one, end to end) and s02's c group with one argument.
 * - R15A-B2: B's p10 shapes: kept from the depth where the engine's stack may run out, parentheses and arrays never.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless } from '../../testkit/src/headless';
import { argumentLists, engineFunctionNames, PALETTE, SCAN_SHEETS, scanKilling, scanSettles } from '../../testkit/src/killer-scan';
import { FakeClock, Net } from '../../testkit/src/net';
import { sheetNamesUnderKept } from '../../testkit/src/sheet-names';
import { Session, UniverEditor } from '../src/index';
import { DEEP_COST, heldSheets, killing } from '../src/univer/kept';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed with the test's own
        }
    }
});
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}
function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}
const shown = (h: Headless, sheet: string, r: number, c: number): unknown => sheetOf(h, sheet)?.getCell(r, c)?.v ?? null;

/** The formulas of `forms` the bare engine never ends alone (1 500 turns) that `killing` does not keep. */
async function underKept(forms: readonly string[], sheets = SCAN_SHEETS): Promise<string[]> {
    const bad: string[] = [];
    for (const f of forms) if (!killing(f, sheets) && !(await scanSettles([f], 1500))) bad.push(f);
    return bad;
}

describe('R15A-A2: a range end with a unary operator, another argument after it [REQ-AD144, REQ-AD169, LIM-AD53, LIM-196]', () => {
    const P07C = [
        '=SUM(A1:-A3)', '=SUM(A1:-A3,1)', '=SUM(1,A1:-A3)', '=SUM(1,A1:-A3,2)', '=SUM(A1:-A3,B1:B3)', '=SUM(B1:B3,A1:-A3)',
        '=SUM(A1:-A3 ,1)', '=SUM((A1:-A3),1)', '=SUM(A1:-A3*1,1)', '=SUM(A1:-A3+0,1)', '=SUM(-A1:A3,1)', '=SUM(A1:+A3,1)',
        '=SUM(A1:-3,1)', '=SUM(A:-A,1)', '=SUM(1:-3,1)', '=SUM(A1:-B3,1)', '=SUM(Tab2!A1:-A3,1)', '=SUM(A1:--A3,1)',
        '=IF(1,A1:-A3,2)', '=CONCAT(A1:-A3,"x")', '=COUNT(A1:-A3,1)', '=MAX(A1:-A3,1)',
        '={A1:-A3,1}', '=A1:-A3+1', '=A1:-A3', '=(A1:-A3)',
    ];
    it('A\'s P07c: each of the 26 forms is kept or ends alone in the bare engine', async () => {
        expect(P07C).toHaveLength(26);
        expect(await underKept(P07C)).toEqual([]);
        // what the rule reads and leaves to the engine: a unary operator before the first end, and inside an array literal
        expect(P07C.filter((f) => !killing(f, SCAN_SHEETS))).toEqual(['=SUM(-A1:A3,1)', '={A1:-A3,1}']);
    }, 300_000);

    it('A\'s P07b, all of it: every function the engine lists, `fn(A1:-A3)` and `fn(2,A1:-A3,B1:B3)`, kept', () => {
        const fns = engineFunctionNames();
        expect(fns.length).toBeGreaterThan(500);
        const all = fns.flatMap((n) => [`=${n}(A1:-A3)`, `=${n}(2,A1:-A3,B1:B3)`]);
        expect(all.filter((f) => !killing(f, SCAN_SHEETS))).toEqual([]);
    });

    it('the palette of the scans holds a unary `-`, `+` and `@` at either end of a range (R15A-A2)', () => {
        expect(PALETTE).toEqual(expect.arrayContaining(['-A1:A3', 'A1:-A3', '+A1:A3', 'A1:+A3', '@A1:A3', 'A1:@A3']));
    });

    function doc(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
        d[0]![5] = { f: '=A1+1' };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6 } as never));
        b.order.push('s1', 's2');
        return b;
    }
    function joiner(book: Book, told: string[]) {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any', stuck: 500, onStuck: (e) => void told.push(e.code) });
        open.push(ed);
        ed.load(cloneBook(book));
        return { h, ed };
    }
    for (const formula of ['=LOOKUP(2,A1:-A3,5)', '=LAMBDA(x,y,x)(&y,x)', '=SUM(A1:-A3,1)']) {
        it(`A's P05 (3) end to end: a user types ${formula} into H10; every client, a joiner too, goes on computing`, async () => {
            const told: string[] = [];
            const A = joiner(doc(), told);
            const B = joiner(doc(), told);
            expect(await engineSettled([A.h, B.h])).toBe(true);
            expect(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 9, endRow: 9, startColumn: 7, endColumn: 7 }, value: { f: formula } })).toBe(true);
            B.ed.apply(A.ed.flush());
            expect(await engineSettled([A.h, B.h])).toBe(true);
            const J = joiner(cloneBook(B.ed.model), told);
            expect(await engineSettled([J.h])).toBe(true);
            expect(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { v: 100 } })).toBe(true);
            const ops = A.ed.flush();
            B.ed.apply(ops);
            J.ed.apply(ops);
            expect(await engineSettled([A.h, B.h, J.h])).toBe(true);
            expect([[A, B, J].map((s) => shown(s.h, 's1', 0, 5)), told]).toEqual([[101, 101, 101], []]);
        }, 60_000);
    }
});

describe('R15A-A3: where the engine\'s lexer and the rule\'s reading disagreed [REQ-AD144, REQ-AD169, ASM-AD118]', () => {
    const P03D = ['=LOOKUP(2,A1:-A3,5)', '=SWITCH:()', '=LET(x#,x,1)', '=CELL("address",Tab1():Tab2!A1)', '=LAMBDA(x#,y,x)(y,x)', '=LAMBDA(x,y#,x)(y,x)', '=LAMBDA(x,y,x)({,}y,x)', '=LAMBDA(x,y,x)(&y,x)', '=LAMBDA(x,y,x)(%y,x)', '=LAMBDA(x,y,x)({}y,x)'];
    const P09 = [
        '=#REF!LOOKUP(2,ANCHORARRAY(A1),5)', '=#REF!LOOKUP(2,INDEX(A1:C3,0,1),5)', '=#REF!DROP("","")', '=#REF!LET(x,y,y,x,1)', '=LET(x#,y,y,x,1)', '=LET(x,{,}y,y,x,1)',
        '=LET(x,&y,y,x,1)', '=LET(x,%y,y,x,1)', '=LET(x,{}y,y,x,1)', '=LET(x,=y,y,x,1)', '=LET(x,*y,y,x,1)', '=LET(x,/y,y,x,1)', '=LET(x,^y,y,x,1)', '=LET(x,<y,y,x,1)',
        '=LET(x,>y,y,x,1)', '=LET(x,{1}y,y,x,1)', '=LET(x,#REF!y,y,x,1)', '=LET(x,y,y#,x,1)', '=#REF!FORMULATEXT(Tab1:Tab2!A1)', '=FORMULATEXT(Tab1():Tab2!A1)',
        '=#REF!LAMBDA(x,x)(x)', '=LAMBDA(x#,x)(x)', '=#REF!LET(A1:A3*2,2,2)',
    ];
    it('the 33 forms of A\'s P03 (d) and P09 are kept', async () => {
        expect(P03D.length + P09.length).toBe(33);
        expect([...P03D, ...P09].filter((f) => !killing(f, SCAN_SHEETS))).toEqual([]);
    });
    it('controls: the clean forms and what the engine reads past are read, not kept where nothing of the shapes is there', () => {
        const read = ['=SUM(A1:A3,1)', '=LET(x,5,x)', '=LAMBDA(x,y,y)(1,7)', '=A1>=B1', '=A1<>B1', '=IF(A1<=2,"a","b")', '=A1%*2', '=-A1', '=--A1', '=A1:A3 B1:B3', '=SUM(A1:A3 B1:B3)', '=LAMBDA(x,x*2)(3)', '=(LAMBDA(x,x))(2)', '=LET(x,1,y,2,x+y)', '=SUM(#N/A,1)', '=IFERROR(1/0,#DIV/0!)', '=LOOKUP(2,A1:A3,B1:B3)'];
        expect(read.filter((f) => killing(f, SCAN_SHEETS))).toEqual([]);
        // the same, written so that the quick filter lets the rule read them (a sheet's name, a function of the shapes)
        const named = ['=Tab1!A1>=Tab1!B1', '=LET(x,1,x<>2)', '=IF(Tab1!A1<=2,"a","b")', '=Tab1!A1%*2', '=SUM(Tab1!A1:A3 Tab1!B1:B3)', '=LET(x,A1:A3 B1:B3,1)', '=LOOKUP(2,A1:A3,B1:B3)%'];
        expect(named.filter((f) => killing(f, SCAN_SHEETS))).toEqual([]);
    });
    it('the mirror images of the shapes read: a call of no argument after the `:`, an expression or a range that ends in an operator or a `:`', () => {
        const kept = ['=CELL("address",Tab1!A1:Tab2())', '=LOOKUP(2,A1:A3,5+)', '=LET(x,1,x*)', '=LOOKUP(2,A1:A3,B1:)', '=Tab1!A1&'];
        expect(kept.filter((f) => !killing(f, SCAN_SHEETS))).toEqual([]);
    });
});

describe('R15A-B7: a prefixed LAMBDA [REQ-AD144, REQ-AD169, ASM-AD119]', () => {
    const SPELL: Array<[string, (f: string) => string]> = [
        ['plain', (f) => f], ['_xlfn.', (f) => `_xlfn.${f}`], ['_XLFN.', (f) => `_XLFN.${f}`], ['_xlws.', (f) => `_xlws.${f}`], ['_xleta.', (f) => `_xleta.${f}`],
        ['_xlfn._xlws.', (f) => `_xlfn._xlws.${f}`], ['_xlpm.', (f) => `_xlpm.${f}`], ['lower', (f) => f.toLowerCase()], ['Title', (f) => `${f[0]}${f.slice(1).toLowerCase()}`],
        ['_xlfn.lower', (f) => `_xlfn.${f.toLowerCase()}`], ['trailing space', (f) => `${f} `],
    ];
    const LISTS = ['', 'A1', 'A1:A3', '2', '"x"', 'x', 'x,x', 'x,1', 'x,x*2', 'A1,2', 'x,x,x', 'x,y,x', '2,3,4', 'x,x*2)(3'];
    it('B\'s n05 scan: every spelling of LAMBDA and LET with every argument list: none the engine never ends left to it', async () => {
        const formulas = SPELL.flatMap(([, sp]) => ['LAMBDA', 'LET'].flatMap((fn) => LISTS.map((a) => `=${sp(fn)}(${a})`)));
        const r = await scanKilling(formulas);
        expect(r.hung).toEqual([]);
    }, 600_000);

    it('B\'s n05 one by one: each kept, or the bare engine comes to rest with it', async () => {
        const ONE = [
            '=LAMBDA(2)', '=LAMBDA(A1)', '=LAMBDA(x,x)(2)', '=LAMBDA(x,x*2)(3)', '=lambda(2)', '=_xlfn.LAMBDA(2)', '=_xlfn.LAMBDA(A1)', '=_xlfn.LAMBDA(x,x)(2)',
            '=_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)(3)', '=_xlfn.LET(x,1,x)', '=LET(x,1,x)', '=_xlfn._xlws.LAMBDA(2)', '=_xlpm.LAMBDA(2)', '=_xlfn.lambda(2)',
            '=_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)', '=_xlfn.LAMBDA(x,x*2)', '=_xlfn.LAMBDA(x,x)', '=_xlfn.LAMBDA(x,x*2)(3)', '=1+_xlfn.LAMBDA(2)', '=SUM(_xlfn.LAMBDA(2))',
            '=_xlfn.LAMBDA(2)+1', '=_xlws.LAMBDA(2)', '=_xleta.LAMBDA(2)', '=_XLFN.LAMBDA(2)', '=LAMBDA(x,x*2)', '=_xlfn.LET(_xlpm.x,1,_xlpm.x)',
        ];
        expect(await underKept(ONE, heldSheets(['Tab1', 'Tab2']))).toEqual([]);
        expect(['=_xlfn.LAMBDA(2)', '=_xlws.LAMBDA(2)', '=_xleta.LAMBDA(2)', '=_XLFN.LAMBDA(2)', '=_xlfn.lambda(2)'].every((f) => killing(f, SCAN_SHEETS))).toBe(true);
    }, 300_000);

    function book(f: string): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 2: { f } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { f: '=A1+1' } } } } as never));
        b.order.push('s1');
        return b;
    }
    for (const f of ['=_xlfn.LAMBDA(2)', '=LAMBDA(2)']) {
        it(`B's n05 end to end: a document holding ${f} loaded by a session: A3 computed, no engine-stuck, no reload`, async () => {
            const clock = new FakeClock();
            const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => cloneBook(book(f)), room: { clientId: (key: string) => key }, now: () => clock.t });
            const net = new Net(hub);
            const h = headless(placeholder(), { formula: true });
            open.push(h);
            const stuck: string[] = [];
            const ed = new UniverEditor(h, { undo: 'never', stuck: 600, onStuck: (e) => void stuck.push(e.code) });
            open.push(ed);
            let k = 0;
            const session = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, newKey: () => `A#${k++}`, firstSeq: () => 0 });
            const resyncs: string[] = [];
            session.on('resync', (i) => void resyncs.push(String((i as { reason?: string }).reason)));
            session.start();
            open.push({ dispose: () => session.close() });
            for (let i = 0; i < 10; i++) {
                await net.settle();
                clock.advance(1000);
                await endOfTask();
            }
            expect(await engineSettled([h])).toBe(true);
            expect([shown(h, 's1', 2, 0), stuck, resyncs]).toEqual([2, [], []]);
        }, 60_000);
    }

    it('B\'s s02 c group, one argument: the functions of the shapes in prefixed, lower-case and odd spellings', async () => {
        const shaped = ['LOOKUP', 'SWITCH', 'LET', 'LAMBDA', 'CELL', 'FORMULATEXT', 'INDIRECT', 'DROP', 'TAKE', 'XLOOKUP', 'VLOOKUP', 'HLOOKUP', 'MATCH', 'INDEX', 'OFFSET', 'CHOOSE', 'IFERROR', 'ANCHORARRAY'];
        const spell = [(f: string) => `_xlfn.${f}`, (f: string) => `_XLFN.${f}`, (f: string) => `_xlws.${f}`, (f: string) => `_xleta.${f}`, (f: string) => `_xlfn._xlws.${f}`, (f: string) => `_xlpm.${f}`, (f: string) => f.toLowerCase(), (f: string) => `${f[0]}${f.slice(1).toLowerCase()}`, (f: string) => `Tab1!${f}`, (f: string) => `${f} `, (f: string) => `_xlfn.${f.toLowerCase()}`];
        const lists = argumentLists(PALETTE, 1);
        const formulas = shaped.flatMap((f) => spell.map((s) => s(f))).flatMap((fn) => lists.map((a) => `=${fn}(${a})`));
        const r = await scanKilling(formulas);
        expect(r.hung).toEqual([]);
    }, 900_000);
});

describe('R15A-B4: LOOKUP with a sheet whose name the engine\'s reference pattern does not read [REQ-AD144, ASM-AD121]', () => {
    const NAMES: string[] = [
        'A1', 'B2:C3', '1:2', 'A:A', 'TRUE', 'FALSE', 'R1C1', 'R1C1:R2C2', '#REF!', '#N/A',
        'a!b', '!', '!a', 'a!', 'a!!b', "a'b", "'", "''", "'a", "a'", ' x', 'x ', '  ', 'x  y',
        '[Book]', '[1]', 'a[1]', '[a]b', 'a:b', ':a', 'a:', 'a;b', 'a,b', 'a(b)', '(a)', 'a)', '(', '{a}',
        'a&b', 'a+b', '-a', '+a', '@a', 'a#', 'a$', '$a', 'a%', 'a^', 'a*b', 'a/b', 'a<b', 'a=b', 'a>b', 'a?',
        '日本語', 'İ', 'ǅ', 'ß', 'Σ', ' ', 'LOOKUP', 'LET', 'SWITCH', 'INDIRECT', 'Tab1:Tab2', 'Tab1:', 'TAB1X',
        '_x', '_xlfn.X', '_xlws.Y', '1', '12', '1.5', '1E3', 'NaN', 'null', 'x'.repeat(255), 'Sheet1', '😀', 'Q1', 'Plan', 'Tab 2', 'Tab_2', 'Tab.2', 'Tab-2',
    ];
    it('B\'s n02, the plain set (85 names, 32 templates each): no formula the engine never ends is left to it', async () => {
        expect(NAMES).toHaveLength(85);
        expect(await sheetNamesUnderKept(NAMES)).toEqual([]);
    }, 900_000);
});

describe('R15A-B2: nested calls and operator chains deeper than the engine\'s stack [REQ-AD144, REQ-AD170, ASM-AD120, LIM-AD54, LIM-197]', () => {
    const SHAPES: Record<string, (n: number) => string> = {
        paren: (n) => `=Tab1!A1+${'('.repeat(n)}1${')'.repeat(n)}`,
        SUM: (n) => `=Tab1!A1+${'SUM('.repeat(n)}1${')'.repeat(n)}`,
        IF: (n) => `=Tab1!A1+${'IF(1,'.repeat(n)}1${',2)'.repeat(n)}`,
        LET: (n) => `=Tab1!A1+${'LET(x,1,'.repeat(n)}1${')'.repeat(n)}`,
        LAMBDA: (n) => `=Tab1!A1+${'LAMBDA(x,'.repeat(n)}1${')'.repeat(n)}`,
        plus: (n) => `=Tab1!A1${'+1'.repeat(n)}`,
        unary: (n) => `=Tab1!A1+${'-'.repeat(n)}1`,
        array: (n) => `=Tab1!A1+SUM({${'1,'.repeat(n)}1})`,
        concat: (n) => `=Tab1!A1&${'"a"&'.repeat(n)}"b"`,
        ifelse: (n) => `=Tab1!A1+${'IF(1,1,'.repeat(n)}1${')'.repeat(n)}`,
    };
    // the lowest depth at which B's p10 found the bare engine not ending (logs/p10-depth.log); none for parentheses and arrays
    const HANG: Record<string, number | undefined> = { paren: undefined, SUM: 2556, IF: 2556, LET: 3101, LAMBDA: 2556, plus: 4736, unary: 4736, array: undefined, concat: 4736, ifelse: 2556 };
    const names = heldSheets(['Tab1']);
    /** The least depth `killing` keeps (it keeps every depth from there on: the cost grows with it). */
    const least = (make: (n: number) => string): number | undefined => {
        if (!killing(make(20000), names)) return undefined;
        let lo = 1;
        let hi = 20000;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (killing(make(mid), names)) hi = mid;
            else lo = mid;
        }
        return hi;
    };
    it('each of B\'s p10 shapes is kept from at most half the depth where the bare engine stopped (B\'s editor measurements are lower: QB2), at 20 000 levels too; parentheses and arrays never', () => {
        const rows: Array<[string, number | undefined, boolean]> = [];
        for (const [name, make] of Object.entries(SHAPES)) {
            const from = least(make);
            const hang = HANG[name];
            rows.push([name, from, hang === undefined ? from === undefined : from !== undefined && from <= hang / 2 && killing(make(hang), names)]);
        }
        expect(rows.filter(([, , ok]) => !ok)).toEqual([]);
        // the bound: three units a call and two an operator (`DEEP_COST`)
        expect(DEEP_COST).toBe(3000);
        expect(Object.fromEntries(rows.map(([n, f]) => [n, f ?? null]))).toEqual({ paren: null, SUM: 1000, IF: 1000, LET: 1000, LAMBDA: 1000, plus: 1501, unary: 1500, array: null, concat: 1500, ifelse: 1000 });
        // a long chain that names nothing the quick filter looks for (no sheet, no function): read for its length (`DEEP_CHARS`)
        expect([killing(`=1${'+1'.repeat(1600)}`, names), killing(`=${'-'.repeat(1600)}1`, names), killing(`=1${'+1'.repeat(700)}`, names)]).toEqual([true, true, false]);
    });
    it('below the bound the engine ends them: each shape at 600 levels, not kept, comes to rest; parentheses and arrays at 20 000 levels', async () => {
        const bad: string[] = [];
        for (const [name, make] of Object.entries(SHAPES)) {
            const n = HANG[name] === undefined ? 20000 : 600;
            if (killing(make(n), names)) bad.push(`${name} ${n}: kept`);
            else if (!(await scanSettles([make(n)], 300))) bad.push(`${name} ${n}: does not end`);
        }
        expect(bad).toEqual([]);
    }, 300_000);
});
