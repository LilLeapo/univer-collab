/**
 * Round 9 of the protocol review, the session's side (record docs/reviews/2026-12-09-r9-triage-protocol.md):
 *
 * - R9P-B1 (07 REQ-C58, 08 INV-10): an editor that stops the session from inside a flush or a load the session asked for
 *   (a close() of its own, a close() from a listener of `refused` it calls there, a fatal frame a transport delivers at
 *   once) leaves every local operation committed or reported exactly once, at every call site (`close`, `pump`, `onEntry`,
 *   `onCheck`, the snapshot `welcome`, its `load`, `apply`), and the session asks the editor for nothing afterwards.
 *   Reviewer B's matrix (its a1, a1b, a1c), with a hook before or after the editor takes its operations.
 * - R9P-B2 (07 REQ-C59): `setPresence(null)` during a resync on the same connection reaches the others.
 * - R9P-B4 (07 REQ-C61): the floors of the back-off and of the ping interval, and what a session costs at them.
 * - R9P-B6 (07 REQ-C62, 05 REQ-P46): an editor that throws something that is no `Error` makes the session do what an
 *   `Error` makes it do.
 * - R9P-B9: reviewer B's killers for the session's mutants S07, S25, S47, S51, S60, S64; and the report of a stop holds
 *   every kind of operation exactly once (the checker of the simulation cannot see removals, moves and merges, 10 LIM-74:
 *   reviewer B's sabotages SB3, SB4, SB5, SB7, SB8 are caught here).
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { bookToJson, canon, emptyBook, extractSheet, sheetOf } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import type { Entry } from '@univer-collab/protocol';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

/** a ModelEditor that runs a hook once inside its next flush, before (`pre`) or after (`post`) it takes its operations */
class HookEditor extends ModelEditor {
    hook: (() => void) | null = null;
    when: 'pre' | 'post' = 'post';
    flushes: ('final' | 'plain')[] = [];
    loads = 0;
    session: Session | null = null;
    /** what the session asked of the editor after it was closed */
    after: string[] = [];
    refusedCbs = new Set<(r: { reason: string }) => void>();
    private fire(): void {
        const h = this.hook;
        this.hook = null;
        h?.();
    }
    override flush(final?: boolean): Op[] {
        if (this.session?.phase === 'closed') this.after.push('flush after closed');
        this.flushes.push(final ? 'final' : 'plain');
        if (this.when === 'pre') this.fire();
        const out = super.flush(final);
        if (this.when === 'post') this.fire();
        return out;
    }
    override apply(ops: readonly Op[]): void {
        if (this.session?.phase === 'closed') this.after.push('apply after closed');
        super.apply(ops);
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        if (this.session?.phase === 'closed') this.after.push('load after closed');
        this.loads++;
        super.load(b);
    }
    /** 07 REQ-C47: an editor that reports a refusal, here synchronously from inside `flush` */
    onRefused(cb: (r: { reason: string }) => void): () => void {
        this.refusedCbs.add(cb);
        return () => this.refusedCbs.delete(cb);
    }
    refuse(): void {
        for (const cb of [...this.refusedCbs]) cb({ reason: 'too many rows' });
    }
}

/** runs a hook inside `apply` or `load`, before the editor does its work or after; what the session asked after it closed is noted on entry */
class Reentrant extends HookEditor {
    onApply: (() => void) | null = null;
    onLoad: (() => void) | null = null;
    pos: 'pre' | 'post' = 'post';
    override apply(ops: readonly Op[]): void {
        if (this.session?.phase === 'closed') this.after.push('apply after closed');
        const h = this.onApply;
        if (this.pos === 'pre' && h) { this.onApply = null; h(); }
        ModelEditor.prototype.apply.call(this, ops);
        if (this.pos === 'post' && h) { this.onApply = null; h(); }
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        if (this.session?.phase === 'closed') this.after.push('load after closed');
        this.loads++;
        const h = this.onLoad;
        if (this.pos === 'pre' && h) { this.onLoad = null; h(); }
        ModelEditor.prototype.load.call(this, b);
        if (this.pos === 'post' && h) { this.onLoad = null; h(); }
    }
}

const cell = (tag: string, r = 0, c = 0): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v: tag, t: 1 } } } } }) as Op;
const marksOf = (ops: readonly Op[]): string[] => [...JSON.stringify(ops).matchAll(/"(m_[A-Za-z0-9_]+)"/g)].map((m) => m[1]!);

class Recording implements Storage {
    readonly appended: Entry[] = [];
    readonly inner = new MemoryStorage();
    load(u: string) { return this.inner.load(u); }
    create(u: string, s: StoredSnapshot) { return this.inner.create(u, s); }
    async append(u: string, e: Entry) { await this.inner.append(u, e); this.appended.push(JSON.parse(JSON.stringify(e)) as Entry); }
    saveSnapshot(u: string, s: StoredSnapshot) { return this.inner.saveSnapshot(u, s); }
}

interface Member {
    session: Session;
    editor: HookEditor;
    tasks: (() => void)[];
    reports: { where: string; lost: Lost }[];
    stops: string[];
    errors: string[];
}

/** reviewer B's rig: a hub on a generated document, the in-memory network, sessions whose pumps run when the test says */
function world(opts: { create?: () => ReturnType<typeof emptyBook> } = {}) {
    const clock = new FakeClock();
    const storage = new Recording();
    const hub = new Hub({ anonymousWriters: true, storage, create: opts.create ?? (() => genBook(seeded(1))), now: () => clock.t });
    const net = new Net(hub);
    const mk = (name: string, o: { editor?: HookEditor; limits?: Record<string, number> } = {}): Member => {
        const editor = o.editor ?? new HookEditor(emptyBook());
        const tasks: (() => void)[] = [];
        let ids = 0;
        const session = new Session({
            unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (fn) => tasks.push(fn),
            newKey: () => `${name}.${ids++}`, firstSeq: () => 0, limits: o.limits as never,
        });
        editor.session = session;
        const reports: { where: string; lost: Lost }[] = [];
        const stops: string[] = [];
        const errors: string[] = [];
        session.on('resync', (i) => reports.push({ where: 'resync', lost: { discarded: i.discarded, uncertain: i.uncertain } }));
        session.on('stopped', (i) => {
            stops.push(i.code);
            reports.push({ where: `stopped ${i.code}`, lost: { discarded: i.discarded, uncertain: i.uncertain } });
        });
        session.on('error', (e) => errors.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
        session.start();
        return { session, editor, tasks, reports, stops, errors };
    };
    const run = async (n = 3) => {
        for (let i = 0; i < n; i++) await net.settle();
    };
    /** INV-10 for the marks named: in the history at most once, reported at most once, one of the two, never both committed and discarded */
    const unaccounted = (reports: { lost: Lost }[], marks: string[]): string[] => {
        const hist = storage.appended.flatMap((e) => marksOf(e.ops));
        const disc = reports.flatMap((r) => marksOf(r.lost.discarded));
        const unc = reports.flatMap((r) => marksOf(r.lost.uncertain));
        const out: string[] = [];
        for (const m of marks) {
            const x = { hist: hist.filter((k) => k === m).length, disc: disc.filter((k) => k === m).length, unc: unc.filter((k) => k === m).length };
            if (x.hist > 1 || x.disc + x.unc > 1 || x.hist + x.disc + x.unc === 0 || (x.hist === 1 && x.disc === 1)) out.push(`${m}: history ${x.hist}, discarded ${x.disc}, uncertain ${x.unc}`);
        }
        return out;
    };
    return { clock, storage, hub, net, mk, run, unaccounted };
}

const resyncOf = (s: Session) => (s as unknown as { resync(r: string, d: string): void }).resync('protocol', 'probe');
const drain = (m: Member) => {
    while (m.tasks.length) m.tasks.shift()!();
};

type Site = 'close' | 'pump' | 'entry' | 'check' | 'welcome';

/**
 * Reviewer B's a1: an edit in flight (`m_f`), one in the buffer (`m_b`), one the editor has not handed over (`m_p`);
 * then the site flushes, and the hook inside that flush closes the session or delivers a fatal frame.
 */
async function insideFlush(site: Site, when: 'pre' | 'post', kind: 'close' | 'fatal-frame' | 'refused') {
    const w = world();
    const a = w.mk('a');
    const b = w.mk('b');
    await w.run();
    a.reports.length = 0;
    const s = a.session;
    if (kind === 'refused') s.on('refused', () => a.reports.push({ where: 'close() in refused', lost: s.close() }));
    const inflight = site !== 'check';
    if (inflight) {
        a.editor.local(cell('m_f', 0, 0));
        drain(a);
        a.editor.local(cell('m_b', 1, 1));
        drain(a);
    }
    if (site === 'entry') {
        b.editor.local(cell('m_x', 0, 4));
        drain(b);
        await w.net.stepUp(w.net.live('b')[0]!);
        await w.net.drain();
    }
    a.editor.local(cell('m_p', 2, 2));
    a.tasks.length = 0; // only the site below flushes
    a.editor.when = when;
    a.editor.hook = () => {
        if (kind === 'close') a.reports.push({ where: `close() in flush (${site})`, lost: s.close() });
        else if (kind === 'refused') a.editor.refuse();
        else w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'x', fatal: true }));
    };
    const la = w.net.live('a')[0]!;
    switch (site) {
        case 'close':
            a.reports.push({ where: 'close()', lost: s.close() });
            break;
        case 'pump':
            s.pump();
            break;
        case 'entry':
            while (la.down.length && la.down[0]!.kind !== 'frame') await w.net.stepDown(la);
            await w.net.stepDown(la);
            break;
        case 'check':
            la.handlers.message(JSON.stringify({ type: 'check', rev: s.revision, digest: 'whatever' }));
            break;
        case 'welcome':
            resyncOf(s);
            await w.net.stepUp(la);
            await w.net.stepDown(la);
            break;
    }
    await w.run();
    return {
        bad: w.unaccounted(a.reports, inflight ? ['m_f', 'm_b', 'm_p'] : ['m_p']),
        after: a.editor.after,
        phase: s.phase,
        stops: a.stops,
        reports: a.reports.map((r) => `${r.where}: d=${r.lost.discarded.length} u=${r.lost.uncertain.length}`),
    };
}

describe('R9P-B1 / REQ-C58 / INV-10: a stop from inside the editor\'s flush, at every site that flushes', () => {
    for (const kind of ['close', 'fatal-frame'] as const) {
        for (const site of ['close', 'pump', 'entry', 'check', 'welcome'] as const) {
            for (const when of ['pre', 'post'] as const) {
                it(`REQ-C58: ${kind === 'close' ? 'close()' : 'a fatal frame'} inside the flush of ${site}, hook ${when}: every marked edit is committed or reported once, and the editor is asked for nothing after the stop (it was: m_p neither, at pump, entry, check and welcome)`, async () => {
                    const r = await insideFlush(site, when, kind);
                    expect(r.bad, JSON.stringify(r)).toEqual([]);
                    expect(r.after).toEqual([]);
                    expect(r.phase).toBe('closed');
                });
            }
        }
    }
    for (const site of ['pump', 'entry', 'check', 'welcome'] as const) {
        it(`REQ-C58 / REQ-C47 / REQ-C51: the editor reports a refusal from inside the flush of ${site}, and the refused listener closes the session: every marked edit is committed or reported once (it was: m_p neither)`, async () => {
            const r = await insideFlush(site, 'post', 'refused');
            expect(r.bad, JSON.stringify(r)).toEqual([]);
            expect(r.after).toEqual([]);
        });
    }
    it('REQ-C58: what the flush handed over after a close() inside it is reported in a `stopped` event with the code CLOSED, after close() returned; nothing is reported twice, and a close() that took everything itself has no such event', async () => {
        const post = await insideFlush('pump', 'post', 'close');
        expect(post.reports).toEqual(['close() in flush (pump): d=1 u=1', 'stopped CLOSED: d=1 u=0']);
        expect(post.stops).toEqual(['CLOSED']);
        const pre = await insideFlush('pump', 'pre', 'close');
        expect(pre.reports).toEqual(['close() in flush (pump): d=2 u=1']);
        expect(pre.stops).toEqual([]);
    });
    it('REQ-C58: a fatal frame inside a flush: one `stopped` event with the fatal code, once the flush has returned, with what it handed over too', async () => {
        const r = await insideFlush('pump', 'post', 'fatal-frame');
        expect(r.stops).toEqual(['AUTH']);
        expect(r.reports).toEqual(['stopped AUTH: d=2 u=1']);
    });
    // reviewer B's killer of its S25 (`fatal()` without `|| this.stopping`)
    for (const when of ['pre', 'post'] as const) {
        it(`S25 / REQ-C57: a fatal frame inside close()'s own final flush (hook ${when}) is told of nothing: close() reports it all, once, and there is no stopped event`, async () => {
            const r = await insideFlush('close', when, 'fatal-frame');
            expect(r.reports).toEqual(['close(): d=2 u=1']);
            expect(r.stops).toEqual([]);
        });
    }
    it('REQ-C58: once a stop has begun the editor is asked for no flush: a listener of the fatal error that calls pump() (the phase is not closed yet) does not reach the editor', async () => {
        const w = world();
        const a = w.mk('a');
        w.mk('b');
        await w.run();
        const s = a.session;
        const asked: number[] = [];
        s.on('error', (e) => {
            if (!e.fatal) return;
            const n = a.editor.flushes.length;
            a.editor.local(cell('m_late', 3, 3));
            s.pump();
            asked.push(a.editor.flushes.length - n);
        });
        a.editor.local(cell('m_p', 2, 2));
        a.tasks.length = 0;
        w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'x', fatal: true }));
        await w.run();
        expect(asked).toEqual([0]);
        expect(a.stops).toEqual(['AUTH']);
        expect(w.unaccounted(a.reports, ['m_p'])).toEqual([]);
    });
    it('REQ-C58 / INV-10: an editor that closes the session inside its flush and then throws hands over what it captured: it is reported (stopped, CLOSED), once', async () => {
        class Thrower extends HookEditor {
            depth = 0;
            throwAfter = false;
            override flush(final?: boolean): Op[] {
                this.depth++;
                let out: Op[];
                try {
                    out = super.flush(final);
                } finally {
                    this.depth--;
                }
                // only the outermost flush throws (the close() inside it makes a final flush of its own)
                if (this.throwAfter && this.depth === 0) {
                    this.throwAfter = false;
                    throw Object.assign(new Error('the editor failed after it took its operations'), { captured: out });
                }
                return out;
            }
        }
        const w = world();
        const ed = new Thrower(emptyBook());
        const a = w.mk('a', { editor: ed });
        w.mk('b');
        await w.run();
        const s = a.session;
        ed.local(cell('m_f', 0, 0));
        drain(a);
        ed.local(cell('m_p', 2, 2));
        a.tasks.length = 0;
        ed.when = 'post';
        ed.hook = () => a.reports.push({ where: 'close() in flush', lost: s.close() });
        ed.throwAfter = true;
        expect(() => s.pump()).not.toThrow();
        await w.run();
        expect(w.unaccounted(a.reports, ['m_f', 'm_p'])).toEqual([]);
        expect(a.stops).toEqual(['CLOSED']);
        expect(s.phase).toBe('closed');
    });
});

/** reviewer B's a1c: a close() (or a fatal frame) from inside the editor's apply (an entry) or load (a snapshot welcome) */
async function insideApply(site: 'entry' | 'welcome', pos: 'pre' | 'post', kind: 'close' | 'fatal-frame') {
    const w = world();
    const ed = new Reentrant(emptyBook());
    const a = w.mk('a', { editor: ed });
    const b = w.mk('b');
    await w.run();
    a.reports.length = 0;
    ed.local(cell('m_f', 0, 0));
    drain(a);
    ed.local(cell('m_b', 1, 1));
    drain(a);
    if (site === 'entry') {
        b.editor.local(cell('m_x', 0, 4));
        drain(b);
        await w.net.stepUp(w.net.live('b')[0]!);
        await w.net.drain();
    }
    ed.local(cell('m_p', 2, 2));
    a.tasks.length = 0;
    ed.pos = pos;
    const s = a.session;
    // what the session still does once it is closed: a commit, a phase, a ready
    const late: string[] = [];
    s.on('commit', () => { if (s.phase === 'closed') late.push('commit after closed'); });
    s.on('ready', () => { if (s.phase === 'closed') late.push('ready after closed'); });
    const hook = () => {
        if (kind === 'close') a.reports.push({ where: 'close()', lost: s.close() });
        else w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'x', fatal: true }));
    };
    const la = w.net.live('a')[0]!;
    if (site === 'entry') {
        ed.onApply = hook;
        while (la.down.length && la.down[0]!.kind !== 'frame') await w.net.stepDown(la);
        await w.net.stepDown(la);
    } else {
        ed.onLoad = hook;
        resyncOf(s);
        await w.net.stepUp(la);
        await w.net.stepDown(la);
    }
    await w.run();
    return { bad: w.unaccounted(a.reports, ['m_f', 'm_b', 'm_p']), after: ed.after, phase: s.phase, late };
}

describe('R9P-B1 / REQ-C58: a stop from inside the editor\'s apply or load', () => {
    for (const site of ['entry', 'welcome'] as const) {
        for (const pos of ['pre', 'post'] as const) {
            for (const kind of ['close', 'fatal-frame'] as const) {
                it(`REQ-C58 / REQ-C51: ${kind === 'close' ? 'close()' : 'a fatal frame'} inside ${site === 'entry' ? 'apply' : 'load'}, hook ${pos}: every marked edit is committed or reported once, the session asks the editor for nothing more and tells of nothing more (no commit) (it was, inside load: m_p neither; what the welcome had taken was only in its locals)`, async () => {
                    const r = await insideApply(site, pos, kind);
                    expect(r.bad, JSON.stringify(r)).toEqual([]);
                    expect(r.after).toEqual([]);
                    expect(r.late).toEqual([]);
                    expect(r.phase).toBe('closed');
                });
            }
        }
    }
});

describe('R9P-B2 / REQ-C59: a state cleared while a resync is under way on the same connection', () => {
    async function cleared(variant: 'resync-then-clear' | 'clear-then-resync' | 'no-resync') {
        const w = world();
        const a = w.mk('a');
        const b = w.mk('b');
        await w.run();
        a.session.setPresence({ sel: 1 });
        await w.run();
        const seen = () => JSON.stringify(b.session.peers.get(a.session.clientId)?.state ?? null);
        const before = seen();
        if (variant === 'resync-then-clear') {
            resyncOf(a.session);
            a.session.setPresence(null);
        } else if (variant === 'clear-then-resync') {
            w.clock.advance(10); // inside the presence interval: the clearing waits for its end
            a.session.setPresence(null);
            resyncOf(a.session);
        } else {
            w.clock.advance(1000);
            a.session.setPresence(null);
        }
        await w.run();
        for (let i = 0; i < 5; i++) {
            w.clock.advance(1000);
            await w.run();
        }
        return { before, after: seen(), settled: a.session.settled };
    }
    for (const variant of ['resync-then-clear', 'clear-then-resync', 'no-resync'] as const) {
        it(`REQ-C59 / REQ-C27: ${variant}: the peer shows no state once everything is delivered (it was: the old state for ever, the server keeps a member's state across a hello on its connection)`, async () => {
            const r = await cleared(variant);
            expect(r.before).toBe('{"sel":1}');
            expect(r.settled).toBe(true);
            expect(r.after).toBe('null');
        });
    }
    it('REQ-C59 / REQ-C41 (Q3): no state is sent on a new connection when there is none (the server holds none of it)', async () => {
        const w = world();
        const a = w.mk('a');
        w.mk('b');
        await w.run();
        a.session.setPresence({ sel: 1 });
        await w.run();
        w.clock.advance(1000);
        a.session.setPresence(null);
        await w.run();
        await w.net.cut(w.net.live('a')[0]!);
        for (let i = 0; i < 5; i++) {
            w.clock.advance(1000);
            await w.run();
        }
        const link = w.net.live('a')[0]!;
        expect(link).toBeDefined();
        expect(link.seen.up.filter((f) => f.startsWith('{"type":"presence"'))).toEqual([]);
    });
    it('REQ-C59 / REQ-C41 (Q3): a state cleared while the connection is down is not sent on the next one (the new member has none)', async () => {
        const w = world();
        const a = w.mk('a');
        const b = w.mk('b');
        await w.run();
        a.session.setPresence({ sel: 1 });
        await w.run();
        await w.net.cut(w.net.live('a')[0]!);
        a.session.setPresence(null);
        for (let i = 0; i < 5; i++) {
            w.clock.advance(1000);
            await w.run();
        }
        const link = w.net.live('a')[0]!;
        expect(link).toBeDefined();
        expect(a.session.phase).toBe('live');
        expect(link.seen.up.filter((f) => f.startsWith('{"type":"presence"'))).toEqual([]);
        expect(JSON.stringify(b.session.peers.get(a.session.clientId)?.state ?? null)).toBe('null');
    });
});

describe('R9P-B4 / REQ-C61: the floors of the back-off and of the ping interval', () => {
    const build = (o: { limits?: Record<string, unknown>; backoff?: unknown }) => () =>
        new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => { throw new Error('not started'); }, ...(o.limits ? { limits: o.limits as never } : {}), ...(o.backoff !== undefined ? { backoff: o.backoff as never } : {}) });
    it('REQ-C61 / REQ-C56: PING_INTERVAL_MS from 1000, backoff.maxMs from 1000 (minMs from 1): below is a RangeError that names the floor', () => {
        expect(build({ limits: { PING_INTERVAL_MS: 999 } })).toThrow(/limits\.PING_INTERVAL_MS must be a whole number from 1000 to 2147483647, got 999/);
        expect(build({ limits: { PING_INTERVAL_MS: 1 } })).toThrow(RangeError);
        expect(build({ limits: { PING_INTERVAL_MS: 1000 } })).not.toThrow();
        expect(build({ backoff: { minMs: 1, maxMs: 999 } })).toThrow(/backoff\.maxMs must be a whole number from 1000 to 30000, got 999/);
        expect(build({ backoff: { minMs: 250, maxMs: 1 } })).toThrow(RangeError);
        expect(build({ backoff: { minMs: 1, maxMs: 1000 } })).not.toThrow();
        expect(build({ backoff: { minMs: 0, maxMs: 1000 } })).toThrow(/backoff\.minMs must be a whole number from 1 to/);
    });
    it('S07 / REQ-C56: a limit is a safe integer: 2^53 (an integer, not a safe one) is refused', () => {
        expect(build({ limits: { MAX_OPS_PER_CHANGESET: 2 ** 53 } })).toThrow(RangeError);
        expect(build({ limits: { MAX_OPS_PER_CHANGESET: 2 ** 53 - 1 } })).not.toThrow();
    });

    /** a server that is there and closes every connection at once: attempts in `ms` of fake time */
    async function attempts(backoff: { minMs: number; maxMs: number }, random: number, ms: number): Promise<number> {
        const clock = new FakeClock();
        const s = new Session({
            unit: 'doc', editor: new ModelEditor(emptyBook()), clock, random: () => random, backoff,
            connect: (h) => { queueMicrotask(() => h.close()); return { send() {}, close() {} }; },
        });
        s.start();
        for (let t = 0; t < ms; t += 10) {
            clock.advance(10);
            await Promise.resolve();
        }
        const n = s.stats.connects;
        s.close();
        return n;
    }
    it('REQ-C61 (measured): at the floor of the back-off a session makes at most 2 attempts a second against a server that closes every connection (it was, at maxMs 1: 60 000 in 120 s of fake time, about 765 a second of real time)', async () => {
        const worst = await attempts({ minMs: 1, maxMs: 1000 }, 0, 120_000);
        const middle = await attempts({ minMs: 1, maxMs: 1000 }, 0.5, 120_000);
        const usual = await attempts({ minMs: 250, maxMs: 30_000 }, 0.5, 120_000);
        console.log(`REQ-C61: attempts in 120 s at backoff 1/1000: ${worst} (random 0), ${middle} (random 0.5); the default: ${usual}`);
        // the delay doubles from 1 ms to 1 000 ms × (0.5 + random / 2): ten quick attempts, then one every 0.5 to 1 s
        expect(worst).toBeLessThanOrEqual(12 + 2 * 120);
        expect(middle).toBeLessThan(worst);
        expect(usual).toBeLessThan(20);
    });
    it('REQ-C61 (measured): at the floor of the ping interval a healthy session sends at most 60 pings a minute, and two sessions with both timeouts 0 come to rest (it was, at 1 ms: 2 654 frames for 30, and no rest with the timeouts 0)', async () => {
        for (const limits of [{ PING_INTERVAL_MS: 1000 }, { PING_INTERVAL_MS: 1000, PING_TIMEOUT_MS: 0, ACK_TIMEOUT_MS: 0 }] as Record<string, number>[]) {
            const w = world();
            const a = w.mk('a', { limits });
            const b = w.mk('b', { limits });
            await w.run();
            a.editor.local(cell('m_a', 0, 0));
            b.editor.local(cell('m_b', 1, 1));
            const start = w.net.links.reduce((n, l) => n + l.seen.up.filter((f) => f.startsWith('{"type":"ping"')).length, 0);
            for (let step = 0; step < 600; step++) {
                w.clock.advance(100);
                drain(a);
                drain(b);
                await w.net.settle();
            }
            const pings = w.net.links.reduce((n, l) => n + l.seen.up.filter((f) => f.startsWith('{"type":"ping"')).length, 0) - start;
            const room = await w.hub.peek('doc');
            console.log(`REQ-C61: ${JSON.stringify(limits)}: ${pings} pings of two sessions in 60 s, connects ${a.session.stats.connects + b.session.stats.connects}`);
            expect(pings).toBeLessThanOrEqual(2 * 61);
            expect(a.session.settled && b.session.settled).toBe(true);
            expect(a.session.stats.connects + b.session.stats.connects).toBe(2);
            expect(a.editor.digest()).toBe(room!.digest());
            expect(b.editor.digest()).toBe(room!.digest());
            a.session.close();
            b.session.close();
        }
    });
});

describe('R9P-B6 / REQ-C62 / REQ-P46: an editor that throws something that is no Error', () => {
    class Throwing extends HookEditor {
        mode: 'none' | 'apply' | 'load' = 'none';
        value: unknown = undefined;
        override apply(ops: readonly Op[]): void {
            if (this.mode === 'apply') throw this.value;
            super.apply(ops);
        }
        override load(b: Parameters<ModelEditor['load']>[0]): void {
            if (this.mode === 'load') throw this.value;
            super.load(b);
        }
    }
    type Where = 'pump' | 'entry-flush' | 'entry-apply' | 'check-flush' | 'welcome-load';
    async function site(where: Where, value: unknown) {
        const w = world();
        const ed = new Throwing(emptyBook());
        ed.value = value;
        const a = w.mk('a', { editor: ed });
        const b = w.mk('b');
        await w.run();
        const reasons: string[] = [];
        const details: string[] = [];
        a.session.on('resync', (r) => { reasons.push(r.reason); details.push(String(r.detail)); });
        const escaped: string[] = [];
        const guarded = (f: () => void) => {
            try { f(); } catch (e) { escaped.push(String(e)); }
        };
        const flushThrows = () => { ed.when = 'pre'; ed.hook = () => { throw value; }; };
        if (where === 'pump') {
            flushThrows();
            ed.local(cell('m1', 0, 0));
            a.tasks.length = 0;
            guarded(() => a.session.pump());
        } else if (where === 'entry-flush' || where === 'entry-apply') {
            if (where === 'entry-flush') flushThrows(); else ed.mode = 'apply';
            b.editor.local(cell('m2', 1, 1));
            drain(b);
            await w.run(4);
        } else if (where === 'check-flush') {
            flushThrows();
            guarded(() => w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'check', rev: a.session.revision, digest: 'x' })));
        } else {
            ed.mode = 'load';
            resyncOf(a.session);
            await w.run(4);
        }
        for (let i = 0; i < 8; i++) {
            w.clock.advance(5000);
            while (a.tasks.length) guarded(() => a.tasks.shift()!());
            await w.run(3);
        }
        const out = { escaped, reasons: [...new Set(reasons)].sort(), details: [...new Set(details)], stops: a.stops, phase: a.session.phase };
        a.session.close();
        b.session.close();
        return out;
    }
    for (const where of ['pump', 'entry-flush', 'entry-apply', 'check-flush', 'welcome-load'] as const) {
        it(`REQ-C62: ${where}: undefined, null, a string, an object without a prototype: the same resync or stop as an Error, nothing escapes (it was: a TypeError from inside the catch; at welcome-load a resync for ever instead of LOAD_FAILED)`, async () => {
            const control = await site(where, new Error('editor failed'));
            expect(control.escaped).toEqual([]);
            for (const [name, v] of [['undefined', undefined], ['null', null], ['a string', 'editor failed'], ['an object without a prototype', Object.create(null)]] as const) {
                const r = await site(where, v);
                expect(r.escaped, name).toEqual([]);
                expect({ reasons: r.reasons, stops: r.stops, phase: r.phase }, name).toEqual({ reasons: control.reasons, stops: control.stops, phase: control.phase });
            }
            if (where === 'welcome-load') expect(control.stops).toEqual(['LOAD_FAILED']);
        });
    }
});

describe('R9P-B9: reviewer B\'s killers of the session\'s mutants', () => {
    it('S47 / REQ-C27: a state set between the hello of a resync and its welcome goes out once, after the welcome', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        const link = w.net.live('a')[0]!;
        const before = link.seen.up.length;
        resyncOf(a.session);
        a.session.setPresence({ x: 2 });
        await w.run();
        const kinds = link.seen.up.slice(before).map((f) => (JSON.parse(f) as { type: string }).type);
        expect(kinds.filter((k) => k === 'presence').length).toBe(1);
        expect(kinds.indexOf('presence')).toBeGreaterThan(kinds.indexOf('hello'));
    });
    it('S51 / REQ-C22: one operation that no frame can carry (1 500 characters under MAX_FRAME_CHARS 2 048, 1 024 kept for the envelope) is refused here, not sent', async () => {
        const w = world();
        const a = w.mk('a', { limits: { MAX_FRAME_CHARS: 2048 } });
        const reasons: string[] = [];
        a.session.on('resync', (i) => reasons.push(i.reason));
        await w.run();
        a.editor.local(cell('x'.repeat(1500), 0, 0));
        drain(a);
        await w.run();
        expect(reasons).toContain('TOO_LARGE');
        expect(w.storage.appended.length).toBe(0);
    });
    it('S60 / REQ-C42 / 04 REQ-AD73: the flush before the load of a snapshot welcome is final', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        a.editor.flushes.length = 0;
        resyncOf(a.session);
        await w.run();
        expect(a.editor.loads).toBeGreaterThan(1);
        expect(a.editor.flushes).toContain('final');
    });
    it('S64 / REQ-C9: with two hellos out, the answer to the first does not count, and no third hello goes out once the session is live', () => {
        const clock = new FakeClock();
        const wires: { h: { open(): void; message(raw: string): void; close(): void }; sent: string[] }[] = [];
        const session = new Session({
            unit: 'doc', editor: new ModelEditor(emptyBook()), clock, random: () => 0.5, newKey: () => 'k', firstSeq: () => 0,
            connect: (h) => {
                const wire = { h: h as never, sent: [] as string[] };
                wires.push(wire);
                return { send: (raw: string) => { wire.sent.push(raw); }, close() {} };
            },
        });
        const caps = { families: [], exclusive: false };
        const common = { type: 'welcome', rev: 0, h: 'a'.repeat(16), client: 'c1', seq: 0, forgot: 0, role: 'writer', user: 'u', peers: [], caps };
        const welcomeSnap = JSON.stringify({ ...common, snapshot: bookToJson(emptyBook()) });
        const welcomeOps = JSON.stringify({ ...common, ops: [] });
        session.start();
        wires[0]!.h.open();
        wires[0]!.h.message(welcomeSnap);
        expect(session.phase).toBe('live');
        wires[0]!.h.close();
        clock.advance(10_000);
        expect(wires.length).toBe(2);
        wires[1]!.h.open();
        const hellos = () => wires[1]!.sent.map((f) => JSON.parse(f) as { type: string }).filter((m) => m.type === 'hello');
        expect(hellos().length).toBe(1);
        resyncOf(session);
        expect(hellos().length).toBe(2);
        wires[1]!.h.message(welcomeOps);
        expect(hellos().length).toBe(2);
        expect(session.phase).not.toBe('live');
        wires[1]!.h.message(welcomeSnap);
        expect(session.phase).toBe('live');
        clock.advance(1_000);
        expect(hellos().length).toBe(2);
        expect(wires.length).toBe(2);
        session.close();
    });
});

describe('R9P-B9 / LIM-74 / INV-10: the report of a stop holds every kind of operation exactly once', () => {
    /** a document with room for removals and moves, and a merge to remove */
    const start = () => {
        const b = emptyBook();
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 40, columnCount: 12 }));
        b.order.push('s1');
        b.sheets.get('s1')!.merges.push({ r0: 30, r1: 31, c0: 0, c1: 1 });
        return b;
    };
    const FLIGHT: Op[] = [
        { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] },
        { t: 'merges.remove', sheet: 's1', rects: [{ r0: 30, r1: 31, c0: 0, c1: 1 }] },
        { t: 'rows.remove', sheet: 's1', at: 25, n: 1 },
        { t: 'rows.move', sheet: 's1', from: 10, n: 1, to: 13 },
        { t: 'cols.move', sheet: 's1', from: 2, n: 1, to: 5 },
        { t: 'cols.remove', sheet: 's1', at: 10, n: 1 },
        { t: 'rows.insert', sheet: 's1', at: 3, n: 2 },
    ];
    const BUFFER: Op[] = [
        { t: 'rows.remove', sheet: 's1', at: 20, n: 2 },
        { t: 'rows.move', sheet: 's1', from: 5, n: 2, to: 9 },
        { t: 'cols.move', sheet: 's1', from: 6, n: 1, to: 1 },
        { t: 'merges.add', sheet: 's1', rects: [{ r0: 4, r1: 5, c0: 3, c1: 4 }] },
        { t: 'cols.remove', sheet: 's1', at: 0, n: 1 },
    ];
    const PENDING: Op[] = [{ t: 'rows.remove', sheet: 's1', at: 0, n: 1 }, { t: 'merges.remove', sheet: 's1', rects: [{ r0: 3, r1: 4, c0: 2, c1: 3 }] }];
    const texts = (ops: readonly Op[]) => ops.map((o) => canon(o as never)).sort();

    for (const sent of [true, false] as const) {
        it(`INV-10: close() with a changeset in flight that was ${sent ? 'sent (uncertain)' : 'never handed to the connection (discarded)'}, a buffer and edits not handed over: each operation of each kind is reported once, in the right list (SB3, SB4, SB5, SB7, SB8 left removals, moves or merges out, or reported them twice, and no simulation saw it)`, async () => {
            const w = world({ create: start });
            let failSubmit = !sent;
            const connect = w.net.connector('a');
            const editor = new HookEditor(emptyBook());
            const tasks: (() => void)[] = [];
            const session = new Session({
                unit: 'doc', editor, clock: w.clock, random: () => 0.5, schedule: (fn) => tasks.push(fn), newKey: () => 'a', firstSeq: () => 0,
                connect: (h) => {
                    const t = connect(h);
                    return { send: (raw: string) => { if (failSubmit && raw.startsWith('{"type":"submit"')) throw new Error('the socket is gone'); t.send(raw); }, close: () => t.close() };
                },
            });
            session.start();
            await w.run();
            expect(session.phase).toBe('live');
            for (const op of FLIGHT) expect(editor.local(structuredClone(op))).toBeNull();
            while (tasks.length) tasks.shift()!();
            failSubmit = false;
            for (const op of BUFFER) expect(editor.local(structuredClone(op))).toBeNull();
            while (tasks.length) tasks.shift()!();
            for (const op of PENDING) expect(editor.local(structuredClone(op))).toBeNull();
            tasks.length = 0;
            const lost = session.close();
            if (sent) {
                expect(texts(lost.uncertain)).toEqual(texts(FLIGHT));
                expect(texts(lost.discarded)).toEqual(texts([...BUFFER, ...PENDING]));
            } else {
                expect(lost.uncertain).toEqual([]);
                expect(texts(lost.discarded)).toEqual(texts([...FLIGHT, ...BUFFER, ...PENDING]));
            }
            expect(w.storage.appended).toEqual([]);
        });
    }
});

/**
 * Spec review round 2, SR2-B4 (reviewer B's p/snapshot-report): the twin of the test above for the report of a snapshot
 * `welcome` (07 REQ-C17, REQ-C34): a changeset in flight, a buffer and edits the editor has not handed over, every kind the
 * simulation cannot see (10 LIM-74), then a snapshot welcome. Each operation is reported once, in the list its fate says,
 * in the order of REQ-C17 (in flight, buffer, editor). B's one-line mutants of `onWelcome`'s `discarded` (only the
 * structure operations of the changeset in flight dropped, those of the buffer reported twice, in flight and buffer
 * swapped) survived every session and simulation file; the second case (the fate `uncertain`) is the twin for D4.
 */
describe('SR2-B4 / LIM-74 / INV-10 / REQ-C17: the report of a snapshot welcome holds every kind of operation exactly once', () => {
    /** a document with room for removals and moves, a merge to remove, and a second sheet the others write on */
    const start = () => {
        const b = emptyBook();
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 40, columnCount: 12 }));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 4, columnCount: 4 }));
        b.order.push('s1', 's2');
        b.sheets.get('s1')!.merges.push({ r0: 30, r1: 31, c0: 0, c1: 1 });
        return b;
    };
    const FLIGHT: Op[] = [
        { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] },
        { t: 'merges.remove', sheet: 's1', rects: [{ r0: 30, r1: 31, c0: 0, c1: 1 }] },
        { t: 'rows.remove', sheet: 's1', at: 25, n: 1 },
        { t: 'rows.move', sheet: 's1', from: 10, n: 1, to: 13 },
        { t: 'cols.move', sheet: 's1', from: 2, n: 1, to: 5 },
        { t: 'cols.remove', sheet: 's1', at: 10, n: 1 },
        { t: 'rows.insert', sheet: 's1', at: 3, n: 2 },
    ];
    const BUFFER: Op[] = [
        { t: 'rows.remove', sheet: 's1', at: 20, n: 2 },
        { t: 'rows.move', sheet: 's1', from: 5, n: 2, to: 9 },
        { t: 'cols.move', sheet: 's1', from: 6, n: 1, to: 1 },
        { t: 'merges.add', sheet: 's1', rects: [{ r0: 4, r1: 5, c0: 3, c1: 4 }] },
        { t: 'cols.remove', sheet: 's1', at: 0, n: 1 },
    ];
    const PENDING: Op[] = [{ t: 'rows.remove', sheet: 's1', at: 0, n: 1 }, { t: 'merges.remove', sheet: 's1', rects: [{ r0: 3, r1: 4, c0: 2, c1: 3 }] }];
    const texts = (ops: readonly Op[]) => ops.map((o) => canon(o as never));
    const other = (tag: string, r: number): Op => ({ t: 'cells.set', sheet: 's2', cells: { [r]: { 0: { c: { v: tag, t: 1 } } } } }) as Op;

    for (const fate of ['discarded', 'uncertain'] as const) {
        it(`INV-10 / REQ-C17 / REQ-C34: the changeset in flight ${fate === 'discarded' ? 'never handed to a connection (fate discarded)' : 'sent on an earlier connection, lost, and the server may have forgotten it (fate uncertain)'}, a buffer and edits not handed over: each operation once, in its list and in REQ-C17's order`, async () => {
            const clock = new FakeClock();
            const storage = new Recording();
            // the uncertain case needs the server to forget a client (06 §3.11): a snapshot at every revision, MAX_BEHIND 2
            const room = fate === 'uncertain' ? { limits: { MAX_BEHIND: 2, SNAPSHOT_EVERY: 1 } } : undefined;
            const hub = new Hub({ anonymousWriters: true, storage, create: start, now: () => clock.t, ...(room ? { room } : {}) });
            const net = new Net(hub);
            const connect = net.connector('a');
            const editor = new ModelEditor(emptyBook());
            const tasks: (() => void)[] = [];
            let failSubmit = fate === 'discarded';
            const session = new Session({
                unit: 'doc', editor, clock, random: () => 0.5, schedule: (fn) => tasks.push(fn), newKey: () => 'a', firstSeq: () => 0,
                connect: (h) => {
                    const t = connect(h);
                    return { send: (raw: string) => { if (failSubmit && raw.startsWith('{"type":"submit"')) throw new Error('the socket is gone'); t.send(raw); }, close: () => t.close() };
                },
            });
            const reports: { discarded: Op[]; uncertain: Op[] }[] = [];
            session.on('resync', (i) => reports.push({ discarded: [...i.discarded], uncertain: [...i.uncertain] }));
            session.start();
            for (let i = 0; i < 3; i++) await net.settle();
            expect(session.phase).toBe('live');
            for (const op of FLIGHT) expect(editor.local(structuredClone(op))).toBeNull();
            // the pump: the submit is refused by the socket (the connection is let go of), or written and lost on the way
            while (tasks.length) tasks.shift()!();
            if (fate === 'uncertain') net.live('a')[0]!.up.length = 0;
            failSubmit = false;
            for (const op of BUFFER) expect(editor.local(structuredClone(op))).toBeNull();
            while (tasks.length) tasks.shift()!();
            for (const op of PENDING) expect(editor.local(structuredClone(op))).toBeNull();
            tasks.length = 0;
            if (fate === 'uncertain') {
                // c commits on the other sheet and leaves; b commits three times: the snapshot at revision 4 forgets c
                // (its revision 1 < 4 − MAX_BEHIND), so `forgot` is 2, after the changeset in flight's base 0 + 1 (REQ-C34)
                const helper = (name: string) => {
                    const ed = new ModelEditor(emptyBook());
                    const s = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, schedule: (f) => void clock.setTimeout(f, 0), newKey: () => name, firstSeq: () => 0 });
                    s.start();
                    return { s, ed };
                };
                const c = helper('c');
                await net.settle();
                expect(c.ed.local(other('m_c', 0))).toBeNull();
                c.s.pump();
                await net.settle();
                c.s.close();
                await net.settle();
                const b = helper('b');
                await net.settle();
                for (let r = 1; r <= 3; r++) {
                    expect(b.ed.local(other(`m_b${r}`, r))).toBeNull();
                    b.s.pump();
                    await net.settle();
                }
                expect(marksOf(storage.appended.flatMap((e) => e.ops))).toEqual(['m_c', 'm_b1', 'm_b2', 'm_b3']);
                // the connection that carried the changeset breaks; the next one asks for a snapshot
                await net.cut(net.live('a')[0]!);
            }
            (session as unknown as { resync(r: string, d: string): void }).resync('protocol', 'SR2-B4');
            for (let round = 0; round < 40 && reports.length === 0; round++) {
                clock.advance(2000);
                while (tasks.length) tasks.shift()!();
                await net.settle();
            }
            expect(reports.length, 'a snapshot welcome was handled and reported').toBe(1);
            const r = reports[0]!;
            const flight = fate === 'discarded' ? FLIGHT : [];
            // every operation once (one left out or repeated shows here), in the order 07 REQ-C17 gives: in flight, buffer, editor
            expect(texts(r.uncertain)).toEqual(texts(fate === 'uncertain' ? FLIGHT : []));
            expect(texts(r.discarded)).toEqual(texts([...flight, ...BUFFER, ...PENDING]));
            // nothing of a's reached the history
            expect(storage.appended.flatMap((e) => e.ops).filter((op) => sheetOf(op) === 's1')).toEqual([]);
        });
    }
});

describe('QB1 (round 9) / REQ-C27 point 1: setPresence judges the depth of what it sends', () => {
    it('REQ-C27 / REQ-C44: a state whose prototype has a deep enumerable member is taken (its text is shallow, the server takes it); one whose own member is as deep is refused', async () => {
        const deep = (n: number): unknown => (n === 0 ? 1 : { a: deep(n - 1) });
        const proto = { inherited: deep(200) };
        const state = Object.create(proto) as Record<string, unknown>;
        state.sel = 1;
        const w = world();
        const a = w.mk('a');
        const b = w.mk('b');
        await w.run();
        expect(() => a.session.setPresence(state as never)).not.toThrow();
        await w.run();
        expect(JSON.stringify(b.session.peers.get(a.session.clientId)?.state ?? null)).toBe('{"sel":1}');
        const own = { sel: 1, deep: deep(200) };
        expect(() => a.session.setPresence(own as never)).toThrow(/nested too deeply/);
    });
});
