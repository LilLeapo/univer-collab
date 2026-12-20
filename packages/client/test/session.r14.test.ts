/**
 * Round 14 of the protocol review (docs/reviews/2026-12-10-r14-triage-protocol.md), the session:
 * - R14P-B1, QB5 (07 REQ-C51 point 3, REQ-C78): no timer once the session has stopped, wherever an option stops it: a
 *   table of the options the session calls on its way to a timer (`random`, the clock's `now`, `setTimeout`,
 *   `clearTimeout`) × every call of each in a run that goes through the sites (the reconnect's back-off, a repeated
 *   resync, the heartbeat, the presence's pace): the option closes the session at that call, and right after that step
 *   the clock holds no timer of the session.
 * - R14P-B2, QB1 (REQ-C41, REQ-C68 point 1, REQ-C79): a request made while the same kind of request runs is done after it
 *   (a presence state set inside the transport's `send` of the presence frame; a tick asked for inside the `send` of the
 *   ping); a pump asked for inside the `flush` of the pump done after a step is part of that one (one asked for inside the
 *   `flush` of a pump done in the step is done once after it: session.r10's S07).
 * - QB4: the pump that would follow itself for ever (B's C15) fails within a bounded count, as LOOP_AT does in
 *   `session.reentry.r11.test.ts`.
 * - R14P-B3: reviewer B's killers K-C11, K-C12, K-C13 (REQ-C77), K-C29, K-C30 (REQ-C71), K-U5 (REQ-C68), in our words.
 * - B's doubt QB3 (REQ-C80, 05 REQ-P63): a presence state whose members share sub-objects is refused at a bounded cost.
 */
import type { Op } from '@univer-collab/ot';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS, nestsDeeperThan, valuesMoreThan } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session, SESSION_LIMITS } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;

/** a ModelEditor whose next flush hands over `next`, or throws (`fail`) */
class Handing extends ModelEditor {
    next: unknown | null = null;
    fail = 0;
    override flush(final?: boolean): Op[] {
        if (this.fail > 0) {
            this.fail--;
            throw new Error('the editor failed');
        }
        const out = super.flush(final);
        if (this.next === null) return out;
        const n = this.next as Op[];
        this.next = null;
        return n;
    }
}

type Option = 'random' | 'now' | 'setTimeout' | 'clearTimeout';
/** a test clock that tells `hook` of each call of its methods (after `setTimeout` has made its timer: QB5) */
class HookClock extends FakeClock {
    hook: ((o: Option) => void) | null = null;
    override now(): number {
        this.hook?.('now');
        return super.now();
    }
    override setTimeout(fn: () => void, ms: number): unknown {
        const h = super.setTimeout(fn, ms);
        this.hook?.('setTimeout');
        return h;
    }
    override clearTimeout(h: unknown): void {
        this.hook?.('clearTimeout');
        super.clearTimeout(h);
    }
}

/** one hub, one session A on its own clock (the hub reads the time, not the clock's methods) */
function world(extra: Record<string, unknown> = {}, editor: ModelEditor = new Handing(emptyBook())) {
    const clock = new HookClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    let hookRandom: (() => void) | null = null;
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => (hookRandom?.(), 0.5), newKey: () => 'A.key', firstSeq: () => 0, ...extra } as never);
    const errors: { code: string; msg: string }[] = [];
    session.on('error', (e) => void errors.push(e));
    const run = async (rounds = 3, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    const cut = async () => {
        for (const l of net.live()) await net.cut(l);
    };
    return { clock, hub, net, session, editor: editor as Handing, errors, run, cut, setRandomHook: (f: (() => void) | null) => (hookRandom = f) };
}

/**
 * A run through every site where the session arms a timer after calling an option: the reconnect (twice, so that the
 * second goes through the back-off), a resync and a repeated one (the editor's flush fails), heartbeats, a presence
 * state paced. `arm` is called once the session is live.
 */
async function scenario(w: ReturnType<typeof world>, arm: () => void): Promise<void> {
    w.session.start();
    await w.run(3);
    arm();
    w.editor.local(cell('m_1'));
    w.session.setPresence({ at: 1 });
    w.session.setPresence({ at: 2 });
    await w.run(2, 300);
    for (let i = 0; i < 2; i++) {
        await w.cut();
        await w.run(3, 400);
    }
    for (let i = 0; i < 3; i++) {
        w.editor.fail = 1;
        w.session.pump();
        await w.run(3, 2000);
    }
    await w.run(4, LIMITS.PING_INTERVAL_MS);
}

describe('R14P-B1, QB5 / 07 REQ-C51 point 3, REQ-C78: no timer after the session stopped, whichever option stopped it, wherever', () => {
    const OPTIONS: Option[] = ['random', 'now', 'setTimeout', 'clearTimeout'];
    /** how many times the run calls each option once armed */
    const counted = async (): Promise<Record<Option, number>> => {
        const w = world();
        const n: Record<Option, number> = { random: 0, now: 0, setTimeout: 0, clearTimeout: 0 };
        await scenario(w, () => {
            w.clock.hook = (o) => void n[o]++;
            w.setRandomHook(() => void n.random++);
        });
        w.session.close();
        return n;
    };

    it('every option, at each of its calls in the run: closed there, the clock holds no timer of the session after that step', async () => {
        const calls = await counted();
        const broken: string[] = [];
        let cells = 0;
        for (const option of OPTIONS) {
            expect(calls[option], option).toBeGreaterThan(0);
            for (let k = 1; k <= calls[option]; k++) {
                const w = world();
                let seen = 0;
                const after: number[] = [];
                const close = () => {
                    if (++seen !== k) return;
                    w.session.close();
                    // the step that called the option ends before a microtask runs
                    queueMicrotask(() => void after.push(w.clock.timers.size));
                };
                await scenario(w, () => {
                    if (option === 'random') w.setRandomHook(close);
                    else w.clock.hook = (o) => (o === option ? close() : undefined);
                });
                cells++;
                if (seen < k) continue;
                if (w.session.phase !== 'closed') broken.push(`${option} #${k}: phase ${w.session.phase}`);
                if (after[0] !== 0 || w.clock.timers.size !== 0) broken.push(`${option} #${k}: ${after[0]} timer(s) after the step, ${w.clock.timers.size} at the end`);
            }
        }
        console.log(`R14P-B1: ${cells} runs (${OPTIONS.map((o) => `${o} ${calls[o]}`).join(', ')}); ${broken.length} left a timer`);
        expect(broken).toEqual([]);
    });

    it('QB5: the clock\'s setTimeout closes the session before it hands its timer back: that timer is taken back', async () => {
        const w = world();
        w.session.start();
        await w.run(3);
        let made: unknown;
        w.clock.hook = (o) => {
            if (o !== 'setTimeout' || made !== undefined) return;
            made = [...w.clock.timers.keys()].at(-1);
            w.session.close();
        };
        // the presence's pace arms a timer for the end of the interval
        w.session.setPresence({ at: 1 });
        w.session.setPresence({ at: 2 });
        await w.net.settle();
        expect(made).toBeDefined();
        expect(w.session.phase).toBe('closed');
        expect(w.clock.timers.has(made as number)).toBe(false);
    });
});

describe('R14P-B2, QB1 / 07 REQ-C41, REQ-C68 point 1, REQ-C79: a request made while that kind of request runs is done after it', () => {
    /** the frames A writes, and a hook into its transport's `send` */
    const tapped = (onSend: (raw: string, w: ReturnType<typeof world>) => void) => {
        let w: ReturnType<typeof world> | null = null;
        const sent: string[] = [];
        const connect = (h: never) => {
            const wire = (w!.net.connector('A') as (h: never) => { send(raw: string): void; close(): void })(h);
            return {
                send(raw: string) {
                    wire.send(raw);
                    sent.push(raw);
                    onSend(raw, w!);
                },
                close: () => wire.close(),
            };
        };
        w = world({ connect });
        return { w, sent };
    };

    it("a presence state set inside the transport's send of the presence frame goes out at the end of the interval (the first set inside a step)", async () => {
        let stage = 0;
        const { w, sent } = tapped((raw, w) => {
            // the first state is set inside a step (the send of the submit), so its frame goes out at the end of that step,
            // and the second inside the send of that frame
            if (stage === 0 && raw.includes('"type":"submit"')) {
                stage = 1;
                w.session.setPresence({ at: 'first' });
            } else if (stage === 1 && raw.includes('"type":"presence"')) {
                stage = 2;
                w.session.setPresence({ at: 'second' });
            }
        });
        w.session.start();
        await w.run(3);
        w.editor.local(cell('m_p'));
        await w.run(3, SESSION_LIMITS.PRESENCE_INTERVAL_MS);
        expect(stage).toBe(2);
        const states = sent.filter((r) => r.includes('"type":"presence"')).map((r) => (JSON.parse(r) as { state: { at: string } }).state.at);
        expect(states).toEqual(['first', 'second']);
    });

    it("a tick asked for inside the send of the ping runs after it: a ping unanswered for longer than PING_TIMEOUT_MS by then is given up at once", async () => {
        let stage = 0;
        const phases: string[] = [];
        const { w } = tapped((raw, w) => {
            // the first tick is asked for inside a step (the send of the submit), the second inside the send of its ping
            if (stage === 0 && raw.includes('"type":"submit"')) {
                stage = 1;
                w.session.on('phase', (p) => void phases.push(p));
                w.session.tick();
            } else if (stage === 1 && raw.includes('"type":"ping"')) {
                stage = 2;
                // the transport took this long, and the host asks for a tick
                w.clock.t += LIMITS.PING_TIMEOUT_MS + 1;
                w.session.tick();
            }
        });
        w.session.start();
        await w.run(3);
        w.editor.local(cell('m_t'));
        w.session.pump();
        expect(stage).toBe(2);
        expect(phases).toContain('offline');
    });

    // round 15 (R15P-B3, REQ-C79): and once more for what the flush of that one asked for, once a step (an edit made after the
    // editor took its changes waited for the next ack or pong): three times, not for ever
    it('QB4 (B\'s C15): an editor that asks for a pump inside every flush: one pump() flushes three times (its own, once for what its flush asked for, once more in the step), not for ever', async () => {
        const LOOP_AT = 50;
        let flushes = 0;
        let s: Session | null = null;
        class Pumping extends ModelEditor {
            override flush(final?: boolean): Op[] {
                // the bound: a pump that follows itself is stopped here, and counted
                if (++flushes < LOOP_AT) s?.pump();
                return super.flush(final);
            }
        }
        const w = world({}, new Pumping(emptyBook()));
        s = w.session;
        w.session.start();
        await w.run(3);
        flushes = 0;
        w.session.pump();
        expect(flushes).toBe(3);
    });
});

describe("R14P-B3: reviewer B's killers of round 14 (k3-killers.test.ts), in our words", () => {
    const sym = Symbol.for('@univer-collab/client: default keys made');
    const g = globalThis as unknown as Record<symbol, unknown>;
    /** the default keys of sessions made one after another, the shared count set as the test says, `crypto` constant */
    const withCount = <T>(f: (key: () => string) => T): T => {
        const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        const was = g[sym];
        Object.defineProperty(globalThis, 'crypto', { configurable: true, get: () => ({ getRandomValues: (a: Uint8Array) => a.fill(0x41) }) });
        try {
            return f(() => (new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) }) as unknown as { key: string }).key);
        } finally {
            g[sym] = was;
            if (realCrypto) Object.defineProperty(globalThis, 'crypto', realCrypto);
        }
    };
    const suffix = (k: string) => k.slice(k.lastIndexOf('.') + 1);

    it('K-C11 (REQ-C77): a shared count at 2^53 − 1 is not counted on from', () => {
        withCount((key) => {
            g[sym] = Number.MAX_SAFE_INTEGER;
            expect(suffix(key())).toMatch(/^m\d+$/);
        });
    });

    it('K-C12 (REQ-C77): a negative shared count is not counted on from: the keys still differ', () => {
        withCount((key) => {
            delete g[sym];
            const keys = [key(), key(), key()];
            g[sym] = -5;
            for (let i = 0; i < 8; i++) keys.push(key());
            expect(new Set(keys).size).toBe(keys.length);
            expect(suffix(keys[3]!)).toMatch(/^m\d+$/);
        });
    });

    it('K-C13 (REQ-C77): the own count carries its prefix: never equal to a count the shared one gives later', () => {
        withCount((key) => {
            delete g[sym];
            const keys = [key(), key()];
            g[sym] = 'seven';
            const own = key();
            keys.push(own);
            expect(suffix(own)).toMatch(/^m\d+$/);
            g[sym] = Number(suffix(own).slice(1)) - 1;
            keys.push(key());
            expect(new Set(keys).size).toBe(keys.length);
        });
    });

    it('K-C30 (REQ-C71): only the copy read back is checked and used: an element whose later reads differ is taken as the text it wrote', async () => {
        const w = world();
        w.session.start();
        await w.run(3);
        let reads = 0;
        const target = cell('m_proxy') as unknown as Record<string, unknown>;
        w.editor.next = [new Proxy(target, { get: (o, k) => (k === 't' && ++reads > 1 ? 'zzz' : o[k as string]) })];
        w.session.pump();
        await w.run(4);
        expect(w.errors.filter((e) => e.code === 'CAPTURE_FAILED')).toEqual([]);
        expect(reads).toBe(1);
    });

    it('K-C29 (REQ-C71): CAPTURE_FAILED for an element whose text cannot be written says what writing it threw', async () => {
        const w = world();
        w.session.start();
        await w.run(3);
        w.editor.next = [{ toJSON() { throw new Error('boom from toJSON'); } }];
        w.session.pump();
        await w.run(3);
        expect(w.errors.filter((e) => e.code === 'CAPTURE_FAILED').map((e) => e.msg).join('|')).toMatch(/threw.*boom from toJSON/);
    });

    it("K-U5 (REQ-C68): a tick() asked for inside the transport's send of the submit writes nothing before that step returns", async () => {
        let session: Session | null = null;
        let during: { before: number; after: number } | null = null;
        const written: string[] = [];
        let w: ReturnType<typeof world> | null = null;
        const connect = (h: never) => {
            const wire = (w!.net.connector('A') as (h: never) => { send(raw: string): void; close(): void })(h);
            return {
                send(raw: string) {
                    wire.send(raw);
                    written.push(raw);
                    if (during === null && raw.includes('"type":"submit"')) {
                        const before = written.length;
                        session!.tick();
                        during = { before, after: written.length };
                    }
                },
                close: () => wire.close(),
            };
        };
        w = world({ connect });
        session = w.session;
        w.session.start();
        await w.run(3);
        w.editor.local(cell('m_u5'));
        await w.run(4);
        expect(during).not.toBeNull();
        expect(during!.after).toBe(during!.before);
        expect(written.some((x) => x.startsWith('{"type":"ping"'))).toBe(true);
    });
});

describe("QB3 / 07 REQ-C80, 05 REQ-P63: a presence state that shares its sub-objects costs what its text may cost", () => {
    /** n levels, each with two members that are the same next level: 2^n paths, n + 1 objects */
    const diamond = (n: number): Record<string, unknown> => {
        let x: Record<string, unknown> = { end: 1 };
        for (let i = 0; i < n; i++) x = { a: x, b: x };
        return x;
    };
    const cpuMs = (run: () => void): number => {
        const t = process.threadCpuUsage();
        run();
        const d = process.threadCpuUsage(t);
        return (d.user + d.system) / 1000;
    };

    it('valuesMoreThan counts what JSON.stringify writes, and looks at no more than it was given', () => {
        expect([valuesMoreThan({ a: 1, b: [1, 2] }, 5), valuesMoreThan({ a: 1, b: [1, 2] }, 4), valuesMoreThan({ a: undefined, f: () => 1, b: 1 }, 2), valuesMoreThan({ toJSON: () => diamond(40) }, 1)]).toEqual([false, true, false, false]);
        expect(valuesMoreThan(diamond(60), 4096)).toBe(true);
        expect(nestsDeeperThan(diamond(60), 125, 4097)).toBe(false);
        expect(nestsDeeperThan(diamond(200), 125, 4097)).toBe(true);
    });

    it('setPresence of a diamond 22 levels deep is refused as too large within a few milliseconds; a small state is taken', async () => {
        const w = world();
        w.session.start();
        await w.run(3);
        let thrown = '';
        const ms = cpuMs(() => {
            try {
                w.session.setPresence(diamond(22) as never);
            } catch (e) {
                thrown = (e as Error).message;
            }
        });
        expect(thrown).toBe('presence state is too large');
        expect(ms).toBeLessThan(50);
        expect(() => w.session.setPresence({ a: { b: 1 }, c: [1, 2] })).not.toThrow();
        // the depth is still refused as such
        let deep: Record<string, unknown> = {};
        for (let i = 0; i < 200; i++) deep = { d: deep };
        expect(() => w.session.setPresence(deep as never)).toThrow('presence state is nested too deeply');
    });
});
