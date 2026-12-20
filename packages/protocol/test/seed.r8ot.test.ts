/**
 * R8T-A4 (05 REQ-P45, REQ-P47; 02 REQ-M50; the OT review's round 8): `seedIndexKeysOnce` draws a salt of 30 bits, from
 * `crypto` and, failing that, from `Math.random`. A salt of 8 bits (reviewer A's mutant MA6) leaves 255 salts, which
 * anyone can try in turn; the project's tests only looked at the salt not being 0.
 *
 * The salt is per process; each test sets it back to 0 first (`seedIndexKeys(0)`), and puts the globals back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { seedIndexKeysOnce } from '../src/index';

/** the salts of `n` processes, each seeding once */
function draws(n: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
        seedIndexKeys(0);
        expect(seedIndexKeysOnce()).toBe(true);
        out.push(indexKeySalt());
    }
    return out;
}

function expect30Bits(salts: number[]): void {
    for (const s of salts) {
        expect(Number.isInteger(s) && s > 0 && s < 2 ** 30, String(s)).toBe(true);
    }
    // 256 draws of 30 bits: a repeat has a chance of about 3e-5, a maximum below 2^29 one of 2^-256
    expect(new Set(salts).size).toBeGreaterThanOrEqual(250);
    expect(Math.max(...salts)).toBeGreaterThanOrEqual(2 ** 29);
}

describe('R8T-A4 / REQ-P45: the salt has 30 bits', () => {
    beforeEach(() => seedIndexKeys(0));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        seedIndexKeys(0);
    });

    it('R8T-A4 / REQ-P45: drawn from crypto, 256 salts are spread over 30 bits; a draw of all ones keeps 30 of them', () => {
        expect30Bits(draws(256));
        vi.stubGlobal('crypto', {
            getRandomValues(a: Uint32Array) {
                a.fill(0xffffffff);
                return a;
            },
        });
        expect(draws(1)).toEqual([0x3fffffff]);
    });

    it('R8T-A4 / REQ-P45 / REQ-P47: drawn from Math.random when there is no crypto, the same', () => {
        vi.stubGlobal('crypto', undefined);
        expect30Bits(draws(256));
        vi.spyOn(Math, 'random').mockReturnValue((2 ** 32 - 1) / 2 ** 32);
        expect(draws(1)).toEqual([0x3fffffff]);
    });
});
