/**
 * Round 19 of the protocol review (docs/reviews/2026-12-13-r19-triage-protocol.md), the room:
 * - R19P-A4, R19P-B7 (L03 = A's N1; 06 REQ-S13, REQ-S43): the leading tail read when a room opens stops where `trimLog`
 *   would drop: a run whose JSON lengths add up to exactly MAX_LOG_CHARS is kept whole (the room drops while
 *   logChars > MAX_LOG_CHARS). `>=` in `leadingUpTo` left the floor one higher, and survived every project test.
 * - R19P-B7 (B04; 06 REQ-S180): `Room.create` calls `storage.create` through `waitFor`, so the ledger knows the room waits
 *   for its storage: a writer registered while the call is in flight does not lose that time (B's `p10-create-busy`).
 */
import type { Entry } from '@univer-collab/protocol';
import type { RoomOptions, Storage } from '../src/index';
import { describe, expect, it } from 'vitest';
import { bookToJson } from '@univer-collab/ot';
import { chainHash, LIMITS } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../src/index';

const S = 1000;
const M = LIMITS.APPEND_RETRY_MAX_MS;
const R = LIMITS.APPEND_RETRY_MS;
const cool = (n: number) => Math.min(M, R * 2 ** (n - 1));

describe('R19P-A4, R19P-B7 (L03) / 06 REQ-S13, REQ-S43: the leading tail at exactly MAX_LOG_CHARS', () => {
    const initial = book(1, 2, 2);
    const sheet = [...initial.order][0]!;
    const data = bookToJson(initial);

    /** a stored snapshot at revision m and the m entries before it as the leading tail, each of the JSON lengths `lens` gives */
    function tailOf(m: number, lens: number[]) {
        const entries: Entry[] = [];
        let h = 'g';
        for (let r = 1; r <= m; r++) {
            const ops = [{ t: 'cells.set', sheet, cells: { 0: { 0: { c: { v: 'x'.repeat(lens[r % lens.length]!), t: 1 } } } } }] as unknown as Entry['ops'];
            const nh = chainHash(h, 'c', r, ops);
            entries.push({ rev: r, client: 'c', seq: r, user: 'u', ops, h: nh });
            h = nh;
        }
        return { entries, snapshot: { rev: m, h, g: 'g', data, seqs: {}, forgot: 0 } };
    }

    it('totals of exactly MAX_LOG_CHARS, one character less and one more: the room keeps what trimLog keeps (the floor and the log)', async () => {
        const bad: string[] = [];
        let worlds = 0;
        for (let m = 1; m <= 12; m++) {
            for (const delta of [-1, 0, 1]) {
                for (const lens of [[7], [1, 40, 3], [60, 1], [200, 200, 200]]) {
                    const { entries, snapshot } = tailOf(m, lens);
                    const sizes = entries.map((e) => JSON.stringify(e).length);
                    const total = sizes.reduce((a, b) => a + b, 0);
                    const MAX_LOG_CHARS = total + delta;
                    // trimLog's rule: the oldest goes while the characters are more than MAX_LOG_CHARS and more than one entry is left
                    let chars = total;
                    let drop = 0;
                    while (drop < m - 1 && chars > MAX_LOG_CHARS) chars -= sizes[drop++]!;
                    const storage: Storage = { load: async () => ({ snapshot, entries: [], tail: entries }), create: async () => {}, append: async () => {}, saveSnapshot: async () => {} } as unknown as Storage;
                    const room = await Room.open('doc', storage, { limits: { MAX_BEHIND: 100, MAX_LOG_CHARS }, now: () => 0 });
                    worlds++;
                    const inside = room as unknown as { log: Entry[]; floor: number };
                    const got = inside.log.map((e) => e.rev).join(',');
                    const want = entries.slice(drop).map((e) => e.rev).join(',');
                    if (got !== want || inside.floor !== drop) bad.push(`m ${m}, total ${delta === 0 ? '=' : delta < 0 ? '- 1' : '+ 1'} (${lens.join('/')}): log ${got}, floor ${inside.floor}; trimLog keeps ${want}, floor ${drop}`);
                }
            }
        }
        expect(worlds).toBe(144);
        expect(bad).toEqual([]);
    });
});

describe('R19P-B7 (B04) / 06 REQ-S180: Room.create waits for the storage through `busy`', () => {
    it('a writer registered while storage.create is in flight: its time stood still for the call (B\'s p10-create-busy)', async () => {
        const clock = { t: 1_000_000 };
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 2, 2), now: () => clock.t, onError: () => {}, anonymousWriters: true, room: { clientId: (k: string) => k } });
        type Guard = NonNullable<RoomOptions['appendGuard']> & { verdict(c: string, s: number, who: string): string; failed(c: string, s: number, r: boolean, who: string): void; away(who: string, stop?: boolean): void };
        const g = (hub as unknown as { roomOptions(u: string): { appendGuard: Guard } }).roomOptions('doc').appendGuard;
        const waiters = () => (hub as unknown as { ledgers: Map<string, { waiters: Map<string, number> }> }).ledgers.get('doc')!.waiters;
        // X failed twice (the stop registers writers)
        g.verdict('X1', 1, 'x');
        g.failed('X1', 1, false, 'x');
        clock.t += cool(1);
        g.verdict('X1', 2, 'x');
        g.failed('X1', 2, false, 'x');
        let settle!: () => void;
        const storage = { load: async () => null, create: () => new Promise<void>((r) => (settle = r)), append: async () => {}, saveSnapshot: async () => {} } as unknown as Storage;
        const t0 = clock.t;
        const made = Room.create('doc', storage, book(1, 2, 2), { appendGuard: g, now: () => clock.t });
        await new Promise((r) => setImmediate(r));
        clock.t += 30 * S;
        g.away('h', true);
        expect(waiters().get('h'), 'registered during the call').toBe(t0 + 30 * S);
        clock.t += 30 * S;
        settle();
        await made;
        expect(waiters().get('h'), 'the call\'s 60 s stood still (moved on by them, at most to now)').toBe(t0 + 60 * S);
    });
});
