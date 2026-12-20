/**
 * Round 27 of the protocol review (docs/reviews/2026-12-15-r27-triage-protocol.md), the session (07 REQ-C103, 08 INV-10):
 * - R27P-A4: reviewer A's one-line mutants of REQ-C103 that every session test survived: MS3 (a put-back flush of one
 *   operation not reported), MS6 (the end of the step returns after the report: the put-back flush's own refused promise
 *   gets no handler), MS7 (an inner copy's RECOPIES charged to the outer flush). Their killers: A's m3-single, m2-refusing
 *   and the point form of A's s1-reentry world `inner: 'stack1'`.
 * - R27P-A1 (REQ-C103 point 2) and A's doubt QA1: the fallback of the end of the step is queued through the intrinsic
 *   `then`, not the global `queueMicrotask`, which a host or a test's fake timers may replace (A's m1-microtask: with a
 *   `queueMicrotask` that does nothing the edits waited for the host's next call; one that throws replaced the host's
 *   RangeError with its own). The cold case at the real end of the stack is `session.cold.p27.test.ts`.
 * - R27P-A3 (10 LIM-182 (2), REQ-C103 point 4): on the closed session one host call spends RECOPIES when the host's own
 *   code throws the stack's RangeError three times (the outer copy, the end of the step's, the fallback's): the element is
 *   then no operation, and nothing is told (REQ-C84). The behaviour LIM-182 (2) now names, pinned. Round 28 (reviewer A's
 *   R28P-A5, 07 REQ-C71): RECOPIES is counted once a step, so the copy at the end of the host's step is not counted, and
 *   the element is no operation in the third step (the second fallback) when its `toJSON` throws every time; three throws
 *   leave it an operation, reported by the second fallback.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const STACK = 'Maximum call stack size exceeded';
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));
const nameOf = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message.slice(0, 60)}` : String(e));
const lostMarks = (l: Lost): string[] => [...marksOf(l.discarded), ...marksOf(l.uncertain)];

/** atomic, as ModelEditor's: an entry of the script is used up only once its result is in hand */
class Scripted extends ModelEditor {
    script: ((final: boolean) => unknown)[] = [];
    override flush(final: boolean): never {
        const f = this.script[0];
        const out = f ? f(final) : super.flush(final);
        if (f) this.script.shift();
        return out as never;
    }
}

/** reviewer A's lib.ts world: a real Hub, the testkit's Net and FakeClock, session A with a scripted editor, live */
async function live() {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ storage, create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const ed = new Scripted(emptyBook());
    const session = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'A.key', firstSeq: () => 0 } as never);
    const heard: string[] = [];
    const events: string[] = [];
    const errors: string[] = [];
    session.on('resync', (i) => void heard.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
    session.on('stopped', (i) => {
        heard.push(...marksOf(i.discarded), ...marksOf(i.uncertain));
        events.push(`stopped(${i.code}:${[...marksOf(i.discarded), ...marksOf(i.uncertain)].join('+')})`);
    });
    session.on('phase', (p) => void events.push(`phase(${p})`));
    session.on('error', (e) => void errors.push(`${e.code}${e.fatal ? ' (fatal)' : ''}`));
    const run = async (rounds = 10) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(1000);
        }
        await net.settle();
    };
    session.start();
    await run(4);
    /** the marks committed: in the stored document or the loaded room */
    const history = async (): Promise<string[]> => {
        const room = await hub.peek('doc');
        const stored = await storage.load('doc');
        const text = `${room ? JSON.stringify(bookToJson(room.state())) : ''} ${stored ? JSON.stringify(stored) : ''}`;
        return [...new Set([...text.matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!))];
    };
    const accounts = async (marks: string[], returned: Lost[]): Promise<Record<string, number>> => {
        const all = [...(await history()), ...heard, ...returned.flatMap(lostMarks)];
        return Object.fromEntries(marks.map((m) => [m, all.filter((x) => x === m).length]));
    };
    return { session, ed, heard, events, errors, run, accounts };
}

describe('R27P-A4 / 07 REQ-C103: the killers of reviewer A\'s MS3, MS6 and MS7', () => {
    it("MS3 (reviewer A's m3-single): a put-back flush of ONE operation, whose own toJSON closes and then runs out of the stack once or twice, is reported with no further call of the host's", async () => {
        const wrong: string[] = [];
        for (const T of [1, 2]) {
            const x = await live();
            const closes: Lost[] = [];
            let calls = 0;
            let thrown = 0;
            const op = {
                toJSON: () => {
                    calls++;
                    if (calls === 1) closes.push(x.session.close());
                    if (thrown < T) {
                        thrown++;
                        throw new RangeError(STACK);
                    }
                    return cell('m_a', 1, 0);
                },
            };
            x.ed.script.push(() => [op], () => [cell('m_c', 3, 0)]);
            let pumped = 'returned';
            try {
                x.session.pump();
            } catch (e) {
                pumped = nameOf(e);
            }
            await yieldNow();
            await yieldNow();
            await x.run(2);
            const acc = await x.accounts(['m_a', 'm_c'], closes);
            for (const [m, n] of Object.entries(acc)) if (n !== 1) wrong.push(`T=${T}: ${m}=${n} (pump ${pumped}; events ${x.events.join(' ')})`);
            // the one edit is the stop's report, after `closed` (REQ-C58, REQ-C84)
            if (!x.events.includes('stopped(CLOSED:m_a)')) wrong.push(`T=${T}: no stopped(CLOSED:m_a) (events ${x.events.join(' ')})`);
        }
        expect(wrong).toEqual([]);
    });

    describe("MS6 (reviewer A's m2-refusing): the put-back flush's own refused promise gets REQ-P57's rule (05 REQ-P60), however the copies nest", () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (r: unknown): void => void unhandled.push(r);
        beforeAll(() => void process.on('unhandledRejection', onUnhandled));
        afterAll(() => void process.off('unhandledRejection', onUnhandled));
        it('no rejection nobody handles, and each edit once', async () => {
            const wrong: string[] = [];
            for (const T of [0, 1, 2])
                for (const finalKind of ['array', 'value'] as const)
                    for (const order of ['after', 'before'] as const) {
                        const tag = `T=${T}/${finalKind}/${order}`;
                        const before = unhandled.length;
                        const x = await live();
                        const closes: Lost[] = [];
                        let op0calls = 0;
                        let thrown = 0;
                        const P1 = Promise.reject(new Error(`P1 ${tag}`));
                        const op0 = {
                            toJSON: () => {
                                if (++op0calls === 1) closes.push(x.session.close());
                                return cell('m_a', 1, 0);
                            },
                        };
                        const op1 = {
                            toJSON: () => {
                                if (thrown < T) {
                                    thrown++;
                                    throw new RangeError(STACK);
                                }
                                return cell('m_b', 2, 0);
                            },
                        };
                        x.ed.script.push(
                            () => (order === 'after' ? [op0, P1, op1] : [P1, op0, op1]),
                            () => (finalKind === 'array' ? [Promise.reject(new Error(`P2 ${tag}`)), cell('m_c', 3, 0)] : Promise.reject(new Error(`P3 ${tag}`)))
                        );
                        try {
                            x.session.pump();
                        } catch {
                            // the stack's RangeError, given back to the host (REQ-C85)
                        }
                        for (let i = 0; i < 3; i++) await yieldNow();
                        await x.run(2);
                        const later: Lost[] = [];
                        later.push(x.session.close());
                        for (let i = 0; i < 4; i++) await yieldNow();
                        const acc = await x.accounts(['m_a', 'm_b', ...(finalKind === 'array' ? ['m_c'] : [])], [...closes, ...later]);
                        for (const [m, n] of Object.entries(acc)) if (n !== 1) wrong.push(`${tag}: ${m}=${n}`);
                        const un = unhandled.slice(before).map(nameOf);
                        if (un.length) wrong.push(`${tag}: unhandled ${un.join(' | ')}`);
                    }
            expect(wrong).toEqual([]);
        });
    });

    it("MS7 (reviewer A's s1-reentry, inner 'stack1'): the copy of the nested stop's final flush that runs out of the stack counts against that flush, not the outer one: an outer element that runs out once afterwards is copied again", async () => {
        const x = await live();
        const closes: Lost[] = [];
        const threw: string[] = [];
        let op0calls = 0;
        let op1thrown = 0;
        let n0thrown = 0;
        const op0 = {
            toJSON: () => {
                if (++op0calls === 1) {
                    try {
                        closes.push(x.session.close());
                    } catch (e) {
                        threw.push(`nested close() ${nameOf(e)}`);
                        throw e;
                    }
                }
                return cell('m_e0', 3, 0);
            },
        };
        const op1 = {
            toJSON: () => {
                if (op0calls > 1 && op1thrown < 1) {
                    op1thrown++;
                    throw new RangeError(STACK);
                }
                return cell('m_e1', 4, 0);
            },
        };
        const n0 = {
            toJSON: () => {
                if (n0thrown < 1) {
                    n0thrown++;
                    throw new RangeError(STACK);
                }
                return cell('m_n0', 3, 2);
            },
        };
        x.ed.script.push(() => [op0, op1], () => [n0]);
        try {
            x.session.pump();
        } catch (e) {
            threw.push(`pump ${nameOf(e)}`);
        }
        // the nested close() threw (its copy of the final flush ran out once): the host's close(), until it returns (LIM-182 (1))
        for (let i = 0; i < 4; i++) {
            try {
                closes.push(x.session.close());
                break;
            } catch (e) {
                threw.push(`close ${nameOf(e)}`);
            }
        }
        await yieldNow();
        await x.run(2);
        const acc = await x.accounts(['m_e0', 'm_e1', 'm_n0'], closes);
        expect([op1thrown, n0thrown], 'each element ran out of the stack once').toEqual([1, 1]);
        expect(acc, `threw: ${threw.join('; ')}; errors ${x.errors.join(',')}`).toEqual({ m_e0: 1, m_e1: 1, m_n0: 1 });
    });
});

describe("R27P-A1 / 07 REQ-C103 point 2, reviewer A's doubt QA1: the end of the step's fallback does not use the global queueMicrotask", () => {
    for (const kind of ['does nothing', 'throws', 'runs at once'] as const) {
        it(`a host whose queueMicrotask ${kind}: an edit whose copy at the end of the step runs out of the stack too is reported before the host's next call, and pump() throws the stack's RangeError`, async () => {
            const x = await live();
            const closes: Lost[] = [];
            let op0calls = 0;
            let thrown = 0;
            const op0 = {
                toJSON: () => {
                    if (++op0calls === 1) closes.push(x.session.close());
                    return cell('m_a', 1, 0);
                },
            };
            const op1 = {
                toJSON: () => {
                    if (thrown < 2) {
                        thrown++;
                        throw new RangeError(STACK);
                    }
                    return cell('m_b', 2, 0);
                },
            };
            x.ed.script.push(() => [op0, op1], () => [cell('m_c', 3, 0)]);
            const real = globalThis.queueMicrotask;
            let replacedCalls = 0;
            globalThis.queueMicrotask = (fn: () => void): void => {
                replacedCalls++;
                if (kind === 'throws') throw new Error('the host\'s queueMicrotask threw');
                if (kind === 'runs at once') fn();
            };
            let pumped = 'returned';
            try {
                x.session.pump();
            } catch (e) {
                pumped = nameOf(e);
            } finally {
                globalThis.queueMicrotask = real;
            }
            const inCall = [...x.events];
            await yieldNow();
            await x.run(2);
            const acc = await x.accounts(['m_a', 'm_b', 'm_c'], closes);
            expect(pumped).toBe(`RangeError: ${STACK}`);
            // reported after the call, by the fallback (both copies of the call ran out), not inside it
            expect(inCall).not.toContain('stopped(CLOSED:m_a+m_b)');
            expect(x.events).toContain('stopped(CLOSED:m_a+m_b)');
            expect(acc).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
            expect(replacedCalls, "the session did not call the host's queueMicrotask").toBe(0);
        });
    }
});

describe('R27P-A3 / 10 LIM-182 (2), 07 REQ-C103 point 4, REQ-C105: on the closed session one host call spends RECOPIES', () => {
    /** T: how many times op1's toJSON throws the stack's RangeError; GUARD: it stops throwing after that many calls (a bound on the count, not a timeout: 07 REQ-C71's RECOPIES done away with would copy for ever, in microtasks) */
    async function closedSpend(T: number) {
        const GUARD = 50;
        const x = await live();
        const closes: Lost[] = [];
        let op0calls = 0;
        let calls = 0;
        const op0 = {
            toJSON: () => {
                if (++op0calls === 1) closes.push(x.session.close());
                return cell('m_a', 1, 0);
            },
        };
        const op1 = {
            toJSON: () => {
                if (++calls <= T && calls < GUARD) throw new RangeError(STACK);
                return cell('m_b', 2, 0);
            },
        };
        x.ed.script.push(() => [op0, op1], () => [cell('m_c', 3, 0)]);
        expect(() => x.session.pump()).toThrow(STACK);
        await yieldNow();
        await x.run(2);
        // a later close() has nothing (the stop took the queues; the put-back flush was copied by the fallback)
        closes.push(x.session.close());
        const acc = await x.accounts(['m_a', 'm_b', 'm_c'], closes);
        return { x, calls, acc };
    }

    it("reviewer A's m1-microtask, an element whose toJSON throws the stack's RangeError itself every time: no operation in the third step (the host's, whose end copies it uncounted, then two fallbacks), and nothing is told (REQ-C84); the other edits have their accounts", async () => {
        const { x, calls, acc } = await closedSpend(Infinity);
        expect(calls, "the host's step (twice: the copy and its end, uncounted), the first fallback (counted second), the second fallback (no operation)").toBe(4);
        expect(acc).toEqual({ m_a: 1, m_b: 0, m_c: 1 });
        expect(x.errors, 'no CAPTURE_FAILED after closed').toEqual([]);
        expect(x.events.filter((e) => e.startsWith('stopped')), 'm_a by the second fallback, m_c by the nested close()').toEqual(['stopped(CLOSED:m_a)']);
    });

    it("R28P-A5: with M1_T3 (three throws) the element is still an operation: the second fallback copies it, and it is reported with m_a", async () => {
        const { x, calls, acc } = await closedSpend(3);
        expect(calls, 'three throws, then the copy of the second fallback').toBe(4);
        expect(acc).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
        expect(x.errors).toEqual([]);
        expect(x.events.filter((e) => e.startsWith('stopped'))).toEqual(['stopped(CLOSED:m_a+m_b)']);
    });
});
