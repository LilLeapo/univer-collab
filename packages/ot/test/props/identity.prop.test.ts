/**
 * Families "state-fingerprint" and "key-encoding" (1 fixed bug each), under their common invariant: the state that
 * identifies a document (the model and its fingerprint chains, 02 §4.10, REQ-M8) depends only on what was applied,
 * never on the path, and its keys name exactly what they encode.
 *
 * - Path independence: two concurrent sequences, rich in structure and plugin operations on the same sheet,
 *   transformed and applied in both orders give the same state, chains included (03 T-0, 08 INV-2, REQ-M8).
 * - Key encoding: a chain key names its family and sheet without confusion whatever characters the sheet id holds
 *   (the separators `@`, `*`, `!` too): the sheet read back from a key is the sheet it was made for, distinct scopes
 *   give distinct keys, and removing a sheet removes exactly its chains (02 §4.10, INV-M6, REQ-M17).
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, Op } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { checkInvariants } from '../../../testkit/src/check';
import { genBook, genSeq, type GenOptions } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { newSheetRaw } from '../../../testkit/src/props/shapes';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { applied, applyOp, bookToJson, canon, chainKeyExclusive, chainKeyOpaque, digestBook, isSheetId, sheetOfChainKey, transformSeq } from '../../src/index';

const SEED = propsSeed(20261219);

const STRUCTURE_AND_PLUGINS: GenOptions = {
    weights: {
        'cells.set': 4, 'rows.set': 1, 'cols.set': 1, 'merges.add': 2, 'merges.remove': 1, 'rows.insert': 6, 'cols.insert': 6, 'rows.remove': 6, 'cols.remove': 6,
        'rows.move': 0, 'cols.move': 0, 'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, opaque: 4, exclusive: 3,
    },
};

describe(`identity: the state does not depend on the path (seed ${SEED})`, () => {
    it('T-0 / INV-2 / REQ-M8: concurrent sequences of structure, plugin and content operations, applied in both orders, give the same state and the same fingerprint chains', () => {
        let compared = 0;
        check(
            SEED,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const S = genBook(rng);
                const opts = chance(rng, 2, 3) ? STRUCTURE_AND_PLUGINS : {};
                const A = genSeq(rng, S, rng.int(1, 4), opts);
                const B = genSeq(rng, S, rng.int(1, 4), opts);
                if (A.length === 0 || B.length === 0) return;
                const r = transformSeq(A, B);
                if (r.conflict) return;
                compared++;
                const viaA = applied(S, [...A, ...r.B1]);
                const viaB = applied(S, [...B, ...r.A1]);
                const ja = canon(bookToJson(viaA));
                const jb = canon(bookToJson(viaB));
                holds(ja === jb && digestBook(viaA) === digestBook(viaB), 'T-0 / INV-2 / REQ-M8', () => `the two orders differ${canon(bookToJson(viaA).opaque) !== canon(bookToJson(viaB).opaque) ? ' in the chains' : ''}: ${show(bookToJson(viaA).opaque)} against ${show(bookToJson(viaB).opaque)}; A=${show(A, 1200)} B=${show(B, 1200)}`);
            })
        );
        holds(compared > 300, 'generator', () => `only ${compared} pairs converged`);
    });
});

/** A sheet id of the characters that separate chain keys and a few others; 1 to 6 characters, a valid id. */
function trickyId(rng: Rng): string {
    for (;;) {
        let s = '';
        for (let n = rng.int(1, 6); n > 0; n--) s += pick(rng, ['a', 'b', '@', '*', '!', '|', '1', '.', ' ', 'é']);
        if (isSheetId(s)) return s;
    }
}

describe(`identity: chain keys name what they encode (seed ${SEED})`, () => {
    it('INV-M6 / REQ-M17: the sheet read back from a chain key is the sheet it was made for, whatever its id holds; scopes give distinct keys', () => {
        check(
            SEED + 1,
            3000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const ids = [trickyId(rng), trickyId(rng)];
                const families = ['cf', 'dv'];
                const keys = new Map<string, string>();
                for (const id of ids) {
                    for (const f of families) {
                        const k = chainKeyOpaque(f, id);
                        holds(sheetOfChainKey(k) === id, 'INV-M6', () => `chain key ${show(k)} of family ${f} on sheet ${show(id)} reads back sheet ${show(sheetOfChainKey(k))}`);
                        holds(!keys.has(k) || keys.get(k) === `${f}|${id}`, 'INV-M6', () => `${show(k)} is the key of ${keys.get(k)} and of ${f}|${id}`);
                        keys.set(k, `${f}|${id}`);
                    }
                    const e = chainKeyExclusive(id);
                    holds(sheetOfChainKey(e) === id, 'INV-M6', () => `exclusive chain key ${show(e)} on sheet ${show(id)} reads back sheet ${show(sheetOfChainKey(e))}`);
                }
                for (const f of families) holds(sheetOfChainKey(chainKeyOpaque(f, undefined)) === undefined, 'INV-M6', () => `the workbook chain of ${f} reads back a sheet`);
                holds(sheetOfChainKey(chainKeyExclusive(undefined)) === undefined, 'INV-M6', () => 'the workbook exclusive chain reads back a sheet');
            })
        );
    });

    it('INV-M6 / REQ-M17: on sheets whose ids hold the separators, removing a sheet removes its chains and keeps every other chain', () => {
        check(
            SEED + 2,
            800,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book: Book = genBook(rng);
                const extra = [trickyId(rng), trickyId(rng)].filter((id) => !book.sheets.has(id));
                for (const id of [...new Set(extra)]) applyOp(book, { t: 'sheet.insert', sheet: id, index: book.order.length, raw: newSheetRaw(rng, id, `N${book.order.length}`) });
                for (const id of book.order) {
                    applyOp(book, { t: 'opaque', family: pick(rng, ['cf', 'dv']), sheet: id, muts: [{ id: 'm', params: 1 }] });
                    if (chance(rng, 1, 2)) applyOp(book, { t: 'exclusive', sheet: id, muts: [{ id: 'e', params: 1 }] });
                }
                applyOp(book, { t: 'opaque', family: 'cf', muts: [{ id: 'w', params: 1 }] });
                const before = [...book.opaque.keys()];
                const victim = pick(rng, book.order);
                const op: Op = { t: 'sheet.remove', sheet: victim, index: book.order.indexOf(victim) };
                const after = applied(book, [op]);
                const mine = (k: string): boolean => k === chainKeyExclusive(victim) || ['cf', 'dv'].some((f) => k === chainKeyOpaque(f, victim));
                for (const k of before) {
                    holds(after.opaque.has(k) === !mine(k), 'INV-M6 / REQ-M17', () => `removing sheet ${show(victim)} ${after.opaque.has(k) ? 'kept' : 'removed'} chain ${show(k)}; chains ${show(before)}`);
                }
                const inv = checkInvariants(after);
                holds(inv === null || inv === 'no visible sheet', 'INV-M6', () => `after removing ${show(victim)}: ${inv}`);
            })
        );
    });
});
