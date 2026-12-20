/**
 * Shapes for the property tests of the storages (06 §4–§6; `packages/server/test/props/`): document ids, snapshots and
 * entries whose texts have the features the storages' rules turn on (a key that is an index, keys out of order, escapes,
 * a key with a backslash written `\\` or `\`), and texts that are put back by hand in place of a snapshot file or a
 * line of a log (06 REQ-S53, REQ-S64, REQ-S67, REQ-S115). On the test side, not under `packages/testkit/src`: the ids
 * include `'__proto__'`, which the scan of `packages/ot/test/indexed.test.ts` (10 LIM-130) counts in every src.
 */
import type { Entry } from '../../../protocol/src/index';
import type { StoredSnapshot } from '../../../server/src/index';
import fc from 'fast-check';

/** Ids of the grammar of 06 REQ-S24 (`[\w.-]{1,128}`), with the characters its escape turns on (capitals, `_`, `.`). */
export const fileIds: fc.Arbitrary<string> = fc.oneof(
    fc.constantFrom('doc', 'Doc', 'DOC', 'd_c', 'd__c', 'd.c', 'd-c', '.', '..', '_', '__', '_-', 'a_b', 'A_B', '__proto__', 'constructor', 'toString', 'x'.repeat(128), 'X'.repeat(85), '._'.repeat(42)),
    fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/),
);

/** Values that are no document id of the protocol (05 `isId`): every storage refuses them first (06 REQ-S24, R15SB-3). */
export const nonIds: fc.Arbitrary<unknown> = fc.constantFrom<unknown>(0, 1, -1, 1.5, Number.NaN, null, undefined, true, false, '', 'y'.repeat(129), {}, [], ['doc'], { toString: () => 'doc' });

/** Ids of the protocol outside the grammar of REQ-S24: `FileStorage` refuses them, `MemoryStorage` takes them (LIM-100). */
export const protocolOnlyIds: fc.Arbitrary<string> = fc.constantFrom('a/b', 'sp ace', 'é', '\u0001', 'a\\b', 'q?', 'z'.repeat(86).replace(/z/g, 'Z').padEnd(128, 'Z'));

/** A key of an object of a document: names, indexes (which JSON.stringify writes first), escapes. */
const keys = fc.constantFrom('a', 'b', 'zz', 'rev', 'rev2', '0', '1', '10', '007', '4294967295', 'q"t', 'n\nl', 't\tb', 'ü', '☃', '');
const leaf = fc.oneof(fc.integer({ min: -5, max: 5 }), fc.constantFrom('x', 'a"b', 'line\nbreak', 'back\\slash', '\\', 'é', '', 'u '), fc.boolean(), fc.constant(null));

/** A JSON value with object keys from `keys` (no key holds a backslash). */
export const plainValue: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
    v: fc.oneof({ depthSize: 'small', withCrossShrink: true }, leaf, fc.array(tie('v'), { maxLength: 3 }), fc.dictionary(keys, tie('v'), { maxKeys: 3 })),
})).v;

/** Where a key with a backslash goes, if anywhere. */
export type Backslash = 'none' | 'top' | 'nested' | 'in-array';
export const backslashes: fc.Arbitrary<Backslash> = fc.constantFrom<Backslash>('none', 'none', 'none', 'top', 'nested', 'in-array');
const BACKSLASH_KEYS = ['a\\b', '\\', 'x\\"y', '\\u0041'];

/** `value` with a key holding a backslash put at `where` (05 REQ-P29: no document of this version has one). */
export function withBackslashKey(value: Record<string, unknown>, where: Backslash, which = 0): Record<string, unknown> {
    const key = BACKSLASH_KEYS[which % BACKSLASH_KEYS.length]!;
    if (where === 'top') return { ...value, [key]: 1 };
    if (where === 'nested') return { ...value, inner: { [key]: 'v' } };
    if (where === 'in-array') return { ...value, list: [0, { [key]: null }] };
    return value;
}

/** The members of an entry besides `rev`, in a generated order, with extra members (index keys among them). */
export const entryBody: fc.Arbitrary<Record<string, unknown>> = fc
    .record({
        client: fc.constantFrom('c', 'C1', 'k_2'),
        seq: fc.nat(9),
        h: fc.constantFrom('h', 'abc', 'q"x', 'é'),
        ops: fc.array(plainValue, { maxLength: 2 }),
        extra: fc.dictionary(keys, plainValue, { maxKeys: 2 }),
        order: fc.nat(5),
    })
    .map(({ client, seq, h, ops, extra, order }) => {
        const parts: [string, unknown][] = [['client', client], ['seq', seq], ['user', client], ['ops', ops], ['h', h], ...Object.entries(extra).filter(([k]) => k !== 'rev')];
        // a rotation of the members: `rev` is put first by the storage whatever the object's own order (06 REQ-S53)
        const rotated = [...parts.slice(order % parts.length), ...parts.slice(0, order % parts.length)];
        return Object.fromEntries(rotated);
    });

/** An entry of revision `rev`, `rev` placed at `revAt` among the members (the storage writes it first, REQ-S53). */
export function entryOf(rev: number, body: Record<string, unknown>, revAt = 0): Entry {
    const parts = Object.entries(body).filter(([k]) => k !== 'rev');
    parts.splice(Math.min(revAt, parts.length), 0, ['rev', rev]);
    return Object.fromEntries(parts) as unknown as Entry;
}

/** The body of a snapshot besides `rev`: data with generated keys. */
export const snapshotBody: fc.Arbitrary<Omit<StoredSnapshot, 'rev'>> = fc
    .record({ data: fc.dictionary(keys, plainValue, { maxKeys: 3 }), h: fc.constantFrom('h0', 'h"1', 'é'), seqs: fc.constantFrom<Record<string, [number, number, string]>>({}, { c: [1, 1, 'h'] }) })
    .map(({ data, h, seqs }) => ({ h, g: 'g0', data: data as StoredSnapshot['data'], seqs }));

export const snapshotOf = (rev: number, body: Omit<StoredSnapshot, 'rev'>): StoredSnapshot => ({ rev, ...body });

/**
 * The line `FileStorage.append` writes for an entry, without its line break (06 REQ-S53): `{"rev":<rev>` and the rest of
 * `JSON.stringify` after it. Written here from the spec, as the reference for the properties.
 */
export function specLine(entry: Entry): string {
    const { rev, ...rest } = entry as unknown as Record<string, unknown>;
    const more = JSON.stringify(rest);
    return `{"rev":${String(rev)}${more === '{}' ? '}' : `,${more.slice(1)}`}`;
}

/** Revisions that are no whole number from 0 up (06 REQ-S54). */
export const badRevs: fc.Arbitrary<unknown> = fc.constantFrom<unknown>(-1, 0.5, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined, 1e400, -0.0001);

/** Kinds of text put back in place of a snapshot file (06 REQ-S115, REQ-S64, REQ-S67). */
export type SnapText = 'good' | 'not-json' | 'null' | 'array' | 'number' | 'string' | 'no-rev' | 'rev-string' | 'rev-negative' | 'rev-fraction' | 'rev-big' | 'keyed' | 'keyed-u005c' | 'not-back' | 'spaced';
export const snapTexts: fc.Arbitrary<SnapText> = fc.constantFrom<SnapText>('good', 'good', 'good', 'not-json', 'null', 'array', 'number', 'string', 'no-rev', 'rev-string', 'rev-negative', 'rev-fraction', 'rev-big', 'keyed', 'keyed-u005c', 'not-back', 'spaced');

/** The text of kind `kind` for a snapshot at `rev` (`good` is the storage's own: JSON.stringify). */
export function snapText(kind: SnapText, rev: number, body: Omit<StoredSnapshot, 'rev'>): string {
    const good = JSON.stringify({ rev, ...body });
    switch (kind) {
        case 'good': return good;
        case 'not-json': return good.slice(0, -1);
        case 'null': return 'null';
        case 'array': return `[${good}]`;
        case 'number': return String(rev);
        case 'string': return JSON.stringify(good);
        case 'no-rev': return JSON.stringify(body);
        case 'rev-string': return JSON.stringify({ rev: String(rev), ...body });
        case 'rev-negative': return JSON.stringify({ rev: -1 - rev, ...body });
        case 'rev-fraction': return JSON.stringify({ rev: rev + 0.5, ...body });
        case 'rev-big': return good.replace(/^\{"rev":\d+/, '{"rev":1e400');
        // a key with a backslash, as JSON writes it (`\\`), and spelled `\` (REQ-S67)
        case 'keyed': return JSON.stringify({ rev, ...body, 'k\\ey': 1 });
        case 'keyed-u005c': return good.replace(/\}$/, ',"k\\u005cey":1}');
        // JSON, a snapshot, with a backslash, that JSON.stringify of what it gives does not write back (REQ-S64)
        case 'not-back': return good.replace(/\}$/, ',"esc":"\\u0041\\\\"}');
        // other white space: without a backslash nothing is compared (REQ-S64), so it is read
        case 'spaced': return good.replace(/^\{/, '{ ');
    }
}

/** Kinds of text put back in place of a line of a log (06 REQ-S53, REQ-S115, REQ-S64, REQ-S67). */
export type LineText = 'good' | 'rev-not-first' | 'second-rev' | 'not-json' | 'rev-twice' | 'keyed' | 'keyed-u005c' | 'not-back' | 'array' | 'index-key' | 'rev-string' | 'spaced';
export const lineTexts: fc.Arbitrary<LineText> = fc.constantFrom<LineText>('good', 'good', 'good', 'good', 'rev-not-first', 'second-rev', 'not-json', 'rev-twice', 'keyed', 'keyed-u005c', 'not-back', 'array', 'index-key', 'rev-string', 'spaced');

/** The text (no line break) of kind `kind` for an entry at `rev`. `good` and `index-key` are lines the storage writes. */
export function lineText(kind: LineText, rev: number, body: Record<string, unknown>): string {
    const good = specLine(entryOf(rev, body));
    switch (kind) {
        case 'good': return good;
        case 'rev-not-first': return JSON.stringify({ client: 'c', ...body, rev });
        case 'second-rev': return good.replace(/\}$/, `,"rev":${rev + 1}}`);
        case 'not-json': return good.slice(0, -1);
        // the revision written twice, the same both times: JSON gives the one at the start, so it is an entry (REQ-S53)
        case 'rev-twice': return good.replace(/\}$/, `,"rev":${rev}}`);
        case 'keyed': return specLine(entryOf(rev, { ...body, 'k\\ey': 1 }));
        case 'keyed-u005c': return good.replace(/\}$/, ',"k\\u005cey":1}');
        case 'not-back': return good.replace(/\}$/, ',"esc":"\\u0041\\\\"}');
        case 'array': return `{"rev":${rev}]`;
        case 'index-key': return specLine(entryOf(rev, { ...body, 0: 'zero', 12: 'twelve' }));
        case 'rev-string': return `{"rev":"${rev}"}`;
        // white space after the revision: JSON, but it does not begin as the storage writes a line (REQ-S53)
        case 'spaced': return good.replace(/^\{"rev":(\d+)/, '{"rev":$1 ');
    }
}
