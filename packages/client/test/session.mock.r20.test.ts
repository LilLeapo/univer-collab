/**
 * Round 20 of the protocol review (docs/reviews/2026-12-13-r20-triage-protocol.md), the session's copy (07 REQ-C71) with
 * two helpers it calls replaced (vi.mock; its own file, as the mock holds for the whole file):
 *
 * - R20P-B4: reviewer B's killers of Q15 and Q17 (B's k20c.test.ts): the stack running out in `parseWritten` (the fault
 *   carries the error) or at the call of `validateOp` (02 REQ-M52: it never throws, so a throw there is the host's) is the
 *   host's stack running out: the flush is put back and copied again by the next step, the edit is committed.
 * - R20P-B1 (B's QB2): the same with a RangeError that is not the stack running out (05's "nested deeper than 128
 *   levels" of the second reading, "Invalid array length" from the call): the element is no operation at once
 *   (CAPTURE_FAILED counts it), the pump throws nothing. Round 19 copied it twice more.
 */
import type { Op } from '@univer-collab/ot';
import { describe, expect, it, vi } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const hooks = vi.hoisted(() => ({ validate: null as Error | null, parse: null as Error | null }));
vi.mock('@univer-collab/ot', async (importOriginal) => {
    const real = await importOriginal<typeof import('@univer-collab/ot')>();
    return {
        ...real,
        validateOp: (...a: Parameters<typeof real.validateOp>) => {
            const e = hooks.validate;
            if (e) {
                hooks.validate = null;
                throw e;
            }
            return real.validateOp(...a);
        },
    };
});
vi.mock('@univer-collab/protocol', async (importOriginal) => {
    const real = await importOriginal<typeof import('@univer-collab/protocol')>();
    return {
        ...real,
        parseWritten: (t: string) => {
            const error = hooks.parse;
            if (error) {
                hooks.parse = null;
                return { fault: `is not read back as written (${error.message})`, error };
            }
            return real.parseWritten(t);
        },
    };
});

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));

async function once(arm: 'validate' | 'parse', error: Error) {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const editor = new ModelEditor(emptyBook());
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'A.key', firstSeq: () => 0 } as never);
    const errors: string[] = [];
    const msgs: string[] = [];
    const told: string[] = [];
    session.on('error', (e) => void (errors.push(e.code), msgs.push(e.msg)));
    session.on('resync', (i) => void told.push(...marksOf([...i.discarded, ...i.uncertain])));
    const run = async (rounds: number) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(1000);
        }
        await net.settle();
    };
    session.start();
    await run(4);
    editor.local(cell('m_a'));
    hooks[arm] = error;
    let first = 'returned';
    try {
        session.pump();
    } catch (e) {
        first = `threw ${(e as Error).name}`;
    }
    const fired = hooks[arm] === null;
    hooks[arm] = null;
    session.pump();
    await run(6);
    const room = await hub.peek('doc');
    const history = room ? room.entries().flatMap((e) => marksOf(e.ops)) : [];
    const left = session.close();
    return { first, fired, history, errors, msgs, told, reported: marksOf([...left.discarded, ...left.uncertain]) };
}

describe("R20P-B4: reviewer B's killers Q15, Q17: a stack RangeError out of a helper the copy calls is the host's stack running out", () => {
    for (const arm of ['validate', 'parse'] as const) {
        it(`${arm === 'validate' ? 'Q17: validateOp' : 'Q15: parseWritten'} gives the stack running out once: the flush is put back (the pump throws), copied again by the next one: committed, nothing told`, async () => {
            const r = await once(arm, new RangeError('Maximum call stack size exceeded'));
            expect(r.fired).toBe(true);
            expect(r.first).toBe('threw RangeError');
            expect(r.errors).toEqual([]);
            expect(r.history).toEqual(['m_a']);
            expect(r.reported).toEqual([]);
        });
    }
});

describe("R20P-B1 / 07 REQ-C71 (reviewer B's QB2): a RangeError there that is not the stack running out makes the element no operation at once", () => {
    const cases: ['validate' | 'parse', string][] = [
        ['parse', 'the text is nested deeper than 128 levels'],
        ['parse', 'Invalid string length'],
        ['validate', 'Invalid array length'],
    ];
    for (const [arm, message] of cases) {
        it(`${arm === 'validate' ? 'validateOp throws' : 'parseWritten gives'} RangeError "${message}": the pump throws nothing, CAPTURE_FAILED counts the element, never committed`, async () => {
            const r = await once(arm, new RangeError(message));
            expect(r.fired).toBe(true);
            expect(r.first).toBe('returned');
            expect(r.errors).toEqual(['CAPTURE_FAILED']);
            expect(r.msgs[0]).toContain('1 of 1 elements');
            expect(r.msgs[0]).toContain(message);
            // an element that is no operation is no edit anybody can report: it is counted in the message (REQ-C71)
            expect(r.told).toEqual([]);
            expect(r.history).toEqual([]);
            expect(r.reported).toEqual([]);
        });
    }
});
