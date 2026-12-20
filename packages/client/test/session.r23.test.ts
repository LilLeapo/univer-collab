/**
 * Round 23 of the protocol review (docs/reviews/2026-12-14-r23-triage-protocol.md), the session:
 *
 * - R23P-B1 (05 REQ-P67 (2); 07 REQ-C27 point 1): a revoked Proxy that a state's `toJSON` throws comes out of `setPresence`
 *   as it was thrown (reviewer B's q8 (a): the engine's TypeError of `writtenWithin`'s `instanceof`).
 * - R23P-B3: reviewer B's killers of W05, W11, W12, W15 (its q9-survivors) and W17 (its p7-onopen-stopping, which found the
 *   state on the real stack; here the stop's `shut()` is made to throw at its call, as the stack running out there does).
 * - QB3 (07 REQ-C88): a refusal of the presence drops the state the session keeps, whichever state was refused. The final
 *   tidy (docs/reviews/2026-12-14-final-tidy.md, wrap-up reviewer A's RW-A6): only an `error{PROTOCOL}` is that refusal;
 *   one of another code whose text begins with `presence:` keeps the state (A's mutant C3 dropped it for any code).
 * - QB4 (07 REQ-C27 point 1, 05 REQ-P68): the session measures the text it writes too, and is stricter than the server for a
 *   raw value that shrinks when read and written again (W05's killer).
 */
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { parseClientMessage } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const STACK = 'Maximum call stack size exceeded';
const rawJSON = (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON;

/** reviewer B's h.ts world: one hub (anonymous writers), a memory storage, sessions on the simulated network */
function world() {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const mk = (name: string, extra: Record<string, unknown> = {}) => {
        const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector(name), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => `${name}.key`, firstSeq: () => 0, ...extra } as never);
        const lost: Lost[] = [];
        const errors: string[] = [];
        session.on('stopped', (i) => void lost.push({ discarded: i.discarded, uncertain: i.uncertain }));
        session.on('error', (e) => void errors.push(`${e.code}:${e.msg}`));
        return { session, lost, errors };
    };
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, hub, net, mk, run };
}

const presencesUp = (raws: readonly string[]) => raws.filter((raw) => raw.includes('"type":"presence"'));

describe('R23P-B1 / 05 REQ-P67 (2), 07 REQ-C27 point 1: what a state\'s toJSON throws comes out of setPresence as it was', () => {
    it("reviewer B's q8 (a): a revoked Proxy", () => {
        const w = world();
        const a = w.mk('A');
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        let thrown: unknown = 'nothing';
        try {
            a.session.setPresence({
                toJSON() {
                    throw proxy;
                },
            } as never);
        } catch (e) {
            thrown = e;
        }
        expect(thrown === proxy).toBe(true);
    });
});

describe("R23P-B3: reviewer B's q9-survivors (W05, W11, W12, W15)", () => {
    /** a live session with a state; the server sends it a non-fatal error `msg` (PROTOCOL unless `code` says otherwise): is the state sent again after the reconnect? */
    async function sentAgainAfter(msg: string, code = 'PROTOCOL') {
        const w = world();
        const a = w.mk('A');
        a.session.start();
        await w.run(4);
        a.session.setPresence({ cursor: { row: 3, col: 4 } });
        await w.run(3);
        const before = w.net.live('A')[0]!;
        expect(presencesUp(before.seen.up)).toHaveLength(1);
        before.handlers.message(JSON.stringify({ type: 'error', code, msg, fatal: false }));
        await w.run(10);
        const now = w.net.live('A')[0];
        return { reconnected: now !== undefined && now !== before, again: now === undefined ? [] : presencesUp(now.seen.up), errors: a.errors };
    }

    it("C1 (W11, 07 REQ-C88): a PROTOCOL error that is no refusal of the presence ('ops: …') keeps the state: it is sent again after the welcome", async () => {
        const r = await sentAgainAfter('ops: bad op in the changeset');
        expect(r.errors).toEqual(['PROTOCOL:ops: bad op in the changeset']);
        expect(r.reconnected).toBe(true);
        expect(r.again).toEqual(['{"type":"presence","state":{"cursor":{"row":3,"col":4}}}']);
    });

    it("C2 (W12, 07 REQ-C88): 'presence broke' (no colon) is no refusal of the presence either", async () => {
        const r = await sentAgainAfter('presence broke');
        expect(r.reconnected).toBe(true);
        expect(r.again).toHaveLength(1);
    });

    it("QB3 (07 REQ-C88): 'presence: too large' drops the state the session keeps (here the one refused): it is not sent again", async () => {
        const r = await sentAgainAfter('presence: too large');
        expect(r.reconnected).toBe(true);
        expect(r.again).toEqual([]);
    });

    it("RW-A6 (A's C3, 07 REQ-C88): only an error{PROTOCOL} refuses the presence: error{UNAVAILABLE, 'presence: x'} keeps the state, which is sent again after the next welcome", async () => {
        const r = await sentAgainAfter('presence: x', 'UNAVAILABLE');
        expect(r.errors).toEqual(['UNAVAILABLE:presence: x']);
        expect(r.reconnected).toBe(true);
        expect(r.again).toEqual(['{"type":"presence","state":{"cursor":{"row":3,"col":4}}}']);
    });

    it('QB3 (07 REQ-C88): the state dropped is the one the session keeps when the refusal arrives, also when a later state replaced the refused one', async () => {
        const w = world();
        const a = w.mk('A');
        a.session.start();
        await w.run(4);
        a.session.setPresence({ s: 1 });
        await w.run(1);
        a.session.setPresence({ s: 2 });
        const link = w.net.live('A')[0]!;
        // the refusal of the first state arrives after the second was set
        link.handlers.message(JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'presence: too large', fatal: false }));
        await w.run(10);
        const now = w.net.live('A')[0]!;
        expect(now).not.toBe(link);
        expect(presencesUp(now.seen.up)).toEqual([]);
        // the host hears of it (`error`) and may set the state again
        expect(a.errors).toEqual(['PROTOCOL:presence: too large']);
        a.session.setPresence({ s: 3 });
        await w.run(2);
        expect(presencesUp(now.seen.up)).toEqual(['{"type":"presence","state":{"s":3}}']);
    });

    it("C3 (W15, 07 REQ-C90): a ping's t is the clock's reading when that is a finite number", async () => {
        const w = world();
        const a = w.mk('A');
        a.session.start();
        await w.run(3);
        w.clock.advance(7777);
        await w.run(30);
        const ts = w.net.links.flatMap((l) => l.seen.up).filter((raw) => raw.includes('"type":"ping"')).map((raw) => (JSON.parse(raw) as { t: number }).t);
        expect(ts.length).toBeGreaterThan(0);
        expect(ts.every((t) => t > 0)).toBe(true);
    });

    it('C4 (W05; QB4, 07 REQ-C27 point 1, 05 REQ-P68): the text the state is written as is measured too: 1 400 raw `-0` (4 207 written, 2 807 as the server measures) is too large for the session, not for the server', () => {
        const w = world();
        const a = w.mk('A');
        const state = { a: Array.from({ length: 1400 }, () => rawJSON('-0')) };
        expect(JSON.stringify(state).length).toBe(4207);
        expect(() => a.session.setPresence(state as never)).toThrow('presence state is too large');
        // the server takes the frame of what the session would send (the text read and written again: 2 807)
        const canonical = JSON.stringify(JSON.parse(JSON.stringify(state)) as unknown);
        expect(canonical.length).toBe(2807);
        expect(parseClientMessage(`{"type":"presence","state":${canonical}}`).ok).toBe(true);
    });
});

describe("R23P-B3: reviewer B's W17 (07 REQ-C84): a stop that threw before its shut() set the phase calls nothing of the host's when the connection opens", () => {
    it("close() while connecting, the stop's shut() running out of the stack at its call twice (the stop's and the step end's): stopping, not closed; when the connection opens the token function is not called", async () => {
        const w = world();
        let tokens = 0;
        let closed = false;
        const a = w.mk('A', {
            token: () => {
                if (closed) tokens++;
                return 't';
            },
        });
        // the host's stack runs out at the call of `shut()`: before it set the phase (reviewer B's p7 found this at slack 521)
        const s = a.session as unknown as { shut: () => void; stopping: boolean };
        const shut = s.shut;
        let failing = 0;
        s.shut = function (this: unknown) {
            if (failing > 0) {
                failing--;
                throw new RangeError(STACK);
            }
            shut.call(this);
        };
        a.session.start();
        failing = 2;
        closed = true;
        expect(() => a.session.close()).toThrow(STACK);
        expect(s.stopping).toBe(true);
        expect(a.session.phase).not.toBe('closed');
        // the transport's `open` comes next; the end of that step finishes the stop
        await w.run(4);
        expect(tokens).toBe(0);
        expect(a.session.phase).toBe('closed');
        expect(w.net.live('A')).toEqual([]);
    });
});
