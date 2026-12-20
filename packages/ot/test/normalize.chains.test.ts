/**
 * R5T-B3 (round-5 review of the OT core, reviewer B): `normalizeBook` copied every fingerprint chain of the book it
 * normalised, also the chains of the sheets it drops (an id with a backslash, a reserved id). The result broke INV-M6
 * (a chain scoped to a sheet that does not exist) and its JSON form had a key with a backslash (REQ-M41); the
 * coordinator ran it end to end: `Room.create` stored such a document and every `Room.open` refused it (06 REQ-S65).
 * 02 REQ-M25 now keeps exactly the chains INV-M6 and REQ-M41 allow.
 *
 * This file builds sheet ids and chain keys with a backslash. They live in `Map`s; the JSON form is read with
 * `Object.keys` only, and nothing here parses a text holding such a key (R4T-F2): vitest gives every file a worker
 * of its own.
 */
import type { Book } from '../src/index';
import { describe, expect, it } from 'vitest';
import { checkInvariants } from '../../testkit/src/check';
import { genBook } from '../../testkit/src/gen';
import { seeded } from '../../testkit/src/rng';
import { bookToJson, canon, extractSheet, normalizeBook } from '../src/index';
import { forbidden, keysOf } from './helpers';

const BS = String.fromCharCode(92);
/** sheet ids that no operation could name (02 REQ-M39, REQ-M41): normalisation drops their sheets */
const DROPPED_IDS = [`bad${BS}id`, BS, `x${BS}`, 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'y'.repeat(129)];
const FAMILIES = ['cf', 'dv', `a${BS}b`, 'x'];

/** the chains 02 INV-M6 and REQ-M41 allow in `b`, written out here: allowed key, and book-scoped or of a sheet `b` has */
function allowedChains(chains: Map<string, string>, b: Book): string[] {
    return [...chains]
        .filter(([k]) => {
            if (forbidden(k)) return false;
            const at = k.indexOf('@');
            return at < 0 || b.sheets.has(k.slice(at + 1));
        })
        .map(([k, v]) => `${k}=${v}`)
        .sort();
}

describe('normalizeBook keeps the chains of the sheets it keeps (02 REQ-M25, INV-M6, REQ-M41, R5T-B3)', () => {
    it('R5T-B3 / REQ-M25: the reviewer\'s book: the chains of the dropped sheets go, the others stay', () => {
        const b: Book = { props: { name: '' }, order: [], sheets: new Map(), opaque: new Map() };
        for (const id of ['s1', `bad${BS}id`, 'constructor', 'a@b']) {
            b.sheets.set(id, extractSheet({ name: id.slice(0, 3), rowCount: 3, columnCount: 3 }));
            b.order.push(id);
        }
        // a chain key is scoped by its first "@" (02 REQ-M27 note): "cf@a@b" belongs to the sheet "a@b", which stays
        for (const [k, v] of [[`cf@bad${BS}id`, 'h1'], ['cf@constructor', 'h2'], ['cf*', 'h4'], ['!@s1', 'h5'], ['cf@a@b', 'h6'], ['!@b', 'h7']] as const) b.opaque.set(k, v);
        const n = normalizeBook(b);
        expect([...n.sheets.keys()]).toEqual(['s1', 'a@b']);
        expect([...n.opaque].sort()).toEqual([['!@s1', 'h5'], ['cf*', 'h4'], ['cf@a@b', 'h6']]);
        expect(checkInvariants(n)).toBe(null);
        expect(keysOf(bookToJson(n)).filter(forbidden)).toEqual([]);
    });

    it('R5T-B3 / INV-M6 / REQ-M41: for generated books that carry chains of sheets normalisation drops, the result satisfies the invariants of 02 §2.6 and keeps exactly the chains they allow', () => {
        const rng = seeded(20261207 + 53);
        let dropped = 0;
        let kept = 0;
        for (let i = 0; i < 3000; i++) {
            const S = genBook(rng, { wide: rng.int(0, 1) === 1 });
            const b: Book = { ...S, order: [...S.order], sheets: new Map(S.sheets), opaque: new Map(S.opaque) };
            // chains of the sheets that stay, and of the book
            for (const id of S.order) if (rng.int(0, 1)) b.opaque.set(`${FAMILIES[rng.int(0, FAMILIES.length - 1)]}@${id}`, `k${i}`);
            if (rng.int(0, 1)) b.opaque.set('!*', `e${i}`);
            if (rng.int(0, 2) === 0) b.opaque.set(`${FAMILIES[rng.int(0, FAMILIES.length - 1)]}*`, `f${i}`);
            // sheets with ids no operation could name, listed or not, with chains of their own
            for (let j = rng.int(1, 3); j > 0; j--) {
                const id = DROPPED_IDS[rng.int(0, DROPPED_IDS.length - 1)]!;
                if (b.sheets.has(id)) continue;
                b.sheets.set(id, extractSheet({ name: `D${j}`, rowCount: 3, columnCount: 3, hidden: rng.int(0, 1) }));
                if (rng.int(0, 1)) b.order.splice(rng.int(0, b.order.length), 0, id);
                b.opaque.set(rng.int(0, 1) ? `cf@${id}` : `!@${id}`, `d${i}`);
            }
            // a chain of a sheet that is in no map at all
            if (rng.int(0, 3) === 0) b.opaque.set('cf@nowhere', `n${i}`);
            const n = normalizeBook(b);
            const what = `case ${i}: sheets ${JSON.stringify([...b.sheets.keys()])}, chains ${JSON.stringify([...b.opaque.keys()])}`;
            expect([...n.sheets.keys()].sort(), what).toEqual([...S.sheets.keys()].sort());
            expect(checkInvariants(n), what).toBe(null);
            expect(keysOf(bookToJson(n)).filter(forbidden), what).toEqual([]);
            expect(allowedChains(n.opaque, n), what).toEqual(allowedChains(b.opaque, n));
            expect([...n.opaque.keys()].length, what).toBe(allowedChains(b.opaque, n).length);
            // and normalisation is still idempotent
            expect(canon(bookToJson(normalizeBook(n))), what).toBe(canon(bookToJson(n)));
            dropped += b.opaque.size - n.opaque.size;
            kept += n.opaque.size;
        }
        expect(dropped).toBeGreaterThan(3000);
        expect(kept).toBeGreaterThan(3000);
    });
});
