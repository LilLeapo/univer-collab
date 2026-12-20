/**
 * Round 15 of the protocol review (R15P-B7; record docs/reviews/2026-12-11-r15-triage-protocol.md): reviewer B's twelve
 * killers of the mutants of its round-15 pass that survived the project's tests (`.review-scratch/r15-protocol-b/
 * k15-killers.test.ts`), brought in as they were, on a world of their own. Each mutant is in mutants-protocol.json with
 * this file as its killer:
 *  - K-L1 (07 REQ-C78): a session that `random` stopped on the way to arming the reconnect calls the clock's `setTimeout`
 *    no more (the first check of `later`);
 *  - K-D3 (07 REQ-C79): a `pump()` asked for inside the transport's `send` of the submit of a pump done after a step is
 *    done after it (the editor is flushed once more before the commit);
 *  - K-Q4, K-Q8 (REQ-C80, 05 REQ-P63): the exact budget of the first walk of `setPresence`, a value either side;
 *  - K-Q10, K-Q11, K-Q14 (REQ-P63): `valuesMoreThan` counts an object with a `toJSON` as one value, and reads no more
 *    elements or members than its budget;
 *  - K-H1 (05 REQ-P62): a rejected promise the transport throws from `send` is handled by the session;
 *  - K-H6, K-H7, K-H8 (REQ-P62): the same in the session's WebSocket transport (its constructor, its error handler's and
 *    its Wire's `close`);
 *  - K-H10 (REQ-P62): `handled` follows the reason of a rejection THENABLE_DEPTH deep.
 */
import type { Op } from '@univer-collab/ot';
import { emptyBook } from '@univer-collab/ot';
import { describe, expect, it } from 'vitest';
import { handled, MAX_PRESENCE_DEPTH, THENABLE_DEPTH, valuesMoreThan } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';
import { webSocketConnect } from '../src/ws';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;

/** reviewer B's world (its `h.ts`): one hub, a memory storage, sessions on the simulated network, one clock */
function world() {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const mk = <E extends ModelEditor>(name: string, editor: E = new ModelEditor(emptyBook()) as E, extra: Record<string, unknown> = {}) => {
        const session = new Session({
            unit: 'doc',
            editor,
            connect: net.connector(name),
            clock,
            random: () => 0.5,
            schedule: (f: () => void) => void clock.setTimeout(f, 0),
            newKey: () => `${name}.key`,
            firstSeq: () => 0,
            ...extra,
        } as never);
        return { session, editor };
    };
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, storage, hub, net, mk, run };
}

describe("R15P-B7: reviewer B's killers of round 15 (k15-killers.test.ts), brought in", () => {
    it('K-L1: a session stopped by `random` in the back-off calls the clock no more', async () => {
        const w = world();
        let stopped = false;
        let late = 0;
        const clock = {
            now: () => w.clock.now(),
            setTimeout: (fn: () => void, ms: number) => {
                if (stopped) late++;
                return w.clock.setTimeout(fn, ms);
            },
            clearTimeout: (h: unknown) => w.clock.clearTimeout(h as never),
        };
        let session: Session | null = null;
        let armed = false;
        const a = w.mk('A', new ModelEditor(emptyBook()), {
            clock,
            random: () => {
                if (armed) {
                    armed = false;
                    stopped = true;
                    session!.close();
                }
                return 0.5;
            },
        });
        session = a.session;
        a.session.start();
        await w.run(3);
        // the first drop: delay 0 (no back-off); the second one, at once: the back-off asks `random`
        for (const l of w.net.live('A')) await w.net.cut(l);
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        armed = true;
        for (const l of w.net.live('A')) await w.net.cut(l);
        await w.net.settle();
        w.clock.advance(60_000);
        await w.net.settle();
        expect(stopped, 'the probe reached the back-off of the second drop').toBe(true);
        expect(a.session.phase).toBe('closed');
        expect(late, 'setTimeout calls after the session was stopped').toBe(0);
    });

    it("K-D3: a pump() asked for inside the transport's send of the submit of a pump done after a step flushes the editor once more, after it", async () => {
        const w = world();
        let flushes = 0;
        class Counting extends ModelEditor {
            override flush(final?: boolean) {
                flushes++;
                return super.flush(final);
            }
        }
        const ed = new Counting(emptyBook());
        const base = w.net.connector('A');
        let session: Session | null = null;
        let armed = false;
        const connect = (h: Parameters<typeof base>[0]) => {
            const wire = base(h);
            return {
                send: (raw: string) => {
                    wire.send(raw);
                    if (armed && raw.includes('"type":"submit"')) {
                        armed = false;
                        flushes = 0;
                        session!.pump(); // asked for inside the step, while the deferred pump runs
                    }
                },
                close: () => wire.close(),
            };
        };
        const a = w.mk('A', ed, { connect, schedule: () => undefined });
        const b = w.mk('B');
        session = a.session;
        a.session.start();
        b.session.start();
        await w.run(3);
        expect(a.session.phase).toBe('live');
        // B's presence frame reaches A: the `presence` listener asks for a pump() inside that step; the pump is done after it
        a.session.on('presence', () => a.session.pump());
        let flushesBeforeCommit = -1;
        a.session.on('commit', (i) => {
            if (i.own && flushesBeforeCommit < 0) flushesBeforeCommit = flushes;
        });
        ed.local(cell('m_k'));
        armed = true;
        b.session.setPresence({ n: 1 });
        await w.run(3);
        expect(armed, 'the submit was sent by the deferred pump').toBe(false);
        expect(flushesBeforeCommit, 'the changeset was committed').toBeGreaterThanOrEqual(0);
        // after the submit was sent and before its commit arrived: the pump asked for in `send` follows the pump once (REQ-C79), flushing the editor
        expect(flushesBeforeCommit, 'flushes between the submit and its commit').toBe(1);
    });

    // the exact budget of REQ-C80: nestsDeeperThan(state, MAX_PRESENCE_DEPTH, MAX_PRESENCE_CHARS + 1), with MAX_PRESENCE_CHARS = D = MAX_PRESENCE_DEPTH
    const D = MAX_PRESENCE_DEPTH;
    const chain = (levels: number): Record<string, unknown> => {
        let o: Record<string, unknown> = {};
        for (let i = 1; i < levels; i++) o = { a: o };
        return o;
    };
    const message = (state: unknown): string => {
        const w = world();
        const a = w.mk('A', new ModelEditor(emptyBook()), { limits: { MAX_PRESENCE_CHARS: D } });
        try {
            a.session.setPresence(state as never);
            return 'taken';
        } catch (e) {
            return (e as Error).message;
        }
    };
    it('K-Q4: the innermost object of a chain of D + 1 levels is the (D + 1)th value looked at: within the budget MAX_PRESENCE_CHARS + 1 = D + 1', () => {
        expect(message(chain(D + 1))).toBe('presence state is nested too deeply');
    });
    it('K-Q8: the first object deeper than D of {a: chain(D), b: 0} is the (D + 2)th value looked at: beyond the budget; the state is too large', () => {
        expect(message({ a: chain(D), b: 0 })).toBe('presence state is too large');
    });

    it('K-Q10: an object with a toJSON counts as one value (what it gives is not looked at): a state whose text is short is taken however many members the object has', () => {
        class Selection {
            readonly ranges = [[0, 0, 1, 1]];
            readonly extra: Record<string, number> = {};
            constructor(n: number) {
                for (let i = 0; i < n; i++) this.extra[`k${i}`] = i;
            }
            toJSON() {
                return { ranges: this.ranges };
            }
        }
        const w = world();
        const a = w.mk('A', new ModelEditor(emptyBook()), { limits: { MAX_PRESENCE_CHARS: 200 } });
        expect(() => a.session.setPresence({ sel: new Selection(1000) } as never)).not.toThrow();
    });

    it('K-Q11: valuesMoreThan reads no more elements of an array than the budget (05 REQ-P63: the values it looks at are bounded, whatever the width)', () => {
        let reads = 0;
        const wide = new Proxy(new Array<number>(1_000_000).fill(1), {
            get(t, k, r) {
                if (typeof k === 'string' && /^\d+$/.test(k)) reads++;
                return Reflect.get(t, k, r);
            },
        });
        expect(valuesMoreThan(wide, 100)).toBe(true);
        expect(reads, 'elements read of an array of a million, budget 100').toBeLessThanOrEqual(120);
    });

    it('K-Q14: valuesMoreThan reads no more members of an object than the budget', () => {
        let reads = 0;
        const target: Record<string, number> = {};
        for (let i = 0; i < 50_000; i++) target[`k${i}`] = 1;
        const wide = new Proxy(target, {
            get(t, k, r) {
                if (typeof k === 'string' && k.startsWith('k')) reads++;
                return Reflect.get(t, k, r);
            },
        });
        expect(valuesMoreThan(wide, 100)).toBe(true);
        expect(reads, 'members read of an object of 50 000, budget 100').toBeLessThanOrEqual(120);
    });

    it('K-H1: a rejected promise the transport throws from send is handled by the session (05 REQ-P62): nothing is left unhandled', async () => {
        const seen: unknown[] = [];
        const on = (r: unknown) => void seen.push(r);
        process.on('unhandledRejection', on);
        try {
            const w = world();
            const base = w.net.connector('A');
            let throwNext = false;
            const connect = (h: Parameters<typeof base>[0]) => {
                const wire = base(h);
                return {
                    send: (raw: string) => {
                        if (throwNext) {
                            throwNext = false;
                            throw Promise.reject(new Error('the transport failed'));
                        }
                        wire.send(raw);
                    },
                    close: () => wire.close(),
                };
            };
            const a = w.mk('A', new ModelEditor(emptyBook()), { connect });
            a.session.start();
            await w.run(3);
            throwNext = true;
            a.session.setPresence({ n: 1 }); // a presence frame: its send throws a rejected promise
            for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
            expect(throwNext, 'the send threw').toBe(false);
            expect(seen, 'unhandled rejections').toEqual([]);
        } finally {
            process.off('unhandledRejection', on);
        }
    });

    /** a fake socket whose constructor, or whose close, throws a rejected promise: whatever the transport does, nothing is left unhandled (05 REQ-P62) */
    const unhandledDuring = async (f: () => void): Promise<unknown[]> => {
        const seen: unknown[] = [];
        const on = (r: unknown) => void seen.push(r);
        process.on('unhandledRejection', on);
        try {
            f();
            for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        } finally {
            process.off('unhandledRejection', on);
        }
        return seen;
    };
    const handlers = { open() {}, message() {}, close() {} };
    class Fake {
        readyState = 1;
        onopen: ((ev: unknown) => void) | null = null;
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onclose: ((ev: unknown) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        static last: Fake | null = null;
        constructor(_url: string) {
            Fake.last = this;
        }
        send(): void {}
        close(): void {
            throw Promise.reject(new Error('close failed'));
        }
    }
    it('K-H6: ws.ts: a constructor that throws a rejected promise is handled', async () => {
        class Throwing extends Fake {
            constructor(url: string) {
                super(url);
                throw Promise.reject(new Error('constructor failed'));
            }
        }
        expect(await unhandledDuring(() => void webSocketConnect('ws://x', Throwing as never)(handlers as never))).toEqual([]);
    });
    it('K-H7: ws.ts: the close of an error handler that throws a rejected promise is handled', async () => {
        expect(
            await unhandledDuring(() => {
                webSocketConnect('ws://x', Fake as never)(handlers as never);
                Fake.last!.onerror!({});
            })
        ).toEqual([]);
    });
    it('K-H8: ws.ts: the close of Wire.close that throws a rejected promise is handled', async () => {
        expect(await unhandledDuring(() => webSocketConnect('ws://x', Fake as never)(handlers as never).close())).toEqual([]);
    });

    it('K-H10: handled() follows the reason of a rejection up to THENABLE_DEPTH deep: a chain of rejected promises, each the reason of the one before, nine long, is all handled', async () => {
        const seen: unknown[] = [];
        const on = (r: unknown) => void seen.push(r);
        process.on('unhandledRejection', on);
        try {
            let p: Promise<never> = Promise.reject(new Error('the last reason'));
            for (let i = 0; i < THENABLE_DEPTH; i++) p = Promise.reject(p);
            handled(p); // the first of THENABLE_DEPTH + 1 promises
            for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
        } finally {
            process.off('unhandledRejection', on);
        }
        expect(seen, 'unhandled rejections').toEqual([]);
    });
});
