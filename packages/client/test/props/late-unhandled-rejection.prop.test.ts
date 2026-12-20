/**
 * The refused values of a stop whose clean-up threw (family "unhandled-rejection": R29P-B1).
 *
 * - LU1, 05 REQ-P60 (round 29), REQ-P51, 07 REQ-C65, 08 INV-10: a session stopped by the host's close() or by a fatal
 *   frame, whose editor's final flush hands over values the session refuses (rejected promises, a promise rejected with
 *   a rejected promise, thenables that reject, fulfilled promises; among the operations, or as the whole of what it
 *   returns), while the clock's `clearTimeout` throws (the stack's RangeError, which makes the stop's clean-up throw
 *   and be done again later, or a plain Error) a generated number of times: no rejection is ever left unhandled at the
 *   end of a turn of the event loop, however many turns the host waits before it calls close() again; once a close()
 *   returned, the session is closed and every edit is committed or reported once; nothing reaches a timer, the
 *   transport or the scheduler.
 *
 * Generated: the stop (close() or a fatal frame of each fatal code), the refused values and where they sit, from which
 * final flush they come, the clock's throws (which call, how many, which kind), the edits before the stop (some sent,
 * some still in the editor), the schedule, a peer, the turns the host waits between its calls of close().
 *
 * Harness: the session batch's `World` (MemoryStorage, the in-memory `Net`, a real `Hub`, fake clocks); the editor's
 * final flushes wrapped on the instance (`World.editor.flush`), the clock's calls through the world's own hook; the
 * process's `unhandledRejection` event heard by the protocol batch's `Unhandled`.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { turns, Unhandled } from './proto-thenables';
import { isOverflow, marksIn, overflow, World } from './world';

const SEED = propsSeed(20271421);

type Refused = 'rejected' | 'nested' | 'thenable' | 'fulfilled';
const value = (k: Refused, n: number): unknown => {
    const e = new Error(`a value the editor handed over (${n}, the property)`);
    switch (k) {
        case 'rejected':
            return Promise.reject(e);
        case 'nested':
            return Promise.reject(Promise.reject(e));
        case 'thenable':
            return { then: (_ok: unknown, no?: (x: unknown) => void) => no?.(e) };
        case 'fulfilled':
            return Promise.resolve(n);
    }
};

const caseArb = fc.record({
    stop: fc.constantFrom<'close' | 'NOT_FOUND' | 'VERSION' | 'AUTH'>('close', 'close', 'NOT_FOUND', 'VERSION', 'AUTH'),
    values: fc.array(fc.tuple(fc.constantFrom<Refused>('rejected', 'rejected', 'nested', 'thenable', 'fulfilled'), fc.integer({ min: 0, max: 4 })), { minLength: 1, maxLength: 3 }),
    asResult: fc.integer({ min: 0, max: 4 }),
    from: fc.integer({ min: 1, max: 2 }),
    clears: fc.record({ nth: fc.integer({ min: 1, max: 3 }), times: fc.integer({ min: 0, max: 3 }), stack: fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }) }),
    sent: fc.integer({ min: 0, max: 2 }),
    held: fc.integer({ min: 0, max: 3 }),
    schedule: fc.constantFrom<'deferred' | 'sync' | 'never'>('deferred', 'sync', 'never'),
    peer: fc.boolean(),
    waits: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 4, maxLength: 4 }),
});

describe('late: no rejection left unhandled by a stop whose clean-up threw', () => {
    it('LU1: refused values of a final flush are handled within the turn, whatever the clock throws while the session stops', async () => {
        await checkAsync(SEED, 1500, fc.asyncProperty(caseArb, async (c) => {
            const watcher = new Unhandled().on();
            const w = new World({ schedule: c.schedule, peer: c.peer });
            const closes: { threw: boolean; closed: boolean }[] = [];
            try {
                await w.begin();
                // edits the server has, then edits the editor still holds when the session stops (its final flush hands them over)
                for (let i = 0; i < c.sent; i++) w.entry('user.edit', () => w.edit());
                await w.heal(12, false);
                for (let i = 0; i < c.held; i++) w.entry('user.edit', () => w.edit());
                // the editor's final flushes, from the `from`-th, hand over values the session refuses
                const ed = w.editor;
                const base = ed.flush.bind(ed);
                let finals = 0;
                let made = 0;
                ed.flush = (final?: boolean): Op[] => {
                    const held = marksIn((ed as unknown as { pending: Op[] }).pending);
                    const out = base(final);
                    if (final !== true || ++finals < c.from) return out;
                    if (c.asResult === 0) {
                        // the whole of what it returns: what it held is lost with it (nobody's, 04 REQ-AD59 not kept)
                        for (const m of held) ed.unowned.add(m);
                        return value(c.values[0]![0], ++made) as Op[];
                    }
                    const els: unknown[] = Array.from(out as unknown as ArrayLike<unknown>);
                    for (const [k, at] of c.values) els.splice(Math.min(at, els.length), 0, value(k, ++made));
                    return els as Op[];
                };
                // the clock's clearTimeout throws, from its `nth` call on, `times` times in a row
                let clears = 0;
                const hook = w.clockA.hook;
                w.clockA.hook = (site, pos) => {
                    hook(site, pos);
                    if (site !== 'clock.clearTimeout' || pos !== 'pre') return;
                    const n = ++clears;
                    if (n >= c.clears.nth && n < c.clears.nth + c.clears.times) throw c.clears.stack ? overflow() : new Error('the clock\'s clearTimeout threw (the property)');
                };
                w.calm = true;
                const call = (): void => {
                    const before = w.closeThrew.length;
                    w.host('close');
                    closes.push({ threw: w.closeThrew.length > before, closed: w.session.phase === 'closed' });
                };
                if (c.stop === 'close') call();
                else await w.frame(JSON.stringify({ type: 'error', code: c.stop, msg: 'stop (the property)', fatal: true }));
                // the host calls close() again, after some turns of the event loop, until one returns
                for (const k of c.waits) {
                    await turns(k);
                    if (closes.length > 0 && !closes.at(-1)!.threw) break;
                    call();
                }
                await turns(3);
            } finally {
                watcher.off();
                const left = w.session.phase !== 'closed';
                await w.finish();
                if (left) await turns(2);
            }
            const what = () => `closes ${show(closes)}; phase ${w.session.phase}; errors ${show(w.errors.map((e) => e.code))}; threw ${show(w.threw.map(String).slice(0, 3))}`;
            holds(watcher.seen.length === 0, 'REQ-P60,REQ-P51', () => `rejection(s) nobody handled at the end of a turn: ${show(watcher.seen)} (${what()})`);
            holds(w.closeThrew.every(isOverflow), 'REQ-C55', () => `close() threw ${String(w.closeThrew.find((e) => !isOverflow(e)))} (${what()})`);
            const returned = closes.some((x) => !x.threw);
            if (returned) {
                holds(w.session.phase === 'closed', 'REQ-C65,REQ-C55', () => `a close() returned and the session is ${w.session.phase} (${what()})`);
                holds(w.accounts() === null, 'INV-10', () => `${w.accounts()} (${what()})`);
            }
            holds(w.escapes() === null, 'REQ-C107', () => `escaped: ${w.escapes()} (${what()})`);
        }));
    }, 600_000);
});
