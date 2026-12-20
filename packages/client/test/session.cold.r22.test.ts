/**
 * Round 22 of the protocol review (docs/reviews/2026-12-13-r22-triage-protocol.md), reviewer A's QA8: the killer of
 * C377 (R21P-B1, 07 REQ-C71: `stackOut` runs a closure of its own through `attempt`, compiled at its first call, which can
 * run out of the stack itself) is a sweep at the real end of the stack that must be the first in its process to make the
 * session copy an element that threw (cold). In `session.r21.test.ts` it is the first `describe`, and kills C377 there
 * and alone; run after that file's other tests it finds nothing (its other sweep, then first, kills it instead). This file
 * holds that sweep alone, so it is cold whatever the order of the other files' tests: vitest runs each file in a process
 * of its own (forks, isolated). Nothing else may be added here that runs the session at the stack's end before it.
 *
 * Round 23 (reviewer B's §8.4, its q14-cold-reach): the sweep counts how the first close() ended at each depth, and asserts
 * that it ran out of the stack inside close() at some (`handed > 100` alone held for a sweep that never reached the end).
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
async function scan(kind: 'own' | 'foreign', from: number, to: number, deep = 800): Promise<{ depths: number; handed: number; lost: number[]; outer: number; threw: number; returned: number }> {
    const ctx = vm.createContext({});
    const foreignToJSON = vm.runInContext('(function (op, n) { function rec(k) { return k > 0 ? rec(k - 1) : op; } return function toJSON() { return rec(n); }; })', ctx) as (op: Op, n: number) => () => Op;
    const ownRec = (n: number, op: Op): Op => (n > 0 ? ownRec(n - 1, op) : op);
    const good = cell('m_good');
    const lost: number[] = [];
    let handed = 0;
    // round 23 (reviewer B's §8.4, its q14-cold-reach): how the first close() at each depth ended: the stack ran out before it
    // was called (`outer`), it threw (it ran out inside), or it returned. `handed` alone did not show that the sweep reached the
    // stack's end: a sweep that stayed shallow hands the edit over at every depth too
    let outer = 0;
    let threw = 0;
    let returned = 0;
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
        if ('outer' in r) outer++;
        else if ('error' in r) threw++;
        else returned++;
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
    return { depths: to - from + 1, handed, lost, outer, threw, returned };
}

describe('R21P-B1 / 07 REQ-C71, 08 INV-10, QA8 (round 22): the first copy in this process that runs out of the real stack is copied again (cold: alone in its file)', () => {
    it("reviewer B's p4-own-cold: close() at 400 to 700 frames from the stack's end, an element whose toJSON (this realm's) recurses 800 levels: the edit is in an account at every depth", async () => {
        const t = cpuMs();
        const r = await scan('own', 400, 700);
        console.log(`R21P-B1 (cold, its own file): ${r.depths} depths (close() not called ${r.outer}, threw ${r.threw}, returned ${r.returned}), ${r.handed} with the edit handed over, lost at ${r.lost.length ? r.lost.join(', ') : 'none'} (${(cpuMs() - t).toFixed(0)} ms of thread CPU)`);
        expect(r.handed).toBeGreaterThan(100);
        // round 23 (B's §8.4): the sweep crossed the stack's end: close() ran out of the stack inside at some depths (B's q14: 192
        // of 301), and was called at others
        expect(r.threw, "close() ran out of the stack inside it at some depths").toBeGreaterThanOrEqual(10);
        expect(r.lost).toEqual([]);
    });
});
