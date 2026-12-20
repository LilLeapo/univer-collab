/**
 * The protocol after its failed wrap-up round (record docs/reviews/2026-12-15-pw2-triage-protocol.md), RWP-B1 (07
 * REQ-C85, REQ-C103, 08 INV-10): a host's `toJSON` of an operation the editor handed out calls close() while the session
 * copies the flush (REQ-C85 allows it), and the same copy then runs out of the host's stack (REQ-C71: copied again).
 *
 * - The nested close() ran its own copy (closeNow → repay → finalFlush → unconfirmed → copyHanded), whose `finally` set the
 *   outer copy's `copying` and `marked` to null: the outer copy's element that ran out of stack was taken for no operation
 *   at once (`takeOp` read no flush), and the edit was in no account. Now a copy gives the outer copy's back.
 * - With that alone the flush is put back into `handed` of a session the nested close() closed: no flush comes any more,
 *   and the next close() owes nothing. Now the end of the step copies such a flush and reports it in a `stopped` event with
 *   the code CLOSED (as REQ-C58 does when the copy finishes); a copy there that runs out too is done again on a fresh
 *   stack (a microtask). No further call of the host's is needed.
 * - Reviewer B's in-memory variant (`fix-copying2.json`: the next close() owes `again`) is not taken: that close() takes the
 *   queues again, which the nested close() had reported (the third test: an edit in flight and one in the buffer twice).
 * - The same pattern, found by the audit: the outer copy put `refused` back to its length before it began, dropping what
 *   the nested stop's own copy had refused (a rejected promise there was nobody's: an unhandled rejection).
 *
 * The sweep (REQ-C103's property) re-enters every public method of the session from host code at every place of a copy
 * (each element's `toJSON`, the array's `length`, a failure's `captured` getter), in five flushes (a pump's, a pump's that
 * failed, a remote entry's, the first snapshot welcome's, the stop's own final flush), with the stack running out at each
 * element once or twice: every edit has exactly one account, and a session closed from inside without a close() that threw
 * has it before any further call of the host's.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import { parseClientMessage } from '@univer-collab/protocol';
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const overflow = () => new RangeError('Maximum call stack size exceeded');

/** what the hub stored: the history, whether the room is loaded or not */
class Recorded extends MemoryStorage {
    readonly log: Entry[] = [];
    override async append(unit: string, entry: Entry): Promise<void> {
        await super.append(unit, entry);
        this.log.push(entry);
    }
}

type Path = 'pump' | 'pump-failed' | 'remote' | 'welcome' | 'close';
type Method = 'close' | 'pump' | 'tick' | 'setPresence' | 'start' | 'on' | 'getters';
type Where = 0 | 1 | 2 | 'length' | 'captured';
interface Spec {
    path: Path;
    /** the method the host re-enters, once; null: none */
    method: Method | null;
    at: Where;
    /** the element whose `toJSON` throws the stack's RangeError, `outs` times in a row; null: none */
    out: number | null;
    outs: number;
    /** edits besides the three of the flush: one sent and stored, its ack held (in flight), one in the buffer */
    queued?: boolean;
    /** what the stop's own final flush hands over (once): a rejected promise among them, no operation */
    finalExtra?: () => unknown[];
}

/**
 * One world: a Hub, session A with an editor whose first flush with operations (armed) hands them out with host code
 * (each element's `toJSON`, the array's `length`, a failure's `captured`), and for `remote` a session B whose edit reaches A.
 * The accounts of each mark: committed (the room's history), and every report (events, every close() the host and the
 * nested call made).
 */
async function world(spec: Spec) {
    const clock = new FakeClock();
    const storage = new Recorded();
    const hub = new Hub({ storage, create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    let session!: Session;
    const inside: Lost[] = [];
    const returned: Lost[] = [];
    const heard: Lost[] = [];
    let closeThrew = false;
    let reentered = false;
    let outsLeft = spec.outs;
    let finalExtra = spec.finalExtra;
    const reenter = (): void => {
        if (reentered || spec.method === null) return;
        reentered = true;
        switch (spec.method) {
            case 'close':
                try {
                    inside.push(session.close());
                } catch {
                    closeThrew = true;
                }
                break;
            case 'pump':
                session.pump();
                break;
            case 'tick':
                session.tick();
                break;
            case 'setPresence':
                try {
                    session.setPresence({ cursor: 'x' });
                } catch {
                    // a state the session refuses here is no matter of this test
                }
                break;
            case 'start':
                session.start();
                break;
            case 'on':
                session.on('commit', () => {});
                break;
            case 'getters':
                void [session.phase, session.settled, session.peers.size, session.revision, session.role, session.user, session.caps, session.clientId];
                break;
        }
    };
    class Host extends ModelEditor {
        armed = false;
        /** the armed flush has handed its operations out: the stop's final flush after it is the nested one */
        out = false;
        override flush(final?: boolean): Op[] {
            const ops = super.flush(final);
            if (final && finalExtra && this.out) {
                const extra = finalExtra();
                finalExtra = undefined;
                return [...ops, ...extra] as Op[];
            }
            if (!this.armed || ops.length === 0) return ops;
            this.armed = false;
            this.out = true;
            const items = ops.map((op, k) => ({
                ...op,
                toJSON: () => {
                    if (spec.at === k) reenter();
                    if (spec.out === k && outsLeft > 0) {
                        outsLeft--;
                        throw overflow();
                    }
                    return op;
                },
            }));
            const arr = new Proxy(items, {
                get(t, p, r) {
                    if (p === 'length' && spec.at === 'length') reenter();
                    return Reflect.get(t, p, r) as unknown;
                },
            });
            if (spec.path === 'pump-failed') {
                // the editor's flush fails; what it had taken is in `captured` (04 REQ-AD59, 07 REQ-C42)
                const failure = new Error('the editor could not say what changed');
                Object.defineProperty(failure, 'captured', {
                    get: () => {
                        if (spec.at === 'captured') reenter();
                        return arr;
                    },
                });
                throw failure;
            }
            return arr as unknown as Op[];
        }
    }
    const editor = new Host(initial);
    session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
    session.on('resync', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('stopped', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    const settle = async (): Promise<void> => {
        try {
            await net.settle();
        } catch {
            // a frame's handler that let the stack's RangeError out (REQ-C85: the copy at the end of the step too)
        }
    };
    const steps = async (n: number, ms: number): Promise<void> => {
        for (let i = 0; i < n; i++) {
            await settle();
            clock.advance(ms);
        }
        await settle();
    };
    const marks = ['m_0', 'm_1', 'm_2', ...(spec.queued ? ['m_a', 'm_b'] : []), ...(spec.path === 'remote' ? ['m_r'] : [])];
    const edits = () => {
        for (let k = 0; k < 3; k++) editor.local(cell(`m_${k}`, 0, k));
    };
    let other: Session | undefined;
    let otherEditor: ModelEditor | undefined;
    if (spec.path === 'welcome') {
        // edits before the first load: the first welcome is a snapshot, whose final flush takes them (REQ-C17)
        edits();
        editor.armed = true;
    } else {
        if (spec.path === 'remote') {
            // session B, whose edit reaches A as an entry of the history: A's flush before it (07 §6.4)
            otherEditor = new ModelEditor(initial);
            other = new Session({ unit: 'doc', editor: otherEditor, connect: net.connector('B'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'B.key', firstSeq: () => 0 } as never);
            other.start();
        }
        session.start();
        await steps(4, 1000);
        expect(session.phase).toBe('live');
        if (other) expect(other.phase).toBe('live');
        if (spec.queued) {
            editor.local(cell('m_a', 2, 0));
            session.pump();
            // stored, its ack held: in flight
            await net.stepUp(net.live('A')[0]!);
            editor.local(cell('m_b', 3, 0));
            session.pump();
        }
        edits();
        editor.armed = true;
    }
    const tryClose = (n: number): void => {
        for (let i = 0; i < n; i++) {
            try {
                returned.push(session.close());
                return;
            } catch {
                // REQ-C85: a close() that threw owes the next one
                closeThrew = true;
            }
        }
    };
    // the action whose flush is copied
    switch (spec.path) {
        case 'pump':
        case 'pump-failed':
            try {
                session.pump();
            } catch {
                // REQ-C85: the RangeError goes on to the caller
            }
            break;
        case 'remote':
            otherEditor!.local(cell('m_r', 1, 0));
            other!.pump();
            await settle();
            break;
        case 'welcome':
            session.start();
            await steps(4, 1000);
            break;
        case 'close':
            tryClose(3);
            break;
    }
    // microtasks, then the network: no call of the host's
    await settle();
    const tally = () => {
        const history = storage.log.flatMap((e) => marksOf(e.ops));
        const reports = [...inside, ...returned, ...heard];
        return marks.map((m) => ({
            m,
            c: history.filter((x) => x === m).length,
            d: reports.flatMap((l) => marksOf(l.discarded)).filter((x) => x === m).length,
            u: reports.flatMap((l) => marksOf(l.uncertain)).filter((x) => x === m).length,
        }));
    };
    /** INV-10: committed once or reported discarded once; or reported uncertain once (and committed at most once) */
    const wrong = (t: ReturnType<typeof tally>) => t.filter(({ c, d, u }) => !((c + d === 1 && u === 0) || (u === 1 && d === 0 && c <= 1))).map(({ m, c, d, u }) => `${m} c${c} d${d} u${u}`);
    const closedEarly = session.phase === 'closed';
    const checked = closedEarly && !closeThrew;
    const early = checked ? wrong(tally()) : [];
    if (session.phase !== 'closed') {
        // the heartbeat copies what a copy put back (REQ-C85); the host's pump sends what waits
        await steps(4, 16_000);
        try {
            session.pump();
        } catch {
            // as above
        }
        await steps(4, 16_000);
        other?.close();
    }
    // the host's last close(), as REQ-C85 asks of one whose close() threw
    tryClose(3);
    await settle();
    return { early, late: wrong(tally()), closeThrew, closedEarly, ran: outsLeft < spec.outs, reentered, checked };
}

const name = (s: Spec) => `${s.path} ${s.method ?? '-'}@${String(s.at)} out ${s.out === null ? '-' : `${s.out}x${s.outs}`}${s.queued ? ' queued' : ''}`;

describe('RWP-B1 / 07 REQ-C85, REQ-C103, 08 INV-10: a close() from a host `toJSON` while the session copies a flush, and the copy then runs out of stack', () => {
    it("reviewer B's e1 throw-stack: the edit is reported (stopped, CLOSED) by the end of the step, with no further call", async () => {
        const w = await world({ path: 'pump', method: 'close', at: 0, out: 0, outs: 1 });
        expect(w.early).toEqual([]);
        expect(w.late).toEqual([]);
    });
    it("reviewer B's e1 two-ops: the first element's toJSON closes and returns, the next one runs out of stack", async () => {
        const w = await world({ path: 'pump', method: 'close', at: 0, out: 1, outs: 1 });
        expect(w.early).toEqual([]);
        expect(w.late).toEqual([]);
    });
    it("reviewer B's e1b throw-stack: the editor's flush failed, a toJSON in its `captured` closes and runs out of stack", async () => {
        const w = await world({ path: 'pump-failed', method: 'close', at: 0, out: 0, outs: 1 });
        expect(w.early).toEqual([]);
        expect(w.late).toEqual([]);
    });
    it('the `captured` getter closes, a later element runs out of stack: what the copy marked as taken is put back (`marked`)', async () => {
        const w = await world({ path: 'pump-failed', method: 'close', at: 'captured', out: 2, outs: 1 });
        expect(w.early).toEqual([]);
        expect(w.late).toEqual([]);
    });
    it("an edit in flight and one in the buffer, which the nested close() reported: never reported again (B's variant reported both twice)", async () => {
        const w = await world({ path: 'pump', method: 'close', at: 0, out: 0, outs: 1, queued: true });
        expect(w.early).toEqual([]);
        expect(w.late).toEqual([]);
    });
    it('the copy at the end of the step runs out of stack too: a microtask copies it on a fresh stack, with no further call', async () => {
        const w = await world({ path: 'pump', method: 'close', at: 1, out: 1, outs: 2 });
        expect(w.early).toEqual([]);
        expect(w.late).toEqual([]);
    });
    it("what the nested stop's own copy refused keeps REQ-P57's rule when the outer copy is put back: no unhandled rejection", async () => {
        const unhandled: unknown[] = [];
        const on = (r: unknown): void => void unhandled.push(r);
        process.on('unhandledRejection', on);
        try {
            const w = await world({ path: 'pump', method: 'close', at: 0, out: 0, outs: 1, finalExtra: () => [Promise.reject(new Error('refused by the stop'))] });
            // Node reports a rejection nobody handled once the microtasks after it ran: two turns of the event loop
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
            expect(w.early).toEqual([]);
            expect(w.late).toEqual([]);
            expect(unhandled.map(String)).toEqual([]);
        } finally {
            process.off('unhandledRejection', on);
        }
    });
});

describe('RWP-B1 / 07 REQ-C103 (the sweep): every public method re-entered at every place of a copy, the stack running out at every element', () => {
    const methods: Method[] = ['close', 'pump', 'tick', 'setPresence', 'start', 'on', 'getters'];
    const outs: [number | null, number][] = [[null, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2]];
    const paths: Path[] = ['pump', 'pump-failed', 'remote', 'welcome', 'close'];
    for (const path of paths) {
        it(`${path}: every edit has exactly one account; a session closed from inside has it before any further call`, async () => {
            const wheres: Where[] = path === 'pump-failed' ? [0, 1, 2, 'length', 'captured'] : [0, 1, 2, 'length'];
            const specs: Spec[] = outs.map(([out, n]) => ({ path, method: null, at: 0, out, outs: n }));
            for (const method of methods) for (const at of wheres) for (const [out, n] of outs) specs.push({ path, method, at, out, outs: n });
            const bad: string[] = [];
            let closedInside = 0;
            let ranOut = 0;
            let reentered = 0;
            let early = 0;
            const cpu0 = process.threadCpuUsage();
            for (const s of specs) {
                const w = await world(s);
                if (w.early.length) bad.push(`${name(s)}: before any further call: ${w.early.join(', ')}`);
                if (w.late.length) bad.push(`${name(s)}: at the end: ${w.late.join(', ')}`);
                if (s.method === 'close' && path !== 'close' && w.closedEarly) closedInside++;
                if (w.ran) ranOut++;
                if (w.reentered) reentered++;
                if (w.checked) early++;
            }
            const cpu = process.threadCpuUsage(cpu0);
            console.log(`REQ-C103 sweep ${path}: ${specs.length} worlds, re-entered in ${reentered}, the stack ran out in ${ranOut}, closed from inside ${closedInside} (checked before any further call: ${early}); thread CPU ${((cpu.user + cpu.system) / 1000).toFixed(0)} ms`);
            if (path !== 'close') expect(closedInside, 'the re-entered close() closed the session').toBeGreaterThan(0);
            expect(reentered, 'every re-entry was reached').toBe(specs.length - outs.length);
            expect(bad).toEqual([]);
        }, 120_000);
    }
});

describe('RWP-B2 / 05 REQ-P69, 07 REQ-C27 point 1: setPresence takes a state whose text the server takes', () => {
    it("reviewer B's d2: `{a: new Number(1)}` whose box holds 5 000 members of its own is sent as `{\"a\":1}`", async () => {
        const clock = new FakeClock();
        const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
        const net = new Net(hub);
        const session = new Session({ unit: 'doc', editor: new ModelEditor(initial), connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
        session.start();
        for (let i = 0; i < 4; i++) {
            await net.settle();
            clock.advance(1000);
        }
        expect(session.phase).toBe('live');
        const box = new Number(1) as unknown as Record<string, unknown>;
        for (let i = 0; i < 5000; i++) box[`k${i}`] = 1;
        const state = { a: box };
        expect(parseClientMessage(`{"type":"presence","state":${JSON.stringify(state)}}`).ok).toBe(true);
        expect(() => session.setPresence(state as never)).not.toThrow();
        session.close();
    });
});
