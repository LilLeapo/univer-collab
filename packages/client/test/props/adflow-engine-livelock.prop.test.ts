/**
 * Batch "adapters-flow", family engine-livelock: the formulas the engine of Univer 1.6.3 never ends (or ends only after
 * exhausting the process) are kept from it, the others are given to it, and the editors and the oracle come to rest.
 *
 * Invariants (each a property over generated inputs, not a replay of one fix's example):
 *  - KS (04 REQ-AD144, REQ-AD145, REQ-AD160, REQ-AD169, REQ-AD170, REQ-AD177, REQ-AD179, REQ-AD189, REQ-AD190,
 *    REQ-AD194): `killing` keeps a formula exactly by the rule's shapes. Each kind below builds formulas whose verdict the
 *    shape's own definition gives (a LOOKUP whose second argument may be a reference and whose third is not surely one;
 *    `SWITCH()`; a range on a sheet the workbook does not hold; `DROP` of a value with sizes that may be 0; alias cycles
 *    and variables that are no name; CELL/FORMULATEXT beside a three-dimensional reference; expressions the rule does not
 *    read as well formed; paths deeper than `DEEP_COST`; a `:` that joins no two in-bounds references of one kind;
 *    literal texts of INDIRECT past the bounds), widened by spelling (case, `_xlfn.` prefixes, white space), by the
 *    context the shape stands in, by sheet names (held, missing, with `!`, unreadable characters, number and truth-value
 *    names) and by sizes around each bound; and the controls beside each shape (clean spellings the rule must give to
 *    the engine). `killing` never throws (REQ-AD164).
 *  - AR (REQ-AD182, REQ-AD189, REQ-AD194): over generated workbooks (sheet names, order, row and column counts), a
 *    formula of ranges written out, whole columns and rows, three-dimensional spans and INDIRECT literal texts is held
 *    exactly when the cells of its references, summed by the present extents, are over `MAX_AREA_CELLS`; the count the
 *    rule reports is that sum.
 *  - SG (REQ-AD160): the testkit scan's generators reach every function whose result can be a reference in a lookup
 *    vector, and every argument position that passes a reference on, LAMBDA invocations included; each such vector is
 *    kept.
 *  - EE (REQ-AD144, REQ-AD124, REQ-AD116): end to end, clients typing generated formulas, some of the shapes the engine
 *    throws on in its calculation, come to rest within a bounded number of event-loop turns, show no value in a kept
 *    cell (its readers read it blank), agree with each other and with the oracle's fresh Univer of the model; the oracle
 *    itself comes to rest.
 *  - EX (REQ-AD182, REQ-AD183, REQ-AD193): end to end, generated extent changes (row and column counts set, sheets moved,
 *    inserted, renamed, removed) on either of two clients: at rest after each, both hold a formula back exactly when its
 *    area by the extents of then is over the bound, and show its value otherwise.
 *
 * Several Univers in one process: no workbook here holds SUMIF or AVERAGEIF (04 LIM-AD41 is not met).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { UniverEditor } from '../../src/index';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { UniverInstanceType, type Workbook } from '@univerjs/core';
import { InsertSheetCommand, RemoveSheetCommand, SetRangeValuesCommand, SetWorksheetColumnCountCommand, SetWorksheetNameCommand, SetWorksheetOrderCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { engineSettled } from '../../../testkit/src/headless';
import { inReferenceCalls, REFERENCE_CALLS } from '../../../testkit/src/killer-scan';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, show, total, Violation } from '../../../testkit/src/props/harness';
import { cellToken, shownDiff, shownState } from '../../../testkit/src/shown';
import { keepBare, stableFresh } from '../../../testkit/src/stable-oracle';
import { CALCULATION_START } from '../../src/univer/engine';
import { extents, heldSheets, killing, lastArea, MAX_INDIRECT_TEXT } from '../../src/univer/kept';
import { firstDiff, withWorld, World } from './adcap-world';

const SEED = propsSeed(0xad_f1_0e);

// ---------------------------------------------------------------------------------------------------------------
// KS: the shapes, labelled by their definitions

interface Case {
    f: string;
    /** the workbook's sheet names (given to `heldSheets`, as the editor does) */
    names: readonly string[];
    kept: boolean;
    /** extents, when the case reads the area too (small sheets: the area rule stays out of the verdict) */
    sized?: boolean;
}

const BASE_SHEETS = ['Tab1', 'Tab2', 'Tab3', 'My Tab'];
const R = <T>(xs: readonly T[]) => fc.constantFrom(...xs);
const ws = R(['', ' ']);

/** A function's name as an application may write it: case, a prefix the engine strips (never for LAMBDA). */
const spell = (name: string): fc.Arbitrary<string> =>
    name === 'LAMBDA' ? R([name, name.toLowerCase(), 'Lambda']) : R([name, name.toLowerCase(), `${name[0]}${name.slice(1).toLowerCase()}`, `_xlfn.${name}`, `_XLFN.${name.toLowerCase()}`]);

/** The contexts a shape may stand in, with the depth units each adds on the shape's path (REQ-AD170). */
const CONTEXTS: ReadonlyArray<readonly [(x: string) => string, number]> = [
    [(x) => x, 0],
    [(x) => `SUM(${x})`, 3],
    [(x) => `IFERROR(${x},0)`, 3],
    [(x) => `1+${x}`, 2],
    [(x) => `${x}&""`, 2],
    [(x) => `IF(TRUE,${x},0)`, 3],
    [(x) => ` ${x} `, 0],
    [(x) => `(${x})`, 0],
    [(x) => `N(${x})`, 3],
];
const context = fc.integer({ min: 0, max: CONTEXTS.length - 1 });

/** `=` and the shape in a context (and, for shapes the quick look must not miss, a sheet's reference beside it). */
const inContext = (shape: fc.Arbitrary<string>, opts: { trigger?: boolean | 'maybe' } = {}): fc.Arbitrary<string> =>
    fc.tuple(shape, context, fc.boolean()).map(([x, c, t]) => {
        const body = CONTEXTS[c]![0](x);
        const trig = opts.trigger === true || (opts.trigger === 'maybe' && t);
        return `=${trig ? 'N(Tab2!A1)+' : ''}${body}`;
    });

interface Kind {
    readonly name: string;
    readonly ids: string;
    readonly cases: fc.Arbitrary<Case>;
}

const kind = (name: string, ids: string, kept: boolean, f: fc.Arbitrary<string>, names: fc.Arbitrary<readonly string[]> = fc.constant(BASE_SHEETS)): Kind => ({
    name,
    ids,
    cases: fc.tuple(f, names, fc.boolean()).map(([ff, nn, sized]) => ({ f: ff, names: nn, kept, sized })),
});

// item 1: LOOKUP whose second argument may be a reference, the third not surely one
const VECTORS_MAYBE: fc.Arbitrary<string> = fc.oneof(
    R(['A1:A3', '$A$1:$A$3', 'A1', 'A:A', '1:1', '(A1:A3)', '((A1:A3))', 'Tab2!A1:A3', 'myName', 'A1:INDEX(A1:A3,3)']),
    fc.tuple(spell('ANCHORARRAY'), R(['A1', 'A1:A3'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('CHOOSE'), R(['1,A1:A3', '2,1,B1:B3'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('IFERROR'), R(['A1:A3,1', '#N/A,A1:A3'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('INDEX'), R(['A1:C3,0,1', '(A1:A3,B1:B3),0,1,2'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('INDIRECT'), R(['"A1:A3"', '"Tab2!A1:A3"'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('OFFSET'), R(['A1,0,0,3', 'A1:A3,0,1'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('LET'), R(['x,A1:A3,x', 'x,1,A1:A3'])).map(([n, a]) => `${n}(${a})`),
    fc.tuple(spell('LAMBDA'), R(['(x,x)(A1:A3)', '(x,y,y)(1,A1:A3)', '(x,INDEX(x,0,1))(A1:C3)', '(x,x) (A1:A3)'])).map(([n, a]) => `${n}${a}`),
);
const THIRD_NOT_SURELY = R([
    '5', '"x"', 'TRUE', '#REF!', '#N/A', '{1,2,3}', '', 'B1:B3*1', '-B1:B3', 'B1:B3 B2:B3', '(B1:B3,C1:C3)', 'B1:B2:B3', 'myName', 'Table1[Col]',
    'XFE1', 'B1048577', 'Nope!B1:B3', '[Other]Tab2!B1:B3', 'INDEX(B1:C3,0,1)', 'OFFSET(B1,0,0,3)', 'INDIRECT("B1:B3")', 'IF(TRUE,B1:B3,5)', 'SUM(B1:B3)',
    'B1:INDEX(B1:B3,3)', 'B01:B03', "'A*B'!B1:B3", "'Q?'!B1:B3", "'A\nB'!B1:B3", "'A B'!B1:B3", "'@At'!B1:B3", 'Tab2!#REF!',
]);
/** Held sheets whose names the engine's reference pattern cannot read (ASM-AD121), given to the workbook. */
const ODD_NAMES = ['A*B', 'Q?', 'A\nB', 'A B', '@At'];
/** Held sheets with a character the engine's reference pattern cannot read, or a leading `@` (ASM-AD121): a range on one is no
 * reference the engine reads, so LOOKUP's third argument on it is not surely one (each character on its own, R15A-B4). */
const UNREADABLE = ['A\nB', 'A\rB', 'A\u2028B', 'A\u2029B', 'A*B', 'Q?', 'A[1]', 'A]B', 'A/B', 'A\\B', '@At'];
const lookupKept = kind('LOOKUP: vector may be a reference, result not surely one', 'REQ-AD144, REQ-AD160', true,
    inContext(fc.oneof(
        fc.tuple(spell('LOOKUP'), R(['2', '"b"', 'A1']), ws, VECTORS_MAYBE, ws, THIRD_NOT_SURELY).map(([n, k, s, v, s2, r]) => `${n}(${k},${s}${v},${s2}${r})`),
        fc.tuple(spell('LOOKUP'), VECTORS_MAYBE, R(UNREADABLE), R(['B1:B3', 'B1', 'B:B'])).map(([n, v, sh, r]) => `${n}(2,${v},'${sh}'!${r})`),
    )),
    fc.constant([...BASE_SHEETS, ...ODD_NAMES, ...UNREADABLE]));
const THIRD_SURELY = R(['B1:B3', '$B$1:$B$3', '(B1:B3)', 'B:B', '2:2', 'Tab2!B1:B3', 'tab2!B1:B3', "'My Tab'!B1:B3", 'B3', 'XFD1:XFD3', 'B1:B30']);
const VECTORS_NOT = R(['{1,2,3}', '"x"', 'A1:A3 A1:A3', '(A1:A3,A1:A3)', '1/(A1:A3<>"")', 'XLOOKUP(1,A1:A3,B1:B3)', 'IF(TRUE,A1:A3,B1:B3)', 'IFS(TRUE,A1:A3)', 'IFNA(A1:A3,1)', 'SWITCH(1,1,A1:A3)', 'A1:A3*1', '-A1:A3', '5', 'SUM(A1:A3)']);
const lookupFree = kind('LOOKUP controls: result surely a reference, or vector no reference, or two arguments', 'REQ-AD144, REQ-AD160', false,
    inContext(fc.oneof(
        fc.tuple(spell('LOOKUP'), VECTORS_MAYBE, ws, THIRD_SURELY).map(([n, v, s, r]) => `${n}(2,${v},${s}${r})`),
        fc.tuple(spell('LOOKUP'), VECTORS_NOT, R(['5', '"x"', 'B1:B3', '{4,5,6}'])).map(([n, v, r]) => `${n}(2,${v},${r})`),
        // the functions taken out of the list in round 14 (ASM-AD113): their results are values, whatever their arguments
        fc.tuple(spell('LOOKUP'), R(['XLOOKUP(1,A1:A3,B1:B3)', 'XLOOKUP(2,A1:A3,B1:B3,0)', 'IF(TRUE,A1:A3,B1:B3)', 'IFS(TRUE,A1:A3)', 'IFNA(A1:A3,1)', 'SWITCH(1,1,A1:A3)']), R(['5', '"x"', '{4,5,6}', 'B1:B3*1'])).map(([n, v, r]) => `${n}(2,${v},${r})`),
        fc.tuple(spell('LOOKUP'), R(['A1:A3', 'ANCHORARRAY(A1)', 'myName'])).map(([n, v]) => `${n}(2,${v})`),
    )));

// items 2 to 4
const switchKept = kind('SWITCH()', 'REQ-AD144', true, inContext(fc.tuple(spell('SWITCH'), R(['()', ' ()'])).map(([n, p]) => `${n}${p}`)));
const switchFree = kind('SWITCH with arguments', 'REQ-AD144', false, inContext(fc.tuple(spell('SWITCH'), R(['( )', '(1,1,2)', '(,)', '(A1,1,"a","b")'])).map(([n, p]) => `${n}${p}`)));
const MISSING_RANGES = ['Nope!A1:A3', 'Nope!A:A', 'Nope!1:2', 'Nope!A1:Nope!A3', "'Gone tab'!A1:A3", "'A!B'!A1:A3", 'A!B!A1:A3', 'nope!B1:B3', '[Book]Nope!A1:A3'];
const missingKept = kind('a range on a sheet the workbook does not hold (a name with `!` read to its first `!`)', 'REQ-AD144', true,
    inContext(fc.tuple(R(['', 'TRANSPOSE', 'SUM', 'UNIQUE', 'ROWS']), R(MISSING_RANGES)).map(([fn, r]) => (fn ? `${fn}(${r})` : r))),
    fc.constant([...BASE_SHEETS, 'A!B']));
const missingFree = kind('ranges on held sheets (names as the engine matches them), single cells of missing sheets', 'REQ-AD144', false,
    inContext(fc.tuple(R(['', 'TRANSPOSE', 'SUM']), R(['Tab2!A1:A3', 'TAB2!A1:A3', 'tab2!a1:a3', "'My Tab'!A1:A3", "'my tab'!A1:A3", 'Nope!A1', 'Tab1!A1:Tab1!A3', 'Straße!A1:A3', 'STRASSE!A1'])).map(([fn, r]) => (fn ? `${fn}(${r})` : r))),
    fc.constant([...BASE_SHEETS, 'Straße']));
const indirectMissing = kind('INDIRECT of a literal naming a sheet the workbook does not hold', 'REQ-AD144', true,
    inContext(fc.tuple(spell('INDIRECT'), R(['"Nope!A1:A3"', '"Nope!A1"', '" Nope!A1"', '"nope!B2"'])).map(([n, t]) => `${n}(${t})`)));
const indirectHeld = kind('INDIRECT of a literal on a held sheet', 'REQ-AD144', false,
    inContext(fc.tuple(spell('INDIRECT'), R(['"Tab2!A1:A3"', '"A1:A3"', '"tab2!B2"', '"A1"', '"zzz"'])).map(([n, t]) => `${n}(${t})`)));
const DROP_VALUES = ['""', '1', '"x"', 'TRUE', '1+1', 'A1*1', 'SUM(A1:A3)', '-1', '(1)'];
const DROP_ZERO = ['', '0', '0.5', 'FALSE', '"0"', '""', 'A9', 'SUM(A1)', '-0'];
const dropKept = kind('DROP of a value, the sizes all possibly 0', 'REQ-AD144', true,
    inContext(fc.tuple(spell('DROP'), R(DROP_VALUES), fc.array(R(DROP_ZERO), { minLength: 1, maxLength: 2 })).map(([n, v, z]) => `${n}(${v},${z.join(',')})`)));
const dropFree = kind('DROP of a reference, an array, an error, or with a size surely not 0', 'REQ-AD144', false,
    inContext(fc.oneof(
        fc.tuple(spell('DROP'), R(['A1', 'A1:A3', 'Tab2!A1:B2', '(A1:C3)', '{1,2}', '#N/A']), fc.array(R([...DROP_ZERO, '1']), { minLength: 1, maxLength: 2 })).map(([n, v, z]) => `${n}(${v},${z.join(',')})`),
        fc.tuple(spell('DROP'), R(DROP_VALUES), R(['1', '-2', '"1"', 'TRUE', '1.5'])).map(([n, v, z]) => `${n}(${v},${z})`),
    )));

// item 5: LET and LAMBDA
const VARS = ['x', 'y', 'z', 'v1', '_a', 'abc'];
/** Variables and values in which the aliases make a cycle (some values spelled with parentheses or a trailing `#`). */
const aliasCycleParts = fc
    .tuple(fc.shuffledSubarray(VARS, { minLength: 1, maxLength: 5 }), fc.integer({ min: 1, max: 5 }), fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 5, maxLength: 5 }), fc.array(R(['plain', 'paren', 'hash', 'space']), { minLength: 5, maxLength: 5 }))
    .map(([vars, cycleLen, others, spellings]) => {
        const k = Math.min(cycleLen, vars.length);
        const values = vars.map((_v, i) => {
            let target: string | undefined;
            if (i < k) target = vars[(i + 1) % k]!;
            else if (others[i]! < 6) target = vars[others[i]! % vars.length]!;
            if (target === undefined) return String(others[i]);
            const s = spellings[i]!;
            return s === 'paren' ? `(${target})` : s === 'hash' ? `${target}#` : s === 'space' ? ` ${target} ` : target;
        });
        return { vars, values };
    });
const aliasKept = kind('LET and LAMBDA invocations whose variables alias each other in a cycle', 'REQ-AD144', true,
    inContext(fc.tuple(aliasCycleParts, fc.boolean(), spell('LET'), R(['1', 'x', 'SUM(1,2)'])).map(([{ vars, values }, invoke, let_, body]) =>
        invoke ? `LAMBDA(${vars.join(',')},${body})(${values.join(',')})` : `${let_}(${vars.map((v, i) => `${v},${values[i]}`).join(',')},${body})`)));
/** Variables bound to values that alias only variables bound before them (no cycle), or none. */
const aliasFree = kind('LET and LAMBDA with no alias cycle (parenthesised or `#` variables are one name)', 'REQ-AD144', false,
    inContext(fc.tuple(fc.shuffledSubarray(VARS, { minLength: 1, maxLength: 5 }), fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 5, maxLength: 5 }), fc.array(R(['plain', 'paren', 'hash']), { minLength: 5, maxLength: 5 }), fc.boolean(), spell('LET'))
        .map(([vars, picks, spellings, invoke, let_]) => {
            const named = vars.map((v, i) => (spellings[i] === 'paren' ? `(${v})` : spellings[i] === 'hash' ? `${v}#` : v));
            // a value aliases an earlier variable, or is a number, or an operation on a variable
            const values = vars.map((v, i) => (i > 0 && picks[i]! < 4 ? vars[picks[i]! % i]! : picks[i]! < 7 ? String(picks[i]) : `${v}+1`));
            return invoke ? `LAMBDA(${named.join(',')},${vars[0]})(${values.map((x, i) => (x === `${vars[i]}+1` ? String(i) : x)).join(',')})` : `${let_}(${named.map((v, i) => `${v},${values[i]}`).join(',')},${vars[0]})`;
        })));
const NOT_ONE_NAME = ['A1:A3*2', 'MAX(2,3)', '2', '"2"', 'TRUE', '#REF!', 'x+1', 'x*2', 'x%', '-x', '', 'A1:A3', 'Tab2!A1:A3', '(x,y)', '{1}', 'SUM(A1:A3)', 'x 1'];
const varNotName = kind('a variable of LET or LAMBDA that is not one name', 'REQ-AD144, REQ-AD145', true,
    inContext(fc.tuple(R(NOT_ONE_NAME), fc.integer({ min: 0, max: 2 }), fc.boolean(), spell('LET')).map(([bad, at, lambda, let_]) => {
        const vars = ['x1', 'y1', 'z1'];
        vars[at] = bad;
        return lambda ? `LAMBDA(${vars.join(',')},1)${at === 1 ? '(1,2,3)' : ''}` : `${let_}(${vars.map((v, i) => `${v},${i + 2}`).join(',')},1)`;
    })));
const unaryLambda = kind('a unary - or @ before a LAMBDA not invoked; a prefixed call of LAMBDA', 'REQ-AD144, REQ-AD169, REQ-AD179', true,
    inContext(fc.oneof(
        fc.tuple(R(['-', '@', '+-', '- ', '-+']), spell('LAMBDA'), R(['(x,x)', '(x,y,x+y)', '(1)'])).map(([op, n, a]) => `${op}${n}${a}`),
        fc.tuple(R(['_xlfn.', '_XLWS.', '_xleta.', '_Xlfn.']), R(['LAMBDA', 'lambda']), R(['(2)', '(x,x)(1)', '(x,1)', '()'])).map(([p, n, a]) => `${p}${n}${a}`),
    )));
const lambdaFree = kind('LAMBDA invoked, with a sign or not; an unsigned LAMBDA', 'REQ-AD144, REQ-AD179', false,
    inContext(fc.tuple(R(['', '-', '@', '+']), spell('LAMBDA'), R(['(x,x)(1)', '(x,y,x+y)(1,2)', '(x,x) (2)'])).map(([op, n, a]) => `${op}${n}${a}`)));

// item 6: CELL and FORMULATEXT beside a three-dimensional reference
const THREE_D = ['Tab1:Tab2!A1', "'Tab1:Tab2'!A1", 'Tab1:Tab3!A1:B3', '1:Tab2!A1', 'TRUE:Tab2!A1', '2024:Tab3!B2', 'tab1:Tab2!A1'];
const cell3D = kind('CELL or FORMULATEXT with a three-dimensional reference anywhere in the formula', 'REQ-AD144, REQ-AD179, REQ-AD194', true,
    inContext(fc.tuple(R(['CELL("address",#)', 'FORMULATEXT(#)', 'CELL("row",A1)+SUM(#)', 'LET(x,#,CELL("address",x))', 'FORMULATEXT(A1)&ROWS(#)']), R(THREE_D), spell('CELL')).map(([t, r, c]) => t.replace('#', r).replace('CELL', c))),
    fc.constant([...BASE_SHEETS, '1', 'TRUE', '2024']));
const cellFree = kind('CELL and FORMULATEXT on one sheet; three-dimensional references without them', 'REQ-AD144, REQ-AD179', false,
    inContext(fc.oneof(
        fc.tuple(R(['CELL("address",#)', 'FORMULATEXT(#)', 'CELL("row",#)']), R(['Tab1!A1:Tab1!B3', 'Tab2!A1', 'A1', 'A1:B3', "'My Tab'!B2"])).map(([t, r]) => t.replace('#', r)),
        fc.tuple(R(['SUM(#)', 'ROWS(#)', 'COUNT(#)']), R(['Tab1:Tab2!A1', 'Tab1:Tab3!A1:B3', 'TRUE:Tab2!A1', '1:Tab2!A1'])).map(([t, r]) => t.replace('#', r)),
    )),
    fc.constant([...BASE_SHEETS, '1', 'TRUE']));

// item 7: expressions the rule does not read as well formed (with a sheet's reference, so the quick look reads them)
const ODD = [
    'SUM(A1:-A3,1)', 'ABS(A1:-A3)', 'SUM(A1:+A3)', 'SUM(A1:@A3)', 'SUM(A1-:A3)', 'SUM(*A1)', 'SUM(1,&A1)', 'SUM(%A1)', 'SUM(#FOO!)', 'SUM(#REF!y)',
    'SUM(1,())', '1+()', 'SUM(A1:INDEX())', 'SUM(INDEX():B1)', 'SUM({1}x)', 'SUM(1 2)', 'SUM("a"B1)', 'SUM({1,2}A1)', 'SUM(1+)', 'SUM(A1:)', '1+', 'SUM(1,2*)',
    'SUM(Tab1():Tab2!A1)', 'SUM(#REF!LOOKUP(1,2,3))', 'SUM(1 * )',
];
/** a `:` followed by a call without arguments (R15A-A3), whatever the call and the operand before the `:` */
const COLON_EMPTY_CALL = fc.tuple(R(['A1', 'INDEX(A1:A3,1)', 'OFFSET(A1,0,0)', 'Tab2!A1', '$B$2']), R(['INDEX', 'CHOOSE', 'OFFSET', 'INDIRECT', 'ANCHORARRAY', 'NOW', 'ROW', 'SUM']), R(['SUM(#)', '(#)', 'COUNT(#,1)']))
    .map(([a, fn, shape]) => shape.replace('#', `${a}:${fn}()`));
/** a call without arguments followed by a `:` (R15A-A3), whatever the call and the operand after the `:` */
const EMPTY_CALL_COLON = fc.tuple(R(['INDEX', 'CHOOSE', 'OFFSET', 'INDIRECT', 'ANCHORARRAY', 'NOW', 'ROW', 'SUM', 'Tab1']), R(['B1', 'A1:A3', 'Tab2!A1', '$B$2', 'INDEX(A1:A3,1)']), R(['SUM(#)', '(#)', 'COUNT(#,1)']))
    .map(([fn, b, shape]) => shape.replace('#', `${fn}():${b}`));
const oddKept = kind('expressions that are not well formed to the rule', 'REQ-AD144, REQ-AD169', true, inContext(fc.oneof(R(ODD), COLON_EMPTY_CALL, EMPTY_CALL_COLON), { trigger: true }));
const oddFree = kind('well-formed expressions: unary operators, percent, comparisons, intersections, invocations, the engine\'s errors', 'REQ-AD144, REQ-AD169', false,
    inContext(R(['SUM(A1:A3,1)', 'SUM(A1:A3 B1:B3)', '-A1:A3', 'A1%', '1<=2', '1<>2', '1>=2', 'LAMBDA(x,x)(1)', '(LAMBDA(x,x))(1)', '#N/A', '"a"&"b"', '+A1', '@A1:A3', 'SUM(#DIV/0!)', 'SUM( A1 : A3 )', '-+-1', 'A1^2', 'SUM((A1))', 'N(#NAME?)']), { trigger: 'maybe' }));

// item 8: depth (REQ-AD170, REQ-AD179): three units a call, two an operator, a `:` and an intersection; parentheses none;
// kept above `DEEP_COST` as REQ-AD170 states it (3 000)
const SPEC_DEEP_COST = 3000;
interface Deep {
    text: string;
    cost: number;
}
const nestedCalls = fc.tuple(fc.integer({ min: 900, max: 1300 }), R(['ABS', 'N', 'SUM', 'T']), fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 4 })).map(([d, fn, ops]): Deep => {
    let open = '';
    let cost = 0;
    for (let i = 0; i < d; i++) {
        const o = ops[i % ops.length]!;
        open += `${'1+'.repeat(o)}${fn}(`;
        cost += 2 * o + 3;
    }
    return { text: `${open}1${')'.repeat(d)}`, cost };
});
const chain = (unit: string, joint: string, units: number) => Array.from({ length: units }, (_v, i) => unit.replace('#', String(i + 1))).join(joint);
const opChain = fc.tuple(fc.integer({ min: 1400, max: 1600 }), R(['+', '*', '-', '&', '^'])).map(([n, op]): Deep => ({ text: chain('1', op, n + 1), cost: 2 * n }));
const colonChain = fc.integer({ min: 1400, max: 1600 }).map((n): Deep => ({ text: chain('A#', ':', n + 1), cost: 2 * n }));
const crossChain = fc.integer({ min: 1400, max: 1600 }).map((n): Deep => ({ text: chain('A1', ' ', n + 1), cost: 2 * n }));
const deepOf = fc.tuple(fc.oneof(nestedCalls, opChain, colonChain, crossChain), context).map(([d, c]) => ({ f: `=${CONTEXTS[c]![0](d.text)}`, cost: d.cost + CONTEXTS[c]![1] }));
const deep: Kind = {
    name: 'nesting, operator, `:` and intersection chains around DEEP_COST (kept exactly above it)',
    ids: 'REQ-AD144, REQ-AD170, REQ-AD179',
    cases: fc.tuple(deepOf, fc.boolean()).map(([{ f, cost }, sized]) => ({ f, names: BASE_SHEETS, kept: cost > SPEC_DEEP_COST, sized })),
};
const parens = kind('parentheses nested past DEEP_COST levels cost nothing', 'REQ-AD144, REQ-AD170', false,
    fc.tuple(fc.integer({ min: 1001, max: 4000 }), R(['1', 'A1', 'A1:A3', '"x"'])).map(([p, x]) => `=${'('.repeat(p)}${x}${')'.repeat(p)}`));

// item 9: the operands of a `:` (REQ-AD177, REQ-AD190, REQ-AD194)
const COLON_KEPT = [
    'LOOKA:AUP', 'Sales:Tax', 'XFE:XFF', 'A1:A1048577', 'A1:XFE1', 'B01:B03', '01:03', 'A01:B2', 'A1:B', 'A:1', 'A1:2', 'B:B1',
    '@IFERROR(A1,A2):B1', '@INDIRECT("A1"):B1', '@ANCHORARRAY(A1):B1', '@SUM(A1):B1', 'A:SUM(1)', 'A1:NOW()', 'A1:ABS(B1)', 'A1:"x"', 'A1:#REF!',
    'Foo:Tab2!A1', 'Jan:B2', 'Tab1:Tab2!1:2', 'Tab1:Tab3!$1:$5', '1:Tab2!1:2', '2024:Tab3!3:4', 'TRUE:Tab2!1:1', 'Mar:Jan!2:3', 'Zed:Tab2!A1',
];
const colonKept = kind('a `:` that joins no two in-bounds references of one kind; three-dimensional whole rows', 'REQ-AD144, REQ-AD177, REQ-AD190, REQ-AD194', true,
    inContext(fc.tuple(R(['SUM', 'ROWS', 'COUNTA', '']), R(COLON_KEPT)).map(([fn, r]) => (fn ? `${fn}(${r})` : r))),
    fc.constant([...BASE_SHEETS, 'Jan', 'Mar', '1', '2024', 'TRUE']));
const COLON_FREE = [
    'A1:B3', '$A$1:$B$3', 'A:C', '1:3', '$1:$3', 'Tab2!A1:B3', 'A1:INDEX(B1:B3,2)', 'INDEX(A1:A3,1):B1', '@INDEX(A1:A3,1):B1', '@OFFSET(A1,0,0):B1', '@CHOOSE(1,A1):B1',
    'Tab1:Tab3!A1', 'Sheet1:Sheet3!A1', 'Jan:Mar!B2', 'JAN:Mar!B2', 'jan:MAR!B2:C3', 'Tab1:Tab2!A:B', 'Tab1:Tab2!A1:B3', 'TRUE:Tab2!A1', 'true:Tab2!A:A', '1:Tab2!A1', '2024:Tab3!B2:C3',
    'XFD1:XFD1048576', 'A1048576:B1048576', 'A1 : B3', 'OFFSET(A1,0,0):INDEX(B1:B3,1)',
];
const colonFree = kind('ranges of one kind in bounds; calls that may return a reference; three-dimensional spans from a held sheet', 'REQ-AD144, REQ-AD177, REQ-AD194', false,
    inContext(fc.tuple(R(['SUM', 'ROWS', 'COUNTA', '']), R(COLON_FREE)).map(([fn, r]) => (fn ? `${fn}(${r})` : r))),
    fc.constant([...BASE_SHEETS, 'Jan', 'Mar', 'Sheet1', 'Sheet3', '1', '2024', 'TRUE']));

// INDIRECT literal texts (REQ-AD189)
const indirectPast = kind('INDIRECT of a literal past the bounds, in R1C1, too long, or an array constant', 'REQ-AD144, REQ-AD189', true,
    inContext(fc.oneof(
        fc.tuple(spell('INDIRECT'), R(['1:1048577', '1048577:1048578', 'A:XFE', 'XFE1', 'A1048577', 'Tab2!1:1048577', '$1:$1048577', 'A1:B'])).map(([n, t]) => `${n}("${t}")`),
        fc.tuple(spell('INDIRECT'), R(['R1048577C1', 'R1C16385', 'R[1]C', 'R0C1', 'R1C1:R1048577C1', 'R2C2:R1C1']), R(['FALSE', '0', 'A1', 'B2>0'])).map(([n, t, a]) => `${n}("${t}",${a})`),
        fc.tuple(spell('INDIRECT'), fc.integer({ min: MAX_INDIRECT_TEXT - 1, max: MAX_INDIRECT_TEXT + 200 })).map(([n, k]) => `${n}("${' '.repeat(k)}A1")`),
        fc.tuple(spell('INDIRECT'), R(['{"A1"}', '{"A1","B2"}', '({"A1"})'])).map(([n, t]) => `${n}(${t})`),
    )));
const indirectIn = kind('INDIRECT of literals in bounds, A1 or R1C1', 'REQ-AD144, REQ-AD189', false,
    inContext(fc.oneof(
        fc.tuple(spell('INDIRECT'), R(['A1:B3', '1:3', 'A:C', 'Tab2!A1', 'XFD1048576', '#REF!', 'B2'])).map(([n, t]) => `${n}("${t}")`),
        fc.tuple(spell('INDIRECT'), R(['R1C1', 'R1C1:R3C3', 'R1048576C16384']), R(['FALSE', '0'])).map(([n, t, a]) => `${n}("${t}",${a})`),
        fc.tuple(spell('INDIRECT'), fc.integer({ min: 0, max: MAX_INDIRECT_TEXT - 3 })).map(([n, k]) => `${n}("${' '.repeat(k)}A1")`),
    )));

const GROUPS: ReadonlyArray<readonly [string, readonly Kind[]]> = [
    ['item 1 (LOOKUP vectors) and the calls that may return a reference', [lookupKept, lookupFree]],
    ['items 2 to 4 (SWITCH(), missing sheets, INDIRECT of a missing sheet, DROP)', [switchKept, switchFree, missingKept, missingFree, indirectMissing, indirectHeld, dropKept, dropFree]],
    ['item 5 (LET and LAMBDA) and the signs before LAMBDA', [aliasKept, aliasFree, varNotName, unaryLambda, lambdaFree]],
    ['item 6 (CELL, FORMULATEXT and three-dimensional references)', [cell3D, cellFree]],
    ['items 7 and 8 (expressions not well formed, depth)', [oddKept, oddFree, deep, parens]],
    ['item 9 (the operands of a `:`) and INDIRECT literal texts', [colonKept, colonFree, indirectPast, indirectIn]],
];

/** Small sheets for the cases that read the area too: no case's references come near `MAX_AREA_CELLS` on them. */
function smallBook(names: readonly string[]) {
    return extents(names.map((n, i) => ({ id: `s${i}`, name: n, rows: 1000, cols: 26 })));
}

function judge(c: Case, ids: string, what: string): void {
    const sheets = heldSheets(c.names);
    const got = total(ids, `killing(${show(c.f, 200)})`, () => (c.sized ? killing(c.f, sheets, smallBook(c.names), 0) : killing(c.f, sheets)));
    holds(got === c.kept, ids, () => `${what}: killing(${show(c.f, 400)}, ${show(c.names)}${c.sized ? ', small extents' : ''}) is ${got}, the shape says ${c.kept}`);
}

describe('adflow engine-livelock KS: the shapes the engine never ends are kept, their controls are not [REQ-AD144, REQ-AD164]', () => {
    GROUPS.forEach(([title, kinds], g) => {
        it(`KS${g + 1}: ${title}`, () => {
            kinds.forEach((k, i) => {
                check(SEED + 100 * g + i, 60, fc.property(k.cases, (c) => judge(c, k.ids, k.name)));
            });
        });
    });
});

// ---------------------------------------------------------------------------------------------------------------
// AR: the area of a formula's references by the present extents (REQ-AD182)

interface SheetSpec {
    name: string;
    rows: number;
    cols: number;
}
const AREA_NAMES = ['Tab1', 'Tab2', 'Tab3', 'Jan', 'Mar', '2024', '1', 'TRUE', 'Big', 'Data'];
/** the bound as REQ-AD182 item 1 states it (`MAX_AREA_CELLS` = 2^22 = 4 194 304, the bound itself let through) */
const MAX = 2 ** 22;

function colName(n: number): string {
    let s = '';
    for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
    return s;
}

/** A reference and its cells on each sheet (by place), as REQ-AD182 counts them. */
interface Ref {
    text: string;
    cells: number;
}

const ROW_COUNTS = [10, 1000, 4096, 65536, 161320, 524288, 1048576];
const COL_COUNTS = [1, 26, 256, 1024, 16384];

/** The share of the bound a reference aims at (the sum lands near the bound often, by a cell or two too). */
const share = R([1, 2, 3, 4, 8, 64, 1024, 2 ** 20, 2 ** 21, 2 ** 21 + 1, 2 ** 22 - 1, 2 ** 22, 2 ** 22 + 1, 2 ** 22 + 3, 2 ** 23]);

function rectFor(area: number, wide: number): { h: number; w: number } {
    const w = Math.max(1, Math.min(16384, wide));
    const h = Math.max(1, Math.min(1048576, Math.ceil(area / w)));
    return { h, w };
}

const refOf = (book: readonly SheetSpec[], here: number) =>
    fc.tuple(R(['rect', 'rect', 'cols', 'rows', 'span', 'indirect', 'cell'] as const), share, fc.integer({ min: 0, max: 9 }), fc.integer({ min: 0, max: 9 }), R([1, 2, 26, 64, 1024, 16384]), fc.integer({ min: -1, max: 1 }), fc.integer({ min: 1, max: 50 }), fc.integer({ min: 1, max: 50 }))
        .map(([k, target, a, b, wide, nudge, r0, c0]): Ref => {
            const sa = a % book.length;
            const sb = b % book.length;
            const onHere = a >= 5;
            const prefix = (s: number) => (onHere ? '' : `${book[s]!.name}!`);
            const sheet = onHere ? here : sa;
            if (k === 'cell') return { text: `${prefix(sa)}${colName(c0)}${r0}`, cells: 0 };
            if (k === 'rect' || k === 'indirect') {
                const { h, w } = rectFor(Math.max(1, target + nudge), wide);
                const r1 = Math.min(r0, 1048577 - h);
                const c1 = Math.min(c0, 16385 - w);
                const body = `${colName(c1)}${r1}:${colName(c1 + w - 1)}${r1 + h - 1}`;
                if (k === 'indirect') return { text: `INDIRECT("${prefix(sa)}${body}")`, cells: h * w };
                return { text: `${prefix(sa)}${body}`, cells: h * w };
            }
            const s = book[sheet]!;
            if (k === 'cols') {
                const n = Math.max(1, Math.min(16384, Math.round(target / s.rows) + nudge));
                const c1 = Math.min(c0, 16385 - n);
                return { text: `${prefix(sa)}${colName(c1)}:${colName(c1 + n - 1)}`, cells: n * s.rows };
            }
            if (k === 'rows') {
                const n = Math.max(1, Math.min(1048576, Math.round(target / s.cols) + nudge));
                const r1 = Math.min(r0, 1048577 - n);
                return { text: `${prefix(sa)}${r1}:${r1 + n - 1}`, cells: n * s.cols };
            }
            // a three-dimensional span from one held sheet to another, in the order now: cells or whole columns
            const lo = Math.min(sa, sb);
            const hi = Math.max(sa, sb);
            const span = book.slice(lo, hi + 1);
            if (wide >= 1024) {
                const rowsSum = span.reduce((n, x) => n + x.rows, 0);
                const n = Math.max(1, Math.min(16384, Math.round(target / rowsSum) + nudge));
                return { text: `${book[sa]!.name}:${book[sb]!.name}!A:${colName(n)}`, cells: n * rowsSum };
            }
            const { h, w } = rectFor(Math.max(1, Math.round(target / span.length) + nudge), wide);
            return { text: `${book[sa]!.name}:${book[sb]!.name}!A1:${colName(w)}${h}`, cells: h * w * span.length };
        });

const areaCase = fc
    .tuple(fc.shuffledSubarray(AREA_NAMES, { minLength: 1, maxLength: 5 }), fc.array(fc.tuple(R(ROW_COUNTS), R(COL_COUNTS)), { minLength: 5, maxLength: 5 }), fc.integer({ min: 0, max: 4 }))
    .chain(([names, sizes, h]) => {
        const book = names.map((name, i) => ({ name, rows: sizes[i]![0], cols: sizes[i]![1] }));
        const here = h % book.length;
        return fc.tuple(fc.constant(book), fc.constant(here), fc.array(refOf(book, here), { minLength: 1, maxLength: 3 }), R(['SUM', 'COUNT', 'MAX', 'AVERAGE']), fc.boolean());
    });

describe('adflow engine-livelock AR: a formula is held exactly when its references\' cells, summed by the present extents, are over the bound [REQ-AD182, REQ-AD189, REQ-AD194]', () => {
    it('AR1: ranges, whole columns and rows, three-dimensional spans and INDIRECT texts over generated sheets', () => {
        check(SEED + 900, 600, fc.property(areaCase, ([book, here, refs, fn, named]) => {
            const f = `=${fn}(${refs.map((r) => r.text).join(',')})${named ? `+N(${book[0]!.name}!A1)` : ''}`;
            const cells = refs.reduce((n, r) => n + r.cells, 0);
            const ex = extents(book.map((s, i) => ({ id: `s${i}`, ...s })));
            const got = total('REQ-AD164', `killing(${f})`, () => killing(f, heldSheets(book.map((s) => s.name)), ex, here));
            const seen = lastArea().cells;
            holds(got === cells > MAX, 'REQ-AD182', () => `killing(${show(f, 300)}) on ${show(book)} (formula on sheet ${here}) is ${got}; its references name ${cells} cells (bound ${MAX})`);
            holds(got || seen === cells, 'REQ-AD182', () => `the area counted for ${show(f, 300)} on ${show(book)} is ${seen}, the references name ${cells}`);
        }));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// SG: the scan's generators (REQ-AD160)

/** The functions whose result can be a reference (04 REQ-AD160, ASM-AD113), and the argument places that pass a reference on. */
const PASSING: ReadonlyArray<readonly [string, RegExp]> = [
    ['ANCHORARRAY', /^ANCHORARRAY\(X\)$/],
    ['CHOOSE', /^CHOOSE\([^,]+(,[^,]+)*,X\)$/],
    ['IFERROR (value)', /^IFERROR\(X,[^,]+\)$/],
    ['IFERROR (value if error)', /^IFERROR\([^,]+,X\)$/],
    ['INDEX', /^INDEX\(X(,[^,]+)+\)$/],
    ['OFFSET', /^OFFSET\(X(,[^,]+)+\)$/],
    ['LET (value)', /^LET\(x,X,x\)$/],
    ['LET (body)', /^LET\(x,[^,]+,X\)$/],
    ['LAMBDA invocation (value)', /^LAMBDA\(x,x\)\(X\)$/],
    ['LAMBDA invocation (body)', /^LAMBDA\(x,X\)\([^,]+\)$/],
];
const REFERENCE_FUNCTIONS = ['ANCHORARRAY', 'CHOOSE', 'IFERROR', 'INDEX', 'INDIRECT', 'OFFSET', 'LET', 'LAMBDA'];
const PREFIXES = /^_XL(?:FN|WS|ETA)\./;

describe('adflow engine-livelock SG: the scan reaches every call that may return a reference, in each place [REQ-AD160]', () => {
    it('SG1: REFERENCE_CALLS has a call of each function of REQ-AD160 and a LAMBDA invocation; each, as a lookup vector, is kept', () => {
        const called = new Set(REFERENCE_CALLS.map((c) => /^[^(]+/.exec(c)![0].toUpperCase().replace(PREFIXES, '')));
        for (const fn of REFERENCE_FUNCTIONS) holds(called.has(fn), 'REQ-AD160', () => `REFERENCE_CALLS has no call of ${fn}: ${show(REFERENCE_CALLS)}`);
        holds(REFERENCE_CALLS.some((c) => /^LAMBDA\(.*\)\s*\(.+\)$/i.test(c)), 'REQ-AD160', () => `REFERENCE_CALLS has no LAMBDA invocation: ${show(REFERENCE_CALLS)}`);
        check(SEED + 1000, 40, fc.property(R(REFERENCE_CALLS), R(['5', '"x"', '#REF!']), (c, third) => {
            const f = `=LOOKUP(2,${c},${third})`;
            holds(killing(f, heldSheets(BASE_SHEETS)), 'REQ-AD160', () => `${f} is not kept`);
        }));
    });

    it('SG2: inReferenceCalls puts each reference in every place a call passes a reference on, LAMBDA invocations included; each result is kept as a lookup vector', () => {
        check(SEED + 1001, 40, fc.property(R(['A1:A3', 'B2', 'Tab2!A1:B3', 'A:A', 'INDEX(A1:C3,0,1)', 'myName']), (x) => {
            const out = inReferenceCalls([x]);
            const shapes = out.map((w) => w.split(x).join('X'));
            for (const [what, re] of PASSING) holds(shapes.some((s) => re.test(s)), 'REQ-AD160', () => `inReferenceCalls([${x}]) has no ${what}: ${show(out)}`);
            for (const w of out) {
                const f = `=LOOKUP(2,${w},5)`;
                holds(killing(f, heldSheets(BASE_SHEETS)), 'REQ-AD160', () => `${f} is not kept`);
            }
        }));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// EE: end to end, typed formulas the engine throws on (REQ-AD144, REQ-AD124)

const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });

/** Tab1: A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`, F3 `=D3+1` and F4 `=ISBLANK(D3)` (readers of D3); Tab2 the same values. */
function doc(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[2]![5] = { f: '=D3+1' };
    d[3]![5] = { f: '=ISBLANK(D3)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData: d } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d2[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

/** Shapes the engine of 1.6.3 throws on inside its calculation (no synchronous loop: R12A-B5's end-to-end list), in contexts. */
const THROWING = fc.oneof(
    fc.tuple(spell('LOOKUP'), R(['2', '3', '"x"']), R(['A1:A6', 'A1:A3', 'A1', 'A:A', 'ANCHORARRAY(A1:A3)', 'LAMBDA(x,x)(A1:A3)', 'Tab2!A1:A3']), R(['5', '"x"', 'SUM(B1:B3)', '', '#N/A', '{1,2,3}', 'B1:B3*1', '-B1:B3', 'B1:B3 B2:B3', 'myName', 'INDIRECT("zzz")'])).map(([n, k, v, r]) => `${n}(${k},${v},${r})`),
    R(['SWITCH()', 'switch ()', '_xlfn.SWITCH()', 'TRANSPOSE(Nope!A1:A3)', 'CEILING(A1:A3,Nope!B:B)', 'TRANSPOSE(INDIRECT("Nope!A1:A3"))', 'DROP("","")', 'DROP(A1*1,0)']),
);
const typed = fc.oneof(
    { weight: 3, arbitrary: fc.tuple(THROWING, R([(x: string) => x, (x: string) => `1+${x}`, (x: string) => `IF(TRUE,${x},0)`, (x: string) => `IFERROR(${x},7)`])).map(([x, c]) => `=${c(x)}`) },
    { weight: 1, arbitrary: R(['=SUM(A1:A3)', '=LOOKUP(2,A1:A3,B1:B3)', '=SWITCH(A1,1,"one","other")', '=A2*2', '=DROP(A1:A3,1)', '=TRANSPOSE(Tab2!A1:A3)']) },
);

const readsBlank = (h: Headless) => {
    const ws = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('s1')!;
    return { d3: cellToken(ws, 2, 3), f3: cellToken(ws, 2, 5) };
};

/** A client: a headless Univer with the formula engine and an editor that loads `book`. */
function client(w: World, book: Book): { h: Headless; ed: UniverEditor } {
    const h = w.univer(doc(), { formula: true });
    const ed = w.editor(h);
    ed.load(cloneBook(book));
    return { h, ed };
}

/** The oracle's fresh Univer of `model` at its stable result (REQ-AD124); a failure to come to rest is a violation. */
async function oracle(w: World, model: Book, ids: string): Promise<Headless> {
    try {
        const { h } = await stableFresh(cloneBook(model));
        w.univers.push(h);
        return h;
    } catch (e) {
        throw new Violation(ids, `the oracle's bare Univer of the model did not come to rest: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
}

const TURNS = 2500;
/** The engines at rest within `ms` of the clock (a bound on the wait, never a sleep: turns of the event loop until then). */
async function restWithin(hs: readonly Headless[], ms: number): Promise<boolean> {
    const t0 = performance.now();
    for (;;) {
        if (await engineSettled(hs, 40)) return true;
        if (performance.now() - t0 > ms) return false;
    }
}

describe('adflow engine-livelock EE: typed formulas the engine throws on leave every client and the oracle at rest [REQ-AD144, REQ-AD124, REQ-AD116]', () => {
    it('EE1: two clients, a sequence of typed formulas at D3 and edits of A1; at rest after each step, kept cells blank, alike, equal to the oracle', async () => {
        await checkAsync(SEED + 1100, 20, fc.asyncProperty(fc.array(fc.tuple(typed, fc.boolean(), fc.integer({ min: 1, max: 9 })), { minLength: 1, maxLength: 3 }), async (steps) =>
            withWorld(async (w) => {
                const A = client(w, doc());
                const B = client(w, doc());
                holds(await restWithin([A.h, B.h], 8000), 'REQ-AD116', () => 'the clients did not come to rest after loading');
                for (const [f, fromB, v] of steps) {
                    const [x, y] = fromB ? [B, A] : [A, B];
                    x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: x.h.unitId, subUnitId: 's1', range: at(2, 3), value: { f } });
                    y.ed.apply(x.ed.flush());
                    x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: x.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v, t: 2 } });
                    y.ed.apply(x.ed.flush());
                    holds(await restWithin([A.h, B.h], 8000), 'REQ-AD144, REQ-AD116', () => `after typing ${f}: the clients did not come to rest within 8 s`);
                    const keptNow = killing(f, heldSheets(['Tab1', 'Tab2']));
                    for (const s of [A, B]) {
                        const seen = readsBlank(s.h);
                        if (keptNow) holds(seen.d3 === '' && seen.f3 === 'n:1|2', 'REQ-AD144', () => `${f} is kept, yet its cell or its readers show a value: ${show(seen)}`);
                    }
                    const d = shownDiff(shownState(A.h), shownState(B.h), 6);
                    holds(d.length === 0, 'REQ-AD144, REQ-AD124', () => `after ${f}: the clients differ: ${d.join(' | ')}`);
                }
                const o = await oracle(w, A.ed.model, 'REQ-AD124, REQ-AD144');
                const d = shownDiff(shownState(o), shownState(A.h), 6);
                holds(d.length === 0, 'REQ-AD124, REQ-AD144', () => `after ${show(steps.map((s) => s[0]))}: a client differs from the oracle: ${d.join(' | ')}`);
            }),
        ));
    }, 300_000);
});

// ---------------------------------------------------------------------------------------------------------------
// EX: the verdicts judged again when the extents change (REQ-AD183)

/** `Out!A1` the formula, `Out!B1` `=A1+1`; each data sheet 1, 2, 3 in A1:A3. */
function outBook(formula: string, sheets: readonly SheetSpec[]): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('out', extractSheet({ name: 'Out', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: formula }, 1: { f: '=A1+1' } } } } as never));
    b.order.push('out');
    sheets.forEach((s, i) => {
        b.sheets.set(`d${i}`, extractSheet({ name: s.name, rowCount: s.rows, columnCount: s.cols, cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } } } as never));
        b.order.push(`d${i}`);
    });
    return b;
}

/** The formulas, by the area they name with the extents of a workbook (sheets in order, `Out` first), and their value (6 a sheet). */
interface Form {
    text: string;
    /** cells and value with the sheets in order (`Out` at 0) */
    area: (sheets: ReadonlyArray<SheetSpec & { id: string }>) => { cells: number; value: number };
}
const FORMS: readonly Form[] = [
    { text: '=SUM(Tab1!A:XFD)', area: (s) => { const t = s.find((x) => x.name === 'Tab1'); return t ? { cells: t.rows * 16384, value: t.rows >= 3 ? 6 : 0 } : { cells: 0, value: 0 }; } },
    { text: '=SUM(Tab1!1:257)', area: (s) => { const t = s.find((x) => x.name === 'Tab1'); return t ? { cells: 257 * t.cols, value: 6 } : { cells: 0, value: 0 }; } },
    { text: '=SUM(Tab1:Tab3!A:XFD)', area: (s) => {
        const a = s.findIndex((x) => x.name === 'Tab1');
        const b = s.findIndex((x) => x.name === 'Tab3');
        if (a < 0 || b < 0) return { cells: 0, value: 0 };
        const span = s.slice(Math.min(a, b), Math.max(a, b) + 1);
        return { cells: span.reduce((n, x) => n + x.rows * 16384, 0), value: 6 * span.filter((x) => x.id.startsWith('d')).length };
    } },
];

type Step =
    | { k: 'rows'; sheet: number; n: number }
    | { k: 'cols'; sheet: number; n: number }
    | { k: 'move'; sheet: number; to: number }
    | { k: 'insert'; at: number; big: boolean }
    | { k: 'rename'; sheet: number; name: string }
    | { k: 'remove'; sheet: number };
const stepArb: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ k: fc.constant('rows' as const), sheet: fc.integer({ min: 0, max: 5 }), n: R([10, 20, 257, 1000]) }),
    fc.record({ k: fc.constant('cols' as const), sheet: fc.integer({ min: 0, max: 5 }), n: R([3, 26, 16321, 16384]) }),
    fc.record({ k: fc.constant('move' as const), sheet: fc.integer({ min: 0, max: 5 }), to: fc.integer({ min: 1, max: 5 }) }),
    fc.record({ k: fc.constant('insert' as const), at: fc.integer({ min: 1, max: 5 }), big: fc.boolean() }),
    fc.record({ k: fc.constant('rename' as const), sheet: fc.integer({ min: 0, max: 5 }), name: R(['Zed', 'Tab9', 'Mid']) }),
    fc.record({ k: fc.constant('remove' as const), sheet: fc.integer({ min: 0, max: 5 }) }),
);

/** Sizes on either side of each form's bound, the side under it small (what is computed is read cell by cell, ASM-AD135; the
 * bound itself is AR1's): Tab1's rows 10 / 257 for `A:XFD`, its columns 26 / 16 321 for `1:257`, the span's rows 30 / 257 and
 * more for `Tab1:Tab3!A:XFD` */
const NEAR_ROWS = [10, 10, 20, 257, 1000];
const NEAR_COLS = [3, 26, 16321];

function sheetsNow(h: Headless): Array<SheetSpec & { id: string }> {
    return h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheets().map((ws) => ({ id: ws.getSheetId(), name: ws.getName(), rows: ws.getRowCount(), cols: ws.getColumnCount() }));
}

describe('adflow engine-livelock EX: a verdict that read the extents is judged again when they change, on every client [REQ-AD182, REQ-AD183, REQ-AD193]', () => {
    it('EX1: two clients, generated extent changes on either; at rest each shows the formula held exactly when its area is over the bound', async () => {
        let inserted = 0;
        await checkAsync(SEED + 1200, 30, fc.asyncProperty(R(FORMS), fc.array(fc.tuple(R(NEAR_ROWS), R(NEAR_COLS)), { minLength: 3, maxLength: 3 }), fc.array(fc.tuple(stepArb, fc.boolean()), { minLength: 2, maxLength: 4 }), async (form, sizes, steps) =>
            withWorld(async (w) => {
                const book = outBook(form.text, [{ name: 'Tab1', rows: sizes[0]![0], cols: sizes[0]![1] }, { name: 'Tab2', rows: sizes[1]![0], cols: sizes[1]![1] }, { name: 'Tab3', rows: sizes[2]![0], cols: sizes[2]![1] }]);
                const A = client(w, book);
                const B = client(w, book);
                const sides = [A, B];
                const look = async (label: string) => {
                    holds(await restWithin([A.h, B.h], 8000), 'REQ-AD183, REQ-AD116', () => `${label}: the clients did not come to rest within 8 s`);
                    const sheets = sheetsNow(A.h);
                    const { cells, value } = form.area(sheets);
                    const want = cells > MAX ? ['', 'n:1|2'] : [`n:${value}|2`, `n:${value + 1}|2`];
                    for (const [i, s] of sides.entries()) {
                        const ws = s.h.instances.getUnit<Workbook>(s.h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('out')!;
                        const seen = [cellToken(ws, 0, 0), cellToken(ws, 0, 1)];
                        holds(seen[0] === want[0] && seen[1] === want[1], 'REQ-AD182, REQ-AD183', () => `${label}: client ${'AB'[i]} shows ${show(seen)} for ${form.text}; its area by the extents now (${show(sheets.map((x) => [x.name, x.rows, x.cols]))}) is ${cells} (bound ${MAX}): want ${show(want)}`);
                    }
                };
                await look('loaded');
                for (const [st, fromB] of steps) {
                    const [x, y] = fromB ? [B, A] : [A, B];
                    const now = sheetsNow(x.h);
                    const data = now.filter((s) => s.id !== 'out');
                    const pickSheet = (i: number) => data[i % Math.max(1, data.length)];
                    const run = (id: string, params: Record<string, unknown>) => x.h.commands.executeCommand(id, { unitId: x.h.unitId, ...params });
                    let did: string;
                    if (st.k === 'rows' || st.k === 'cols') {
                        const s = pickSheet(st.sheet);
                        if (!s) continue;
                        did = `${st.k} of ${s.name} := ${st.n}`;
                        await (st.k === 'rows' ? run(SetWorksheetRowCountCommand.id, { subUnitId: s.id, rowCount: st.n }) : run(SetWorksheetColumnCountCommand.id, { subUnitId: s.id, columnCount: st.n }));
                    } else if (st.k === 'move') {
                        const s = pickSheet(st.sheet);
                        if (!s) continue;
                        const to = Math.min(st.to, now.length - 1);
                        did = `${s.name} moved to ${to}`;
                        await run(SetWorksheetOrderCommand.id, { subUnitId: s.id, order: to });
                    } else if (st.k === 'insert') {
                        const id = `ins${inserted++}`;
                        const to = Math.min(st.at, now.length);
                        did = `${st.big ? 'a big' : 'a small'} sheet inserted at ${to}`;
                        await run(InsertSheetCommand.id, { index: to, sheet: { id, name: `New${id}`, rowCount: st.big ? 170000 : 50, columnCount: 26 } });
                    } else if (st.k === 'rename') {
                        const s = pickSheet(st.sheet);
                        // the span's ends keep their names: a rename of one rewrites the formula's text (not this property's subject)
                        if (!s || s.name === 'Tab1' || s.name === 'Tab3' || now.some((o) => o.name.toLowerCase() === st.name.toLowerCase())) continue;
                        did = `${s.name} renamed ${st.name}`;
                        await run(SetWorksheetNameCommand.id, { subUnitId: s.id, name: st.name });
                    } else {
                        const s = pickSheet(st.sheet);
                        if (!s || s.name === 'Tab1' || s.name === 'Tab3') continue;
                        did = `${s.name} removed`;
                        await run(RemoveSheetCommand.id, { subUnitId: s.id });
                    }
                    let ops: Op[] = [];
                    try {
                        ops = x.ed.flush();
                        if (ops.length) y.ed.apply(ops);
                    } catch (e) {
                        throw new Violation('REQ-AD183, REQ-AD193, REQ-AD59', `after ${did} on ${fromB ? 'B' : 'A'}: capture or apply failed: ${show(String((e as Error).message), 300)}`);
                    }
                    await look(`after ${did} on ${fromB ? 'B' : 'A'}`);
                }
                const o = await oracle(w, A.ed.model, 'REQ-AD124, REQ-AD183');
                const d = shownDiff(shownState(o), shownState(A.h), 6);
                holds(d.length === 0, 'REQ-AD124, REQ-AD183', () => `client A differs from the oracle: ${d.join(' | ')}`);
                void firstDiff;
            }),
        ));
    }, 300_000);
});

describe('adflow engine-livelock EX2: a sheet moved into or out of a three-dimensional span is judged again [REQ-AD182, REQ-AD183]', () => {
    it('EX2: Tab2 alone over the bound, the sheets moved by either client; at rest each shows `Tab1:Tab3!A:XFD` held exactly when Tab2 is in the span', async () => {
        const form = FORMS[2]!;
        await checkAsync(SEED + 1250, 8, fc.asyncProperty(R([257, 1000]), fc.array(fc.tuple(fc.nat(2), fc.integer({ min: 1, max: 3 }), fc.boolean()), { minLength: 2, maxLength: 4 }), async (big, moves) =>
            withWorld(async (w) => {
                const book = outBook(form.text, [{ name: 'Tab1', rows: 10, cols: 3 }, { name: 'Tab2', rows: big, cols: 3 }, { name: 'Tab3', rows: 20, cols: 3 }]);
                const A = client(w, book);
                const B = client(w, book);
                const sides = [A, B];
                const look = async (label: string) => {
                    holds(await restWithin([A.h, B.h], 8000), 'REQ-AD183, REQ-AD116', () => `${label}: the clients did not come to rest within 8 s`);
                    const sheets = sheetsNow(A.h);
                    const { cells, value } = form.area(sheets);
                    const want = cells > MAX ? ['', 'n:1|2'] : [`n:${value}|2`, `n:${value + 1}|2`];
                    for (const [i, s] of sides.entries()) {
                        const ws = s.h.instances.getUnit<Workbook>(s.h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('out')!;
                        const seen = [cellToken(ws, 0, 0), cellToken(ws, 0, 1)];
                        holds(seen[0] === want[0] && seen[1] === want[1], 'REQ-AD182, REQ-AD183', () => `${label}: client ${'AB'[i]} shows ${show(seen)} for ${form.text}; its area with the order now (${show(sheets.map((x) => [x.name, x.rows]))}) is ${cells} (bound ${MAX}): want ${show(want)}`);
                    }
                };
                await look('loaded');
                for (const [k, to, fromB] of moves) {
                    const [x, y] = fromB ? [B, A] : [A, B];
                    const s = sheetsNow(x.h).filter((o) => o.id !== 'out')[k]!;
                    const did = `${s.name} moved to ${to} on ${fromB ? 'B' : 'A'}`;
                    await x.h.commands.executeCommand(SetWorksheetOrderCommand.id, { unitId: x.h.unitId, subUnitId: s.id, order: to });
                    try {
                        const ops = x.ed.flush();
                        if (ops.length) y.ed.apply(ops);
                    } catch (e) {
                        throw new Violation('REQ-AD183, REQ-AD59', `after ${did}: capture or apply failed: ${show(String((e as Error).message), 300)}`);
                    }
                    await look(`after ${did}`);
                }
            }),
        ));
    }, 300_000);
});

// ---------------------------------------------------------------------------------------------------------------
// OG: the oracle's own bare Univer hides what REQ-AD144 keeps, at every calculation's start (stable-oracle `keepBare`)

describe('adflow engine-livelock OG: the oracle\'s bare Univer takes the kept formulas off every calculation\'s read, and puts them back [REQ-AD144, REQ-AD124]', () => {
    it('OG1: shapes of every kind on Tab1 of a small workbook; at a calculation\'s start exactly the kept are off, after it all are back', () => {
        const plain = fc.oneof(...GROUPS.flatMap(([, kinds]) => kinds.map((k) => k.cases))).filter((c) => !c.sized && c.names.every((n) => BASE_SHEETS.includes(n)) && c.f.length < 1400);
        check(SEED + 1300, 80, fc.property(fc.array(plain, { minLength: 1, maxLength: 4 }), (cases) => {
            const w = new World();
            try {
                const b = emptyBook();
                b.props.name = 'Book';
                BASE_SHEETS.forEach((name, i) => {
                    const cells: Record<number, Record<number, unknown>> = { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } };
                    if (i === 0) cases.forEach((c, j) => ((cells[4 + j] ??= {})[3] = { f: c.f }));
                    b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 10, columnCount: 6, cellData: cells } as never));
                    b.order.push(`s${i}`);
                });
                // no engine (the formula plugin is not loaded): the start, executed by the test, computes nothing the guard should hide
                const h = w.univer(b);
                keepBare(h);
                const ws = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('s0')!;
                const has = () => cases.map((_c, j) => typeof (ws.getCellMatrix().getValue(4 + j, 3) as { f?: unknown } | undefined)?.f === 'string');
                let during: boolean[] = [];
                const sub = h.commands.beforeCommandExecuted((info) => void (info.id === CALCULATION_START && (during = has())));
                w.later(() => sub.dispose());
                h.commands.syncExecuteCommand(CALCULATION_START, {});
                cases.forEach((c, j) => holds(during[j] === !c.kept, 'REQ-AD144, REQ-AD124', () => `the oracle's read at a calculation's start ${during[j] ? 'sees' : 'does not see'} ${show(c.f, 200)}, which is ${c.kept ? '' : 'not '}kept`));
                const back = has();
                holds(back.every(Boolean), 'REQ-AD144', () => `after the start's report some formulas are still off: ${show(back)}`);
            } finally {
                w.dispose();
            }
        }));
    });
});
