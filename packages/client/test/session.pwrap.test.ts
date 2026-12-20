/**
 * The wrap-up of rounds 25 and 26 of the protocol review (record docs/reviews/2026-12-15-wrapup-triage-protocol.md),
 * R26P-B2: one-line mutants of the session that survived every layer of the project's tests (`session*`, the simulation,
 * `hub.worlds*`), though the code is right. Reviewer B's killers, ported (`sb17.test.ts`, `sb40.test.ts`), and one for
 * SB22, which B left without one.
 *
 * - SB17 (07 REQ-C85): `copyHanded` puts a copy that threw back at the head of `handed`. Two flushes handed (a pump's,
 *   whose copy ran out of stack, and the final flush of a close()): put back at the tail, the report has the edits in the
 *   wrong order (`discarded` is what a host replays). The injection (the K-th host call inside `copyHanded` throws the
 *   stack's RangeError) is session.putback.r18.test.ts's, copied: it is not exported.
 * - SB40 (07 REQ-C7, §1.1): `onClose` advances `gen`. `WireHandlers.close()` may be called several times: a second call
 *   for the connection the session just lost is ignored. Without the advance it is a second loss: `attempts` counts twice
 *   and the reconnect waits a back-off, where the first one after a loss is at once.
 * - SB22 (07 REQ-C69 point 3, 10 LIM-108): what a failure's `captured` handed out is counted by position until the next
 *   load, and the count never shrinks. A sticky failure (the stack's RangeError, asked again REASKS times: REQ-C89) whose
 *   `captured` getter hands out fresh copies of 3, then 2, then 3 operations: each edit once. With the count allowed to
 *   shrink to 2, the third read takes its third element again: one edit reported twice (INV-10).
 * - SB19 (`copyHanded` not restoring `untaken`) is equivalent: the record, §R26P-B2, says why (no test can tell).
 *
 * R26P-B3 (07 REQ-C27 point 1, 05 REQ-P65): `setPresence` refused a state of MAX_PRESENCE_DEPTH levels with a Number or a
 * Boolean object or a raw JSON value at the bottom, whose text the server takes (its first check counted each as a level
 * of its own). Reviewer B's `pr1.test.ts` and the session half of `p5-boxed.mjs`: the session and the server agree.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import type { WireHandlers } from '../src/session';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { MAX_PRESENCE_DEPTH, parseClientMessage } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

/** Node 22 and later (the TypeScript library here has no declaration of it) */
const rawJSON = (JSON as unknown as { rawJSON: (text: string) => object }).rawJSON;
const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const overflow = () => new RangeError('Maximum call stack size exceeded');

/** the injection: armed around one host call */
const hook = { armed: false, K: 0, count: 0, fired: 0 };
let inside = false;
/** whether the call is made inside `copyHanded` (the stack is read; not again from inside its own reading) */
function inCopy(): boolean {
    if (inside) return false;
    inside = true;
    try {
        return /copyHanded/.test(new Error().stack ?? '');
    } finally {
        inside = false;
    }
}
const saved: [Record<string, unknown>, string, unknown][] = [];
const limit = Error.stackTraceLimit;
beforeAll(() => {
    Error.stackTraceLimit = 60;
    const protos: [object, string[]][] = [
        [Map.prototype, ['get', 'set', 'has', 'delete']],
        [WeakMap.prototype, ['get', 'set', 'has', 'delete']],
        [Set.prototype, ['add', 'has', 'delete']],
        [WeakSet.prototype, ['add', 'has', 'delete']],
    ];
    for (const [proto, names] of protos)
        for (const name of names) {
            const p = proto as Record<string, (...a: unknown[]) => unknown>;
            const orig = p[name]!;
            saved.push([p, name, orig]);
            p[name] = function (this: unknown, ...a: unknown[]) {
                if (hook.armed && inCopy()) {
                    hook.count++;
                    if (hook.count === hook.K) {
                        hook.fired++;
                        hook.armed = false;
                        throw overflow();
                    }
                }
                return orig.apply(this, a);
            };
        }
});
afterAll(() => {
    for (const [p, name, orig] of saved) p[name] = orig;
    Error.stackTraceLimit = limit;
});
/** `f` with the K-th call armed; whether `f` threw */
function armed(k: number, f: () => void): boolean {
    Object.assign(hook, { armed: true, K: k, count: 0, fired: 0 });
    try {
        f();
        return false;
    } catch {
        return true;
    } finally {
        hook.armed = false;
    }
}

async function world(editor: ModelEditor) {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
    const heard: Lost[] = [];
    session.on('resync', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('stopped', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.start();
    for (let i = 0; i < 4; i++) {
        await net.settle();
        clock.advance(1000);
    }
    await net.settle();
    expect(session.phase).toBe('live');
    const room = (await hub.peek('doc'))!;
    const returned: Lost[] = [];
    const close = () => {
        try {
            returned.push(session.close());
        } catch {
            // the next one returns it
        }
    };
    /** the accounts of each mark (reports and history) */
    const accounts = (m: string) =>
        [...heard, ...returned].flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).filter((x) => x === m).length + room.entries().flatMap((e) => marksOf(e.ops)).filter((x) => x === m).length;
    return { session, close, returned, heard: () => heard, accounts };
}

describe('R26P-B2 / 07 REQ-C85 (SB17): two handed flushes, the copy of the first cut short again: the report keeps the order of the edits', () => {
    it('x (a pump whose copy ran out of stack) then y (the final flush of the stop): x is reported before y, each once', async () => {
        let pairs = 0;
        const bad: string[] = [];
        for (let k1 = 1; k1 <= 8; k1++) {
            for (let k2 = 1; k2 <= 8; k2++) {
                const ed = new ModelEditor(emptyBook());
                const w = await world(ed);
                ed.local(cell('m_x', 0, 0));
                // the K-th call is not reached, or the overflow was absorbed by an `attempt` (10 LIM-182 (2))
                if (!armed(k1, () => w.session.pump())) continue;
                ed.local(cell('m_y', 1, 0));
                if (!armed(k2, () => w.returned.push(w.session.close()))) continue;
                pairs++;
                for (let i = 0; i < 4 && w.returned.length === 0; i++) w.close();
                for (let i = 0; i < 2; i++) w.close();
                const lists = [...w.returned, ...w.heard()].map((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]);
                for (const l of lists) if (l.includes('m_x') && l.includes('m_y') && l.indexOf('m_y') < l.indexOf('m_x')) bad.push(`K ${k1}/${k2}: reported ${l.join(',')}`);
                for (const m of ['m_x', 'm_y']) if (w.accounts(m) !== 1) bad.push(`K ${k1}/${k2}: ${m} has ${w.accounts(m)} accounts`);
            }
        }
        expect(pairs, 'some pairs of K cut both copies short').toBeGreaterThan(0);
        expect(bad).toEqual([]);
    }, 300_000);
});

describe('R26P-B2 / 07 REQ-C7, §1.1 (SB40): a second close() callback of a connection already lost changes nothing', () => {
    it('the session reconnects at once after the first (attempts was 0); the second is ignored', () => {
        const clock = new FakeClock();
        const connects: number[] = [];
        let handlers: WireHandlers | undefined;
        const welcome = JSON.stringify({ type: 'welcome', rev: 0, h: 'g', client: 'A', seq: 0, forgot: 0, role: 'writer', user: 'u', peers: [], caps: { families: [], exclusive: false }, snapshot: bookToJson(emptyBook()) });
        const session = new Session({
            unit: 'doc',
            editor: new ModelEditor(emptyBook()),
            connect: (h: WireHandlers) => {
                connects.push(clock.t);
                handlers = h;
                clock.setTimeout(() => h.open(), 0);
                return {
                    send: (raw: string) => {
                        if ((JSON.parse(raw) as { type: string }).type === 'hello') clock.setTimeout(() => h.message(welcome), 0);
                    },
                    close: () => {},
                };
            },
            clock,
            schedule: (fn: () => void) => fn(),
            random: () => 0.5,
            newKey: () => 'A',
            firstSeq: () => 0,
        } as never);
        session.start();
        clock.advance(1000);
        expect(session.phase).toBe('live');
        handlers!.close();
        // the same connection again
        handlers!.close();
        clock.advance(60);
        expect(connects.length, 'one reconnect, at once').toBe(2);
        expect(session.phase).toBe('live');
    });
});

describe('R26P-B2 / 07 REQ-C69 point 3, REQ-C89, 10 LIM-108 (SB22): the count by position of a failure\'s `captured` never shrinks before a load', () => {
    it('a sticky stack failure asked three times, its `captured` read as 3, 2, 3 fresh copies: each edit reported once', () => {
        const fresh = (n: number): Op[] => ['m_a', 'm_b', 'm_c'].slice(0, n).map((m, i) => cell(m, i, 0));
        const lengths = [3, 2, 3];
        let reads = 0;
        // the stack's RangeError (REQ-C89: no failure of the editor's; the next close() asks it again, REASKS times), thrown
        // again by every final flush, the same object; its `captured` a getter that hands out new copies of the operations
        const sticky = overflow();
        Object.defineProperty(sticky, 'captured', { get: () => fresh(lengths[Math.min(reads++, lengths.length - 1)]!) });
        class E extends ModelEditor {
            override flush(final?: boolean): Op[] {
                if (final) throw sticky;
                return super.flush(final);
            }
        }
        const clock = new FakeClock();
        const session = new Session({ unit: 'doc', editor: new E(emptyBook()), connect: () => ({ send: () => {}, close: () => {} }), clock, schedule: () => {}, random: () => 0.5, newKey: () => 'A', firstSeq: () => 0 } as never);
        session.start();
        const out: string[] = [];
        const threw: boolean[] = [];
        for (let i = 0; i < 3; i++) {
            try {
                const lost = session.close();
                out.push(...marksOf(lost.discarded), ...marksOf(lost.uncertain));
                threw.push(false);
            } catch {
                threw.push(true);
            }
        }
        // REASKS = 2: the first two close() throw the RangeError on, the third takes the three failures, in order
        expect(threw).toEqual([true, true, false]);
        expect(reads).toBe(3);
        expect(out).toEqual(['m_a', 'm_b', 'm_c']);
    });
});

describe('R26P-B3 / 07 REQ-C27 point 1, 05 REQ-P65: a presence state at the depth limit with a boxed or raw leaf: the session and the server agree', () => {
    const nested = (levels: number, leaf: unknown): Record<string, unknown> => {
        let o: unknown = leaf;
        for (let i = 0; i < levels; i++) o = { a: o };
        return o as Record<string, unknown>;
    };
    const leaves: [string, () => unknown][] = [
        ['1', () => 1],
        ['new Number(1)', () => new Number(1)],
        ['new Boolean(true)', () => new Boolean(true)],
        ['JSON.rawJSON("1")', () => rawJSON('1')],
        ['what is only shaped as a raw JSON value', () => Object.assign(Object.create(null) as object, { rawJSON: '1' })],
    ];
    for (const [name, leaf] of leaves) {
        it(`${name} under MAX_PRESENCE_DEPTH - 1 and MAX_PRESENCE_DEPTH levels (B's pr1)`, () => {
            const out: string[] = [];
            for (const levels of [MAX_PRESENCE_DEPTH - 1, MAX_PRESENCE_DEPTH]) {
                const state = nested(levels, leaf());
                const server = parseClientMessage(JSON.stringify({ type: 'presence', state }));
                const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send: () => {}, close: () => {} }), clock: new FakeClock(), schedule: (fn: () => void) => fn(), random: () => 0.5, newKey: () => 'A', firstSeq: () => 0 } as never);
                let threw = '';
                try {
                    session.setPresence(state as never);
                } catch (e) {
                    threw = (e as Error).message;
                }
                out.push(`${levels}: server ${server.ok ? 'takes' : 'refuses'}, session ${threw ? 'refuses' : 'takes'}`);
            }
            const shaped = name.startsWith('what is only');
            // the text of the shaped object is one level deeper (`{"rawJSON":"1"}`): at the limit both refuse it
            expect(out).toEqual([`${MAX_PRESENCE_DEPTH - 1}: server takes, session takes`, `${MAX_PRESENCE_DEPTH}: server ${shaped ? 'refuses' : 'takes'}, session ${shaped ? 'refuses' : 'takes'}`]);
        });
    }
});
