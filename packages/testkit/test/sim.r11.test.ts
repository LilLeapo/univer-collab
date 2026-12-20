/**
 * Round 11 of the protocol review, the simulation's own checks (record docs/reviews/2026-12-09-r11-triage-protocol.md,
 * R11P-B8):
 *
 * - K33, reviewer B's SB17 (`settled` that ignores the buffer): the simulation now checks at every event a session emits,
 *   and after every step, that a session that says it is settled holds nothing unconfirmed. The commit of a changeset in
 *   flight comes while the buffer may hold the next edits, which a `settled` without its buffer clause calls settled.
 * - K33: random runs where the host's listeners call `pump()` from inside the session's events (`reentry`: 07 REQ-C68,
 *   R11P-B1 was a `pump()` from a `presence` listener while a `welcome` was handled) and the editors fail now and then as
 *   04 REQ-AD59 has it (`fragile`), with the accounting of INV-10 on (07 REQ-C69).
 */
import { describe, expect, it } from 'vitest';
import { Session } from '../../client/src/index';
import { simulate } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 40);
/** no removals: they take a mark away with what they remove (the accounting's condition) */
const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };

describe('K33 / SB17: the simulation sees a session that calls itself settled while it holds edits', () => {
    it('with `settled` made to ignore the buffer, a run fails, saying so', async () => {
        const real = Object.getOwnPropertyDescriptor(Session.prototype, 'settled')!;
        Object.defineProperty(Session.prototype, 'settled', {
            configurable: true,
            get(this: { phase: string; inflight: unknown; catchup: unknown; held: unknown[] }) {
                return this.phase === 'live' && this.inflight === null && this.catchup === null && this.held.length === 0;
            },
        });
        const failures: string[] = [];
        try {
            for (let seed = 1; seed <= 10 && failures.length === 0; seed++) {
                try {
                    await simulate({ seed: 20_000 + seed, steps: 300, clients: 3, accounting: true, gen });
                } catch (e) {
                    failures.push((e as Error).message);
                }
            }
        } finally {
            Object.defineProperty(Session.prototype, 'settled', real);
        }
        expect(failures[0]).toMatch(/says it is settled while it holds \d+ edit\(s\) in its buffer/);
    }, 120_000);
});

describe('K33 / REQ-C68, REQ-C69: random runs with pump() inside the sessions\' events and editors that fail', () => {
    it(`${RUNS} runs: every replica equals the server, every edit in the history or reported once (INV-10)`, async () => {
        let reentries = 0;
        let failures = 0;
        let captureFailed = 0;
        for (let seed = 1; seed <= RUNS; seed++) {
            const r = await simulate({ seed: 30_000 + seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, gen });
            reentries += r.reentries;
            failures += r.failures;
            captureFailed += r.resyncs['capture-failed'] ?? 0;
        }
        expect(reentries, 'pump() called from inside an event').toBeGreaterThan(RUNS * 10);
        expect(failures, 'editors made to fail').toBeGreaterThan(RUNS / 2);
        expect(captureFailed, 'and reloaded for it').toBeGreaterThan(0);
    }, 600_000);
});
