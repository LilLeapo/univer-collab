/**
 * Round 20 of the protocol review (docs/reviews/2026-12-13-r20-triage-protocol.md), the session (reviewer B):
 *
 * - R20P-B1, R20P-B2 (07 REQ-C71, REQ-C29, REQ-C55, 08 INV-10; 10 LIM-182 (1), (2)): round 19's copy took any RangeError
 *   for the host's stack running out and copied the flush again. One the editor's own `toJSON` throws ("Invalid array
 *   length", as an operation too long for a string does with "Invalid string length", or 05's "nested deeper than 128
 *   levels" of a second reading, B's QB2) was copied twice more for nothing: close() threw it twice before it returned the
 *   edits, pump() let it out of the microtask the default `schedule` runs it in (an uncaught exception), a snapshot
 *   welcome was taken three times (two resyncs), and a fatal stop emitted neither `error` {fatal} nor `stopped` (B's p1,
 *   p2). Now only a RangeError whose message is the engine's for the stack ("Maximum call stack size exceeded") is: any
 *   other is what any other throw is, the element no operation at once (CAPTURE_FAILED).
 * - R20P-B3 (07 REQ-C80, 05 REQ-P67): `setPresence` counted an object with a `toJSON` as one value and then wrote whatever
 *   that gave: a diamond 24 levels deep in 1.3 s and 537 MiB, a typed array of 5 * 10^7 elements in 5.8 s (B's p5). The
 *   text is now written within the budget (`writtenWithin`).
 * - R20P-B4: reviewer B's killers of Q06, Q08, Q11 (B's `sc20.ts` scenes, `k20.test.ts`); Q15, Q17 need `vi.mock` and are
 *   in session.mock.r20.test.ts.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const overflow = (): RangeError => new RangeError('Maximum call stack size exceeded');
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

/** reviewer B's h.ts world: one hub (anonymous writers), a memory storage, sessions on the simulated network */
function world() {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const mk = <E extends ModelEditor>(name: string, editor: E, extra: Record<string, unknown> = {}) => {
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => `${name}.key`, firstSeq: () => 0, ...extra } as never);
        const lost: Lost[] = [];
        const errors: { code: string; msg: string; fatal: boolean }[] = [];
        const events: string[] = [];
        session.on('resync', (i) => void lost.push({ discarded: i.discarded, uncertain: i.uncertain }));
        session.on('stopped', (i) => void lost.push({ discarded: i.discarded, uncertain: i.uncertain }));
        session.on('error', (e) => void errors.push(e));
        for (const ev of ['phase', 'resync', 'ready', 'error', 'stopped'] as const) session.on(ev, ((i: unknown) => void events.push(`${ev}${ev === 'phase' ? `:${String(i)}` : ''}`)) as never);
        return { session, editor, lost, errors, events, reported: () => lost.flatMap((l) => marksOf([...l.discarded, ...l.uncertain])) };
    };
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    const history = async () => {
        const room = await hub.peek('doc');
        return room ? room.entries().flatMap((e) => marksOf(e.ops)) : [];
    };
    return { clock, hub, net, mk, run, history };
}

/** an editor whose flushes are scripted: each flush takes the next entry of `script`, the real flush when there is none */
class Scripted extends ModelEditor {
    script: ((final: boolean) => unknown)[] = [];
    override flush(final: boolean): never {
        const f = this.script.shift();
        return (f ? f(final) : super.flush(final)) as never;
    }
}

const hostCall = (f: () => unknown): string => {
    try {
        f();
        return 'returned';
    } catch (e) {
        return `threw ${(e as Error).name}`;
    }
};

/** RangeErrors that are not the stack running out: what the engine throws for a length, and 05's second reading */
const NOT_STACK = ['Invalid array length', 'Invalid string length', 'the text is nested deeper than 128 levels'];
const bad = (message: string) => ({
    toJSON() {
        throw new RangeError(message);
    },
});

describe('R20P-B1 / 07 REQ-C71, 10 LIM-182 (1): a RangeError that is not the stack running out makes the element no operation at once', () => {
    for (const message of NOT_STACK) {
        it(`close(): "${message}" from an element's toJSON in the final flush: the first close() returns the edits (the good one in its Lost), CAPTURE_FAILED once (B's p1 close)`, async () => {
            const w = world();
            const a = w.mk('A', new Scripted(emptyBook()));
            a.session.start();
            await w.run(4);
            a.editor.script.push((final) => (final ? [cell('m_good'), bad(message)] : []));
            const calls: string[] = [];
            const returned: string[] = [];
            for (let i = 0; i < 3; i++) {
                try {
                    const l = a.session.close();
                    calls.push('returned');
                    returned.push(...marksOf([...l.discarded, ...l.uncertain]));
                } catch (e) {
                    calls.push(`threw ${(e as Error).name}`);
                }
            }
            expect(calls).toEqual(['returned', 'returned', 'returned']);
            expect(returned).toEqual(['m_good']);
            expect(a.errors.map((e) => e.code)).toEqual(['CAPTURE_FAILED']);
            expect(a.session.phase).toBe('closed');
        });
    }

    it('pump() run by the default `schedule` (a microtask): nothing is let out of it; the good edit is in a resync\'s Lost, CAPTURE_FAILED once (B\'s p1 pump)', async () => {
        const w = world();
        const uncaught: unknown[] = [];
        const on = (e: unknown) => void uncaught.push(e);
        process.on('uncaughtException', on);
        try {
            const a = w.mk('A', new Scripted(emptyBook()), { schedule: undefined });
            a.session.start();
            await w.run(4);
            a.editor.script.push(() => [cell('m_good'), bad('Invalid array length')]);
            a.editor.local(cell('m_edit', 1, 1));
            for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
            await w.run(20);
            expect(uncaught).toEqual([]);
            expect(a.errors.map((e) => e.code)).toEqual(['CAPTURE_FAILED']);
            // the resync's final flush takes the edit the scripted flush left in the editor: it is told too
            expect(a.reported()).toEqual(['m_good', 'm_edit']);
            expect(a.session.phase).toBe('live');
        } finally {
            process.off('uncaughtException', on);
        }
    });

    it("a snapshot welcome whose final flush holds such an element is taken once: one hello, one resync, CAPTURE_FAILED once (B's p1 welcome)", async () => {
        const w = world();
        const a = w.mk('A', new Scripted(emptyBook()));
        a.editor.script.push(() => [cell('m_good'), bad('Invalid array length')]);
        a.session.start();
        await w.run(12);
        const hellos = w.net.links.filter((l) => l.name === 'A').flatMap((l) => l.seen.up).filter((r) => r.includes('"type":"hello"')).length;
        expect(hellos).toBe(1);
        expect(a.events.filter((e) => e === 'resync')).toHaveLength(1);
        expect(a.errors.map((e) => e.code)).toEqual(['CAPTURE_FAILED']);
        expect(a.reported()).toEqual(['m_good']);
        expect(a.session.phase).toBe('live');
    });

    it('the stack running out is still copied again (round 19, R19P-B1): close() lets the first two out, the third returns the edits', async () => {
        const w = world();
        const a = w.mk('A', new Scripted(emptyBook()));
        a.session.start();
        await w.run(4);
        let left = 2;
        const op = cell('m_deep');
        a.editor.script.push((final) => (final ? [cell('m_good'), { toJSON: () => (left-- > 0 ? (() => { throw overflow(); })() : op) }] : []));
        const calls = [0, 1, 2].map(() => hostCall(() => a.session.close()));
        expect(calls).toEqual(['threw RangeError', 'threw RangeError', 'returned']);
        expect(a.errors).toEqual([]);
    });
});

describe('R20P-B2 / 07 REQ-C29, REQ-C65, 08 INV-10: the fatal stop with such an element in the final flush', () => {
    it("emits error {fatal} and stopped once, at once; the phase is closed; nothing is thrown to the transport (B's p2)", async () => {
        const w = world();
        const uncaught: unknown[] = [];
        const on = (e: unknown) => void uncaught.push(e);
        process.on('uncaughtException', on);
        try {
            const a = w.mk('A', new Scripted(emptyBook()));
            a.session.start();
            await w.run(4);
            const link = w.net.live().find((l) => l.name === 'A')!;
            a.editor.script.push((final) => (final ? [cell('m_good'), bad('Invalid array length')] : []));
            link.down.unshift({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'AUTH', msg: 'token expired', fatal: true }) } as never);
            let thrown: unknown = null;
            try {
                await w.net.settle();
            } catch (e) {
                thrown = e;
            }
            expect(thrown).toBeNull();
            expect(uncaught).toEqual([]);
            expect(a.errors.filter((e) => e.fatal).map((e) => e.code)).toEqual(['AUTH']);
            expect(a.events.filter((e) => e === 'stopped')).toHaveLength(1);
            expect(a.reported()).toEqual(['m_good']);
            expect(a.session.phase).toBe('closed');
        } finally {
            process.off('uncaughtException', on);
        }
    });
});

describe('R20P-B3 / 07 REQ-C80, 05 REQ-P67: what a toJSON gives is written within the presence budget', () => {
    const MOST = LIMITS.MAX_PRESENCE_CHARS;
    /** n levels, each object's two members the same object below: 2^n paths, n + 1 objects */
    const diamond = (n: number): unknown => {
        let v: unknown = { leaf: 1 };
        for (let i = 0; i < n; i++) v = { l: v, r: v };
        return v;
    };
    async function live() {
        const w = world();
        const a = w.mk('A', new ModelEditor(emptyBook()));
        a.session.start();
        await w.run(4);
        return a;
    }
    const tryPresence = (a: Awaited<ReturnType<typeof live>>, state: unknown): string => {
        try {
            a.session.setPresence(state as never);
            return 'taken';
        } catch (e) {
            return (e as Error).message;
        }
    };

    it("a toJSON that gives a diamond 24 levels deep, or a typed array of 10^7 elements: refused as too large, in a few ms (B's p5: 1.3 s, 0.8 s)", async () => {
        const a = await live();
        const d = diamond(24);
        const typed = new Uint8Array(10_000_000);
        const cpu = [0, 0];
        let t = cpuMs();
        expect(tryPresence(a, { toJSON: () => d })).toBe('presence state is too large');
        cpu[0] = cpuMs() - t;
        t = cpuMs();
        expect(tryPresence(a, { toJSON: () => typed })).toBe('presence state is too large');
        expect(tryPresence(a, { at: { toJSON: () => typed } })).toBe('presence state is too large');
        cpu[1] = cpuMs() - t;
        console.log(`R20P-B3: refused in ${cpu[0].toFixed(1)} ms (diamond 24) and ${cpu[1].toFixed(1)} ms (typed array, twice) of thread CPU`);
        expect(cpu[0]).toBeLessThan(100);
        expect(cpu[1]).toBeLessThan(100);
    });

    it('exact: what a toJSON gives within the limit is taken, at the limit and one character past it as the text says; values written as nothing count nothing', async () => {
        const a = await live();
        // the text {"s":"…"} is 8 characters besides the string
        expect(tryPresence(a, { toJSON: () => ({ s: 'x'.repeat(MOST - 8) }) })).toBe('taken');
        expect(tryPresence(a, { toJSON: () => ({ s: 'x'.repeat(MOST - 7) }) })).toBe('presence state is too large');
        // 3 000 functions and symbols, written as nothing: {"a":1}
        const quiet: Record<string, unknown> = { a: 1 };
        for (let i = 0; i < 3000; i++) quiet[`f${i}`] = i % 2 ? () => i : Symbol('s');
        expect(tryPresence(a, { toJSON: () => quiet })).toBe('taken');
        // an array of 2 000 ones: 4 001 characters
        expect(tryPresence(a, { toJSON: () => ({ v: Array(1990).fill(1) }) })).toBe('taken');
        // a small typed array is written as its members, as before
        expect(tryPresence(a, { toJSON: () => ({ t: new Uint8Array(3) }) })).toBe('taken');
        // null is one character under any limit
        expect(tryPresence(a, { toJSON: () => null })).toBe('taken');
        // what a toJSON throws is thrown, as before
        expect(tryPresence(a, { toJSON: () => { throw new Error('from toJSON'); } })).toBe('from toJSON');
    });
});

describe("R20P-B4: reviewer B's killers of Q06, Q08, Q11 (B's sc20.ts)", () => {
    it("Q06: the stop's own shut() and the one the end of its step does again let a RangeError of clearTimeout out; the third finishes, the editor's registration is let go of", async () => {
        const w = world();
        const base = w.clock;
        let deep = false;
        const clock = {
            now: () => base.now(),
            setTimeout: (f: () => void, ms: number) => base.setTimeout(f, ms),
            clearTimeout: (h: unknown) => {
                if (deep) throw overflow();
                return base.clearTimeout(h as never);
            },
        };
        class E extends ModelEditor {
            released = 0;
            override onDirty(cb: () => void): () => void {
                const off = super.onDirty(cb);
                return () => {
                    if (deep) throw overflow();
                    this.released++;
                    off();
                };
            }
        }
        const ed = new E(emptyBook());
        const a = w.mk('A', ed, { clock });
        a.session.start();
        await w.run(4);
        ed.local(cell('m_1'));
        const calls: string[] = [];
        let returned: string[] = [];
        for (let i = 0; i < 3; i++) {
            deep = i === 0;
            try {
                const l = a.session.close();
                calls.push('returned');
                returned = [...returned, ...marksOf([...l.discarded, ...l.uncertain])];
            } catch (e) {
                calls.push(`threw ${(e as Error).name}`);
            }
            deep = false;
        }
        expect(calls).toEqual(['threw RangeError', 'returned', 'returned']);
        expect(returned).toEqual(['m_1']);
        expect(ed.released).toBe(1);
        expect(a.session.phase).toBe('closed');
    });

    // 05 REQ-P60 (round 29): the values a copy refused stay refused when the copy throws (07 REQ-C109), the rule runs once
    // for each (`ruled`): at the end of the first step, and not again when the next copy refuses it again
    it('Q08: a copy put back leaves the values refused before it: the `then` of a thenable that is no operation runs once, at the end of the step', async () => {
        const w = world();
        const ed = new Scripted(emptyBook());
        const a = w.mk('A', ed);
        a.session.start();
        await w.run(4);
        let thens = 0;
        const thenable = { then: () => void thens++ };
        let wThrew = 0;
        let bThrew = 0;
        const wOp = { toJSON: () => (wThrew++ === 0 ? (() => { throw overflow(); })() : cell('m_w', 2, 0)) };
        const bOp = { toJSON: () => (bThrew++ === 0 ? (() => { throw overflow(); })() : cell('m_b', 3, 0)) };
        ed.script.push(() => [cell('m_good', 1, 0), thenable, wOp]);
        const r1 = hostCall(() => a.session.pump());
        const afterFirst = thens;
        ed.script.push(() => [bOp]);
        const r2 = hostCall(() => a.session.pump());
        const afterSecond = thens;
        await w.run(6);
        const left = a.session.close();
        const history = await w.history();
        const reported = marksOf([...left.discarded, ...left.uncertain]);
        expect([r1, r2]).toEqual(['threw RangeError', 'threw RangeError']);
        expect(afterFirst).toBe(1);
        expect(afterSecond).toBe(1);
        expect(thens).toBe(1);
        for (const m of ['m_good', 'm_w', 'm_b']) expect([...history, ...reported].filter((x) => x === m)).toHaveLength(1);
    });

    it('Q11: an element that ran out of the stack in the copy three times is refused and given the rule once (its `then` runs), told as CAPTURE_FAILED', async () => {
        const w = world();
        const ed = new Scripted(emptyBook());
        const a = w.mk('A', ed);
        a.session.start();
        await w.run(4);
        let thens = 0;
        const x = {
            then: () => void thens++,
            toJSON: () => {
                throw overflow();
            },
        };
        const calls: string[] = [];
        const seen: number[] = [];
        for (let i = 0; i < 4; i++) {
            if (i === 0) ed.script.push(() => [x]);
            calls.push(hostCall(() => a.session.pump()));
            seen.push(thens);
        }
        await w.run(4);
        a.session.close();
        expect(calls).toEqual(['threw RangeError', 'threw RangeError', 'returned', 'returned']);
        expect(seen).toEqual([0, 0, 1, 1]);
        expect(thens).toBe(1);
        expect(a.errors.map((e) => e.code)).toEqual(['CAPTURE_FAILED']);
    });
});
