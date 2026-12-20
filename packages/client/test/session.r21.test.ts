/**
 * Round 21 of the protocol review (docs/reviews/2026-12-13-r21-triage-protocol.md), the session:
 *
 * - R21P-B1 (07 REQ-C71, 10 LIM-182 (2), 08 INV-10): round 20's `stackOut` checked the message in an arrow function inside
 *   `attempt`. Its first call compiled it, and at the stack's end the compiling ran out of stack: `attempt` caught that,
 *   `stackOut` said "not the stack", and a legal edit was no operation at the first copy, only in the text of
 *   CAPTURE_FAILED (reviewer B's p4-own-cold: 3 depths of 121, the first time in a process). Only intrinsics run inside its
 *   guard now. The first `describe` of this file runs before anything else here has made the session copy an element that
 *   threw, so that the check is as cold as B's.
 * - R21P-B2: `instanceof RangeError` took only this realm's: a `toJSON` made in a `vm` context (an iframe) that ran the
 *   stack out threw that realm's RangeError (B's p4-foreign-realm: 88 to 110 depths of 121). A RangeError of any realm is
 *   now, by its prototype's own `name`.
 * - R21P-B5: reviewer B's killers of T02, T03, T04, T06 (B's k21.test.ts), adapted to round 21's rule (one more case: a
 *   subclass of RangeError is not the engine's either).
 * - R21P-A1 (07 REQ-C80): `setPresence` of a diamond with long keys is refused as too large at once (reviewer A's b3), not
 *   the engine's `RangeError: Invalid string length`; a cycle a `toJSON` gives is refused in REQ-C80's words, not the
 *   engine's TypeError.
 * - R21P-B4 (07 REQ-C80): a typed array with a `toJSON` is what that gives (reviewer B's p6), a Buffer is its elements still.
 * - QB4 (07 REQ-C72): `families` given as a revoked Proxy is the session's RangeError (R21P-A3's `familiesOf`).
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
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
        session.on('resync', (i) => void lost.push({ discarded: i.discarded, uncertain: i.uncertain }));
        session.on('stopped', (i) => void lost.push({ discarded: i.discarded, uncertain: i.uncertain }));
        session.on('error', (e) => void errors.push(e));
        return { session, editor, lost, errors };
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

/** reviewer B's deep.mjs: run code near the real end of the stack, the room left measured with the function the call is made through */
function eat(d: number, m: number, leaf: () => void): void {
    if (d < m) return eat(d + 1, m, leaf);
    leaf();
}
function fits(m: number): boolean {
    try {
        eat(0, m, () => {});
        return true;
    } catch {
        return false;
    }
}
function room(): number {
    for (let i = 0; i < 30; i++) fits(2000);
    let lo = 0;
    let hi = 1_000_000;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (fits(mid)) lo = mid;
        else hi = mid;
    }
    return lo;
}
/** `fn` with `slack` frames of `eat` left on the stack */
function atDepth(slack: number, fn: () => unknown): { value: unknown } | { error: unknown } | { outer: true } {
    const r = room();
    let out: { value: unknown } | { error: unknown } | undefined;
    try {
        eat(0, Math.max(0, r - slack), () => {
            try {
                out = { value: fn() };
            } catch (e) {
                out = { error: e };
            }
        });
    } catch {
        // the stack ran out before `fn` was called
    }
    return out ?? { outer: true };
}

/**
 * reviewer B's p4-foreign-realm: at each depth a new world whose editor hands over, in the final flush close() asks for,
 * one legal edit whose `toJSON` recurses `deep` levels (made in this realm or in a `vm` context) before it gives the
 * operation; close() is called at `slack` frames from the stack's end, then on a shallow stack until it returns (at most
 * three more times). A depth where the editor handed the edit over and it is in no Lost, not committed and not in a
 * listener's account is a loss
 */
async function scan(kind: 'own' | 'foreign', from: number, to: number, deep = 800): Promise<{ depths: number; handed: number; lost: number[] }> {
    const ctx = vm.createContext({});
    const foreignToJSON = vm.runInContext('(function (op, n) { function rec(k) { return k > 0 ? rec(k - 1) : op; } return function toJSON() { return rec(n); }; })', ctx) as (op: Op, n: number) => () => Op;
    const ownRec = (n: number, op: Op): Op => (n > 0 ? ownRec(n - 1, op) : op);
    const good = cell('m_good');
    const lost: number[] = [];
    let handed = 0;
    for (let slack = from; slack <= to; slack++) {
        const w = world();
        let gave = false;
        let armed = false;
        class E extends ModelEditor {
            override flush(final: boolean): Op[] {
                if (armed && final) {
                    armed = false;
                    const out = [kind === 'foreign' ? { toJSON: foreignToJSON(good, deep) } : { toJSON: () => ownRec(deep, good) }];
                    gave = true;
                    return out as never;
                }
                return super.flush(final);
            }
        }
        const a = w.mk('A', new E(emptyBook()));
        a.session.start();
        await w.run(4);
        armed = true;
        const got: string[] = [];
        const r = atDepth(slack, () => a.session.close());
        if ('value' in r) got.push(...marksOf([...(r.value as Lost).discarded, ...(r.value as Lost).uncertain]));
        for (let i = 0; i < 3 && got.length === 0; i++) {
            try {
                const l = a.session.close();
                got.push(...marksOf([...l.discarded, ...l.uncertain]));
            } catch {
                // thrown again: the next close() takes it
            }
        }
        if (!gave) continue;
        handed++;
        const heard = a.lost.flatMap((l) => marksOf([...l.discarded, ...l.uncertain]));
        if (!got.includes('m_good') && !heard.includes('m_good') && !(await w.history()).includes('m_good')) lost.push(slack);
    }
    return { depths: to - from + 1, handed, lost };
}

describe('R21P-B1 / 07 REQ-C71, 08 INV-10: the first copy in this file that runs out of the real stack is copied again (cold: nothing before it here)', () => {
    it("reviewer B's p4-own-cold: close() at 400 to 700 frames from the stack's end, an element whose toJSON (this realm's) recurses 800 levels: the edit is in an account at every depth", async () => {
        const t = cpuMs();
        const r = await scan('own', 400, 700);
        console.log(`R21P-B1 (cold): ${r.depths} depths, ${r.handed} with the edit handed over, lost at ${r.lost.length ? r.lost.join(', ') : 'none'} (${(cpuMs() - t).toFixed(0)} ms of thread CPU)`);
        expect(r.handed).toBeGreaterThan(100);
        expect(r.lost).toEqual([]);
    });
});

describe('R21P-B2 / 07 REQ-C71: the stack running out in another realm is the stack running out', () => {
    it("reviewer B's p4-foreign-realm: the same with a toJSON made in a vm context: the edit is in an account at every depth", async () => {
        const t = cpuMs();
        const r = await scan('foreign', 400, 700);
        console.log(`R21P-B2 (another realm): ${r.depths} depths, ${r.handed} with the edit handed over, lost at ${r.lost.length ? r.lost.length + ' depths' : 'none'} (${(cpuMs() - t).toFixed(0)} ms of thread CPU)`);
        expect(r.handed).toBeGreaterThan(100);
        expect(r.lost).toEqual([]);
    });

    it("another realm's RangeError with the engine's text, thrown by an element's toJSON, is copied again as this realm's is: close() lets the first two out, the third returns the edits", async () => {
        const w = world();
        const a = w.mk('A', new Scripted(emptyBook()));
        a.session.start();
        await w.run(4);
        const foreign = vm.runInContext(`(function () { return new RangeError(${JSON.stringify(STACK)}); })`, vm.createContext({})) as () => unknown;
        expect(foreign() instanceof RangeError).toBe(false);
        let left = 2;
        const op = cell('m_deep');
        a.editor.script.push((final) => (final ? [cell('m_good'), { toJSON: () => (left-- > 0 ? (() => { throw foreign(); })() : op) }] : []));
        const calls: string[] = [];
        const returned: string[] = [];
        for (let i = 0; i < 3; i++) {
            try {
                const l = a.session.close();
                calls.push('returned');
                returned.push(...marksOf([...l.discarded, ...l.uncertain]));
            } catch (e) {
                calls.push(`threw ${String(Object.getPrototypeOf(e)?.name)}`);
            }
        }
        expect(calls).toEqual(['threw RangeError', 'threw RangeError', 'returned']);
        expect(returned).toEqual(['m_good', 'm_deep']);
        expect(a.errors.map((e) => e.code)).toEqual([]);
    });
});

/** the final flush of close() hands over a good edit and an element whose toJSON throws `make()`; close() is called three times */
async function closeWith(make: () => unknown) {
    const w = world();
    const ed = new Scripted(emptyBook());
    const a = w.mk('A', ed);
    a.session.start();
    await w.run(4);
    ed.script.push((final) =>
        final
            ? [
                  cell('m_good'),
                  {
                      toJSON() {
                          throw make();
                      },
                  },
              ]
            : []
    );
    const calls: string[] = [];
    const returned: string[] = [];
    for (let i = 0; i < 3; i++) {
        try {
            const l = a.session.close();
            calls.push('returned');
            returned.push(...marksOf([...l.discarded, ...l.uncertain]));
        } catch (e) {
            calls.push(`threw ${typeof e}`);
        }
    }
    return { calls, returned, errors: a.errors.map((e) => e.code) };
}
const NOT_STACK_AT_ONCE = { calls: ['returned', 'returned', 'returned'], returned: ['m_good'], errors: ['CAPTURE_FAILED'] };

describe("R21P-B5: reviewer B's killers of T02, T03, T04 (07 REQ-C71, 10 LIM-182 (2)): only a RangeError with an own message that begins with the engine's text is the stack running out", () => {
    it('T02: a RangeError whose message only contains the text is any other throw: the element is no operation at once', async () => {
        expect(await closeWith(() => new RangeError(`the host's own check says: ${STACK}`))).toEqual(NOT_STACK_AT_ONCE);
    });

    it("T04: an Error that is no RangeError, with the engine's own message, is any other throw too", async () => {
        expect(await closeWith(() => new Error(STACK))).toEqual(NOT_STACK_AT_ONCE);
    });

    it('T03: a RangeError whose `message` is an accessor (host code), or inherited, is not read; round 21: a subclass of RangeError is not the engine\'s either', async () => {
        const viaGetter = () => Object.defineProperty(new RangeError('x'), 'message', { get: () => STACK, configurable: true });
        expect(await closeWith(viaGetter)).toEqual(NOT_STACK_AT_ONCE);
        class Inherited extends RangeError {}
        (Inherited.prototype as { message: string }).message = STACK;
        expect(await closeWith(() => new Inherited())).toEqual(NOT_STACK_AT_ONCE);
        class Own extends RangeError {}
        expect(await closeWith(() => new Own(STACK))).toEqual(NOT_STACK_AT_ONCE);
    });

    it('what throws inside the check is the host\'s: a revoked Proxy, a Proxy of the engine\'s RangeError whose trap throws: no operation at once', async () => {
        expect(
            await closeWith(() => {
                const r = Proxy.revocable(new RangeError(STACK), {});
                r.revoke();
                return r.proxy;
            })
        ).toEqual(NOT_STACK_AT_ONCE);
        expect(
            await closeWith(
                () =>
                    new Proxy(new RangeError(STACK), {
                        getOwnPropertyDescriptor: () => {
                            throw new Error('trap');
                        },
                    })
            )
        ).toEqual(NOT_STACK_AT_ONCE);
    });

    it("control: this realm's engine text as an own message is the stack running out: the first two close() calls throw, the third returns the edit (round 19)", async () => {
        const w = world();
        const ed = new Scripted(emptyBook());
        const a = w.mk('A', ed);
        a.session.start();
        await w.run(4);
        let left = 2;
        const op = cell('m_deep');
        ed.script.push((final) => (final ? [cell('m_good'), { toJSON: () => (left-- > 0 ? (() => { throw new RangeError(STACK); })() : op) }] : []));
        const calls: string[] = [];
        for (let i = 0; i < 3; i++) {
            try {
                a.session.close();
                calls.push('returned');
            } catch (e) {
                calls.push(`threw ${(e as Error).name}`);
            }
        }
        expect(calls).toEqual(['threw RangeError', 'threw RangeError', 'returned']);
    });
});

describe("R21P-B5: reviewer B's killer of T06 (07 REQ-C55, 10 LIM-105): a clock whose clearTimeout throws a RangeError that is not the stack running out does not cut the stop short", () => {
    it('close() returns the edit at once; "Invalid array length" from the clock is the clock\'s own, not the host\'s stack', async () => {
        const w = world();
        const base = w.clock;
        const clock = {
            now: () => base.now(),
            setTimeout: (f: () => void, ms: number) => base.setTimeout(f, ms),
            clearTimeout: () => {
                throw new RangeError('Invalid array length');
            },
        };
        const ed = new ModelEditor(emptyBook());
        const a = w.mk('A', ed, { clock });
        a.session.start();
        await w.run(4);
        ed.local(cell('m_1', 0, 0));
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
        expect(calls[0]).toBe('returned');
        expect(returned).toEqual(['m_1']);
        expect(a.session.phase).toBe('closed');
    });
});

describe('R21P-A1, R21P-B4 / 07 REQ-C80: setPresence', () => {
    const session = () => new Session({ unit: 'D', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) as never });
    const outcome = (s: Session, state: unknown): string => {
        try {
            s.setPresence(state as never);
            return 'accepted';
        } catch (e) {
            return `${(e as Error).name}: ${(e as Error).message}`;
        }
    };
    const diamond = (levels: number, ka: string, kb: string): unknown => {
        let x: unknown = 0;
        for (let i = 0; i < levels; i++) x = { [ka]: x, [kb]: x };
        return x;
    };

    it("reviewer A's b3: a diamond 10 levels deep with keys of 10^5 and 3 * 10^5 characters is refused as too large at once, not by the engine's RangeError", () => {
        const s = session();
        const t = cpuMs();
        const got = [100_000, 300_000].map((K) => outcome(s, diamond(10, 'a'.repeat(K), 'b'.repeat(K))));
        const ms = cpuMs() - t;
        expect(got).toEqual(['Error: presence state is too large', 'Error: presence state is too large']);
        expect(ms).toBeLessThan(50);
    });

    it("what JSON.stringify refuses to write is refused in REQ-C80's words: a cycle a toJSON gives, a BigInt", () => {
        const s = session();
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(outcome(s, { sel: { toJSON: () => cyclic } })).toBe('Error: presence state cannot be written as JSON: it holds a cycle or a BigInt');
        expect(outcome(s, { n: 1n })).toBe('Error: presence state cannot be written as JSON: it holds a cycle or a BigInt');
        // a plain cycle is found by the first check, as before (07 REQ-C80)
        expect(outcome(s, cyclic)).toBe('Error: presence state is nested too deeply');
    });

    it("reviewer B's p6: a typed array of 10^4 elements with a toJSON of its own is what that gives; a Buffer of 10^7 bytes is still refused at once", () => {
        const s = session();
        const typed = Object.assign(new Uint8Array(10_000), { toJSON: () => 'x' });
        expect(outcome(s, { a: typed })).toBe('accepted');
        // as the state it is a string, which the server does not take
        expect(outcome(s, typed)).toBe('Error: presence state must be an object or null');
        const t = cpuMs();
        expect(outcome(s, { b: Buffer.alloc(10_000_000) })).toBe('Error: presence state is too large');
        expect(cpuMs() - t).toBeLessThan(20);
    });
});

describe('QB4 / 07 REQ-C72, REQ-C53: families given as a value that throws when read', () => {
    it("a revoked Proxy, a trap that throws: the session's RangeError, not the engine's or the value's", () => {
        const make = (families: unknown): string => {
            try {
                new Session({ unit: 'D', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) as never, families: families as never });
                return 'made';
            } catch (e) {
                return `${(e as Error).name}: ${(e as Error).message.slice(0, 40)}`;
            }
        };
        const r = Proxy.revocable([], {});
        r.revoke();
        expect(make(r.proxy)).toBe('RangeError: Session: families must be an array of at');
        expect(make(new Proxy(['x'], { get: () => { throw new Error('trap'); } }))).toBe('RangeError: Session: families must be an array of at');
    });
});
