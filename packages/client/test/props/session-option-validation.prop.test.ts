/**
 * Family option-validation (R13P-QB1, R15P-B6, R7P-B7, R8P-B6, R9P-B4): what the host gives `new Session` is checked
 * once, against the ranges the meaning of each option allows, and used as given:
 *
 * - O1, 07 REQ-C52 / REQ-C56 / REQ-C61 / REQ-C82: a limit or a back-off bound is taken exactly when it is a whole number in
 *   its range (or Infinity where the range has no top): MAX_PRESENCE_CHARS 0 to the server's 4 096; MAX_OPS_PER_CHANGESET,
 *   MAX_CHANGESET_CHARS, MAX_CELLS_PER_CHANGESET, MAX_OPS_PER_ENTRY at least 1; MAX_FRAME_CHARS at least 1 025 (the
 *   envelope); MAX_TRANSFORM_WORK, PING_TIMEOUT_MS, ACK_TIMEOUT_MS, CATCHUP_SLICE_WORK, CATCHUP_SLICE_MS at least 0;
 *   PING_INTERVAL_MS 1 000 to 2^31 − 1; PRESENCE_INTERVAL_MS 0 to 2^31 − 1; backoff.minMs 1 to 2^31 − 1, backoff.maxMs
 *   1 000 to 30 000. Anything else is a RangeError from the constructor.
 * - O2, 07 REQ-C27 point 1 (R15P-B6): under any MAX_PRESENCE_CHARS the constructor takes, setPresence(null) is taken
 *   (null is one value, its text no limit applies to).
 * - O3, 07 REQ-C72 (R13P-QB1): `random`, `schedule` and `token` are called with the options object as `this`, as
 *   `connect`, `newKey` and `firstSeq` are.
 *
 * Generator: each option with values at and around its bounds, inside, far outside, fractions, NaN, ±Infinity, numbers
 * as strings, null, 2^53; states of presence under each limit.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { emptyBook } from '@univer-collab/ot';
import { check, holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { FakeClock } from '../../../testkit/src/net';
import { ModelEditor, Session, type SessionOptions, type WireHandlers } from '../../src/index';
import { cellOp, initialBook } from './world';

const SEED = propsSeed(20271207);
const MOST = 2 ** 31 - 1;
/** 07 REQ-C52, REQ-C56, REQ-C61, REQ-C82: name, least, most */
const RANGES: readonly [string, number, number][] = [
    ['MAX_PRESENCE_CHARS', 0, 4096],
    ['MAX_OPS_PER_CHANGESET', 1, Infinity],
    ['MAX_CHANGESET_CHARS', 1, Infinity],
    ['MAX_CELLS_PER_CHANGESET', 1, Infinity],
    ['MAX_FRAME_CHARS', 1025, Infinity],
    ['MAX_OPS_PER_ENTRY', 1, Infinity],
    ['MAX_TRANSFORM_WORK', 0, Infinity],
    ['PING_INTERVAL_MS', 1000, MOST],
    ['PING_TIMEOUT_MS', 0, Infinity],
    ['ACK_TIMEOUT_MS', 0, Infinity],
    ['CATCHUP_SLICE_WORK', 0, Infinity],
    ['CATCHUP_SLICE_MS', 0, Infinity],
    ['PRESENCE_INTERVAL_MS', 0, MOST],
];
const BACKOFF: readonly [string, number, number][] = [['minMs', 1, MOST], ['maxMs', 1000, 30_000]];

const valueArb = (least: number, most: number): fc.Arbitrary<unknown> =>
    fc.oneof(
        fc.constantFrom<unknown>(least, least - 1, least + 1, most, most + 1, 0, -1, 1.5, Number.NaN, Infinity, -Infinity, String(least), null, 2 ** 53, 1000, 999, 4097, MOST, MOST + 1),
        fc.integer({ min: -10, max: 5000 }),
        fc.double({ noNaN: false }),
    );
const takes = (v: unknown, least: number, most: number): boolean => (v === Infinity ? most === Infinity : Number.isSafeInteger(v) && (v as number) >= least && (v as number) <= most);

const base = (): SessionOptions => ({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send: () => {}, close: () => {} }), clock: new FakeClock(), newKey: () => 'k', firstSeq: () => 0 });

function made(o: SessionOptions): unknown {
    try {
        const s = new Session(o);
        s.close();
        return null;
    } catch (e) {
        return e;
    }
}

describe('session option validation', () => {
    it('O1: a limit or a back-off bound is taken exactly when it is a whole number in its range', () => {
        const limitCase = fc.constantFrom(...RANGES).chain(([name, least, most]) => valueArb(least, most).map((v) => ({ kind: 'limits' as const, name, least, most, v })));
        const backoffCase = fc.constantFrom(...BACKOFF).chain(([name, least, most]) => valueArb(least, most).map((v) => ({ kind: 'backoff' as const, name, least, most, v })));
        check(SEED, 3000, fc.property(fc.oneof(limitCase, backoffCase), ({ kind, name, least, most, v }) => {
            const o = base();
            if (kind === 'limits') o.limits = { [name]: v } as SessionOptions['limits'];
            else o.backoff = { minMs: 1000, maxMs: 2000, [name]: v } as SessionOptions['backoff'];
            const err = made(o);
            const want = takes(v, least, most);
            holds(want ? err === null : err instanceof RangeError, 'REQ-C52,REQ-C56,REQ-C61,REQ-C82', () => `${kind}.${name} = ${show(v)}: ${want ? 'refused' : 'taken'} (${String(err)})`);
        }));
    });

    it('O2: setPresence(null) is taken under any MAX_PRESENCE_CHARS the constructor takes', () => {
        check(SEED + 1, 300, fc.property(fc.integer({ min: 0, max: 4096 }), (most) => {
            const s = new Session({ ...base(), limits: { MAX_PRESENCE_CHARS: most } });
            let err: unknown = null;
            try {
                s.setPresence(null);
            } catch (e) {
                err = e;
            }
            s.close();
            holds(err === null, 'REQ-C27', () => `setPresence(null) under MAX_PRESENCE_CHARS ${most} threw ${String(err)}`);
        }));
    });

    it('O3: random, schedule and token are called with the options object as this', () => {
        check(SEED + 2, 200, fc.property(fc.boolean(), fc.integer({ min: 1, max: 3 }), (tokenFn, edits) => {
            const seen: { name: string; self: unknown }[] = [];
            let handlers: WireHandlers | null = null;
            const editor = new ModelEditor(initialBook());
            const o: SessionOptions = {
                unit: 'doc', editor, clock: new FakeClock(),
                connect(h) {
                    handlers = h;
                    return { send: () => {}, close: () => {} };
                },
                random(this: unknown) {
                    seen.push({ name: 'random', self: this });
                    return 0.5;
                },
                schedule(this: unknown, fn: () => void) {
                    seen.push({ name: 'schedule', self: this });
                    void fn;
                },
                newKey: () => 'k',
                ...(tokenFn ? { token(this: unknown) {
                    seen.push({ name: 'token', self: this });
                    return 'tok';
                } } : {}),
            };
            const s = new Session(o);
            s.start();
            (handlers as WireHandlers | null)?.open();
            for (let i = 0; i < edits; i++) editor.local(cellOp(`e${i}`, i, i));
            s.close();
            for (const x of seen) holds(x.self === o, 'REQ-C72', () => `${x.name} was called with ${x.self === s ? 'the session' : show(x.self)} as this`);
            holds(seen.some((x) => x.name === 'random'), 'REQ-C72', () => 'random was never called (the property needs it)');
        }));
    });
});
