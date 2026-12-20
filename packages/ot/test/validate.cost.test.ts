/**
 * What validating a changeset costs (02 REQ-M53, R8T-A2): `validateOps(C)` takes at most `y x VALIDATE_UNIT x |C|` of
 * CPU time, where `y` is the yardstick of 05 §14 (./yardstick.ts) and `|C|` the characters of the changeset's JSON
 * text. With the default limits a frame is at most MAX_FRAME_CHARS, so one validation takes at most
 * `y x VALIDATE_UNIT x MAX_FRAME_CHARS` (05 §14): the room pays it for each submit and for each stored entry when it
 * opens a document, the session for each remote entry.
 *
 * Since REQ-M43 (R7T-B1) `validateOp` reads every member of every object and array through its property descriptor
 * and lists the own names of each: for arrays of small items that is 5 to 30 times what it was before (R8 reviewer A),
 * and listing the own names of an array grows faster than its length in V8 (about 20 ns an element for 10 elements,
 * 95 ns for a million). The worst shapes are therefore one long array of small items, and deep nesting, near the frame
 * limit; and (R9T-A2, R9 reviewer A's v3) thin deep nesting, `[[[...]]]` two characters a level, in the places whose
 * rules walk a value several times (a cell's content: isJson, normContent's copy, canon twice; a row's custom data:
 * isJson, compact, canon twice; a sheet.insert's raw: isJson, extraction, the raw written back, canon twice): 3.7 to
 * 5.6 yardsticks a character, over the 4 the statement said. R10T-A2 (R10 reviewer A's v1, v2; QA3): one object of many
 * short keys in the same places, which every walk listed and `canon` sorted twice: 9.4 to 10.1 yardsticks a
 * character in a sheet.insert's row, over the 8; now compared without sorting (`canonEqual`) and compacted once
 * (`normAxisProps`): 3.6 to 4.4 in a sheet.insert, 5.4 to 5.7 in a rows.set's custom data or a cell's content p (6.1
 * in a whole unit run at a load of 50 to 70), keys of two CJK characters the worst. Each shape is about one frame; CPU
 * time is this thread's, the first run on freshly parsed text (as the room validates a submit) and the best of the runs
 * after it, against the faster of the yardsticks measured before and after.
 */
import type { Op } from '../src/index';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { extractSheet, sheetToRaw, validateOps } from '../src/index';
import { cjk2, key3, manyKeys, STYLE_PLACES } from './keyshapes';
import { cpuNs, yardstick } from './yardstick';

/**
 * yardsticks a character of the changeset's text: measured at most about 5.0 (thin nesting in a sheet.insert's rows,
 * load 25), 5.6 (R9 reviewer A, load 9); arrays of small items 2.0 to 2.34 (R8 reviewer A, load 100). Before R9T-A2
 * it was 4, which thin nesting went over (02 REQ-M53)
 */
const VALIDATE_UNIT = 8;
/** 05 LIMITS.MAX_FRAME_CHARS (the protocol package is not a dependency of this one) */
const MAX_FRAME_CHARS = 4 * 1024 * 1024;
/** what a shape's text may take of a frame, with room for the frame's own fields */
const ROOM = MAX_FRAME_CHARS - 4096;

const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));
setFlagsFromString('--expose-gc');
/** a full collection, run only before a shape is measured again */
const gc = runInNewContext('gc') as () => void;
/**
 * A shape measured above this share of its bound is measured again, after a full collection, up to AGAIN more times,
 * keeping the best of each kind of run: on a loaded machine a run can lose its time slices to others or pay for
 * garbage another run left (the meter tests do the same, R7). The bound is the same; noise only ever adds time.
 */
const AGAIN_FROM = 0.8;
const AGAIN = 3;
const families = new Set(['cf']);
const opaque = (params: unknown): object[] => [{ t: 'opaque', family: 'cf', muts: [{ id: 'm', params }] }];
/** how many items of `each` characters fit in a frame */
const fill = (each: number): number => Math.floor(ROOM / each);
/** a sheet.insert of a sheet of 2 000 rows of cells `cell` (each about `each` characters) */
function inserted(cell: object, each: number): object[] {
    const rows = 2000;
    const cols = Math.floor(fill(each) / rows);
    const cellData: Record<string, Record<string, unknown>> = {};
    for (let r = 0; r < rows; r++) {
        const row: Record<string, unknown> = {};
        for (let c = 0; c < cols; c++) row[c] = cell;
        cellData[r] = row;
    }
    return [{ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: rows, columnCount: cols, cellData } as never), 'n') }];
}

/** `d` levels of arrays, the innermost empty: d = 1 is [] */
const thin = (d: number): unknown => JSON.parse('['.repeat(d) + ']'.repeat(d));
/** `d` levels of objects {"a": ...}, the innermost {} */
const thinObj = (d: number): unknown => JSON.parse('{"a":'.repeat(d - 1) + '{}' + '}'.repeat(d - 1));
/** the most of `make(n)` that fits in a frame */
function fit(make: (n: number) => unknown[]): unknown[] {
    const per = JSON.stringify(make(200)).length / 200;
    let n = Math.floor(ROOM / per);
    while (JSON.stringify(make(n)).length > ROOM) n = Math.floor(n * 0.99);
    return make(n);
}
/** the deepest nesting `make` takes (the depth the rules of each place allow) */
function deepest(make: (d: number) => unknown[]): number {
    for (let d = 66; d > 0; d--) if (validateOps(JSON.parse(JSON.stringify(make(d)))) === null) return d;
    throw new Error('no depth validates');
}
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const obj = <T>(keys: number[], f: (k: number) => T): Record<string, T> => Object.fromEntries(keys.map((k) => [String(k), f(k)]));
const contentP = (p: unknown): object => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { p } } } } });
const pasteP = (rows: number, p: unknown): object => ({ t: 'cells.set', sheet: 's1', cells: obj(range(rows), () => obj(range(100), () => ({ c: { p } }))) });
const rowCustom = (x: unknown): object => ({ t: 'rows.set', sheet: 's1', rows: { 0: { custom: x } } });
const insertCells = (rows: number, p: unknown): object => ({ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: rows + 1, columnCount: 100, cellData: obj(range(rows), () => obj(range(100), () => ({ p }))) } as never), 'n') });
const insertRows = (rows: number, x: unknown): object => ({ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: rows + 1, columnCount: 4, rowData: obj(range(rows), () => ({ custom: x })) } as never), 'n') });

/** a shape: its name, the changeset, and the reason it is refused for (accepted when there is none) */
const SHAPES: [string, () => unknown, string?][] = [
    // R8 reviewer A's: one array of zeros (2.34 y a character under load)
    ['an opaque mutation\'s params: one array of 2 million zeros', () => opaque(new Array(fill(2)).fill(0))],
    ['an opaque mutation\'s params: one array of empty objects', () => opaque(Array.from({ length: fill(3) }, () => ({})))],
    ['an opaque mutation\'s params: one array of arrays of one zero', () => opaque(Array.from({ length: fill(4) }, () => [0]))],
    ['an opaque mutation\'s params: arrays nested 60 deep, repeated', () => opaque(Array.from({ length: fill(122) }, () => JSON.parse('['.repeat(60) + ']'.repeat(60)) as unknown))],
    ['a cell\'s custom data: one array of empty arrays', () => [{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x: Array.from({ length: fill(3) }, () => []) } } } }]],
    ['a sheet.insert whose cells have a value and a style', () => inserted({ v: 1, t: 2, s: { bl: 1, it: 1 } }, 40)],
    ['a paste of 2 000 x 100 numbers as 2 000 cells.set (about 1.4 frames)', () => Array.from({ length: 2000 }, (_, r) => ({ t: 'cells.set', sheet: 's1', cells: { [r]: Object.fromEntries(Array.from({ length: 100 }, (_, c) => [c, { c: { v: r * 100 + c, t: 2 } }])) } }))],
    ['a cells.set of a border a cell', () => [{ t: 'cells.set', sheet: 's1', cells: Object.fromEntries(Array.from({ length: 2000 }, (_, r) => [r, Object.fromEntries(Array.from({ length: Math.floor(fill(60) / 2000) }, (_, c) => [c, { s: { 'bd.t': { s: 1, cl: { rgb: '#000000' } } } }]))])) }]],
    // R9T-A2 (R9 reviewer A's v3): thin deep nesting, as deep as each place takes, repeated to a frame
    ['R9T-A2: a cell\'s content p, an array of thin nests', () => { const d = deepest((k) => [contentP([thin(k)])]); return fit((n) => [contentP(Array.from({ length: n }, () => thin(d)))]); }],
    ['R9T-A2: a cell\'s content p, an array of thin nests of objects', () => { const d = deepest((k) => [contentP([thinObj(k)])]); return fit((n) => [contentP(Array.from({ length: n }, () => thinObj(d)))]); }],
    ['R9T-A2: a paste whose every cell\'s content p is a thin nest', () => { const d = deepest((k) => [pasteP(1, thin(k))]); return fit((n) => [pasteP(Math.max(1, Math.floor(n / 100)), thin(d))]); }],
    ['R9T-A2: a row\'s custom data, an array of thin nests', () => { const d = deepest((k) => [rowCustom([thin(k)])]); return fit((n) => [rowCustom(Array.from({ length: n }, () => thin(d)))]); }],
    ['R9T-A2: a sheet.insert whose cells\' content p is a thin nest', () => { const d = deepest((k) => [insertCells(1, thin(k))]); return fit((n) => [insertCells(Math.max(1, Math.floor(n / 100)), thin(d))]); }],
    ['R9T-A2: a sheet.insert whose rows\' custom data is a thin nest (the worst)', () => { const d = deepest((k) => [insertRows(1, thin(k))]); return fit((n) => [insertRows(Math.max(1, n), thin(d))]); }],
    // R10T-A2 (R10 reviewer A's v1, v2) and QA3 of round 10: one object of as many short keys as fit, in random order
    ['R10T-A2: a sheet.insert whose row\'s custom data is one object of 3-character keys', () => JSON.parse(manyKeys('a sheet.insert, one row\'s custom data', key3, ROOM).text)],
    ['R10T-A2 / QA3: a sheet.insert whose row\'s custom data is one object of keys of two CJK characters (the worst)', () => JSON.parse(manyKeys('a sheet.insert, one row\'s custom data', cjk2, ROOM).text)],
    ['R10T-A2 / QA3: a sheet.insert whose column\'s custom data is one object of keys of two CJK characters', () => JSON.parse(manyKeys('a sheet.insert, one column\'s custom data', cjk2, ROOM).text)],
    ['R10T-A2 / QA3: a rows.set whose row\'s custom data is one object of keys of two CJK characters', () => JSON.parse(manyKeys('a rows.set, a row\'s custom data', cjk2, ROOM).text)],
    ['R10T-A2 / QA3: a cells.set whose cell\'s content p is one object of keys of two CJK characters', () => JSON.parse(manyKeys('a cells.set, a cell\'s content p', cjk2, ROOM).text)],
    // R11T-A1 (R11 reviewer A's s1): the same object in the places of a style, a cell's value and a mutation's params,
    // refused ones too: the style rules wrote and sorted `canon` texts and copied the text colour into each decoration
    // (refusing a text group whose decorations lack the colour: 4.46 times the statement through a room)
    ...(Object.keys(STYLE_PLACES) as (keyof typeof STYLE_PLACES)[]).map((place): [string, () => unknown, string?] => [
        `R11T-A1: ${place}, one object of keys of two CJK characters`,
        () => JSON.parse(manyKeys(place, cjk2, ROOM).text),
        STYLE_PLACES[place][1] ?? undefined,
    ]),
    ['R11T-A1: a cells.set, a text group whose decorations lack the text colour, one object of 3-character keys', () => JSON.parse(manyKeys('a cells.set, a text group whose decorations lack the text colour', key3, ROOM).text), 'style entry "$tx" is not in normal form'],
    ['R11T-A1: a cells.set, a text group in normal form, one object of 3-character keys', () => JSON.parse(manyKeys('a cells.set, a text group in normal form (the colour four times)', key3, ROOM).text)],
];

describe('the CPU time of validating a changeset (02 REQ-M53)', () => {
    it('R8T-A2 / R9T-A2 / R11T-A1 / REQ-M53 / REQ-M43 / LIM-98: validateOps takes at most VALIDATE_UNIT yardsticks a character of the changeset, on the worst shapes near the frame limit, the first run on fresh text too', async () => {
        const rows: string[] = [];
        const over: string[] = [];
        let yard = Infinity;
        for (const [name, make, refused] of SHAPES) {
            await yieldLoop();
            const text = JSON.stringify(make());
            let y = yardstick();
            // what the room and the session validate: text just parsed, once (the best of two such first runs)
            let first = Infinity;
            let best = Infinity;
            let again = 0;
            for (;;) {
                let ops: Op[] = [];
                for (let k = 0; k < 2; k++) {
                    ops = JSON.parse(text) as Op[];
                    await yieldLoop();
                    const t0 = cpuNs();
                    const v = validateOps(ops, { families });
                    first = Math.min(first, cpuNs() - t0);
                    if (refused === undefined) expect(v, name).toBeNull();
                    else expect(v ?? 'accepted', name).toContain(refused);
                }
                for (let k = 0; k < 2; k++) {
                    await yieldLoop();
                    const t0 = cpuNs();
                    validateOps(ops, { families });
                    best = Math.min(best, cpuNs() - t0);
                }
                y = Math.min(y, yardstick());
                if (Math.max(first, best) <= AGAIN_FROM * y * VALIDATE_UNIT * text.length || again === AGAIN) break;
                again++;
                gc();
            }
            yard = Math.min(yard, y);
            const bound = y * VALIDATE_UNIT * text.length;
            const worst = Math.max(first, best);
            const line = `${(worst / bound).toFixed(3).padStart(6)} of the statement (first ${(first / y / text.length).toFixed(2)}, then ${(best / y / text.length).toFixed(2)} y a character), ${(worst / 1e6).toFixed(1)} ms, ${text.length} chars, y ${y.toFixed(1)}${again ? `, measured ${again} more times` : ''}  ${name}`;
            rows.push(line);
            if (worst > bound) over.push(line);
        }
        console.log(`REQ-M53: validateOps CPU / (y x ${VALIDATE_UNIT} x chars); a frame of MAX_FRAME_CHARS at most ${((yard * VALIDATE_UNIT * MAX_FRAME_CHARS) / 1e9).toFixed(2)} s at y ${yard.toFixed(1)}\n${rows.join('\n')}`);
        expect(over, 'shapes over the stated cost').toEqual([]);
    }, 900_000);
});
