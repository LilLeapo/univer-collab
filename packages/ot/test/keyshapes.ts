/**
 * Objects of many short keys near a frame (R10T-A2, R10T-A3; reviewer A's v1, v2, a2, and QA3 of round 10): the shapes
 * whose validation and apply walked, sorted and copied every key several times. Each is the JSON text of a changeset
 * of one operation that holds one object of as many keys as fit in `room` characters, every value 0, the keys in a
 * fixed pseudo-random order. No key holds a quote or a backslash (R4T-F2).
 *
 * Measured (2026-12-11, `.review-scratch/r10-ot-fix/qa3-keys.test.ts`): keys of two CJK characters (two-byte strings in
 * V8) are the worst of the shapes tried, then 3-character ASCII keys; keys with a long common prefix cost far less a
 * character (fewer of them fit).
 *
 * R11T-A1, R11T-A2 (round 11 reviewer A's s1): the same object in the places of a style (the `rgb` of a colour, which
 * the style rules read within STYLE_FIELD_ROOM), in a cell's value, and in an opaque mutation's params. A place may hold
 * the object several times (a text group in normal form holds its colour four times: in `cl` and in each decoration);
 * every copy is the same text. Some of these changesets are refused (`STYLE_PLACES`): what refusing them costs is
 * bounded too (REQ-M53).
 */
import { extractSheet, sheetToRaw } from '../src/index';

/** 82 printable ASCII characters: no quote, no backslash, no digit (a key of digits only is an index) */
const A82 = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).filter((c) => c !== '"' && c !== '\\' && !(c >= '0' && c <= '9')).join('');
/** the k-th key of 3 such characters (551 368 of them) */
export const key3 = (k: number): string => A82[k % 82]! + A82[Math.floor(k / 82) % 82]! + A82[Math.floor(k / 6724) % 82]!;
/** the k-th key of two CJK characters (400 000 000 of them) */
export const cjk2 = (k: number): string => String.fromCharCode(0x4e00 + (k % 20000), 0x4e00 + Math.floor(k / 20000));

/** a fixed pseudo-random permutation of 0..n-1 (mulberry32, seed 99) */
function perm(n: number): Int32Array {
    let a = 99 >>> 0;
    const rnd = (): number => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const p = new Int32Array(n);
    for (let i = 0; i < n; i++) p[i] = i;
    for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        const t = p[i]!;
        p[i] = p[j]!;
        p[j] = t;
    }
    return p;
}

const PLACEHOLDER = '{"zz":0}';
/** where the object goes: the changeset's text with the object written as {"zz":0} */
export const PLACES = {
    'a sheet.insert, one row\'s custom data': JSON.stringify([{ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: 2, columnCount: 4, rowData: { 0: { custom: { zz: 0 } } } } as never), 'n') }]),
    'a sheet.insert, one column\'s custom data': JSON.stringify([{ t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: 2, columnCount: 4, columnData: { 0: { custom: { zz: 0 } } } } as never), 'n') }]),
    'a rows.set, a row\'s custom data': JSON.stringify([{ t: 'rows.set', sheet: 's1', rows: { 0: { custom: { zz: 0 } } } }]),
    'a cells.set, a cell\'s content p': JSON.stringify([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { p: { zz: 0 } } } } } }]),
} as const;

const COLOUR = `{"rgb":${PLACEHOLDER}}`;
const cellsSet = (cell: string): string => `[{"t":"cells.set","sheet":"s1","cells":{"0":{"0":${cell}}}}]`;
const rowsSet = (props: string): string => `[{"t":"rows.set","sheet":"s1","rows":{"0":${props}}}]`;
/** a sheet.insert of sheet n whose cell (0, 0) is the text `cell`, as the operation carries it (not extracted) */
function insertWithCell(cell: string): string {
    const raw = sheetToRaw(extractSheet({ name: 'N', rowCount: 2, columnCount: 4 } as never), 'n');
    raw.cellData = { 0: { 0: '@@C@@' } };
    return JSON.stringify([{ t: 'sheet.insert', sheet: 'n', index: 0, raw }]).replace('"@@C@@"', () => cell);
}
/** the three decorations without a colour, and each with the text colour */
const BARE3 = '"ul":{"s":1},"ol":{"s":1},"st":{"s":1}';
const FULL3 = `"ul":{"s":1,"cl":${COLOUR}},"ol":{"s":1,"cl":${COLOUR}},"st":{"s":1,"cl":${COLOUR}}`;

/** what validating the changeset gives: accepted, or refused with this reason */
export type Verdict = null | string;
/**
 * R11T-A1, R11T-A2: the places of a style, a cell's value and an opaque mutation's params, with the verdict each
 * changeset gets. The text group "without the colour in its decorations" is what a client that does not normalise
 * sends: `mergeStyle` would put the colour in each decoration, so it is not in normal form.
 */
export const STYLE_PLACES = {
    'a cells.set, a cell style\'s background colour': [cellsSet(`{"s":{"bg":${COLOUR}}}`), null],
    'a cells.set, a cell style\'s border side colour': [cellsSet(`{"s":{"bd.t":{"s":1,"cl":${COLOUR}}}}`), null],
    'a cells.set, a text group of one decoration with a colour of its own': [cellsSet(`{"s":{"$tx":{"ul":{"s":1,"cl":${COLOUR}}}}}`), null],
    'a cells.set, a text group whose decorations lack the text colour': [cellsSet(`{"s":{"$tx":{"cl":${COLOUR},${BARE3}}}}`), 'style entry "$tx" is not in normal form'],
    'a cells.set, a text group in normal form (the colour four times)': [cellsSet(`{"s":{"$tx":{"cl":${COLOUR},${FULL3}}}}`), null],
    'a sheet.insert, a cell style whose decorations lack the text colour': [insertWithCell(`{"s":{"cl":${COLOUR},${BARE3}}}`), 'raw is not in normal form'],
    'a sheet.insert, a cell style in normal form (the colour four times)': [insertWithCell(`{"s":{${FULL3},"cl":${COLOUR}}}`), null],
    'a rows.set, a row style whose decorations lack the text colour': [rowsSet(`{"s":{"cl":${COLOUR},${BARE3}}}`), 'property "s" has an invalid value'],
    'a rows.set, a row style in normal form (the colour four times)': [rowsSet(`{"s":{${FULL3},"cl":${COLOUR}}}`), null],
    'a cells.set, a cell\'s value that is an object': [cellsSet(`{"c":{"v":${PLACEHOLDER},"t":1}}`), 'cell content is not in normal form (typed value, no nulls, no formula result)'],
    'a sheet.insert, a cell\'s value that is an object': [insertWithCell(`{"v":${PLACEHOLDER},"t":1}`), 'raw is not in normal form'],
    'an opaque mutation\'s params': [`[{"t":"opaque","family":"cf","muts":[{"id":"m","params":${PLACEHOLDER}}]}]`, null],
    'an exclusive mutation\'s params': [`[{"t":"exclusive","muts":[{"id":"m","params":${PLACEHOLDER}}]}]`, null],
} as const satisfies Record<string, readonly [string, Verdict]>;

/**
 * The changeset of `place` with one object of as many keys `key` as fit in `room` characters, in random order; the same
 * object (the same text) in each of the place's copies.
 */
export function manyKeys(place: keyof typeof PLACES | keyof typeof STYLE_PLACES, key: (k: number) => string, room: number): { text: string; keys: number } {
    const shell: string = place in PLACES ? PLACES[place as keyof typeof PLACES] : STYLE_PLACES[place as keyof typeof STYLE_PLACES][0];
    const copies = shell.split(PLACEHOLDER).length - 1;
    const per = (JSON.stringify(key(12_345)).length + 3) * copies;
    let n = Math.floor((room - shell.length) / per);
    const p = perm(n);
    const parts: string[] = new Array(n);
    for (let k = 0; k < n; k++) parts[k] = `${JSON.stringify(key(p[k]!))}:0`;
    let obj = `{${parts.join(',')}}`;
    while ((obj.length - PLACEHOLDER.length) * copies + shell.length > room) {
        n = Math.floor(n * 0.995);
        obj = `{${parts.slice(0, n).join(',')}}`;
    }
    return { text: shell.split(PLACEHOLDER).join(obj), keys: n };
}
