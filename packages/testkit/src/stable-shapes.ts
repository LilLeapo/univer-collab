/**
 * The workbooks of the experiments of 04 §2.9 (round 9): the shapes of the round's findings (R9A-A1 to A8, B1 to B4),
 * written as the cells a model holds, and random workbooks of the same vocabulary (arrays that cross, block or read their
 * own range, circular references, shared formulas, `ref` arrays, readers, empty texts). Used by
 * `adapters.r9.stable.test.ts` (determinism, convergence, the bound) and the fix's own experiments.
 */
import type { Book } from '../../ot/src/index';
import type { Rng } from './rng';
import { readBook } from '../../client/src/index';
import { initialBook } from './engine-sim';
import { headless } from './headless';
import { pick } from './rng';

/** A write: sheet, row, column, the cell. */
export type Write = [string, number, number, Record<string, unknown>];

const f = (x: string) => ({ f: x });

/**
 * The model of `base` with `writes` written into it, one after the other, each replacing the cell it writes (as a cell of
 * an operation does, 02): mutations on a Univer without formulas.
 */
export function modelOf(writes: readonly Write[], base: Book = initialBook()): Book {
    const h = headless(base);
    try {
        for (const [sheet, r, c, cell] of writes) {
            h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: sheet, cellValue: { [r]: { [c]: null } } });
            h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: sheet, cellValue: { [r]: { [c]: cell } } });
        }
        return readBook(h);
    } finally {
        h.dispose();
    }
}

/** The shapes of the findings of round 9 and a few more, on `initialBook` (three sheets, values in A1:C4). */
export const SHAPES: Readonly<Record<string, readonly Write[]>> = {
    'B3 minimal (p05)': [['s2', 3, 3, f('=A1:B3*2')], ['s2', 4, 2, f('=TRANSPOSE(A1:C3)')], ['s2', 2, 1, f('=A1:B3*2')]],
    'B3 history 734010': [['s2', 3, 3, f('=A1:B3*2')], ['s2', 2, 2, f('=SEQUENCE(1,3)')], ['s2', 4, 2, f('=TRANSPOSE(A1:C3)')], ['s2', 2, 0, f('=SEQUENCE(1,3)')], ['s2', 2, 1, f('=A1:B3*2')]],
    'A1 head same si (p04)': [['s1', 0, 0, { f: '=B1*3', si: 'g1' }], ['s1', 1, 0, { si: 'g1' }], ['s1', 2, 0, { si: 'g1' }], ['s1', 0, 3, f('=SUM(A1:A3)')]],
    'A3 array filled over its spill (p16)': [['s1', 0, 4, f('=SEQUENCE(2,2)')], ['s1', 0, 4, { f: '=SEQUENCE(2,2)', si: 'q' }], ['s1', 1, 4, { si: 'q' }]],
    'A3 p14 A7:A8': [['s1', 6, 0, { f: '=SEQUENCE(2,1)', si: 'z' }], ['s1', 7, 0, { si: 'z' }], ['s1', 2, 5, f('=COUNTBLANK(A1:E10)')]],
    'A4 crossing (p13)': [['s1', 4, 1, f('=TRANSPOSE(A1:A2)')], ['s1', 3, 1, f('=SEQUENCE(2,2)')], ['s1', 0, 0, f('=SEQUENCE(2,2)')], ['s1', 0, 1, f('=SEQUENCE(1,2)')], ['s1', 5, 3, { v: 7, t: 2 }]],
    'A5 blocking head (p11)': [['s1', 5, 3, f('=SEQUENCE(2,2)')], ['s1', 6, 3, { f: '=SEQUENCE(2,2)', si: 'm' }], ['s1', 7, 3, { si: 'm' }], ['s1', 6, 4, f('=SEQUENCE(2,2)')]],
    'A6 circular array crossing (p17)': [['s1', 3, 2, f('=TRANSPOSE(A1:A2)')], ['s1', 0, 0, f('=SEQUENCE(3,1,A1)')], ['s1', 2, 2, f('=SEQUENCE(2,2)')]],
    'A2 ref not moved (p05)': [['s1', 0, 0, { v: 10, t: 2 }], ['s1', 1, 0, { v: 10, t: 2 }], ['s1', 1, 1, { f: '=SEQUENCE(3)+A2', ref: 'B1:B3' }], ['s1', 2, 1, { v: 12, t: 2 }], ['s1', 3, 1, { v: 13, t: 2 }], ['s1', 6, 1, f('=SUM(B2:B6)')]],
    'B1 arrayCycle': [['s2', 3, 3, f('=SEQUENCE(2,2)')], ['s2', 4, 4, f('=E5+1')], ['s2', 5, 3, f('=SUM(D4:E5)')]],
    'B1 arrayCycle moved (=D4+1 in D4 range)': [['s2', 2, 2, f('=SEQUENCE(2,2)')], ['s2', 3, 3, f('=D4+1')], ['s2', 4, 2, f('=SUM(C3:D4)')], ['s2', 6, 4, f('=D4+1')]],
    'B2 blocked styled blank': [['s2', 4, 3, { s: { bl: 1 } }], ['s2', 3, 3, f('=SEQUENCE(3,1)')], ['s2', 5, 3, { v: 1, t: 2 }], ['s2', 6, 0, f('=COUNTA(D4:D7)')]],
    'B4 flipping': [['s1', 1, 4, f('=SEQUENCE(1,3)')], ['s1', 0, 5, f('=SEQUENCE(3,1)')], ['s1', 1, 6, { v: 5, t: 2 }]],
    'circular plain': [['s1', 0, 4, f('=E1+1')], ['s1', 1, 4, f('=E1*2')]],
    'circular pair': [['s1', 0, 4, f('=E2+1')], ['s1', 1, 4, f('=E1+1')]],
    'INDIRECT forward': [['s1', 0, 4, f('=INDIRECT("B"&F1)')], ['s1', 0, 5, f('=G1+1')], ['s1', 0, 6, { v: 1, t: 2 }]],
    'OFFSET forward': [['s1', 0, 4, f('=OFFSET(A1,F1,0)')], ['s1', 0, 5, f('=G1+1')], ['s1', 0, 6, { v: 1, t: 2 }]],
    'ROWS of array range (LIM-AD30)': [['s1', 4, 0, f('=SEQUENCE(3,1)')], ['s1', 4, 2, f('=ROWS(A5:A7)+SUM(A5:A7)')]],
    plain: [['s1', 4, 0, f('=A1+B1')], ['s1', 4, 1, f('=SUM(A1:C4)')]],
};

const COLS = 'ABCDEF';
const a1 = (r: number, c: number) => `${COLS[c]}${r + 1}`;

/**
 * Random writes of the vocabulary of the shapes on the sheets of `initialBook` (8 x 6): arrays (`SEQUENCE`, `TRANSPOSE`,
 * range arithmetic, one reading a cell of its own range), circular references (to itself, to a neighbour, across
 * sheets), shared formulas (a head and members), `ref` arrays, readers, values, empty texts, styled cells. With
 * `volatile`, also volatile functions (`RAND`, `RANDBETWEEN`, `RANDARRAY`, `NOW`), some sizing an array (LIM-AD35,
 * R11A-A5): the comparison then exempts what `volatileReach` computes. Without it, the draws are those of before.
 */
export function randomWrites(rng: Rng, n: number, opts: { volatile?: boolean } = {}): Write[] {
    const out: Write[] = [];
    let groups = 0;
    for (let i = 0; i < n; i++) {
        const sheet = rng.int(0, 3) === 0 ? 's2' : 's1';
        const r = rng.int(0, 6);
        const c = rng.int(0, 5);
        const near = a1(Math.min(7, r + rng.int(0, 1)), Math.min(5, c + rng.int(0, 1)));
        const kinds = ['seq', 'seq', 'transpose', 'range', 'selfArray', 'self', 'pair', 'across', 'shared', 'ref', 'reader', 'value', 'empty', 'styled'] as const;
        const k = opts.volatile ? pick(rng, [...kinds, 'volatile', 'volatile'] as const) : pick(rng, kinds);
        switch (k) {
            case 'volatile':
                out.push([sheet, r, c, f(pick(rng, ['=RAND()', '=RANDBETWEEN(1,3)', '=SEQUENCE(RANDBETWEEN(1,3),1)', '=SEQUENCE(1,RANDBETWEEN(1,2),5)', '=RANDARRAY(2,1)', '=NOW()', `=${near}+RAND()`]))]);
                break;
            case 'seq':
                out.push([sheet, r, c, f(pick(rng, ['=SEQUENCE(2,2)', '=SEQUENCE(1,3)', '=SEQUENCE(3,1)', '=SEQUENCE(2,1)']))]);
                break;
            case 'transpose':
                out.push([sheet, r, c, f(pick(rng, ['=TRANSPOSE(A1:C1)', '=TRANSPOSE(A1:A2)', '=TRANSPOSE(A1:C3)']))]);
                break;
            case 'range':
                out.push([sheet, r, c, f(pick(rng, ['=A1:B2*2', '=A1:B3*2', '=A1:A3+1']))]);
                break;
            case 'selfArray':
                out.push([sheet, r, c, f(`=SEQUENCE(2,2,${near})`)]);
                break;
            case 'self':
                out.push([sheet, r, c, f(`=${near}+1`)]);
                break;
            case 'pair':
                out.push([sheet, r, c, f(`=${a1(r + 1, c)}+1`)], [sheet, r + 1, c, f(`=${a1(r, c)}*2`)]);
                break;
            case 'across':
                out.push([sheet, r, c, f(`='${sheet === 's1' ? 'Tab2' : 'Tab1'}'!${a1(r, c)}+1`)]);
                break;
            case 'shared': {
                const si = `g${++groups}`;
                out.push([sheet, r, c, { f: pick(rng, ['=SEQUENCE(2,1)', `=${a1(r, Math.max(0, c - 1))}*2`, '=A1+1']), si }]);
                for (let m = 1; m <= rng.int(1, 2) && r + m <= 7; m++) out.push([sheet, r + m, c, { si }]);
                break;
            }
            case 'ref':
                out.push([sheet, r, c, { f: '=SEQUENCE(2)', ref: `${a1(r, c)}:${a1(r + 1, c)}` }]);
                break;
            case 'reader':
                out.push([sheet, r, c, f(pick(rng, ['=SUM(A1:F8)', '=COUNTBLANK(D1:F8)', '=COUNTA(A1:F8)', `=TYPE(${near})`, `=ISTEXT(${near})`]))]);
                break;
            case 'value':
                out.push([sheet, r, c, { v: rng.int(1, 9), t: 2 }]);
                break;
            case 'empty':
                out.push([sheet, r, c, { v: '', t: 1 }]);
                break;
            default:
                out.push([sheet, r, c, { s: { bl: 1 } }]);
        }
    }
    return out;
}
