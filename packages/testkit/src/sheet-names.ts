/**
 * A scan of the bare engine against `killing` for sheets of odd names (04 REQ-AD144, R15A-B4; reviewer B's n02, made part
 * of the tests): for each name, a workbook whose second sheet has it, and 32 formulas that name that sheet (quoted, and bare
 * where the name can be written bare) in references, ranges, `LOOKUP`'s vectors, `INDIRECT`, 3-D ranges and the other
 * functions of the shapes. The formulas `killing` does not keep are loaded into a bare Univer, which must come to rest; a
 * batch that does not is cut in two down to the formula, which is checked again alone with five times the turns.
 * Deterministic. The engine is the judge, as in `killer-scan.ts`.
 */
import type { Book } from '../../ot/src/index';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { heldSheets, killing } from '../../client/src/univer/kept';
import { engineSettled, headless } from './headless';

const quote = (n: string): string => `'${n.replaceAll("'", "''")}'`;
const bare = (n: string): string | undefined => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(n) && !/^[A-Za-z]{1,3}\d+$/.test(n) && !/^(TRUE|FALSE|R\d*C\d*)$/i.test(n) ? n : undefined);

/** The formulas that name a sheet called `n`. */
export function sheetNameFormulas(n: string): string[] {
    const refs = [quote(n)];
    const u = bare(n);
    if (u) refs.push(u);
    const out: string[] = [];
    for (const R of refs) {
        const Rq = R.replaceAll('"', '""');
        out.push(
            `=${R}!A1`, `=${R}!A1:A3`, `=SUM(${R}!A1:A3)`, `=SUM(${R}!A:A)`, `=SUM(${R}!1:2)`, `=${R}!A1+Tab1!A1`,
            `=LOOKUP(2,${R}!A1:A3,${R}!B1:B3)`, `=LOOKUP(2,A1:A3,${R}!B1:B3)`, `=LOOKUP(2,${R}!A1:A3,B1:B3)`, `=LOOKUP(2,${R}!A1:A3,5)`,
            `=INDIRECT("${Rq}!A1")`, `=INDIRECT("${Rq}!A1:A3")`, `=SUM(INDIRECT("${Rq}!A1:A3"))`, `=DROP(${R}!A1:B3,1)`,
            `=Tab1!A1:${R}!A3`, `=SUM(Tab1:${R}!A1)`, `=SUM(Tab1:${R}!A1:A3)`, `=CELL("address",${R}!A1)`, `=FORMULATEXT(${R}!A1)`,
            `=SWITCH(${R}!A1,1,"a","b")`, `=LET(x,${R}!A1:A3,SUM(x))`, `=LAMBDA(x,x+1)(${R}!A1)`, `=ROWS(${R}!A1:A9)`,
            `=INDEX(${R}!A1:B4,2,1)`, `=VLOOKUP(2,${R}!A1:C3,2,FALSE)`, `=SUMIF(${R}!A1:A5,">1")`, `=${R}!A1:B2*2`, `=OFFSET(${R}!A1,1,1)`,
            `=XLOOKUP(2,${R}!A1:A3,${R}!B1:B3)`, `=ANCHORARRAY(${R}!A1)`, `=${R}!A1:${R}!A3`, `=SUM(${R}!A1:${R}!A3)`,
        );
    }
    return out;
}

/** Tab1 (values in A1:C10, the formulas in column F from row 13) and a sheet called `n` (values in A1:C10). */
function book(n: string, formulas: readonly string[]): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cells = (shift: number): Record<number, Record<number, unknown>> => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 10; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: r * 3 + c + 1 + shift, t: 2 };
        return d;
    };
    const c1 = cells(0);
    formulas.forEach((f, i) => {
        (c1[12 + i] ??= {})[5] = { f };
    });
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 16 + formulas.length, columnCount: 8, cellData: c1 } as never));
    b.sheets.set('s2', extractSheet({ name: n, rowCount: 12, columnCount: 6, cellData: cells(100) } as never));
    b.order.push('s1', 's2');
    return b;
}

async function settles(n: string, fs: readonly string[], turns: number): Promise<boolean> {
    const h = headless(book(n, fs), { formula: true, checkRuntime: false });
    try {
        return await engineSettled([h], turns);
    } finally {
        h.dispose();
    }
}

async function bisect(n: string, fs: readonly string[], turns: number, hung: string[]): Promise<void> {
    if (fs.length === 1) {
        if (!(await settles(n, fs, turns * 5))) hung.push(fs[0]!);
        return;
    }
    const mid = fs.length >> 1;
    for (const part of [fs.slice(0, mid), fs.slice(mid)]) if (!(await settles(n, part, turns))) await bisect(n, part, turns, hung);
}

/** For each name, the formulas of `sheetNameFormulas` the engine never ends that `killing` does not keep, as `[name, formula]`. */
export async function sheetNamesUnderKept(names: readonly string[], turns = 300): Promise<Array<[string, string]>> {
    const under: Array<[string, string]> = [];
    for (const n of names) {
        const held = heldSheets(['Tab1', n]);
        const free = sheetNameFormulas(n).filter((f) => !killing(f, held));
        const hung: string[] = [];
        if (free.length && !(await settles(n, free, turns))) await bisect(n, free, turns, hung);
        for (const f of hung) under.push([n, f]);
    }
    return under;
}
