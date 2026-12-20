/**
 * Round 17 of the protocol review (record docs/reviews/2026-12-12-r17-triage-protocol.md): reviewer B's R17P-B1 to B5,
 * the session's side. The close() table of session.close.r15.test.ts has the rest of R17P-B1 (the second listener of
 * `resync` hears its account) and of R17P-B5 (every host function that may throw, closing and then throwing).
 *
 * - R17P-B1 (07 REQ-C84, REQ-C51 point 1, 08 INV-10): a listener of `resync` that closes the session cut the event: the
 *   listeners after it never heard of the edits the snapshot welcome took, and close() does not report them again. The
 *   one report of them is heard by every listener now (reviewer B's p1-resync-listener-close).
 * - R17P-B2 (07 REQ-C85, 05 REQ-P66): with the host's stack nearly full, close() and pump() threw a RangeError while
 *   copying what the editor had handed over, and those edits were reported nowhere (B's p5-stack-close, p19). What the
 *   editor hands over is the session's (`handed`) from the moment the flush returned; a copy that throws leaves it there,
 *   and the next flush or close() takes it.
 * - R17P-B3 (07 REQ-C69 point 3, B's mutant A06): a sticky failure whose `captured` gives fresh copies of three operations
 *   at every read, read twice before the load: each edit once (no test told "remember `items.length` places" from
 *   "remember one more place").
 * - R17P-B4 (07 REQ-C84, 10 LIM-75): an editor that keeps calling back after close() (its `onDirty` threw after it
 *   registered, or gave no unsubscribe function) had the closed session call the `schedule` option.
 * - R17P-B5 (07 REQ-C84, REQ-C63, B's mutant B24): a token function that closes the session and then throws: no
 *   TOKEN_FAILED after `closed`.
 * - B's doubt QB2 (10 LIM-183): an edit the host makes inside a snapshot welcome's final flush, or in a host call nested
 *   in it, after the editor took its changes and before the load: the load forgets it (accepted, documented here).
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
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

function world(editor: ModelEditor = new ModelEditor(emptyBook()), extra: Record<string, unknown> = {}) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, newKey: () => 'A.key', firstSeq: () => 0, schedule: (f: () => void) => void clock.setTimeout(f, 0), ...extra } as never);
    const reported: string[] = [];
    const committed: string[] = [];
    const events: string[] = [];
    session.on('stopped', (i) => reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
    session.on('commit', (c) => {
        if (c.own) committed.push(...marksOf(c.ops));
    });
    const run = async (rounds = 8, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, hub, net, session, editor, reported, committed, events, run };
}

describe('R17P-B1 / 07 REQ-C84, REQ-C51 point 1, 08 INV-10: a close() in a listener of `resync`', () => {
    /** a snapshot welcome reports `m_lost` as discarded: a forged `reject` for the changeset in flight (B's p1) */
    async function lostToResync(listeners: ('closer' | 'collector')[]) {
        const w = world();
        const heard: string[][] = listeners.map(() => []);
        let closeReturned: Lost | null = null;
        listeners.forEach((kind, i) =>
            w.session.on('resync', (r) => {
                heard[i]!.push(...marksOf(r.discarded), ...marksOf(r.uncertain));
                if (kind === 'closer') closeReturned = w.session.close();
            })
        );
        w.session.start();
        await w.run(4);
        expect(w.session.phase).toBe('live');
        w.editor.local(cell('m_lost'));
        w.clock.advance(1);
        const link = w.net.live('A')[0]!;
        const submit = link.up.map((r) => JSON.parse(r) as { type: string; seq?: number }).find((m) => m.type === 'submit');
        expect(submit, 'the changeset is on its way').toBeTruthy();
        link.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'reject', seq: submit!.seq, code: 'CONFLICT', msg: 'forged' }) });
        await w.run(6);
        return { heard, closeReturned: closeReturned as Lost | null, phase: w.session.phase, committed: w.committed };
    }

    it('the closing listener first: the listener after it hears the account too (it heard nothing, and close() returned nothing)', async () => {
        const r = await lostToResync(['closer', 'collector']);
        expect(r.phase).toBe('closed');
        expect(r.heard).toEqual([['m_lost'], ['m_lost']]);
        // REQ-C51 point 1: close() does not report again what `resync` reports
        expect(marksOf([...r.closeReturned!.discarded, ...r.closeReturned!.uncertain])).toEqual([]);
        expect(r.committed).toEqual([]);
    });

    it('three listeners, the one in the middle closes: each hears it once; a second close() in the last one gets nothing', async () => {
        const r = await lostToResync(['collector', 'closer', 'closer']);
        expect(r.phase).toBe('closed');
        expect(r.heard).toEqual([['m_lost'], ['m_lost'], ['m_lost']]);
    });

    it('control: the closing listener last', async () => {
        const r = await lostToResync(['collector', 'closer']);
        expect(r.heard).toEqual([['m_lost'], ['m_lost']]);
    });

    it('after the event, the step ends: nothing else of that welcome (no presence frame, no pump) runs on the closed session', async () => {
        const w = world();
        const sent: string[] = [];
        w.session.on('resync', () => void w.session.close());
        const seen: string[] = [];
        w.session.on('resync', () => seen.push('second'));
        w.session.on('phase', (p) => seen.push(`phase:${p}`));
        w.session.start();
        await w.run(4);
        w.session.setPresence({ n: 1 });
        await w.run(1);
        w.editor.local(cell('m_x'));
        w.clock.advance(1);
        const link = w.net.live('A')[0]!;
        const submit = link.up.map((r) => JSON.parse(r) as { type: string; seq?: number }).find((m) => m.type === 'submit');
        link.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'reject', seq: submit!.seq, code: 'CONFLICT', msg: 'forged' }) });
        const before = link.up.length;
        await w.run(6);
        for (const l of w.net.live('A')) sent.push(...l.up);
        expect(w.session.phase).toBe('closed');
        // the second listener heard it after `closed` (REQ-C84's exception for `resync`), and nothing came after it
        expect(seen.slice(seen.indexOf('phase:closed'))).toEqual(['phase:closed', 'second']);
        expect(link.up.slice(before).map((r) => (JSON.parse(r) as { type: string }).type).filter((t) => t === 'presence' || t === 'submit')).toEqual([]);
    });
});

/**
 * R17P-B2: the host calls into the session from a stack it has nearly used up. `deep(target, call)` recurses `target`
 * frames and calls there; the sweep goes over every depth up to where the recursion itself no longer gets (the frame
 * sizes change as the engine warms up, so no depth is taken from a search).
 */
function sweep(most: number, at: (target: number) => 'unreached' | 'returned' | 'threw'): { reached: number; threw: number } {
    let reached = 0;
    let threw = 0;
    let missed = 0;
    for (let target = 0; target <= most && missed < 300; target++) {
        const r = at(target);
        if (r === 'unreached') {
            missed++;
            continue;
        }
        missed = 0;
        reached = target;
        if (r === 'threw') threw++;
    }
    return { reached, threw };
}

describe('R17P-B2 / 07 REQ-C85, 08 INV-10 (the rest: 10 LIM-182): with the host stack nearly full, what the editor handed over is not lost', () => {
    it('close() at every depth: it returns the edit, or it throws and the next close() returns it (it was reported nowhere)', () => {
        const lost: number[] = [];
        const open: number[] = [];
        let recovered = 0;
        const r = sweep(60_000, (target) => {
            const editor = new ModelEditor(initial);
            const session = new Session({ unit: 'doc', editor, connect: () => ({ send() {}, close() {} }), newKey: () => 'k', firstSeq: () => 0 } as never);
            editor.local(cell('m_x'));
            let reached = false;
            let result: Lost | null = null;
            let threw = false;
            const deep = (n: number): void => {
                if (n < target) return deep(n + 1);
                reached = true;
                try {
                    result = session.close();
                } catch {
                    threw = true;
                }
            };
            try {
                deep(0);
            } catch {
                // the sweep's own recursion ran out
            }
            if (!reached) return 'unreached';
            if (!threw) {
                if (marksOf([...result!.discarded, ...result!.uncertain]).length !== 1) lost.push(target);
                return 'returned';
            }
            const again = session.close();
            // the editor's flush may never have been reached (the stack ran out on the way): the edit is still the editor's
            if (marksOf([...again.discarded, ...again.uncertain]).length + marksOf(editor.flush(true)).length === 1) recovered++;
            else lost.push(target);
            // REQ-C65: closed by the second close() at the latest
            if (session.phase !== 'closed') open.push(target);
            return 'threw';
        });
        console.log(`R17STACK close(): ${r.reached} depths reached, close() threw at ${r.threw}, the next close() had it at ${recovered}; lost at ${lost.length} (${lost.slice(0, 5).join(', ')}), not closed at ${open.length}`);
        expect(r.threw, 'some depth made close() throw (else this test proves nothing)').toBeGreaterThan(0);
        expect({ lost, open }).toEqual({ lost: [], open: [] });
    });

    it("close() at every depth, the editor's final flush failing with three captured edits: each reported once, by this close() or the next (a copy that threw puts back what it marked taken)", () => {
        const lost: string[] = [];
        let recovered = 0;
        let unreadable = 0;
        class Failing extends ModelEditor {
            readonly failure = Object.assign(new Error('capture failed (scripted)'), { captured: ['m_c1', 'm_c2', 'm_c3'].map((m, i) => cell(m, 1, i)) });
            delivered = false;
            override flush(): Op[] {
                this.delivered = true;
                throw this.failure;
            }
        }
        const r = sweep(60_000, (target) => {
            const editor = new Failing(initial);
            const session = new Session({ unit: 'doc', editor, connect: () => ({ send() {}, close() {} }), newKey: () => 'k', firstSeq: () => 0 } as never);
            let unread = false;
            session.on('error', (e) => {
                if (e.code === 'CAPTURE_FAILED' && e.msg.includes('reading what it captured threw')) unread = true;
            });
            let reached = false;
            let result: Lost | null = null;
            let threw = false;
            const deep = (n: number): void => {
                if (n < target) return deep(n + 1);
                reached = true;
                try {
                    result = session.close();
                } catch {
                    threw = true;
                }
            };
            try {
                deep(0);
            } catch {
                // the sweep's own recursion ran out
            }
            if (!reached) return 'unreached';
            const got = result as Lost | null;
            const told = got ? marksOf([...got.discarded, ...got.uncertain]) : [];
            if (threw) told.push(...marksOf([...session.close().discarded]));
            // a failure never thrown (the stack ran out before the editor was entered) is still the editor's to hand over
            if (!editor.delivered) told.push('m_c1', 'm_c2', 'm_c3');
            // 10 LIM-182 (2): the stack ran out in the guarded read of `captured`, which is then one that cannot be read:
            // told (REQ-C71, CAPTURE_FAILED), its edits not named
            if (told.length === 0 && unread) unreadable++;
            else if (told.sort().join() !== 'm_c1,m_c2,m_c3') lost.push(`${target}: ${told.join(' ')}`);
            else if (threw) recovered++;
            return threw ? 'threw' : 'returned';
        });
        console.log(`R17STACK close(), failing editor: ${r.reached} depths reached, close() threw at ${r.threw}, the next close() had them at ${recovered}; told as unreadable (LIM-182) at ${unreadable}; wrong at ${lost.length} (${lost.slice(0, 3).join('; ')})`);
        expect(r.threw, 'some depth made close() throw (else this test proves nothing)').toBeGreaterThan(0);
        expect(lost.slice(0, 5)).toEqual([]);
    });

    it("a fatal frame at every depth: the edit is in `stopped`, or (the stop threw on the way) the host's next close() returns it", () => {
        const lost: string[] = [];
        let owed = 0;
        const frame = JSON.stringify({ type: 'error', code: 'AUTH', msg: 'refused (scripted)', fatal: true });
        const r = sweep(60_000, (target) => {
            const editor = new ModelEditor(initial);
            let h: { open(): void; message(raw: unknown): void } | null = null;
            const session = new Session({
                unit: 'doc',
                editor,
                clock: new FakeClock(),
                schedule: () => {},
                connect: (handlers: { open(): void; message(raw: unknown): void }) => {
                    h = handlers;
                    return { send() {}, close() {} };
                },
                newKey: () => 'k',
                firstSeq: () => 0,
            } as never);
            // kept as it came, and read after the sweep's recursion: a listener this deep may run out of stack itself
            const heard: Lost[] = [];
            session.on('stopped', (i) => void heard.push(i));
            session.start();
            h!.open();
            // edited before the first load: the session's to account for (REQ-C25)
            editor.local(cell('m_f'));
            let reached = false;
            let threw = false;
            const deep = (n: number): void => {
                if (n < target) return deep(n + 1);
                reached = true;
                try {
                    h!.message(frame);
                } catch {
                    threw = true;
                }
            };
            try {
                deep(0);
            } catch {
                // the sweep's own recursion ran out
            }
            if (!reached) return 'unreached';
            const told = heard.flatMap((i) => [...marksOf(i.discarded), ...marksOf(i.uncertain)]);
            const before = told.length;
            // the host's close() when it is done with the session (a no-op after a stop that reported)
            const again = session.close();
            told.push(...marksOf([...again.discarded, ...again.uncertain]));
            if (told.length > before) owed++;
            // the editor's flush may never have been reached (the stack ran out on the way): the edit is still the editor's
            told.push(...marksOf(editor.flush(true)));
            if (told.join() !== 'm_f') lost.push(`${target}: ${told.join(' ')}`);
            return threw ? 'threw' : 'returned';
        });
        console.log(`R17STACK fatal: ${r.reached} depths reached, the frame's handler threw at ${r.threw}, the next close() returned the edit at ${owed}; wrong at ${lost.length} (${lost.slice(0, 3).join('; ')})`);
        expect(owed, 'some depth left the edit to the next close() (else this test proves nothing)').toBeGreaterThan(0);
        expect(lost.slice(0, 5)).toEqual([]);
    });

    it('what a copy that threw leaves (set here, white-box): `settled` is false until it is taken, and the heartbeat takes it', async () => {
        const w = world();
        w.session.start();
        await w.run(4);
        expect(w.session.settled).toBe(true);
        (w.session as unknown as { handed: unknown[] }).handed.push({ value: [cell('m_left')] });
        expect(w.session.settled).toBe(false);
        w.session.tick();
        await w.run(4);
        expect(w.committed).toEqual(['m_left']);
        expect(w.session.settled).toBe(true);
    });

    it('pump() at every depth near the end of the stack: every edit is committed or reported, once (the next flush takes what a copy left)', async () => {
        const w = world();
        // what a snapshot welcome reports counts too (08 INV-10); a pump that did not throw reloads nothing here
        const resynced: string[] = [];
        w.session.on('resync', (i) => resynced.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        w.session.start();
        await w.run(4);
        expect(w.session.phase).toBe('live');
        // an edit and a pump() at every depth (the changeset in flight is not answered during the sweep: the rest wait in
        // the buffer, and go up afterwards, 2 000 to a changeset)
        const mine: string[] = [];
        let i = 0;
        const r = sweep(60_000, (target) => {
            const m = `m_p${i++}`;
            let reached = false;
            let thrown = false;
            const deep = (n: number): void => {
                if (n < target) return deep(n + 1);
                reached = true;
                if (w.editor.local(cell(m, i % 4, i % 3)) === null) mine.push(m);
                try {
                    w.session.pump();
                } catch {
                    thrown = true;
                }
            };
            try {
                deep(0);
            } catch {
                // the sweep's own recursion ran out
            }
            if (!reached) return 'unreached';
            return thrown ? 'threw' : 'returned';
        });
        w.session.pump();
        for (let k = 0; k < 40 && !w.session.settled; k++) await w.run(1, 2_000);
        expect(w.session.settled).toBe(true);
        const reported = marksOf([...w.session.close().discarded]);
        const problems: string[] = [];
        for (const m of mine) {
            const n = w.committed.filter((x) => x === m).length + reported.filter((x) => x === m).length + resynced.filter((x) => x === m).length + w.reported.filter((x) => x === m).length;
            if (n !== 1) problems.push(`${m}: ${n} accounts`);
        }
        console.log(`R17STACK pump(): ${mine.length} edits made at depths up to ${r.reached}, pump() threw at ${r.threw}; ${resynced.length} reported by a reload; ${problems.length} edits not accounted for once`);
        expect(r.threw, 'some depth made pump() throw (else this test proves nothing)').toBeGreaterThan(0);
        expect(problems.slice(0, 10)).toEqual([]);
    }, 120_000);
});

describe('R17P-B3 / 07 REQ-C69 point 3, 08 INV-10 (B\'s A06): a sticky failure read twice before the load, fresh copies each time', () => {
    class Sticky extends ModelEditor {
        failing = false;
        failure: Error | null = null;
        flushes = 0;
        override flush(final?: boolean): Op[] {
            if (!this.failing) return super.flush(final);
            this.flushes++;
            if (!this.failure) {
                const err = new Error('capture failed (scripted)');
                // three operations, new objects at every read: only the count by position tells them taken
                Object.defineProperty(err, 'captured', { get: () => ['m_k1', 'm_k2', 'm_k3'].map((m, i) => cell(m, 0, i)), configurable: true });
                this.failure = err;
            }
            throw this.failure;
        }
        override load(...args: Parameters<ModelEditor['load']>): ReturnType<ModelEditor['load']> {
            this.failing = false;
            this.failure = null;
            return super.load(...args);
        }
    }

    it('three operations, two reads of the same failure: each reported once', async () => {
        const ed = new Sticky(emptyBook());
        const w = world(ed);
        w.session.on('resync', (i) => w.reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        w.session.start();
        await w.run(3);
        expect(w.session.phase).toBe('live');
        ed.failing = true;
        w.session.pump();
        await w.run(12);
        expect(ed.flushes).toBeGreaterThanOrEqual(2);
        expect(w.reported.sort()).toEqual(['m_k1', 'm_k2', 'm_k3']);
        expect(w.committed).toEqual([]);
    });
});

describe('R17P-B4 / 07 REQ-C84, 10 LIM-75: an editor that calls back after close() has the session call nothing', () => {
    for (const mode of ['throws after it registered', 'gives no unsubscribe function'] as const) {
        it(`onDirty ${mode}: an edit after close() calls no \`schedule\``, async () => {
            let throwOnce = mode === 'throws after it registered';
            class Leaky extends ModelEditor {
                override onDirty(fn: () => void): () => void {
                    const off = super.onDirty(fn);
                    if (throwOnce) {
                        throwOnce = false;
                        throw new Error('onDirty registered, then threw');
                    }
                    return (mode === 'gives no unsubscribe function' ? undefined : off) as never;
                }
            }
            let closed = false;
            const calls: string[] = [];
            const ed = new Leaky(emptyBook());
            const w = world(ed, { schedule: (f: () => void) => (calls.push(closed ? 'schedule after close' : 'schedule'), queueMicrotask(f)) });
            if (mode === 'throws after it registered') expect(() => w.session.start()).toThrow('onDirty registered, then threw');
            w.session.start();
            await w.run(4);
            w.session.close();
            closed = true;
            ed.local(cell('m_x'));
            await w.run(2);
            expect(calls.filter((c) => c !== 'schedule')).toEqual([]);
        });
    }
});

describe('R17P-B5 / 07 REQ-C84, REQ-C63 (B\'s B24): a token function that closes the session and then throws', () => {
    it('no TOKEN_FAILED, nothing after `closed`', async () => {
        let session: Session | undefined;
        const w = world(new ModelEditor(emptyBook()), {
            token: () => {
                session!.close();
                throw new Error('the token function throws after it closed the session');
            },
        });
        session = w.session;
        const events: string[] = [];
        for (const e of ['phase', 'error', 'stopped', 'resync', 'ready'] as const) w.session.on(e, ((x: unknown) => events.push(e === 'phase' ? `phase:${String(x)}` : e === 'error' ? `error:${(x as { code: string }).code}` : e)) as never);
        w.session.start();
        await w.run(3);
        expect(w.session.phase).toBe('closed');
        expect(events.slice(events.indexOf('phase:closed'))).toEqual(['phase:closed']);
    });
});

describe("10 LIM-183 (B's QB2) / 07 REQ-C57, REQ-C58: an edit the host makes after a snapshot welcome took the editor's changes, before the load", () => {
    it("made inside the editor's final flush, and in the `schedule` the edit has the session call there: neither committed nor reported (the load forgets them); the edit before is reported", async () => {
        let armed = false;
        let inSchedule = false;
        class Late extends ModelEditor {
            override flush(final?: boolean): Op[] {
                const got = super.flush(final);
                if (final && armed) {
                    armed = false;
                    inSchedule = true;
                    this.local(cell('m_in_flush', 1, 0));
                }
                return got;
            }
        }
        const ed = new Late(emptyBook());
        const w = world(ed, {
            schedule: (f: () => void) => {
                if (inSchedule) {
                    inSchedule = false;
                    ed.local(cell('m_in_schedule', 2, 0));
                }
                queueMicrotask(f);
            },
        });
        w.session.on('resync', (i) => w.reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        w.session.start();
        await w.run(4);
        expect(w.session.phase).toBe('live');
        w.editor.local(cell('m_lost'));
        // the pump asked for in a microtask (`schedule`); the frame is on the link until the network moves it
        await Promise.resolve();
        const link = w.net.live('A')[0]!;
        const submit = link.up.map((r) => JSON.parse(r) as { type: string; seq?: number }).find((m) => m.type === 'submit');
        expect(submit, 'the changeset is on its way').toBeTruthy();
        armed = true;
        link.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'reject', seq: submit!.seq, code: 'CONFLICT', msg: 'forged' }) });
        await w.run(8);
        expect(armed, 'the snapshot welcome asked for the final flush').toBe(false);
        expect(w.session.phase).toBe('live');
        expect(w.session.settled).toBe(true);
        expect(w.reported).toEqual(['m_lost']);
        expect(w.committed).toEqual([]);
        expect(marksOf(ed.flush(true))).toEqual([]);
    });
});
