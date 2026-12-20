/**
 * Round 11 of the protocol review, the session (record docs/reviews/2026-12-09-r11-triage-protocol.md). The
 * re-entrancy harness is `session.reentry.r11.test.ts`; these are the findings one by one:
 *
 * - R11P-B1 (07 REQ-C68, REQ-C6, 08 INV-10, INV-C1): a host's `presence` listener calls `pump()` while a snapshot
 *   welcome is being handled and the editor has failed (04 REQ-AD59). The welcome ended `live` with a second hello
 *   unanswered; an edit was then committed and reported as discarded, and the settled replica stayed behind the room.
 *   The review's QB8: how long the replica stays wrong.
 * - R11P-B2 (REQ-C69): an editor that refills one `captured` array, or hands a new copy at every read, or throws a new
 *   failure from every flush: every edit is reported once.
 * - R11P-B7 (REQ-C69): a flush whose result mixes operations and what is none: the operations get an account.
 * - the round's own: a failure that does not stick keeps what it captured; a flush that asks for a pump ends; a flush
 *   of more than MAX_FLUSH_OPS elements is not read (10 LIM-109). The one editor REQ-C69 does not cover, one that puts
 *   one op object into the `captured` of two failures, is 10 LIM-108 (the dedup by identity is what the tests here fix).
 * - R11P-B5, R11P-B6 (REQ-C70, 10 LIM-104): the default key with `async` and constant sources.
 * - R11P-B8: reviewer B's holes S24, S28 to S32 (REQ-C64 (1)), S36, S38 (REQ-C64 (2)), S47, S50, S51, S53 (REQ-C66),
 *   in our words.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import type { Connect, Lost } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { SHOWN_VISITS } from '@univer-collab/protocol';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { MAX_FLUSH_OPS, ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(1));
const SHEET = [...initial.order][0]!;
const cell = (tag: string, r = 0, c = 0): Op => ({ t: 'cells.set', sheet: SHEET, cells: { [r]: { [c]: { c: { v: tag, t: 1 } } } } }) as Op;
const marksOf = (ops: readonly unknown[]): string[] => [...JSON.stringify(ops).matchAll(/"(m_[A-Za-z0-9_]+)"/g)].map((m) => m[1]!);

class Recording implements Storage {
    readonly appended: Entry[] = [];
    readonly inner = new MemoryStorage();
    load(u: string) {
        return this.inner.load(u);
    }
    create(u: string, s: StoredSnapshot) {
        return this.inner.create(u, s);
    }
    async append(u: string, e: Entry) {
        await this.inner.append(u, e);
        this.appended.push(JSON.parse(JSON.stringify(e)) as Entry);
    }
    saveSnapshot(u: string, s: StoredSnapshot) {
        return this.inner.saveSnapshot(u, s);
    }
}

/**
 * An editor that fails as 04 REQ-AD59 has it (`fail`): what it had taken and not handed out is in `captured`, and every
 * `flush` and `apply` throws until the next `load`. How it hands `captured` out:
 * - `fresh`: a new array for every failure, the same failure from every flush (the contract);
 * - `reuse`: one array for the life of the editor, emptied by `load` and refilled by the next failure (R11P-B2);
 * - `copy`: the same failure, whose `captured` getter makes a new copy at every read;
 * - `each`: a new Error from every flush, each with a new copy of `captured`.
 * `failOnce`: the next flush throws with what it took in `captured`, and the failure does not stick.
 * `mix`: the next flush (or the next final one) returns what it took and one element that is no operation (R11P-B7).
 */
class FailEditor extends ModelEditor {
    mode: 'fresh' | 'reuse' | 'copy' | 'each' = 'fresh';
    failed = false;
    private failure: Error | null = null;
    private captured: Op[] = [];
    private once = false;
    mix: 'plain' | 'final' | null = null;
    flushes = 0;
    afterFlush: (() => void) | null = null;
    fail(): void {
        if (this.failed) return;
        const taken = ModelEditor.prototype.flush.call(this);
        this.failed = true;
        if (this.mode === 'reuse') {
            this.captured.push(...taken);
            this.failure = Object.assign(new Error('could not capture'), { captured: this.captured });
        } else if (this.mode === 'copy') {
            this.captured = taken;
            const all = this.captured;
            this.failure = Object.defineProperty(new Error('could not capture'), 'captured', { get: () => [...all] });
        } else {
            this.captured = taken;
            this.failure = Object.assign(new Error('could not capture'), { captured: taken });
        }
    }
    failOnce(): void {
        this.once = true;
    }
    override flush(final?: boolean): Op[] {
        this.flushes++;
        if (this.once) {
            this.once = false;
            throw Object.assign(new Error('a passing failure'), { captured: super.flush(final) });
        }
        if (this.failed) {
            if (this.mode === 'each') throw Object.assign(new Error('could not capture, again'), { captured: [...this.captured] });
            throw this.failure;
        }
        let out = super.flush(final);
        if (this.mix && (this.mix === 'final') === !!final && out.length) {
            this.mix = null;
            out = [...out, { t: 'no-such-operation' } as unknown as Op];
        }
        this.afterFlush?.();
        return out;
    }
    /** called first in every apply (a host that closes, or an apply that throws, from inside it) */
    beforeApply: (() => void) | null = null;
    override apply(ops: readonly Op[]): void {
        this.beforeApply?.();
        if (this.failed) throw this.failure;
        super.apply(ops);
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        this.failed = false;
        this.failure = null;
        if (this.mode === 'reuse') this.captured.length = 0;
        super.load(b);
    }
}

interface Member {
    session: Session;
    editor: FailEditor;
    tasks: (() => void)[];
    reports: { where: string; lost: Lost }[];
    errors: string[];
    escaped: unknown[];
    /** REQ-C6: what the phase table forbids, seen at every change of phase */
    table: string[];
}

interface Internals {
    hellos: number;
    opened: boolean;
    loaded: boolean;
    catchup: unknown;
    resync(reason: string, detail: string): void;
}
const inside = (s: Session) => s as unknown as Internals;

export function world() {
    const clock = new FakeClock();
    const storage = new Recording();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const mk = (name: string, o: { editor?: FailEditor; newKey?: () => string } = {}): Member => {
        const editor = o.editor ?? new FailEditor(emptyBook());
        const tasks: (() => void)[] = [];
        const escaped: unknown[] = [];
        let ids = 0;
        const real = net.connector(name);
        const guarded: Connect = (h) =>
            real({
                open: () => {
                    try {
                        h.open();
                    } catch (e) {
                        escaped.push(e);
                    }
                },
                message: (raw) => {
                    try {
                        h.message(raw);
                    } catch (e) {
                        escaped.push(e);
                    }
                },
                close: () => {
                    try {
                        h.close();
                    } catch (e) {
                        escaped.push(e);
                    }
                },
            });
        const session = new Session({
            unit: 'doc', editor, connect: guarded, clock, random: () => 0.5, schedule: (fn) => tasks.push(fn),
            newKey: o.newKey ?? (() => `${name}.${ids++}`), firstSeq: () => 0,
        });
        const reports: { where: string; lost: Lost }[] = [];
        const errors: string[] = [];
        const table: string[] = [];
        session.on('resync', (i) => reports.push({ where: `resync ${i.reason}: ${i.detail}`, lost: { discarded: i.discarded, uncertain: i.uncertain } }));
        session.on('stopped', (i) => reports.push({ where: `stopped ${i.code}`, lost: { discarded: i.discarded, uncertain: i.uncertain } }));
        session.on('error', (e) => errors.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
        session.on('phase', (p) => {
            const s = inside(session);
            if (p === 'live' && s.hellos > 0) table.push(`live with ${s.hellos} hello(s) unanswered`);
            if (p === 'live' && !(s.opened && s.loaded)) table.push('live, not opened or not loaded');
            if (s.catchup !== null && p !== 'offline') table.push(`a catch-up unfinished in phase ${p}`);
        });
        session.start();
        return { session, editor, tasks, reports, errors, escaped, table };
    };
    const drain = (m: Member) => {
        while (m.tasks.length) m.tasks.shift()!();
    };
    const run = async (n = 3) => {
        for (let i = 0; i < n; i++) await net.settle();
    };
    /** how often each mark is in the history, and reported as discarded or uncertain */
    const account = (reports: { lost: Lost }[]) => {
        const m = new Map<string, { hist: number; disc: number; unc: number }>();
        const get = (k: string) => m.get(k) ?? (m.set(k, { hist: 0, disc: 0, unc: 0 }), m.get(k)!);
        for (const k of storage.appended.flatMap((e) => marksOf(e.ops))) get(k).hist++;
        for (const r of reports) {
            for (const k of marksOf(r.lost.discarded)) get(k).disc++;
            for (const k of marksOf(r.lost.uncertain)) get(k).unc++;
        }
        return (k: string) => m.get(k) ?? { hist: 0, disc: 0, unc: 0 };
    };
    /** the clock on by `ms` in steps of a second, the network settled and the tasks run after each */
    const advance = async (ms: number, ...members: Member[]) => {
        for (let t = 0; t < ms; t += 1000) {
            clock.advance(1000);
            for (const m of members) drain(m);
            await net.settle();
        }
    };
    /** the session's replica is the room's (INV-C1) */
    const same = async (m: Member) => {
        const room = await hub.peek('doc');
        return room !== null && m.session.revision === room.head && m.editor.digest() === room.digest();
    };
    return { clock, storage, hub, net, mk, drain, run, account, advance, same };
}

/** R11P-B1: the world of reviewer B's a2b, in the order it happens */
export async function listenerPumpInWelcome() {
    const w = world();
    const a = w.mk('a');
    const b = w.mk('b');
    await w.run();
    expect(a.session.phase).toBe('live');
    // the connection breaks; while offline the editor fails (sticky, 04 REQ-AD59) and the session notices it
    await w.net.cut(w.net.live('a')[0]!);
    expect(a.session.phase).toBe('offline');
    a.editor.fail();
    a.session.pump();
    // the host: a `presence` listener that pumps, once; the event comes at the top of every welcome
    let armed = true;
    a.session.on('presence', () => {
        if (armed) {
            armed = false;
            a.session.pump();
        }
    });
    // the reconnect, frame by frame until the welcome has been handled; the edit right after it
    w.clock.advance(10_000);
    for (let i = 0; i < 20 && (armed || a.session.phase !== 'live'); i++) {
        for (const l of w.net.live('a')) {
            await w.net.stepDown(l);
            await w.net.stepUp(l);
        }
    }
    expect(armed, 'the listener ran inside a welcome').toBe(false);
    a.editor.local(cell('m_X'));
    w.drain(a);
    await w.run();
    return { w, a, b };
}

describe('R11P-B1 / REQ-C68: a public method called while a welcome is handled waits until it is handled', () => {
    it('a presence listener pumps inside a snapshot welcome, the editor failed: the phase table holds, the edit has one account, the replica is the room\'s', async () => {
        const { w, a, b } = await listenerPumpInWelcome();
        await w.advance(60_000, a, b);
        b.editor.local(cell('m_Y', 1, 1));
        w.drain(b);
        await w.advance(60_000, a, b);
        expect(a.table, 'REQ-C6: never live with a hello unanswered').toEqual([]);
        const x = w.account(a.reports)('m_X');
        expect(x.hist + x.disc + x.unc, 'INV-10: m_X committed or reported, once').toBe(1);
        expect(a.session.settled).toBe(true);
        expect(await w.same(a), 'INV-C1: the settled replica is the room\'s').toBe(true);
        expect(a.escaped).toEqual([]);
    });

    it('QB8: the replica is never settled and wrong (on the old code, with nobody else editing, it was wrong for every second of the half hour)', async () => {
        const { w, a, b } = await listenerPumpInWelcome();
        // every second for 30 minutes of the session's clock, nobody editing: settled and not the room's
        let wrong = 0;
        for (let t = 0; t < 1800; t++) {
            await w.advance(1000, a, b);
            if (a.session.settled && !(await w.same(a))) wrong++;
        }
        expect(wrong, 'seconds the session was settled with a replica that is not the room\'s').toBe(0);
    });
});

describe('R11P-B2 / REQ-C69: what a failure captured is reported once, however the editor hands it out', () => {
    for (const mode of ['fresh', 'reuse', 'copy', 'each'] as const) {
        it(`${mode}: two failures, one edit each: each edit reported exactly once`, async () => {
            const w = world();
            const editor = new FailEditor(emptyBook());
            editor.mode = mode;
            const a = w.mk('a', { editor });
            const b = w.mk('b');
            await w.run();
            for (const tag of ['m_one', 'm_two']) {
                editor.local(cell(tag));
                editor.fail();
                a.session.pump();
                await w.advance(30_000, a, b);
            }
            const acc = w.account(a.reports);
            expect([acc('m_one'), acc('m_two')], 'each in one report, none committed').toEqual([
                { hist: 0, disc: 1, unc: 0 },
                { hist: 0, disc: 1, unc: 0 },
            ]);
            expect(a.session.settled).toBe(true);
            expect(await w.same(a)).toBe(true);
        });
    }

    it('a failure that does not stick: what its flush captured is reported, although the next flush (the welcome\'s) has nothing', async () => {
        const w = world();
        const a = w.mk('a');
        const b = w.mk('b');
        await w.run();
        a.editor.local(cell('m_one'));
        a.editor.failOnce();
        a.session.pump();
        await w.advance(30_000, a, b);
        expect(w.account(a.reports)('m_one')).toEqual({ hist: 0, disc: 1, unc: 0 });
        expect(await w.same(a)).toBe(true);
    });

    it('a captured that holds what is no operation: the operations are reported, the others counted in the reason', async () => {
        const w = world();
        const editor = new FailEditor(emptyBook());
        const a = w.mk('a', { editor });
        await w.run();
        editor.local(cell('m_one'));
        // the editor's own failure, with something in `captured` that is no operation
        editor.flush = () => {
            throw Object.assign(new Error('broken'), { captured: [...ModelEditor.prototype.flush.call(editor), { t: 'nothing' }] });
        };
        a.session.pump();
        delete (editor as { flush?: unknown }).flush;
        await w.advance(30_000, a);
        expect(w.account(a.reports)('m_one')).toEqual({ hist: 0, disc: 1, unc: 0 });
        expect(a.reports[0]?.where).toContain('1 of what it captured is no operation');
    });
});

describe('R11P-B7 / REQ-C69: a flush that returns operations and what is none', () => {
    it('pump: the operation is reported as discarded once, the session reloads, the reason counts the other', async () => {
        const w = world();
        const a = w.mk('a');
        const b = w.mk('b');
        await w.run();
        a.editor.mix = 'plain';
        a.editor.local(cell('m_valid'));
        w.drain(a);
        await w.advance(30_000, a, b);
        expect(w.account(a.reports)('m_valid')).toEqual({ hist: 0, disc: 1, unc: 0 });
        expect(a.reports[0]?.where).toContain('1 of 2 elements');
        expect(await w.same(a)).toBe(true);
    });

    it('a snapshot welcome: its flush(true) has the operation reported with it', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        a.editor.local(cell('m_valid'));
        a.editor.mix = 'final';
        inside(a.session).resync('protocol', 'a test');
        await w.advance(30_000, a);
        expect(w.account(a.reports)('m_valid')).toEqual({ hist: 0, disc: 1, unc: 0 });
        expect(await w.same(a)).toBe(true);
    });

    it('close(): the operation is in what close() returns', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        a.editor.local(cell('m_valid'));
        a.editor.mix = 'final';
        const lost = a.session.close();
        expect(marksOf(lost.discarded)).toEqual(['m_valid']);
    });

    it(`a flush of more than MAX_FLUSH_OPS (${MAX_FLUSH_OPS}) elements is not copied: a failed flush with nothing, named in SHOWN_VISITS reads`, async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        let reads = 0;
        const huge = new Proxy([], {
            get(t, k) {
                if (k === 'length') return MAX_FLUSH_OPS + 1;
                if (typeof k === 'string' && /^\d+$/.test(k)) reads++;
                return Reflect.get(t, k);
            },
        });
        a.editor.flush = () => huge as unknown as Op[];
        a.session.pump();
        delete (a.editor as { flush?: unknown }).flush;
        await w.run();
        expect(reads, 'no more elements read than it takes to name it (REQ-P56)').toBeLessThanOrEqual(SHOWN_VISITS + 1);
        expect(a.reports[0]?.where).toContain(`no array of at most ${MAX_FLUSH_OPS} operations`);
    });
});

describe('REQ-C68: steps one at a time', () => {
    // round 15 (R15P-B3, REQ-C79): the pump after it runs once, and what its flush asks for once more in the step
    it('a flush that asks for a pump every time: the pump after it runs once (and once more in the step), and the session settles', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        a.editor.afterFlush = () => a.session.pump();
        const before = a.editor.flushes;
        a.editor.local(cell('m_a'));
        a.session.pump();
        expect(a.editor.flushes - before, 'the pump asked for from inside the flush ran once, and once more in the step, and asked for nothing more').toBeLessThanOrEqual(3);
        await w.run();
        expect(w.account(a.reports)('m_a')).toEqual({ hist: 1, disc: 0, unc: 0 });
        expect(a.session.settled).toBe(true);
    });

    it('start() from inside a listener runs after the step; close() from inside one runs at once', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        const seen: string[] = [];
        a.session.on('commit', () => {
            a.session.close();
            seen.push(a.session.phase);
        });
        a.editor.local(cell('m_a'));
        w.drain(a);
        await w.run();
        expect(seen).toEqual(['closed']);
        expect(a.table).toEqual([]);
    });

    // REQ-C6 (a catch-up is unfinished only while `offline`): the harness found these at its seeds 7, 12, 15, 17, 20 on
    // the old code; here each in one world. The editor's apply of the first entry of a catch-up of three closes the session,
    // or throws (the session reloads): no phase but `offline` is heard with the catch-up unfinished
    for (const how of ['close', 'throw'] as const) {
        it(`a catch-up of three entries, the editor's apply of the first ${how === 'close' ? 'closes the session' : 'throws'}: the catch-up ends before the phase changes`, async () => {
            const w = world();
            const a = w.mk('a');
            const b = w.mk('b');
            await w.run();
            await w.net.cut(w.net.live('a')[0]!);
            for (const tag of ['m_1', 'm_2', 'm_3']) {
                b.editor.local(cell(tag, 1, 1));
                w.drain(b);
                await w.run();
            }
            let applied = 0;
            a.editor.beforeApply = () => {
                if (applied++ > 0) return;
                if (how === 'close') a.session.close();
                else throw new Error('cannot apply');
            };
            await w.advance(10_000, a, b);
            expect(applied, 'the catch-up reached the editor').toBeGreaterThan(0);
            expect(a.table, 'REQ-C6').toEqual([]);
            if (how === 'close') expect(a.session.phase).toBe('closed');
            else {
                await w.advance(30_000, a, b);
                expect(a.session.settled).toBe(true);
                expect(await w.same(a)).toBe(true);
            }
        });
    }
});

describe('QB2, QB6 / 10 LIM-111: an editor that always fails makes the session reload for ever, paced, each time reported', () => {
    for (const how of ['digest', 'sticky'] as const) {
        it(`${how === 'digest' ? 'a digest that always throws' : 'a failure that no load clears (outside 04 REQ-AD59)'}: ten minutes, every reload paced and reported, the session never stops by itself`, async () => {
            const w = world();
            const editor = new FailEditor(emptyBook());
            const a = w.mk('a', { editor });
            const b = w.mk('b');
            await w.run();
            if (how === 'digest') {
                editor.digest = () => {
                    throw new Error('no digest');
                };
            } else {
                const load = editor.load.bind(editor);
                editor.load = (book) => {
                    load(book);
                    editor.fail();
                };
                editor.fail();
                a.session.pump();
            }
            const at: number[] = [];
            a.session.on('resync', () => at.push(w.clock.t));
            await w.advance(600_000, a, b);
            // REQ-C3: the back-off grows to its cap (with `random` 0.5, about 23 s) within the first minute and stays there
            const late = at.slice(1).flatMap((t, i) => (at[i]! >= 60_000 ? [t - at[i]!] : []));
            // reviewer B measured 36 (digest) and 32 (sticky) in ten minutes
            expect(at.length, `reloads in ten minutes (${at.length})`).toBeGreaterThanOrEqual(20);
            expect(at.length).toBeLessThanOrEqual(45);
            expect(Math.min(...late), `REQ-C3: paced (${at.slice(0, 14).join(', ')})`).toBeGreaterThanOrEqual(15_000);
            expect(a.session.phase).not.toBe('closed');
            expect(a.escaped).toEqual([]);
            // each reload reported (with what it discarded: nothing here)
            expect(a.reports.filter((r) => r.where.startsWith('resync capture-failed')).length).toBe(at.length);
        });
    }
});

describe('R11P-B5, R11P-B6 / REQ-C70: the default key', () => {
    const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const realRandom = Math.random;
    afterEach(() => {
        Math.random = realRandom;
        vi.restoreAllMocks();
        if (cryptoDesc) Object.defineProperty(globalThis, 'crypto', cryptoDesc);
    });
    const setCrypto = (value: unknown) => Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true });
    const keyOf = () => (new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) }) as unknown as { key: string }).key;

    it('R11P-B5: async sources leave no rejection unhandled, and a key is made', async () => {
        const seen: unknown[] = [];
        const on = (e: unknown) => void seen.push(e);
        const saved = process.listeners('unhandledRejection');
        process.removeAllListeners('unhandledRejection');
        process.on('unhandledRejection', on);
        try {
            setCrypto({ getRandomValues: async () => Promise.reject(new Error('gone')), randomUUID: async () => Promise.reject(new Error('gone')) });
            Math.random = (async () => Promise.reject(new Error('gone'))) as unknown as () => number;
            const k = keyOf();
            expect(k).toMatch(/^nokey\./);
            for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
        } finally {
            process.removeListener('unhandledRejection', on);
            for (const l of saved) process.on('unhandledRejection', l as never);
        }
        expect(seen).toEqual([]);
    });

    it('R11P-B6: a constant randomUUID, a getRandomValues that fills 7s: twenty sessions, twenty keys', () => {
        setCrypto({ randomUUID: () => '0b1c2d3e-0000-4000-8000-000000000000' });
        expect(new Set(Array.from({ length: 20 }, keyOf)).size).toBe(20);
        setCrypto({ getRandomValues: (a: Uint8Array) => a.fill(7) });
        expect(new Set(Array.from({ length: 20 }, keyOf)).size).toBe(20);
    });

    it('S53: no random source at all, the clocks standing still: two sessions, two keys', () => {
        setCrypto(undefined);
        Math.random = () => {
            throw new Error('no random');
        };
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        vi.spyOn(performance, 'now').mockReturnValue(12345.678);
        const a = keyOf();
        expect(a).toMatch(/^nokey\./);
        expect(keyOf()).not.toBe(a);
    });

    it('C211 (10 LIM-104): no crypto and a Math.random that gives the same number every time: the key is the clocks\', not its digits (which every process would share)', () => {
        setCrypto(undefined);
        Math.random = () => 0.5;
        expect(keyOf()).toMatch(/^nokey\./);
    });

    it('S50: a getRandomValues that fills nothing is no source (the key is not made of its zeros)', () => {
        setCrypto({ getRandomValues: (a: Uint8Array) => a });
        expect(keyOf()).not.toMatch(/^0{48}/);
    });

    it('S51: a randomUUID that gives no id (empty, too long, not a string) is no source; the next is tried', () => {
        for (const bad of ['', 'x'.repeat(200), 5, null]) {
            setCrypto({ randomUUID: () => bad });
            let k = '';
            expect(() => (k = keyOf()), `randomUUID gives ${JSON.stringify(bad)}`).not.toThrow();
            expect(k.startsWith(`${String(bad)}.`), `randomUUID gives ${JSON.stringify(bad)}`).toBe(false);
        }
    });

    it('S47: firstSeq of 2^52 is refused, 2^52 - 1 is taken', () => {
        const mk = (s: number) => () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), firstSeq: () => s });
        expect(mk(2 ** 52)).toThrow(RangeError);
        expect(mk(2 ** 52 - 1)).not.toThrow();
    });
});

describe('R11P-B8: reviewer B\'s holes in start() and connect() (REQ-C64), in our words', () => {
    class Counting extends ModelEditor {
        dirty = 0;
        refused = 0;
        override onDirty(cb: () => void): () => void {
            const un = super.onDirty(cb);
            this.dirty++;
            return () => {
                this.dirty--;
                un();
            };
        }
        onRefused(): () => void {
            this.refused++;
            return () => this.refused--;
        }
    }
    type H = Parameters<Connect>[0];
    const mk = (connect: (h: H, s: () => Session) => unknown) => {
        const clock = new FakeClock();
        const editor = new Counting(emptyBook());
        let session: Session | null = null;
        session = new Session({ unit: 'doc', editor, connect: ((h: H) => connect(h, () => session!)) as Connect, clock, random: () => 0.5, newKey: () => 'k', firstSeq: () => 0 });
        return { clock, editor, session };
    };
    const wire = () => ({ send() {}, close() {} });

    it('S30, S31, S32: a first connect that throws leaves no subscription and no timer', () => {
        const { clock, editor, session } = mk(() => {
            throw new Error('no network');
        });
        expect(() => session.start()).toThrow('no network');
        expect([editor.dirty, editor.refused, clock.timers.size]).toEqual([0, 0, 0]);
    });

    it('S28, S29: a connector that reports a close and then throws leaves no attempt and no timer behind; start() again connects', () => {
        let calls = 0;
        const { clock, session } = mk((h) => {
            calls++;
            if (calls > 1) return wire();
            h.close();
            throw new Error('closed, then threw');
        });
        expect(() => session.start()).toThrow('closed, then threw');
        expect(clock.timers.size).toBe(0);
        expect((session as unknown as { attempts: number }).attempts).toBe(0);
        session.start();
        expect(calls).toBe(2);
    });

    it('C225 (REQ-C68): a start() asked for inside a first start() whose connect throws runs after it; what it throws reaches nobody, the caller has the first error', () => {
        let calls = 0;
        const { clock, editor, session } = mk((_h, s) => {
            calls++;
            if (calls === 1) s().start();
            throw new Error(`connect ${calls}`);
        });
        expect(() => session.start()).toThrow('connect 1');
        expect(calls).toBe(2);
        expect([editor.dirty, editor.refused, clock.timers.size]).toEqual([0, 0, 0]);
    });

    it('S24: start() twice subscribes once and arms one timer', () => {
        const { clock, editor, session } = mk(() => wire());
        session.start();
        const timers = clock.timers.size;
        session.start();
        expect([editor.dirty, clock.timers.size]).toEqual([1, timers]);
    });

    it('S36: the late close of a connection whose connect gave no Wire counts nothing', () => {
        const hs: H[] = [];
        const { clock, session } = mk((h) => {
            hs.push(h);
            return hs.length === 1 ? wire() : null;
        });
        const errors: string[] = [];
        session.on('error', (e) => errors.push(e.code));
        session.start();
        hs[0]!.close();
        clock.advance(10);
        expect(hs.length).toBe(2);
        expect(errors).toContain('CONNECT_FAILED');
        const attempts = (session as unknown as { attempts: number }).attempts;
        hs[1]!.close();
        expect((session as unknown as { attempts: number }).attempts).toBe(attempts);
    });

    it('S38: a Wire returned after the session was closed from inside connect is closed (REQ-C68: close() runs at once)', () => {
        let closed = 0;
        const { session } = mk((_h, s) => {
            s().close();
            return { send() {}, close: () => closed++ };
        });
        session.start();
        expect([session.phase, closed]).toEqual(['closed', 1]);
    });

    it('a transport that reports the close inside connect: the close is handled after connect returns (the Wire is not used)', () => {
        const sent: string[] = [];
        const { clock, session } = mk((h) => {
            h.close();
            return { send: (s: string) => sent.push(s), close() {} };
        });
        session.start();
        expect(session.phase).toBe('connecting');
        expect(clock.timers.size, 'the tick and the reconnect').toBe(2);
        expect(sent).toEqual([]);
    });

    it('a transport that opens inside connect: the hello goes out on the first connection and on the one the reconnect timer makes (REQ-C68: a timer is a step)', () => {
        const hs: H[] = [];
        const sent: string[][] = [];
        const { clock, session } = mk((h) => {
            hs.push(h);
            const mine: string[] = [];
            sent.push(mine);
            h.open();
            return { send: (s: string) => mine.push(s), close() {} };
        });
        const types = (i: number) => sent[i]!.map((s) => (JSON.parse(s) as { type: string }).type);
        session.start();
        expect(types(0)).toEqual(['hello']);
        hs[0]!.close();
        clock.advance(10_000);
        expect(hs.length, 'reconnected').toBeGreaterThanOrEqual(2);
        expect(types(1)).toEqual(['hello']);
    });
});
