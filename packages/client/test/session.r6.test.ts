/**
 * Round 6 of the protocol review, the session's side (spec 07): what the server would refuse for ever is refused
 * where it is given (REQ-C43, REQ-C27), a flush of any length is taken whole (REQ-C46, INV-10), an editor that keeps
 * failing is reported once (REQ-C29), a changeset in flight that a transform lengthened is cut again before it is
 * resent (REQ-C45), and the reviewers' surviving mutants (R6P-B7).
 */
import type { Book, JsonObject, Op } from '@univer-collab/ot';
import type { Editor, Lost, ResyncInfo, SessionOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS, parseClientMessage } from '@univer-collab/protocol';
import * as protocol from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, Session } from '../src/index';

const cellOp = (r: number, c: number, v: string | number): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v, t: typeof v === 'number' ? 2 : 1 } } } } }) as Op;

/** An object nested `depth` levels (the object itself is level 1). */
function nest(depth: number): JsonObject {
    let v: JsonObject = {};
    for (let i = 1; i < depth; i++) v = { a: v };
    return v;
}

interface Client<E extends Editor> {
    editor: E;
    session: Session;
    resyncs: ResyncInfo[];
    errors: { code: string; msg: string; fatal: boolean }[];
    stopped: (Lost & { code: string })[];
}

/** A hub on memory storage, an in-memory network, and sessions on it; ids are the keys. */
function world(o: { room?: ConstructorParameters<typeof Hub>[0]['room']; auth?: ConstructorParameters<typeof Hub>[0]['authenticate'] } = {}) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, ...o.room }, authenticate: o.auth, now: () => clock.t });
    const net = new Net(hub);
    const join = <E extends Editor>(name: string, make: () => E, opts: Partial<SessionOptions> = {}): Client<E> => {
        let n = 0;
        const editor = make();
        const session = new Session({
            unit: 'doc', editor, connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5,
            newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0, ...opts,
        });
        const c: Client<E> = { editor, session, resyncs: [], errors: [], stopped: [] };
        session.on('resync', (i) => c.resyncs.push(i));
        session.on('error', (e) => c.errors.push(e));
        session.on('stopped', (e) => c.stopped.push(e));
        return c;
    };
    /** let time pass: every timer fires, every frame is delivered */
    const run = async (ms: number, step = 1000) => {
        for (let t = 0; t < ms; t += step) {
            clock.advance(step);
            await net.settle();
        }
    };
    return { clock, storage, hub, net, join, run };
}

const model = () => new ModelEditor(emptyBook());

/** An editor that hands over, at its next flush, as many operations as it is told to hold. */
class BulkEditor extends ModelEditor {
    held: Op[] = [];
    override flush(final?: boolean): Op[] {
        const out = super.flush(final);
        if (this.held.length === 0) return out;
        const all = this.held;
        this.held = [];
        for (const op of out) all.push(op);
        return all;
    }
}

/** An editor whose capture failed, as the adapter's does (04 REQ-AD59): every flush throws the same error, with what it had captured. */
class StickyEditor extends ModelEditor {
    failure: (Error & { captured: Op[] }) | null = null;
    fail(): void {
        this.failure = Object.assign(new Error('capture failed'), { captured: super.flush() });
    }
    override flush(final?: boolean): Op[] {
        if (this.failure) throw this.failure;
        return super.flush(final);
    }
    override apply(ops: readonly Op[]): void {
        if (this.failure) throw this.failure;
        super.apply(ops);
    }
    override load(b: Book): void {
        this.failure = null;
        super.load(b);
    }
}

describe('REQ-C43 / R6P-B5: what the server would refuse in every hello is refused where it is given', () => {
    const editor = model();
    const base: SessionOptions = { unit: 'doc', editor, connect: () => ({ send: () => {}, close: () => {} }) };

    it('REQ-C43: a token over 8192 characters, a family name that is no id, more than MAX_FAMILIES families, a unit that is no id: the constructor throws a RangeError', () => {
        const cases: [string, Partial<SessionOptions>][] = [
            ['token', { token: 't'.repeat(8193) }],
            ['family', { families: ['f'.repeat(LIMITS.MAX_ID_LENGTH + 1)] }],
            ['empty family', { families: [''] }],
            ['families', { families: Array.from({ length: LIMITS.MAX_FAMILIES + 1 }, (_, i) => `f${i}`) }],
            ['unit', { unit: 'u'.repeat(LIMITS.MAX_ID_LENGTH + 1) }],
            ['empty unit', { unit: '' }],
        ];
        for (const [name, o] of cases) expect(() => new Session({ ...base, ...o }), name).toThrow(RangeError);
        // the bounds themselves are taken, and the hello they make passes the server's parser
        const sent: string[] = [];
        const s = new Session({
            ...base, unit: 'u'.repeat(LIMITS.MAX_ID_LENGTH), token: 't'.repeat(8192), families: Array.from({ length: LIMITS.MAX_FAMILIES }, () => 'f'.repeat(LIMITS.MAX_ID_LENGTH)),
            connect: (h) => {
                queueMicrotask(() => h.open());
                return { send: (raw) => void sent.push(raw), close: () => {} };
            },
            clock: new FakeClock(),
        });
        s.start();
        return Promise.resolve().then(() => {
            expect(sent.length).toBe(1);
            expect(parseClientMessage(sent[0]!).ok).toBe(true);
            s.close();
        });
    });

    it('REQ-C43 / R6P-B5: a token function that returns a token the server would refuse stops the session at its hello (fatal AUTH, with the reason); it does not reconnect for ever', async () => {
        for (const token of [() => 't'.repeat(8193), () => 7 as unknown as string]) {
            const w = world();
            const a = w.join('a', model, { token });
            a.session.start();
            await w.run(120_000, 10_000);
            expect(a.session.phase).toBe('closed');
            expect(a.errors).toHaveLength(1);
            expect(a.errors[0]).toMatchObject({ code: 'AUTH', fatal: true });
            expect(a.errors[0]!.msg).toMatch(/^the token function returned (a token of 8193 characters|a number); the server takes a string of at most 8192 characters$/);
            expect(a.stopped).toHaveLength(1);
            expect(a.session.stats.connects).toBe(1);
        }
    });
});

describe('REQ-C27 / REQ-C44: a presence state is checked where it is set, and what is sent is what was checked', () => {
    it('REQ-C44 / R6P-A5: setPresence refuses a state deeper than MAX_PRESENCE_DEPTH, as one too large, and takes one exactly that deep', async () => {
        const w = world();
        const a = w.join('a', model);
        a.session.start();
        await w.net.settle();
        const bound = LIMITS.MAX_FRAME_DEPTH - 3;
        expect(protocol.MAX_PRESENCE_DEPTH).toBe(bound);
        expect(() => a.session.setPresence(nest(bound + 1))).toThrow(/^presence state is nested too deeply$/);
        expect(() => a.session.setPresence(nest(LIMITS.MAX_FRAME_DEPTH + 10))).toThrow(/^presence state is nested too deeply$/);
        // far deeper than any stack: refused all the same, not with a stack overflow
        let huge: JsonObject = {};
        for (let i = 0; i < 200_000; i++) huge = { a: huge };
        expect(() => a.session.setPresence(huge)).toThrow(/^presence state is nested too deeply$/);
        expect(() => a.session.setPresence(nest(bound))).not.toThrow();
        await w.run(10_000);
        expect(a.errors).toEqual([]);
        expect(a.session.phase).toBe('live');
    });

    it('REQ-C27 [R6P-B7, B-S20]: a state of exactly MAX_PRESENCE_CHARS characters is taken, one of a character more is refused', async () => {
        const w = world();
        const a = w.join('a', model);
        a.session.start();
        await w.net.settle();
        const sized = (n: number) => ({ x: 'a'.repeat(n - '{"x":""}'.length) });
        expect(JSON.stringify(sized(LIMITS.MAX_PRESENCE_CHARS)).length).toBe(LIMITS.MAX_PRESENCE_CHARS);
        expect(() => a.session.setPresence(sized(LIMITS.MAX_PRESENCE_CHARS))).not.toThrow();
        expect(() => a.session.setPresence(sized(LIMITS.MAX_PRESENCE_CHARS + 1))).toThrow(/too large/);
    });

    it('REQ-C44 / R6P-B5: changing the object after setPresence changes nothing that is sent: after a reconnect the state checked is sent again, and nothing is refused', async () => {
        const w = world();
        const a = w.join('a', model);
        a.session.start();
        await w.net.settle();
        const state: Record<string, unknown> = { cursor: { row: 1, col: 2 } };
        a.session.setPresence(state as JsonObject);
        await w.net.settle();
        // the application reuses its object, and makes it far too large
        (state.cursor as Record<string, unknown>).note = 'x'.repeat(5000);
        await w.net.cut(w.net.live('a')[0]!);
        await w.run(60_000);
        expect(a.errors).toEqual([]);
        expect(a.resyncs).toEqual([]);
        const sent = w.net.links.flatMap((l) => l.seen.up).filter((raw) => raw.startsWith('{"type":"presence"'));
        expect(sent.length).toBeGreaterThanOrEqual(2);
        for (const raw of sent) expect(raw).toBe('{"type":"presence","state":{"cursor":{"row":1,"col":2}}}');
    });
});

describe('REQ-C46 / INV-10 / R6P-B2: a flush of any length is taken whole', () => {
    /** a flush of `n` operations, each one cell; held by the editor until the session takes them */
    const bulk = (n: number) => Array.from({ length: n }, (_, i) => cellOp(i % 8, i % 4, i));
    const N = 130_000; // above the about 124 000 arguments a call takes on this engine

    it('REQ-C46 / INV-10: one flush of 130 000 operations taken by pump: nothing throws, and every one of them is in flight or in the buffer (close reports them all)', async () => {
        const w = world();
        const a = w.join('a', () => new BulkEditor(emptyBook()));
        a.session.start();
        await w.net.settle();
        a.editor.held = bulk(N);
        expect(() => a.session.pump()).not.toThrow();
        const lost = a.session.close();
        expect(lost.discarded.length + lost.uncertain.length).toBe(N);
        expect(lost.uncertain.length).toBe(LIMITS.MAX_OPS_PER_CHANGESET);
    });

    it('REQ-C46 / INV-10: one flush of 130 000 operations taken when a remote entry arrives: transformed against it and kept, not taken for a capture failure', async () => {
        const w = world();
        // a budget that the transform of one cell write against all of them stays within (REQ-P21 allows a larger one)
        const a = w.join('a', () => new BulkEditor(emptyBook()), { schedule: () => {}, limits: { MAX_TRANSFORM_WORK: 1e10 } });
        const b = w.join('b', model);
        a.session.start();
        b.session.start();
        await w.net.settle();
        a.editor.held = bulk(N);
        b.editor.local(cellOp(7, 3, 'remote'));
        const la = w.net.live('a')[0]!;
        await w.net.stepUp(w.net.live('b')[0]!);
        expect(la.down).toHaveLength(1);
        await w.net.stepDown(la); // the entry: the session flushes the editor before it transforms
        expect(a.resyncs).toEqual([]);
        expect(a.session.revision).toBe(1);
        const lost = a.session.close();
        expect(lost.discarded.length + lost.uncertain.length).toBe(N);
    });
});

describe('REQ-C29 / REQ-C42 / INV-10 [R6P-B3]: what the session gives up is reported exactly once', () => {
    for (const where of ['error', 'stopped'] as const) {
        it(`REQ-C29 / INV-10: an editor that keeps throwing what it captured; the server stops the session, and a close() from a listener of '${where}' is told of nothing again`, async () => {
            const w = world();
            const a = w.join('a', () => new StickyEditor(emptyBook()), { schedule: () => {} });
            a.session.start();
            await w.net.settle();
            a.editor.local(cellOp(0, 0, 'mine-1'));
            a.editor.local(cellOp(1, 1, 'mine-2'));
            a.editor.fail();
            const fromClose: Lost[] = [];
            a.session.on(where, () => void fromClose.push(a.session.close()));
            w.net.live('a')[0]!.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'AUTH', msg: 'no', fatal: true }) });
            await w.net.settle();
            const told = JSON.stringify([...fromClose, ...a.stopped]).match(/mine-\d/g) ?? [];
            expect(told.sort()).toEqual(['mine-1', 'mine-2']);
            expect(a.stopped).toHaveLength(1);
            expect(a.stopped[0]!.discarded).toHaveLength(2);
        });
    }

    it('REQ-C29 [R6P-B7, B-S23]: a changeset the server rejected is discarded, not uncertain, when the session stops before the snapshot arrives', async () => {
        const w = world();
        const a = w.join('a', model);
        a.session.start();
        await w.net.settle();
        const link = w.net.live('a')[0]!;
        a.editor.local(cellOp(0, 0, 'mine'));
        expect(link.up).toHaveLength(1);
        const seq = (JSON.parse(link.up[0]!) as { seq: number }).seq;
        link.up.length = 0; // it never reaches the server
        link.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'reject', seq, code: 'CONFLICT', msg: 'x' }) });
        await w.net.stepDown(link); // the reject; the session asks for a snapshot, which has not come
        const lost = a.session.close();
        expect(lost.uncertain).toEqual([]);
        expect(JSON.stringify(lost.discarded)).toContain('"mine"');
    });
});

describe('REQ-C45 / R6P-B4: a changeset in flight that a transform made longer is cut again before it is resent', () => {
    it('REQ-C45: MAX_OPS_PER_CHANGESET 1; a removal of rows splits around a row inserted inside it while its frame is lost: it is resent as two changesets, committed, and nobody reloads', async () => {
        const limits = { MAX_OPS_PER_CHANGESET: 1 };
        const w = world({ room: { limits } });
        const a = w.join('a', model, { limits });
        const b = w.join('b', model, { limits });
        a.session.start();
        b.session.start();
        await w.net.settle();
        const la = w.net.live('a')[0]!;
        const lb = w.net.live('b')[0]!;
        a.editor.local({ t: 'rows.remove', sheet: 's1', at: 2, n: 4 });
        expect(la.up).toHaveLength(1);
        b.editor.local({ t: 'rows.insert', sheet: 's1', at: 4, n: 1 });
        await w.net.stepUp(lb);
        await w.net.stepDown(lb);
        while (la.down.length) await w.net.stepDown(la);
        // A's frame is lost with its connection; on the next one its changeset in flight holds two removals
        await w.net.cut(la);
        await w.run(20_000);
        expect(a.resyncs).toEqual([]);
        expect(b.resyncs).toEqual([]);
        const room = (await w.net.hub.peek('doc'))!;
        expect(room.entries().map((e) => `${e.client}:${e.ops.map((op) => op.t).join('+')}`)).toEqual(['b:rows.insert', 'a:rows.remove', 'a:rows.remove']);
        expect(a.editor.digest()).toBe(room.digest());
        expect(b.editor.digest()).toBe(room.digest());
        // nothing the room refused on the way
        const rejects = w.net.links.flatMap((l) => l.seen.down).filter((raw) => raw.startsWith('{"type":"reject"'));
        expect(rejects).toEqual([]);
    });

    it('REQ-C45: the default limits, a full changeset (1999 cell writes and a removal) lengthened to 2001 operations: resent as two changesets, committed', async () => {
        const w = world();
        const a = w.join('a', model, { schedule: () => {} });
        const b = w.join('b', model);
        a.session.start();
        b.session.start();
        await w.net.settle();
        const la = w.net.live('a')[0]!;
        const lb = w.net.live('b')[0]!;
        for (let i = 0; i < LIMITS.MAX_OPS_PER_CHANGESET - 1; i++) a.editor.local(cellOp(i % 8, i % 4, i));
        a.editor.local({ t: 'rows.remove', sheet: 's1', at: 2, n: 4 });
        a.session.pump();
        expect((JSON.parse(la.up[0]!) as { ops: unknown[] }).ops).toHaveLength(LIMITS.MAX_OPS_PER_CHANGESET);
        b.editor.local({ t: 'rows.insert', sheet: 's1', at: 4, n: 1 });
        await w.net.stepUp(lb);
        await w.net.stepDown(lb);
        while (la.down.length) await w.net.stepDown(la);
        await w.net.cut(la);
        await w.run(20_000);
        expect(a.resyncs).toEqual([]);
        const room = (await w.net.hub.peek('doc'))!;
        const mine = room.entries().filter((e) => e.client === 'a');
        expect(mine.map((e) => e.ops.length)).toEqual([LIMITS.MAX_OPS_PER_CHANGESET, 1]);
        expect(a.editor.digest()).toBe(room.digest());
    });
});

describe('REQ-P1 / REQ-C39 [R6P-B7]: the reviewers\' surviving mutants', () => {
    it('REQ-P1 [B-X5]: an entry the session has applied already is a duplicate and is ignored: no reload, the document does not change', async () => {
        const w = world();
        const a = w.join('a', model);
        const b = w.join('b', model);
        a.session.start();
        b.session.start();
        await w.net.settle();
        const ops: string[] = [];
        w.net.onDown = (link, raw) => {
            if (link.name === 'b' && raw.startsWith('{"type":"op"')) ops.push(raw);
        };
        a.editor.local(cellOp(0, 0, 'x'));
        await w.net.settle();
        expect(ops).toHaveLength(1);
        expect(b.session.revision).toBe(1);
        const before = b.editor.digest();
        w.net.live('b')[0]!.down.push({ kind: 'frame', raw: ops[0]! });
        await w.net.settle();
        expect(b.resyncs).toEqual([]);
        expect(b.session.revision).toBe(1);
        expect(b.editor.digest()).toBe(before);
    });

    it('REQ-C39 [B-S26]: every frame that does not wait starts a slice of its own: with the clock far from where the session started, a catch-up that costs no time is handled in one go', async () => {
        const w = world();
        const a = w.join('a', model);
        const b = w.join('b', model);
        a.session.start();
        b.session.start();
        await w.net.settle();
        w.clock.t = 1_000_000;
        await w.net.cut(w.net.live('a')[0]!);
        for (let i = 0; i < 10; i++) {
            b.editor.local(cellOp(i % 8, i % 4, i));
            await w.net.settle();
        }
        const before = a.session.stats.slices;
        await w.run(5000);
        expect(a.session.phase).toBe('live');
        expect(a.session.revision).toBe(10);
        expect(a.session.stats.slices - before).toBe(0);
    });
});

describe('REQ-S55 / REQ-C43: a limit given as undefined is the default', () => {
    it('R7SB-3 (the session\'s side): MAX_OPS_PER_CHANGESET undefined in the session\'s limits batches as the default does', async () => {
        const w = world();
        const a = w.join('a', model, { limits: { MAX_OPS_PER_CHANGESET: undefined } });
        a.session.start();
        await w.net.settle();
        a.editor.local(cellOp(0, 0, 'x'));
        await w.run(5000);
        expect(a.session.settled).toBe(true);
        const room = (await w.net.hub.peek('doc'))!;
        expect(room.entries().map((e) => e.ops.length)).toEqual([1]);
    });
});
