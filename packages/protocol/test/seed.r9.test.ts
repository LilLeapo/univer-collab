/**
 * Round 9 of the protocol review, the protocol package (record docs/reviews/2026-12-09-r9-triage-protocol.md):
 *
 * - R9P-B7 (05 REQ-P47, 10 LIM-96): `seedIndexKeysOnce()` ends after a bounded number of draws, whatever the random
 *   sources give: a `crypto.getRandomValues` that fills nothing, returns `undefined`, throws or is missing, and a
 *   `Math.random` that answers 0. It looped for ever on a source that gave 0 (every Room and Session constructor with it),
 *   and threw a TypeError on one that returned `undefined`. Without a usable draw the salt is a fixed one and the call
 *   says so (false).
 * - R9P-B5, R9P-B6 (05 REQ-P46): `reasonOf` describes any caught value and never throws.
 * - R9P-B9 (reviewer B's P19): `chainHash` is the string 05 specifies, by known answers.
 *
 * The salt is per process; each test sets it back to 0 first (`seedIndexKeys(0)`), and puts the globals back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canon, emptyBook, hashStr, indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { chainHash, reasonOf, seedIndexKeysOnce } from '../src/index';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';

describe('R9P-B7 / REQ-P47: the seeding of the salt ends', () => {
    beforeEach(() => seedIndexKeys(0));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        seedIndexKeys(0);
    });
    const counting = (fill: (a: Uint32Array) => unknown) => {
        const calls = { n: 0 };
        vi.stubGlobal('crypto', {
            getRandomValues(a: Uint32Array) {
                if (++calls.n > 1000) throw new Error('the loop did not end');
                return fill(a);
            },
        });
        return calls;
    };

    it('REQ-P47: a crypto source that fills zeros is drawn at most 8 times, then Math.random gives the salt (it was: a loop for ever)', () => {
        const calls = counting((a) => { a.fill(0); return a; });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(calls.n).toBe(8);
        expect(indexKeySalt()).not.toBe(0);
    });
    it('REQ-P47: getRandomValues that returns undefined (and fills nothing, as a vi.fn() does) is no TypeError: the array it was given is read', () => {
        const calls = counting(() => undefined);
        expect(seedIndexKeysOnce()).toBe(true);
        expect(calls.n).toBe(8);
        expect(indexKeySalt()).not.toBe(0);
    });
    it('REQ-P47: getRandomValues that fills the array and returns undefined gives its salt at once', () => {
        const calls = counting((a) => { a[0] = 0x12345678; });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(calls.n).toBe(1);
        expect(indexKeySalt()).toBe(0x12345678 & 0x3fffffff);
    });
    it('REQ-P47: a getRandomValues that throws, or none at all, or no crypto: Math.random gives the salt', () => {
        counting(() => { throw new Error('no entropy'); });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(indexKeySalt()).not.toBe(0);
        seedIndexKeys(0);
        vi.stubGlobal('crypto', { getRandomValues: 5 });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(indexKeySalt()).not.toBe(0);
        seedIndexKeys(0);
        vi.stubGlobal('crypto', undefined);
        expect(seedIndexKeysOnce()).toBe(true);
        expect(indexKeySalt()).not.toBe(0);
    });
    it('REQ-P47 / LIM-96: when neither source gives anything but 0, the salt is a fixed one that is not 0, after at most 8 draws of each, and the call says so', () => {
        const calls = counting((a) => { a.fill(0); return a; });
        const random = vi.spyOn(Math, 'random').mockReturnValue(0);
        expect(seedIndexKeysOnce()).toBe(false);
        expect(calls.n).toBe(8);
        expect(random.mock.calls.length).toBe(8);
        const fixed = indexKeySalt();
        expect(fixed).not.toBe(0);
        expect(fixed).toBe(fixed & 0x3fffffff);
        // a salt set before is kept, and counts as random
        expect(seedIndexKeysOnce()).toBe(true);
        expect(indexKeySalt()).toBe(fixed);
    });
    it('REQ-P47 (reviewer B\'s p1, p1b): a Session is constructed with sources that answer 0 or nothing (it was: the constructor never returned, or threw a TypeError)', () => {
        counting(() => undefined);
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const s = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), newKey: () => 'k', firstSeq: () => 0 });
        expect(indexKeySalt()).not.toBe(0);
        s.close();
    });
});

describe('R9P-B5 / R9P-B6 / REQ-P46: reasonOf describes any caught value', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const cases: [string, () => unknown, string][] = [
        ['an Error', () => new Error('disk full'), 'disk full'],
        ['undefined', () => undefined, 'undefined'],
        ['null', () => null, 'null'],
        ['a string', () => 'disk full', 'disk full'],
        ['a number', () => 7, '7'],
        ['a symbol', () => Symbol('s'), 'Symbol(s)'],
        ['an object without a prototype', () => Object.create(null), '[object Object]'],
        ['an object whose toString throws', () => ({ toString() { throw new Error('no'); } }), '[object Object]'],
        ['an object whose toString returns an object', () => ({ toString: () => ({}) }), '[object Object]'],
        ['an Error whose message is a getter that throws', () => Object.defineProperty(new Error('x'), 'message', { get() { throw new Error('no'); } }), '[object Error]'],
        ['an Error whose message is no string', () => Object.assign(new Error('x'), { message: 42 }), '42'],
        ['a revoked proxy', () => revoked.proxy, 'an unreadable value'],
    ];
    for (const [name, make, want] of cases) {
        it(`REQ-P46: ${name} reads as ${JSON.stringify(want)}, and nothing is thrown`, () => {
            expect(reasonOf(make())).toBe(want);
        });
    }
});

describe('R9P-B9 (reviewer B\'s P19): chainHash is the string 05 gives', () => {
    it('REQ-P6 [hash chain]: hashStr(prev + "\\n" + client + "\\n" + decimal(seq) + "\\n" + canon(ops)), by known answers', () => {
        const ops = [{ t: 'cells.set', sheet: 's1', cells: { 1: { 2: { c: { v: 'x', t: 1 } } } } }] as never;
        expect(chainHash('0123456789abcdef', 'cli-1', 12, ops)).toBe(hashStr(`0123456789abcdef\ncli-1\n12\n${canon(ops)}`));
        expect(chainHash('', 'c', 1, [])).toBe(hashStr('\nc\n1\n[]'));
        expect(chainHash('0123456789abcdef', 'cli-1', 12, ops)).toBe('d395e90237e306ee');
        expect(chainHash('', 'c', 1, [])).toBe('9bf5f7e7f996c066');
        // without the separators "cli-1" + "12" and "cli-11" + "2" would be one string
        expect(chainHash('0123456789abcdef', 'cli-11', 2, ops)).toBe('72556e8ccb7713db');
        expect(chainHash('0123456789abcdef', 'cli-1', 12, [] as never)).toBe('b410ca367e4ee985');
    });
});
