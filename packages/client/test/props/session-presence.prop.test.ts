/**
 * Presence, four families (frame-bounds R6P-A5, R8P-B4; parse-poison R9P-B3; presence-state R9P-B2; rate-limit R4Q-3):
 *
 * - PR1, 07 REQ-C27 / REQ-C44, 05 REQ-P30 / REQ-P68: a state setPresence takes is one the server takes: the presence frame
 *   the session sends for it passes the server's parser (`parseClientMessage`), and carries what `JSON.stringify` makes of
 *   the state. States: objects nested 0 to 140 deep (the bound is 125), wide ones, `toJSON`s that give a number, a string, an array, null,
 *   a deeper object, an object holding a `toJSON` that gives a deeper one.
 * - PR2, 07 REQ-C44 / REQ-C27 point 1 (R6P-A5): a state nested deeper than the parser's bound (126 to 5 000 levels, or 10^5
 *   to 2 * 10^5) is refused before anything walks it: an Error, not the stack's RangeError; a plain one for its depth
 *   ("nested too deeply", the first check), not its size.
 * - PR3, 07 REQ-C44 / 05 REQ-P58, 10 LIM-46 (R9P-B3): a state with a key that holds a backslash is refused, and no text of
 *   it is given to the engine's JSON.parse first.
 * - PR4, 07 REQ-C41 / REQ-C59 / REQ-C88 (R9P-B2, R4Q-3): through cuts, PROTOCOL errors, a server restart, refused presence
 *   states and the host setting states from inside the session's calls, the other member ends up seeing the last state
 *   the session took (none after null), and the session never sends two presence frames on one connection less than
 *   PRESENCE_INTERVAL_MS apart.
 * - PR5, 07 REQ-C59 / REQ-C27 point 3 (R9P-B2): states set and cleared (half of the settings null) around editor failures
 *   that resync on the same connection, PROTOCOL errors and cuts that make new ones, frames in any order: the other member ends up seeing the last state the
 *   session took, none after null (a state the server holds from this connection is cleared after the welcome).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { MAX_PRESENCE_DEPTH, parseClientMessage } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { planArb, play, verdict, type Weights } from './drive';
import { type Act, SITES, World } from './world';

const SEED = propsSeed(20271205);
const INTERVAL = 100;

const nest = (depth: number, leaf: unknown): unknown => {
    let x: unknown = leaf;
    for (let i = 0; i < depth; i++) x = { d: x };
    return x;
};
/** a presence state of the generator's: what it is, and what setPresence gets */
const stateArb = fc.oneof(
    fc.integer({ min: 0, max: 140 }).map((d) => ({ name: `nested ${d}`, state: nest(d, 1) })),
    fc.integer({ min: 1, max: 300 }).map((n) => ({ name: `wide ${n}`, state: Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v'.repeat(i % 7)])) })),
    fc.constantFrom<unknown>(5, 'text', [1, 2], null, true).map((v) => ({ name: `toJSON gives ${show(v)}`, state: { toJSON: () => v } })),
    fc.integer({ min: 0, max: 140 }).map((d) => ({ name: `toJSON gives nested ${d}`, state: { toJSON: () => nest(d, 1) } })),
    fc.integer({ min: 0, max: 140 }).map((d) => ({ name: `inner toJSON gives nested ${d}`, state: { a: { toJSON: () => nest(d, 2) } } })),
    fc.constant({ name: 'null', state: null }),
);

async function liveWorld(): Promise<World> {
    const w = new World({ peer: false, limits: { PRESENCE_INTERVAL_MS: INTERVAL } });
    await w.begin();
    return w;
}

describe('session presence', () => {
    it('PR1: a state setPresence takes is one the server takes, as JSON.stringify writes it', async () => {
        await checkAsync(SEED, 400, fc.asyncProperty(fc.array(stateArb, { minLength: 1, maxLength: 4 }), async (states) => {
            const w = await liveWorld();
            try {
                for (const { name, state } of states) {
                    const before = w.presenceSent.length;
                    let took = true;
                    try {
                        w.session.setPresence(state as never);
                    } catch {
                        took = false;
                    }
                    await w.advance(INTERVAL * 2);
                    if (!took) continue;
                    const frames = w.presenceSent.slice(before);
                    holds(frames.length > 0, 'REQ-C41,REQ-C27', () => `no presence frame sent for ${name}`);
                    const raw = frames.at(-1)!.raw;
                    const parsed = parseClientMessage(raw);
                    holds(parsed.ok, 'REQ-C27,REQ-C44,REQ-P30', () => `the server refuses the frame sent for ${name}: ${parsed.ok ? '' : parsed.error} (${raw.slice(0, 200)})`);
                    const want = JSON.stringify(state) ?? 'null';
                    holds(JSON.stringify((parsed.msg as { state: unknown }).state) === want, 'REQ-C27', () => `${name}: sent ${raw.slice(0, 200)}, JSON.stringify gives ${want.slice(0, 200)}`);
                }
            } finally {
                await w.finish();
            }
        }));
    }, 120_000);

    it('PR2: a state far deeper than the bound is refused for its depth, not by the stack', async () => {
        await checkAsync(SEED + 1, 40, fc.asyncProperty(fc.oneof(fc.integer({ min: MAX_PRESENCE_DEPTH + 1, max: 5_000 }), fc.integer({ min: 100_000, max: 200_000 })), fc.constantFrom('plain', 'toJSON'), async (depth, how) => {
            const w = await liveWorld();
            try {
                const deep = nest(depth, 1);
                const state = how === 'plain' ? deep : { toJSON: () => deep };
                let err: unknown = null;
                try {
                    w.session.setPresence(state as never);
                } catch (e) {
                    err = e;
                }
                holds(err !== null, 'REQ-C44', () => `a state ${depth} deep (${how}) was taken`);
                holds(!(err instanceof RangeError), 'REQ-C44', () => `a state ${depth} deep (${how}) was refused by ${String(err)}`);
                // REQ-C27 point 1: the depth of the state itself is checked before anything else (its size among them)
                if (how === 'plain') holds((err as Error).message === 'presence state is nested too deeply', 'REQ-C44,REQ-C27', () => `a state ${depth} deep was refused with ${show((err as Error).message)}, not for its depth`);
            } finally {
                await w.finish();
            }
        }));
    }, 120_000);

    it('PR3: a state with a key holding a backslash is refused, and no text of it reaches JSON.parse', async () => {
        const key = fc.tuple(fc.string({ maxLength: 4 }), fc.constantFrom('\\', '\\u0061', '\\"', '\\\\'), fc.string({ maxLength: 4 })).map(([a, b, c]) => `${a}${b}${c}`);
        await checkAsync(SEED + 2, 300, fc.asyncProperty(key, fc.integer({ min: 0, max: 5 }), async (k, depth) => {
            const w = await liveWorld();
            const parse = JSON.parse;
            let calls = 0;
            try {
                const state = nest(depth, { [k]: 1 }) as object;
                let refused = false;
                JSON.parse = ((...a: Parameters<typeof JSON.parse>) => {
                    calls++;
                    return parse(...a) as unknown;
                }) as typeof JSON.parse;
                try {
                    w.session.setPresence(state as never);
                } catch {
                    refused = true;
                } finally {
                    JSON.parse = parse;
                }
                holds(refused, 'REQ-C44', () => `a state with the key ${show(k)} was taken`);
                holds(calls === 0, 'REQ-C44,REQ-P58,LIM-46', () => `JSON.parse ran ${calls} time(s) on a state with the key ${show(k)}`);
            } finally {
                JSON.parse = parse;
                await w.finish();
            }
        }));
    }, 120_000);

    it('PR4: the other member sees the last state taken, and presence frames on a connection are paced', async () => {
        const weights: Weights = { presence: 6, edit: 2, up: 4, down: 5, tasks: 2, cut: 2, protocol: 1, restart: 1, refusePresence: 2, fire: 2, advance: 2 };
        const acts: readonly Act[] = ['presence', 'pump', 'tick', 'deliver', 'getters'];
        await checkAsync(SEED + 3, 2500, fc.asyncProperty(planArb(weights, [...SITES, 'any'], acts, { steps: { min: 3, max: 30 }, hooks: { lead: ['presence'], max: 2 }, schedules: ['deferred', 'sync'], extras: false }), async (plan) => {
            const p = await play({ ...plan, peer: true }, { limits: { PRESENCE_INTERVAL_MS: INTERVAL } });
            verdict(p, { presence: 'REQ-C59,REQ-C88,REQ-C41', step: 'INV-1' });
            const by = new Map<unknown, number[]>();
            for (const f of p.w.presenceSent) by.set(f.link, [...(by.get(f.link) ?? []), f.t]);
            for (const ts of by.values()) {
                for (let i = 1; i < ts.length; i++) holds(ts[i]! - ts[i - 1]! >= INTERVAL, 'REQ-C41', () => `two presence frames ${ts[i]! - ts[i - 1]!} ms apart on one connection (at ${show(ts)})`);
            }
        }));
    }, 120_000);

    it('PR5: a state cleared or set again around resyncs on one connection is what the other member ends up seeing', async () => {
        // states set and cleared (half the settings are null), editor failures that resync on the same connection (the
        // server still holds the state sent on it), PROTOCOL errors and cuts (new connections), frames delivered in any
        // order: the setting may fall while a hello is unanswered (07: no presence frame then), and goes out after the welcome
        const weights: Weights = { presence: 3, clearPresence: 3, fail: 3, edit: 1, protocol: 1, up: 4, down: 4, tasks: 2, fire: 1, advance: 2, cut: 1 };
        await checkAsync(SEED + 4, 1500, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 3, max: 24 }, hooks: { max: 0 }, schedules: ['deferred', 'sync'], extras: false }), async (plan) => {
            const p = await play({ ...plan, peer: true }, { limits: { PRESENCE_INTERVAL_MS: INTERVAL } });
            verdict(p, { presence: 'REQ-C59,REQ-C27', step: 'INV-1' });
        }));
    }, 120_000);
});
