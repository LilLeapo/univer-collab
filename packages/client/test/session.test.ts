/**
 * Scenario tests of the protocol: session + hub + room over an in-memory network where the test decides the
 * order of everything. Each scenario names the requirement or the review finding it pins down.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Authenticate, RoomOptions } from '../../server/src/index';
import type { Connect, Lost, ResyncInfo, SessionOptions, SocketConstructor, WireHandlers } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { applied, bookToJson, emptyBook, OT_VERSION, transformSeq } from '@univer-collab/ot';
import { book, setCell, sheetJson, v } from '../../ot/test/helpers';
import { clientIdOf, Hub, MemoryStorage } from '../../server/src/index';
import { chainHash, LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { FakeClock, type Link, Net } from '../../testkit/src/net';
import { ModelEditor, Session, takeBatch, webSocketConnect } from '../src/index';

interface World {
    storage: MemoryStorage;
    net: Net;
    clock: FakeClock;
    join: (name: string, o?: Partial<SessionOptions>) => Client;
    newHub: () => Hub;
    converged: () => Promise<void>;
    log: () => Promise<string[]>;
}

interface Client {
    name: string;
    editor: ModelEditor;
    session: Session;
    resyncs: ResyncInfo[];
    errors: { code: string; msg: string; fatal: boolean }[];
    stopped: (Lost & { code: string })[];
    edit: (op: Op) => void;
    cell: (r: number, c: number) => unknown;
}

function world(opts: { room?: RoomOptions; initial?: Book; auth?: Authenticate; storage?: MemoryStorage; clock?: FakeClock } = {}): World {
    const storage = opts.storage ?? new MemoryStorage();
    const initial = opts.initial ?? book(1, 8, 4);
    // ids are the keys themselves here, so that scenarios can name clients; identity.test.ts covers the real derivation
    const newHub = () => new Hub({ anonymousWriters: true, storage, create: () => initial, room: { clientId: (key) => key, ...opts.room }, authenticate: opts.auth, now: () => clock.t });
    const clock = opts.clock ?? new FakeClock();
    const net = new Net(newHub());
    const clients: Client[] = [];
    const join = (name: string, o: Partial<SessionOptions> = {}): Client => {
        let n = 0;
        const editor = new ModelEditor(emptyBook());
        const session = new Session({
            unit: 'doc',
            editor,
            connect: net.connector(name),
            clock,
            schedule: (fn) => fn(),
            random: () => 0.5,
            newKey: () => (n++ === 0 ? name : `${name}#${n}`),
            firstSeq: () => 0,
            ...o,
        });
        const c: Client = {
            name,
            editor,
            session,
            resyncs: [],
            errors: [],
            stopped: [],
            edit: (op) => expect(editor.local(op), `${name}: ${JSON.stringify(op)}`).toBe(null),
            cell: (r, col) => editor.book.sheets.get('s1')?.cells.get(r)?.get(col)?.c?.v,
        };
        session.on('resync', (i) => c.resyncs.push(i));
        session.on('error', (e) => c.errors.push(e));
        session.on('stopped', (e) => c.stopped.push(e));
        session.start();
        clients.push(c);
        return c;
    };
    return {
        storage,
        net,
        clock,
        join,
        newHub,
        converged: async () => {
            const room = (await net.hub.peek('doc'))!;
            expect(room, 'room is loaded').toBeTruthy();
            for (const c of clients) {
                if (c.session.phase === 'closed') continue;
                expect(c.session.settled, `${c.name} settled (${c.session.phase})`).toBe(true);
                expect(c.editor.digest(), `${c.name} equals the server`).toBe(room.digest());
            }
        },
        log: async () => ((await net.hub.peek('doc'))?.entries() ?? []).map((e) => `${e.rev}:${e.client}:${e.seq}`),
    };
}

const insertRows = (at: number, n = 1): Op => ({ t: 'rows.insert', sheet: 's1', at, n });
const moveRows = (from: number, n: number, to: number): Op => ({ t: 'rows.move', sheet: 's1', from, n, to });
const frames = (raws: string[], type: string) => raws.map((r) => JSON.parse(r) as { type: string; [k: string]: unknown }).filter((m) => m.type === type);

/**
 * CPU time this thread used, in ms. Unlike the wall clock it does not grow because the machine is busy with
 * something else, and unlike the CPU time of the process it does not count the collector's helper threads.
 */
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

describe('session: the ordinary course', () => {
    it('loads the document, commits a change, and tells the others', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        expect(a.session.role).toBe('writer');
        a.edit(setCell(1, 1, { c: v(5) }));
        expect(a.session.settled).toBe(false);
        await w.net.settle();
        expect(b.cell(1, 1)).toBe(5);
        expect(await w.log()).toEqual(['1:A:1']);
        expect(a.session.revision).toBe(1);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('transforms concurrent changes on both sides (INV-C1, REQ-C13)', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(insertRows(0));
        b.edit(setCell(3, 0, { c: v(7) }));
        await w.net.settle();
        expect(a.cell(4, 0)).toBe(7);
        expect(b.cell(4, 0)).toBe(7);
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        await w.converged();
    });

    it('keeps one changeset in flight and batches what was typed meanwhile (REQ-P2, REQ-C22)', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        a.edit(setCell(0, 1, { c: v(2) }));
        a.edit(setCell(0, 2, { c: v(3) }));
        const link = w.net.live('A')[0]!;
        expect(frames(link.up, 'submit')).toHaveLength(1);
        await w.net.settle();
        expect(await w.log()).toEqual(['1:A:1', '2:A:2']);
        expect(frames(link.seen.up, 'submit').map((m) => (m.ops as Op[]).length)).toEqual([1, 2]);
        await w.converged();
    });

    it('LIM-4 / REQ-C25: edits made offline are sent after reconnecting, transformed over what was missed', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        await w.net.cut(w.net.live('A')[0]!);
        expect(a.session.phase).toBe('offline');
        a.edit(setCell(3, 0, { c: v('offline') }));
        b.edit(insertRows(0, 2));
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        expect(b.cell(5, 0)).toBe('offline');
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });
});

describe('session: reconnecting', () => {
    it('R1P-1 / REQ-P11 / REQ-C16: a changeset rewritten while in flight is resent on the revision it was rewritten for', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(3, 0, { c: v(7) })); // submit is on its way, base 0
        b.edit(insertRows(0));
        const la = w.net.live('A')[0]!;
        const lb = w.net.live('B')[0]!;
        await w.net.stepUp(lb); // the server commits B's insert as revision 1
        while (await w.net.stepDown(la)); // A hears of it and moves its own change to row 4
        await w.net.cut(la); // A's submit never reached the server
        w.clock.advance(1);
        await w.net.settle();
        const resent = frames(w.net.live('A')[0]!.seen.up, 'submit');
        expect(resent).toHaveLength(1);
        expect(resent[0]!.base).toBe(1);
        expect(a.cell(4, 0)).toBe(7);
        expect(b.cell(4, 0)).toBe(7);
        expect(sheetJson((await w.net.hub.peek('doc'))!.state()).cells).toEqual({ 4: { 0: { c: { v: 7, t: 2 } } } });
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        await w.converged();
    });

    it('R1P-1 / REQ-P11: the same when the missed revision only arrives with the reconnect', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(3, 0, { c: v(7) }));
        await w.net.cut(w.net.live('A')[0]!); // lost on the way
        b.edit(insertRows(0));
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        expect(a.cell(4, 0)).toBe(7);
        expect(b.cell(4, 0)).toBe(7);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('REQ-P5: a changeset that was committed but whose ack was lost is not committed twice', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(insertRows(2));
        const la = w.net.live('A')[0]!;
        await w.net.stepUp(la); // committed; the ack is on its way back
        await w.net.cut(la); // and is lost
        a.edit(setCell(0, 0, { c: v('next') }));
        w.clock.advance(1);
        await w.net.settle();
        expect(await w.log()).toEqual(['1:A:1', '2:A:2']);
        expect(b.editor.book.sheets.get('s1')!.rowCount).toBe(9);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('R1P-15 / REQ-C14: an answer to something already settled is ignored', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        const la = w.net.live('A')[0]!;
        const submit = la.up[0]!;
        await w.net.settle();
        // the same submit again, as a retransmission would deliver it: the server answers with the same ack
        la.up.push(submit, submit);
        await w.net.settle();
        expect(frames(la.seen.down, 'ack')).toHaveLength(3);
        expect(await w.log()).toEqual(['1:A:1']);
        expect(a.resyncs).toEqual([]);
        expect(a.session.settled).toBe(true);
    });

    it('R1P-9 / REQ-S4 / REQ-P17: when the storage fails nothing is acknowledged, and the changeset is committed after reconnecting', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        w.storage.failNextAppend = true;
        a.edit(setCell(2, 2, { c: v('kept') }));
        await w.net.settle();
        expect(a.session.phase).toBe('offline');
        expect(b.session.phase).toBe('offline');
        expect(a.errors.map((e) => e.code)).toEqual(['UNAVAILABLE']);
        expect(w.storage.appends).toBe(0);
        // REQ-S44: the changeset is tried again once APPEND_RETRY_MS has passed since its append failed
        for (let i = 0; i < 4; i++) {
            w.clock.advance(500);
            await w.net.settle();
        }
        expect(await w.log()).toEqual(['1:A:1']);
        expect(b.cell(2, 2)).toBe('kept');
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        await w.converged();
    });

    it('R1P-10 / REQ-C24: a changeset that never gets through is given up, and reported', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('doomed') }));
        const isSubmit = (raw: string | undefined) => raw !== undefined && (JSON.parse(raw) as { type: string }).type === 'submit';
        let killed = 0;
        for (let i = 0; i < 8 && a.resyncs.length === 0; i++) {
            const l = w.net.live('A')[0];
            if (l) {
                // everything gets through except the submit, which breaks the connection every time
                for (;;) {
                    while (await w.net.stepDown(l));
                    if (!l.alive || l.up.length === 0 || isSubmit(l.up[0])) break;
                    await w.net.stepUp(l);
                }
                if (l.alive && isSubmit(l.up[0])) {
                    await w.net.cut(l);
                    killed++;
                }
            }
            w.clock.advance(40_000); // long enough for any back-off, short of the timeout for a connection that does not open
        }
        expect(killed).toBe(4);
        await w.net.settle();
        expect(a.resyncs).toHaveLength(1);
        expect(a.resyncs[0]!.reason).toBe('undeliverable');
        expect(a.resyncs[0]!.discarded).toEqual([setCell(0, 0, { c: v('doomed') })]);
        expect(a.cell(0, 0)).toBe(undefined);
        await w.converged();
    });

    it('a server restart is survived: state comes back from storage, clients continue (REQ-S3)', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        b.edit(insertRows(0));
        await w.net.settle();
        const before = (await w.net.hub.peek('doc'))!.digest();
        await w.net.restart(w.newHub()); // no shutdown hook ran: only the log is there
        a.edit(setCell(5, 1, { c: v('after') }));
        w.clock.advance(1);
        await w.net.settle();
        expect(b.cell(5, 1)).toBe('after');
        expect((await w.net.hub.peek('doc'))!.head).toBe(3);
        expect(before).not.toBe((await w.net.hub.peek('doc'))!.digest());
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        await w.converged();
    });

    it('R1P-3 / REQ-S8 / REQ-P15: a client ahead of, or beside, the server history gets the server state instead of a continuation', async () => {
        const w = world();
        const a = w.join('A');
        const c = w.join('C');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        const backup = w.storage.backup('doc'); // holds revision 1
        a.edit(setCell(1, 0, { c: v(222) }));
        await w.net.settle(); // revision 2, known to A and C
        // the server goes down, is restored from the older copy, and comes back without revision 2
        await w.net.restart(w.newHub());
        w.storage.restore('doc', backup);
        w.clock.fireNext((due) => due === 0); // one of the two is back first
        await w.net.settle();
        const first = a.session.phase === 'live' ? a : c;
        const second = first === a ? c : a;
        expect(first.resyncs.map((r) => r.reason)).toEqual(['server']); // it was ahead of the server
        first.edit(setCell(5, 3, { c: v(33) })); // a different revision 2
        first.edit(setCell(4, 3, { c: v(44) }));
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        // the second one holds the lost revision 2 at a revision number the server has again: only the hash tells
        expect(second.resyncs.map((r) => r.reason)).toEqual(['server']);
        expect(second.cell(1, 0)).toBe(undefined);
        expect(second.cell(5, 3)).toBe(33);
        await w.converged();
    });
});

describe('session: giving up and reloading', () => {
    it('R1P-16 / REQ-C9: one conflict is one resynchronisation, although the server also rejects the changeset', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        b.edit(insertRows(0));
        a.edit(moveRows(0, 1, 3)); // no rule against a concurrent insert on the same axis (T-S6)
        const la = w.net.live('A')[0]!;
        const lb = w.net.live('B')[0]!;
        await w.net.stepUp(lb);
        while (await w.net.stepDown(la)); // A sees the conflict first and asks for the state
        expect(a.session.phase).toBe('resyncing');
        await w.net.settle(); // the reject for the changeset arrives while A waits
        expect(frames(la.seen.down, 'reject').map((m) => m.code)).toEqual(['CONFLICT']);
        expect(a.resyncs).toHaveLength(1);
        expect(a.resyncs[0]!.reason).toBe('conflict');
        expect(a.resyncs[0]!.discarded).toEqual([moveRows(0, 1, 3)]);
        expect(a.session.stats.resyncs).toBe(1);
        expect(b.resyncs).toEqual([]);
        await w.converged();
    });

    it('INV-5 / REQ-P16: the server rejects what the client would have refused, and the client reloads', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        b.edit(insertRows(0));
        a.edit(moveRows(0, 1, 3));
        const la = w.net.live('A')[0]!;
        const lb = w.net.live('B')[0]!;
        await w.net.stepUp(lb);
        await w.net.stepUp(la); // the server sees the conflict first
        await w.net.settle();
        expect(a.resyncs).toHaveLength(1);
        expect(['conflict', 'CONFLICT']).toContain(a.resyncs[0]!.reason);
        expect(a.resyncs[0]!.discarded).toEqual([moveRows(0, 1, 3)]);
        expect(await w.log()).toEqual(['1:B:1']);
        await w.converged();
    });

    it('R1P-14 / INV-10 / REQ-C2 / REQ-C25: what is typed while waiting for the reload is reported as discarded too', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        b.edit(insertRows(0));
        a.edit(moveRows(0, 1, 3));
        const la = w.net.live('A')[0]!;
        await w.net.stepUp(w.net.live('B')[0]!);
        while (await w.net.stepDown(la));
        expect(a.session.phase).toBe('resyncing');
        a.edit(setCell(6, 0, { c: v('typed while waiting') }));
        await w.net.settle();
        expect(a.resyncs).toHaveLength(1);
        expect(a.resyncs[0]!.discarded).toEqual([moveRows(0, 1, 3), setCell(6, 0, { c: v('typed while waiting') })]);
        expect(a.cell(6, 0)).toBe(undefined);
        await w.converged();
    });

    it('R1P-27 / REQ-C17 / REQ-C34: a changeset that was committed is not reported as discarded when the state is reloaded', async () => {
        const w = world({ room: { limits: { MAX_BEHIND: 2 } } });
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('mine') }));
        const la = w.net.live('A')[0]!;
        await w.net.stepUp(la); // committed
        await w.net.cut(la); // ack lost
        for (let i = 0; i < 4; i++) b.edit(setCell(1, i, { c: v(i) }));
        await w.net.settle(); // A is now too far behind to catch up
        w.clock.advance(1);
        await w.net.settle();
        expect(a.resyncs).toHaveLength(1);
        expect(a.resyncs[0]!.reason).toBe('server');
        expect(a.resyncs[0]!.discarded).toEqual([]);
        expect(a.cell(0, 0)).toBe('mine');
        await w.converged();
    });

    it('a reader cannot change the document: its edit is undone and reported (FORBIDDEN, REQ-C22)', async () => {
        const w = world({ auth: (token) => ({ user: token ?? 'guest', role: token === 'w' ? 'writer' : 'reader' }) });
        const a = w.join('A', { token: 'w' });
        const r = w.join('R', { token: 'r' });
        await w.net.settle();
        expect(r.session.role).toBe('reader');
        r.edit(setCell(0, 0, { c: v('nope') }));
        await w.net.settle();
        expect(r.resyncs.map((x) => x.reason)).toEqual(['FORBIDDEN']);
        expect(r.resyncs[0]!.discarded).toHaveLength(1);
        expect(await w.log()).toEqual([]);
        // the session knows its role: it gives the edit up itself instead of sending it to be rejected
        expect(w.net.links.filter((l) => l.name === 'R').flatMap((l) => frames(l.seen.up, 'submit'))).toEqual([]);
        expect(r.session.stats.submitted).toBe(0);
        a.edit(setCell(0, 0, { c: v('yes') }));
        await w.net.settle();
        expect(r.cell(0, 0)).toBe('yes');
        await w.converged();
    });

    it('LIM-9: an operation the server does not replicate is rejected as UNSUPPORTED and undone', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const op: Op = { t: 'exclusive', sheet: 's1', muts: [{ id: 'some.plugin.mutation', params: { x: 1 } }] };
        a.edit(op);
        await w.net.settle();
        expect(a.resyncs.map((x) => x.reason)).toEqual(['UNSUPPORTED']);
        expect(a.resyncs[0]!.discarded).toEqual([op]);
        await w.converged();
    });

    it('REQ-C3: repeated trouble backs off instead of hammering the server', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const bad: Op = { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: {} }] };
        a.edit(bad);
        await w.net.settle();
        expect(a.resyncs).toHaveLength(1);
        a.edit(bad);
        await w.net.settle();
        // the second reload in a row waits for a timer
        expect(a.session.phase).toBe('resyncing');
        expect(a.resyncs).toHaveLength(1);
        w.clock.advance(1000);
        await w.net.settle();
        expect(a.resyncs).toHaveLength(2);
        await w.converged();
    });

    it('R1P-30 / REQ-G1 / REQ-S10 / REQ-C20: a replica that silently differs is found by the periodic digest and reloaded', async () => {
        const w = world({ room: { limits: { SNAPSHOT_EVERY: 3 } } });
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        // B's copy goes wrong without B noticing (a bug in an adapter, say)
        b.editor.book.sheets.get('s1')!.cells.set(7, new Map([[3, { c: { v: 'ghost', t: 1 } }]]));
        for (let i = 0; i < 3; i++) {
            a.edit(setCell(0, i, { c: v(i) }));
            await w.net.settle();
        }
        expect(b.resyncs.map((x) => x.reason)).toEqual(['diverged']);
        expect(b.cell(7, 3)).toBe(undefined);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('R1P-6 / REQ-C18: two sessions that were given the same client id do not swallow each other\'s changes', async () => {
        const w = world();
        const t1 = w.join('T1', { newKey: (() => { let n = 0; return () => (n++ === 0 ? 'same' : `t1-${n}`); })() });
        await w.net.settle();
        t1.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        const t2 = w.join('T2', { newKey: (() => { let n = 0; return () => (n++ === 0 ? 'same' : `t2-${n}`); })() });
        await w.net.settle();
        // T1 holds the id with a connection numbered as high: T2 is refused under it and comes back under its own (REQ-P24)
        w.clock.advance(1);
        await w.net.settle();
        expect(t2.session.clientId).not.toBe('same');
        expect(t1.errors).toEqual([]);
        t2.edit(setCell(2, 2, { c: v(9) }));
        await w.net.settle();
        expect(t1.cell(2, 2)).toBe(9);
        expect(t2.cell(0, 0)).toBe(1);
        expect((await w.log()).length).toBe(2);
        await w.converged();
    });

    it('R1P-6 / REQ-C19: even when both commit under the same id at the same time, the loser is told', async () => {
        const w = world();
        const same = () => { let n = 0; return () => (n++ === 0 ? 'same' : `fresh-${Math.random()}`); };
        const t1 = w.join('T1', { newKey: same() });
        await w.net.settle();
        const t2 = w.join('T2', { newKey: same() }); // nothing committed under the id yet: undetectable for now
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        t1.edit(setCell(0, 0, { c: v('one') }));
        t2.edit(setCell(2, 2, { c: v('two') }));
        for (let i = 0; i < 6; i++) {
            await w.net.settle();
            w.clock.advance(1000);
        }
        await w.net.settle();
        const state = sheetJson((await w.net.hub.peek('doc'))!.state()).cells as Record<string, unknown>;
        const lost = [...t1.resyncs, ...t2.resyncs].flatMap((r) => r.discarded);
        // every change is either in the document or was reported as discarded
        for (const [r, c, text] of [[0, 0, 'one'], [2, 2, 'two']] as const) {
            const inDoc = JSON.stringify(state).includes(`"${text}"`);
            const reported = lost.some((op) => JSON.stringify(op) === JSON.stringify(setCell(r, c, { c: v(text) })));
            expect(inDoc || reported, `${text}: in document=${inDoc}, reported=${reported}`).toBe(true);
        }
        expect(t1.session.clientId).not.toBe(t2.session.clientId);
        await w.converged();
    });
});

describe('session: refusals', () => {
    it('R1P-11 / REQ-P12 / REQ-C21: a version mismatch stops the session instead of reconnecting forever', async () => {
        const w = world({ room: { families: ['cf'] } });
        const a = w.join('A'); // does not support the family the document uses (R1P-12)
        await w.net.settle();
        expect(a.session.phase).toBe('closed');
        expect(a.errors).toEqual([expect.objectContaining({ code: 'VERSION', fatal: true })]);
        expect(w.clock.timers.size).toBe(0);
        const b = w.join('B', { families: ['cf'] });
        await w.net.settle();
        expect(b.session.phase).toBe('live');
        expect(b.session.caps.families).toEqual(['cf']);
    });

    it('REQ-S16 / REQ-C21: a connection that is not allowed in is told so and stops', async () => {
        const w = world({ auth: () => null });
        const a = w.join('A');
        await w.net.settle();
        expect(a.session.phase).toBe('closed');
        expect(a.errors.map((e) => e.code)).toEqual(['AUTH']);
    });

    it('heartbeat (REQ-C11): a silent connection is dropped and replaced', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const first = w.net.live('A')[0]!;
        w.clock.advance(15_000);
        expect(frames(first.up, 'ping')).toHaveLength(1);
        await w.net.settle();
        expect(frames(first.seen.down, 'pong')).toHaveLength(1);
        // now the network swallows everything
        w.clock.advance(15_000);
        first.up.length = 0;
        w.clock.advance(15_000);
        first.up.length = 0;
        w.clock.advance(15_000);
        first.up.length = 0;
        w.clock.advance(15_000);
        first.up.length = 0;
        expect(first.alive).toBe(true); // 45 s after the unanswered ping: not yet longer than the timeout
        w.clock.advance(15_000);
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        expect(first.alive).toBe(false);
        expect(a.session.phase).toBe('live');
        expect(a.session.stats.connects).toBe(2);
    });
});

/**
 * A server that loses, repeats or garbles what it sends (a bug, a broken proxy, an attack). The session cannot
 * prevent that; it must notice, and end up on the server's real state (REQ-G1: no silent divergence).
 * The frames are changed on the wire, between the real room and the session.
 */
describe('session: a server that misbehaves', () => {
    type Frame = { type: string; [k: string]: unknown };
    /** change the first frame of a type that is on its way to a client */
    function tamper(link: Link, type: string, change: (m: Frame) => void): void {
        for (const ev of link.down) {
            if (ev.kind !== 'frame') continue;
            const m = JSON.parse(ev.raw) as Frame;
            if (m.type !== type) continue;
            change(m);
            ev.raw = JSON.stringify(m);
            return;
        }
        throw new Error(`no ${type} frame is on its way to ${link.name}`);
    }
    const inject = (link: Link, m: Frame): void => void link.down.push({ kind: 'frame', raw: JSON.stringify(m) });
    const hashAfterWelcome = (link: Link): string => frames(link.seen.down, 'welcome').at(-1)!.h as string;

    it('REQ-C1 / REQ-C34 / INV-7 / LIM-23: an ack for something else than what was applied here is not accepted', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        a.edit(setCell(1, 1, { c: v('mine') }));
        await w.net.stepUp(la);
        tamper(la, 'ack', (m) => (m.h = 'ffffffffffffffff'));
        await w.net.settle();
        expect(a.resyncs.map((x) => x.reason)).toEqual(['diverged']);
        // what was committed under the old id cannot be known, so the session goes on under a new one
        expect(a.session.clientId).not.toBe('A');
        // ... and the changeset is reported as "may or may not be in the document", not as discarded
        expect(a.resyncs[0]!.discarded).toEqual([]);
        expect(a.resyncs[0]!.uncertain).toEqual([setCell(1, 1, { c: v('mine') })]);
        expect(b.resyncs).toEqual([]);
        a.edit(setCell(2, 2, { c: v('after') }));
        await w.net.settle();
        expect(b.cell(2, 2)).toBe('after');
        await w.converged();
    });

    it('REQ-P9 / REQ-C13: an entry that does not continue this session\'s history is not applied', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        b.edit(setCell(0, 0, { c: v('real') }));
        await w.net.stepUp(w.net.live('B')[0]!);
        tamper(la, 'op', (m) => (m.ops = [setCell(0, 0, { c: v('forged') })]));
        while (await w.net.stepDown(la));
        expect(a.cell(0, 0), 'the forged operation never reaches the editor').toBeUndefined();
        expect(a.session.phase).toBe('resyncing');
        await w.net.settle();
        expect(a.resyncs.map((x) => x.reason)).toEqual(['diverged']);
        expect(a.cell(0, 0)).toBe('real');
        await w.converged();
    });

    it('REQ-C13: a lost frame is noticed as a gap in the revisions', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const lb = w.net.live('B')[0]!;
        b.edit(setCell(0, 0, { c: v(1) }));
        await w.net.stepUp(lb);
        while (await w.net.stepDown(lb));
        b.edit(setCell(0, 1, { c: v(2) }));
        await w.net.stepUp(lb);
        expect(frames(la.down.flatMap((e) => (e.kind === 'frame' ? [e.raw] : [])), 'op')).toHaveLength(2);
        la.down.splice(la.down.findIndex((e) => e.kind === 'frame' && e.raw.includes('"type":"op"')), 1);
        await w.net.settle();
        expect(a.resyncs.map((x) => [x.reason, x.detail])).toEqual([['protocol', 'revision 2 after 0']]);
        expect([a.cell(0, 0), a.cell(0, 1)]).toEqual([1, 2]);
        await w.converged();
    });

    it('REQ-P9 / REQ-C16: a catch-up that stops short of the revision it announces is not taken for complete', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        await w.net.cut(w.net.live('A')[0]!);
        b.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        b.edit(setCell(0, 1, { c: v(2) }));
        await w.net.settle();
        w.clock.advance(1);
        const la = w.net.live('A')[0]!;
        while (await w.net.stepDown(la)); // open -> hello
        await w.net.stepUp(la);
        tamper(la, 'welcome', (m) => {
            expect((m.ops as unknown[]).length).toBe(2);
            (m.ops as unknown[]).pop();
        });
        await w.net.settle();
        expect(a.resyncs.map((x) => [x.reason, x.detail])).toEqual([['protocol', 'catch-up does not reach the announced revision']]);
        expect([a.cell(0, 0), a.cell(0, 1)]).toEqual([1, 2]);
        await w.converged();
    });

    it('REQ-C16: a server that answers a request for its state with "nothing new" is not believed', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const h0 = hashAfterWelcome(la);
        b.edit(insertRows(0));
        a.edit(moveRows(0, 1, 3)); // conflicts with the insert: A will ask for the state
        await w.net.stepUp(w.net.live('B')[0]!);
        while (await w.net.stepDown(la));
        expect(a.session.phase).toBe('resyncing');
        while (await w.net.stepUp(la)); // the submit (rejected) and the hello
        tamper(la, 'welcome', (m) => {
            delete m.snapshot;
            m.ops = [];
            m.rev = 0;
            m.h = h0;
        });
        await w.net.settle();
        expect(a.session.phase, 'asks again, after a pause (REQ-C3)').toBe('resyncing');
        w.clock.advance(1000);
        await w.net.settle();
        // the changeset is not sent again on a state the session has given up
        expect(w.net.links.filter((l) => l.name === 'A').flatMap((l) => frames(l.seen.up, 'submit'))).toHaveLength(1);
        expect(a.resyncs.map((x) => x.reason)).toEqual(['conflict']);
        expect(a.resyncs[0]!.discarded).toEqual([moveRows(0, 1, 3)]);
        await w.converged();
    });

    it('REQ-P9 / REQ-C13: operations from the server are checked before they reach the editor', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const h0 = hashAfterWelcome(la);
        b.edit(setCell(0, 0, { c: v('real') }));
        await w.net.stepUp(w.net.live('B')[0]!);
        // well chained, but the content is not in the form an operation may carry
        const bad = [{ t: 'cells.set', sheet: 's1', cells: { 3: { 3: { c: { v: 1 } } } } }] as unknown as Op[];
        tamper(la, 'op', (m) => {
            m.ops = bad;
            m.h = chainHash(h0, m.client as string, m.seq as number, bad);
        });
        while (await w.net.stepDown(la));
        expect(a.editor.book.sheets.get('s1')!.cells.get(3), 'not applied').toBeUndefined();
        await w.net.settle();
        expect(a.resyncs.map((x) => x.reason)).toEqual(['apply-failed']);
        expect(a.resyncs[0]!.detail).toMatch(/normal form/);
        await w.converged();
    });

    it('REQ-C15: a reject that names another changeset than the one in flight is ignored', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        a.edit(setCell(0, 0, { c: v('kept') }));
        inject(la, { type: 'reject', seq: 7, code: 'CONFLICT', msg: 'stray' });
        while (await w.net.stepDown(la));
        expect(a.session.phase).toBe('live');
        await w.net.settle();
        expect(a.resyncs).toEqual([]);
        expect(await w.log()).toEqual(['1:A:1']);
        await w.converged();
    });

    it('R1P-16 / REQ-C9: what arrives while the session waits for the server\'s state is not applied', async () => {
        // the server takes one operation per changeset, the client does not know that.
        // (Also LIM-14: the first changeset stays committed when the next one of the same burst of edits is refused.)
        const w = world({ room: { limits: { MAX_OPS_PER_CHANGESET: 1 } } });
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const commits: number[] = [];
        a.session.on('commit', (c) => commits.push(c.rev));
        a.edit(setCell(1, 0, { c: v('a1') }));
        a.edit(setCell(1, 1, { c: v('a2') }));
        a.edit(setCell(1, 2, { c: v('a3') }));
        await w.net.stepUp(la); // the first is committed
        while (await w.net.stepDown(la)); // ack; the other two go out together
        await w.net.stepUp(la); // rejected: TOO_LARGE
        while (await w.net.stepDown(la));
        expect(a.session.phase).toBe('resyncing');
        expect(commits).toEqual([1]);
        // B's change is committed and reaches A before the answer to A's request does; nothing is wrong with it
        b.edit(setCell(0, 0, { c: v('B') }));
        await w.net.stepUp(w.net.live('B')[0]!);
        while (await w.net.stepDown(w.net.live('B')[0]!));
        await w.net.stepUp(w.net.live('B')[0]!);
        expect(frames(la.down.flatMap((e) => (e.kind === 'frame' ? [e.raw] : [])), 'op')).toHaveLength(1);
        while (await w.net.stepDown(la));
        expect(a.session.phase).toBe('resyncing');
        expect(commits, 'no revision is reported on a state that is being given up').toEqual([1]);
        expect(a.session.stats.remote).toBe(0);
        expect(a.cell(0, 0)).toBeUndefined();
        await w.net.settle();
        expect(a.resyncs.map((x) => x.reason)).toEqual(['TOO_LARGE']);
        expect(a.resyncs[0]!.discarded).toEqual([setCell(1, 1, { c: v('a2') }), setCell(1, 2, { c: v('a3') })]);
        expect(a.cell(0, 0)).toBe('B');
        expect(a.cell(1, 0)).toBe('a1');
        await w.converged();
    });

    it('R1P-9 / REQ-C12: a changeset the server never answers is sent again over a new connection', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const first = w.net.live('A')[0]!;
        a.edit(setCell(0, 0, { c: v('late') }));
        expect(frames(first.up, 'submit')).toHaveLength(1);
        first.up.length = 0; // swallowed on the way; the connection itself stays healthy
        for (let t = 0; t < 60_000; t += 15_000) {
            w.clock.advance(15_000);
            await w.net.settle(); // pings are answered
            expect(first.alive, `still connected after ${t + 15_000} ms`).toBe(t + 15_000 <= 60_000);
        }
        w.clock.advance(15_000);
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        expect(first.alive).toBe(false);
        expect(a.session.stats.connects).toBe(2);
        expect(await w.log()).toEqual(['1:A:1']);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });
});

/** a connector whose connections refuse to send the frames `fail` picks (a socket that closed under the session) */
function failing(inner: Connect, fail: (frame: { type: string }) => boolean): Connect {
    return (handlers) => {
        const wire = inner(handlers);
        return {
            send: (raw) => {
                if (fail(JSON.parse(raw) as { type: string })) throw new Error('socket is closed');
                wire.send(raw);
            },
            close: () => wire.close(),
        };
    };
}

/** timers fire on whole minutes only: what a browser does to a tab that has been in the background for a while */
class ThrottledClock extends FakeClock {
    override setTimeout(fn: () => void, ms: number): unknown {
        const at = Math.ceil((this.t + Math.max(ms, 1)) / 60_000) * 60_000;
        return super.setTimeout(fn, at - this.t);
    }
}

/** a storage that can be switched off, and counts how often a document is read from it */
class Outage extends MemoryStorage {
    down = false;
    loads = 0;

    override async load(unit: string) {
        this.loads++;
        return super.load(unit);
    }

    override async append(unit: string, entry: Entry) {
        if (this.down) throw new Error('disk full');
        return super.append(unit, entry);
    }

    // a storage that is down stores nothing: a snapshot stored while appends fail tells the room that the storage
    // refuses only the changeset (06 REQ-S44, the probe of R4P-A3)
    override async saveSnapshot(unit: string, snapshot: Parameters<MemoryStorage['saveSnapshot']>[1]) {
        if (this.down) throw new Error('disk full');
        return super.saveSnapshot(unit, snapshot);
    }
}

const submits = (w: World, name: string) => w.net.links.filter((l) => l.name === name).flatMap((l) => [...frames(l.seen.up, 'submit'), ...frames(l.up, 'submit')]);

describe('session: identity (REQ-P22)', () => {
    it('R2P-2 / REQ-C8: the others see an id derived from the key, and the key goes nowhere but into the hello', async () => {
        const w = world({ room: { clientId: clientIdOf } });
        const a = w.join('A', { newKey: () => 'the secret of A' });
        const b = w.join('B');
        await w.net.settle();
        a.session.setPresence({ at: 'A1' });
        a.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        w.clock.advance(15_000); // a heartbeat too
        await w.net.settle();
        expect(a.session.clientId).toBe(clientIdOf('the secret of A'));
        expect([...b.session.peers.keys()]).toEqual([a.session.clientId]);
        expect(await w.log()).toEqual([`1:${a.session.clientId}:1`]);
        const toB = w.net.links.filter((l) => l.name === 'B').flatMap((l) => l.seen.down).join('\n');
        expect(toB).toContain(a.session.clientId);
        expect(toB).not.toContain('the secret of A');
        expect(JSON.stringify(w.storage.backup('doc'))).not.toContain('the secret of A');
        // only the hello carries it
        const fromA = w.net.links.filter((l) => l.name === 'A').flatMap((l) => l.seen.up);
        expect(new Set(fromA.map((raw) => (JSON.parse(raw) as { type: string }).type))).toEqual(new Set(['hello', 'presence', 'submit', 'ping']));
        expect(fromA.filter((raw) => raw.includes('the secret of A')).map((raw) => (JSON.parse(raw) as { type: string }).type)).toEqual(['hello']);
    });

    it('R2P-3 / REQ-P10: changesets are not numbered from 1 unless a test says so', async () => {
        const w = world();
        const a = w.join('A', { firstSeq: undefined, random: () => 0.25 });
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        a.edit(setCell(0, 1, { c: v(2) }));
        await w.net.settle();
        expect(submits(w, 'A').map((m) => m.seq)).toEqual([2 ** 38 + 1, 2 ** 38 + 2]);
        await w.converged();
    });

    // Two sessions that hold the same key (a copied profile, a broken random source). While both are connected
    // the server tells the older one (REPLACED). When they are never connected at the same time it cannot tell
    // them apart; what protects a changeset in flight then is that their numberings do not meet.
    it('R2P-3 / REQ-C19 / REQ-C21: a session pushed out by another one that holds its key takes a new key instead of pushing back', async () => {
        const w = world();
        const same = (tag: string) => { let n = 0; return () => (n++ === 0 ? 'same' : `${tag}-${n}`); };
        const t1 = w.join('T1', { newKey: same('t1') });
        await w.net.settle();
        const t2 = w.join('T2', { newKey: same('t2') });
        await w.net.settle();
        // both connections are their sessions' first: the newcomer is refused, the holder stays (REQ-P24)
        expect(t1.errors).toEqual([]);
        expect(t2.errors.map((e) => e.code)).toEqual(['REPLACED']);
        w.clock.advance(1);
        await w.net.settle();
        expect([t1.session.clientId, t2.session.clientId]).toEqual(['same', 't2-2']);
        expect([t1.session.phase, t2.session.phase]).toEqual(['live', 'live']);
        expect(t1.session.stats.connects + t2.session.stats.connects).toBe(3);
        // nothing was committed by anybody, and still both work from here on
        t1.edit(setCell(0, 0, { c: v(1) }));
        t2.edit(setCell(1, 1, { c: v(2) }));
        await w.net.settle();
        expect((await w.log()).map((e) => e.split(':')[1]).sort()).toEqual(['same', 't2-2']);
        expect([...t1.resyncs, ...t2.resyncs]).toEqual([]);
        await w.converged();
    });

    it('R2P-3 / LIM-23 / REQ-C34: a changeset in flight under the key that is given up is reported as uncertain', async () => {
        const w = world();
        const same = (tag: string) => { let n = 0; return () => (n++ === 0 ? 'same' : `${tag}-${n}`); };
        const t1 = w.join('T1', { newKey: same('t1') });
        await w.net.settle();
        const op = setCell(0, 0, { c: v('in flight') });
        t1.edit(op);
        w.net.live('T1')[0]!.up.length = 0; // lost on the way; T1 cannot know
        // T2's first connection breaks before it gets anywhere; its second outnumbers T1's (REQ-P24) and takes the id
        w.join('T2', { newKey: same('t2') });
        await w.net.cut(w.net.live('T2')[0]!);
        w.clock.advance(1);
        await w.net.settle();
        w.clock.advance(1);
        await w.net.settle();
        expect(t1.resyncs.map((r) => [r.reason, r.discarded, r.uncertain])).toEqual([['protocol', [], [op]]]);
        await w.converged();
    });

    it('R2P-3 / REQ-C18: a last changeset under this id with a number this session never used gives the other holder away, whichever numbers are higher', async () => {
        for (const [first, second] of [[0, 1000], [1000, 0]] as const) {
            const w = world();
            const same = (tag: string) => { let n = 0; return () => (n++ === 0 ? 'same' : `${tag}-${n}`); };
            const t1 = w.join('T1', { newKey: same('t1'), firstSeq: () => first });
            await w.net.settle();
            t1.edit(setCell(0, 0, { c: v(1) }));
            await w.net.settle();
            expect(t1.session.close()).toEqual({ discarded: [], uncertain: [] });
            await w.net.settle();
            const t2 = w.join('T2', { newKey: same('t2'), firstSeq: () => second });
            await w.net.settle();
            expect(t2.session.clientId, `${first} then ${second}`).toBe('t2-2');
            t2.edit(setCell(1, 1, { c: v(2) }));
            await w.net.settle();
            expect(await w.log()).toEqual([`1:same:${first + 1}`, `2:t2-2:${second + 1}`]);
        }
    });

    for (const [mine, other] of [[1000, 0], [0, 1000]] as const) {
        it(`R2P-3 / LIM-24 / REQ-C34: a changeset in flight is not taken for one the other holder of the key committed (numbering from ${mine} against ${other})`, async () => {
            const w = world({ room: { limits: { MAX_BEHIND: 2 } } });
            const same = (tag: string) => { let n = 0; return () => (n++ === 0 ? 'same' : `${tag}-${n}`); };
            const b = w.join('B');
            const t1 = w.join('T1', { newKey: same('t1'), firstSeq: () => other });
            await w.net.settle();
            await w.net.cut(w.net.live('T1')[0]!); // T1 is away when T2 arrives, so nobody is pushed out
            const t2 = w.join('T2', { newKey: same('t2'), firstSeq: () => mine });
            for (const l of w.net.live('T2')) while ((await w.net.stepDown(l)) || (await w.net.stepUp(l)));
            expect(t2.session.phase).toBe('live');
            const change = setCell(5, 0, { c: v('T2 change') });
            t2.edit(change);
            expect(frames(w.net.live('T2')[0]!.up, 'submit')).toHaveLength(1);
            await w.net.cut(w.net.live('T2')[0]!); // lost on the way
            // T1 comes back first (its timer is the older one) and commits under the shared id
            expect(w.clock.fireNext((due) => due === 0)).toBe(true);
            for (const l of w.net.live('T1')) while ((await w.net.stepDown(l)) || (await w.net.stepUp(l)));
            expect(t1.session.phase).toBe('live');
            t1.edit(setCell(0, 0, { c: v('T1 change') }));
            for (const l of w.net.live('T1')) while ((await w.net.stepDown(l)) || (await w.net.stepUp(l)));
            expect(await w.log()).toEqual([`1:same:${other + 1}`]);
            await w.net.cut(w.net.live('T1')[0]!);
            for (let i = 0; i < 3; i++) {
                b.edit(setCell(1, i, { c: v(i) }));
                for (const l of w.net.live('B')) while ((await w.net.stepDown(l)) || (await w.net.stepUp(l)));
            }
            for (let i = 0; i < 6; i++) {
                w.clock.advance(1000); // T2 comes back: too far behind for a continuation, it is sent the state
                await w.net.settle();
            }
            const room = (await w.net.hub.peek('doc'))!;
            expect(room.state().sheets.get('s1')!.cells.get(5)?.get(0)).toBe(undefined); // it was never committed
            // ... and T2 was told, one way or the other
            const told = t2.resyncs.flatMap((r) => [...r.discarded, ...r.uncertain]);
            expect(told).toEqual([change]);
            expect(t2.cell(5, 0)).toBe(undefined);
            await w.converged();
        });
    }
});

describe('session: every local change ends up committed or reported (INV-10)', () => {
    it('R2P-4 / REQ-C29: a session that is turned away for good says what it still held', async () => {
        let allowed = true;
        const w = world({ auth: () => (allowed ? { user: 'alice', role: 'writer' } : null) });
        const a = w.join('A');
        await w.net.settle();
        const sent = setCell(0, 0, { c: v('sent, answer lost') });
        const typed = setCell(1, 0, { c: v('typed offline') });
        a.edit(sent);
        await w.net.cut(w.net.live('A')[0]!);
        a.edit(typed);
        allowed = false; // the token expired meanwhile
        w.clock.advance(1);
        await w.net.settle();
        expect(a.session.phase).toBe('closed');
        expect(a.errors).toEqual([expect.objectContaining({ code: 'AUTH', fatal: true })]);
        // the submit was handed to a connection: the session cannot know that it never arrived
        expect(a.stopped).toEqual([{ code: 'AUTH', discarded: [typed], uncertain: [sent] }]);
        expect(a.resyncs).toEqual([]);
        expect(w.clock.timers.size).toBe(0);
    });

    it('R2P-4 / REQ-C29: the same when the server turns out to speak another version', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        await w.net.cut(w.net.live('A')[0]!);
        const typed = setCell(1, 0, { c: v('typed offline') });
        a.edit(typed);
        // the server was upgraded while A was away: simulated by rewriting A's hello on the way
        w.clock.advance(1);
        const link = w.net.live('A')[0]!;
        await w.net.stepDown(link); // the connection opens
        expect(frames(link.up, 'hello')).toHaveLength(1);
        link.up[0] = link.up[0]!.replace(/"v":\d+/, '"v":1');
        await w.net.settle();
        expect(a.errors.map((e) => e.code)).toEqual(['VERSION']);
        expect(a.stopped).toEqual([{ code: 'VERSION', discarded: [typed], uncertain: [] }]);
    });

    it('R2P-4 / REQ-C29 / REQ-C2: close() returns what was not confirmed, once', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const first = setCell(0, 0, { c: v(1) });
        const second = setCell(0, 1, { c: v(2) });
        a.edit(first); // in flight
        a.edit(second); // waiting behind it
        expect(a.session.close()).toEqual({ discarded: [second], uncertain: [first] });
        expect(a.session.close()).toEqual({ discarded: [], uncertain: [] });
        expect(a.stopped).toEqual([]); // the caller has the answer; no event on top of it
        const quiet = w.join('Q');
        await w.net.settle();
        expect(quiet.session.close()).toEqual({ discarded: [], uncertain: [] });
    });

    it('R2P-4 / REQ-C5 / REQ-C17: an editor that cannot take the server\'s state stops the session, and the loss is still reported', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const bad: Op = { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: {} }] };
        a.editor.load = () => {
            throw new Error('the workbook is gone');
        };
        a.edit(bad);
        await w.net.settle();
        expect(a.session.phase).toBe('closed');
        expect(a.errors).toEqual([expect.objectContaining({ code: 'LOAD_FAILED', fatal: true })]);
        expect(a.stopped).toEqual([{ code: 'LOAD_FAILED', discarded: [bad], uncertain: [] }]);
    });

    it('R2P-6 / REQ-P23 / REQ-C34: a changeset whose answer was lost and that the server no longer remembers is reported as uncertain, not as discarded', async () => {
        const w = world({ room: { limits: { MAX_BEHIND: 2, SNAPSHOT_EVERY: 2 } } });
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const mine = setCell(0, 0, { c: v('mine') });
        a.edit(mine);
        const la = w.net.live('A')[0]!;
        await w.net.stepUp(la); // committed as revision 1
        await w.net.cut(la); // the ack is lost, A is offline
        for (let i = 0; i < 6; i++) {
            b.edit(setCell(1, i % 4, { c: v(i) }));
            await w.net.settle();
        }
        w.clock.advance(1);
        await w.net.settle();
        const welcome = frames(w.net.live('A')[0]!.seen.down, 'welcome')[0]!;
        expect([welcome.seq, welcome.forgot]).toEqual([0, 2]); // forgotten, and the server says so: what was committed below revision 2
        expect(a.cell(0, 0)).toBe('mine'); // it is in the document
        expect(a.resyncs).toHaveLength(1);
        expect(a.resyncs[0]!.discarded).toEqual([]); // so "discarded" would be a lie
        expect(a.resyncs[0]!.uncertain).toEqual([mine]);
        await w.converged();
    });

    it('R2P-6 / REQ-P23 / REQ-C34: while the server still remembers, the answer is certain: a changeset that never arrived is discarded', async () => {
        const w = world({ room: { limits: { MAX_BEHIND: 2, SNAPSHOT_EVERY: 2 } } });
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        // an earlier changeset of A, so that the server has something to forget about A
        a.edit(setCell(3, 3, { c: v('earlier') }));
        await w.net.settle();
        for (let i = 0; i < 5; i++) {
            b.edit(setCell(1, i % 4, { c: v(i) }));
            await w.net.settle();
        }
        const lost = setCell(0, 0, { c: v('never arrived') });
        a.edit(lost); // first sent on revision 6
        await w.net.cut(w.net.live('A')[0]!);
        for (let i = 0; i < 4; i++) {
            b.edit(setCell(2, i, { c: v(i) }));
            await w.net.settle();
        }
        w.clock.advance(1);
        await w.net.settle();
        const welcome = frames(w.net.live('A')[0]!.seen.down, 'welcome')[0]!;
        expect(welcome.snapshot).toBeDefined();
        // the server forgot what A committed at revision 1, but nothing from revision 7 on, where this one would be
        expect((welcome.forgot as number) > 1 && (welcome.forgot as number) <= 7, `forgot ${welcome.forgot}`).toBe(true);
        expect(a.resyncs).toHaveLength(1);
        expect(a.resyncs[0]!.discarded).toEqual([lost]);
        expect(a.resyncs[0]!.uncertain).toEqual([]);
        expect(a.cell(0, 0)).toBe(undefined);
        await w.converged();
    });

    /**
     * A is connected but has heard nothing for a while; meanwhile G committed something and left, B went on,
     * and the server has forgotten G: its memory of who committed what is complete from `forgot` on only,
     * which is later than the revision A is on.
     */
    async function behind() {
        const w = world({ room: { limits: { MAX_BEHIND: 2, SNAPSHOT_EVERY: 2 } } });
        const a = w.join('A');
        const b = w.join('B');
        const gone = w.join('G');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const others = async () => {
            for (let moved = true; moved; ) {
                moved = false;
                for (const l of w.net.live()) if (l !== la) while ((await w.net.stepDown(l)) || (await w.net.stepUp(l))) moved = true;
            }
        };
        gone.edit(setCell(3, 3, { c: v('before leaving') }));
        await others();
        gone.session.close();
        await others();
        for (let i = 0; i < 6; i++) {
            b.edit(setCell(1, i % 4, { c: v(i) }));
            await others();
        }
        expect(a.session.revision).toBe(0);
        return { w, a, b, la };
    }
    const isNext = (link: Link, type: string) => {
        const ev = link.down[0];
        return ev?.kind === 'frame' && (JSON.parse(ev.raw) as { type: string }).type === type;
    };

    it('R2P-6 / REQ-C15 / REQ-C34: a changeset the server answered with a reject is discarded for certain, whatever the server has forgotten since', async () => {
        const { w, a, la } = await behind();
        const late = setCell(0, 0, { c: v('too late') });
        a.edit(late); // based on a revision the server no longer transforms from
        await w.net.stepUp(la);
        while (!isNext(la, 'reject')) expect(await w.net.stepDown(la)).toBe(true);
        await w.net.stepDown(la);
        expect(a.session.phase).toBe('resyncing');
        await w.net.cut(la); // the connection breaks before A could get the state on it
        w.clock.advance(1);
        await w.net.settle();
        const welcome = frames(w.net.live('A')[0]!.seen.down, 'welcome')[0]!;
        expect(welcome.forgot).toBe(2); // by this alone A could not tell: it sent the changeset on revision 0
        expect(a.resyncs.map((r) => [r.reason, r.discarded, r.uncertain])).toEqual([['TOO_OLD', [late], []]]);
        await w.converged();
    });

    it('R2P-6 / REQ-C26 / REQ-C34: so is one that the state, sent on the same connection after it, does not contain', async () => {
        const { w, a, la } = await behind();
        const mine = setCell(0, 0, { c: v('mine') });
        a.edit(mine);
        // A gives up for a reason of its own before the server's answer arrives, and from then on ignores
        // everything on the connection but the state it asked for: it never sees the reject
        const flush = a.editor.flush.bind(a.editor);
        a.editor.flush = () => {
            throw new Error('cannot tell what changed');
        };
        while (a.session.phase === 'live') expect(await w.net.stepDown(la)).toBe(true);
        a.editor.flush = flush;
        await w.net.settle();
        expect(frames(la.seen.down, 'reject')).toHaveLength(1);
        expect(frames(la.seen.down, 'welcome').at(-1)).toMatchObject({ seq: 0, forgot: 2 });
        expect(a.resyncs.map((r) => [r.reason, r.discarded, r.uncertain])).toEqual([['capture-failed', [mine], []]]);
        expect(a.session.stats.connects).toBe(1);
        await w.converged();
    });

    it('REQ-C22: one operation that no frame can carry is given up here, instead of being sent and breaking the connection', async () => {
        const w = world();
        const a = w.join('A', { limits: { MAX_FRAME_CHARS: 3000, MAX_CHANGESET_CHARS: 1000 } });
        await w.net.settle();
        const huge = setCell(0, 0, { c: v('x'.repeat(4000)) });
        a.edit(huge);
        await w.net.settle();
        expect(submits(w, 'A')).toEqual([]);
        expect(a.resyncs.map((r) => [r.reason, r.discarded, r.uncertain])).toEqual([['TOO_LARGE', [huge], []]]);
        expect(a.session.stats.connects).toBe(1);
        a.edit(setCell(0, 0, { c: v('small') }));
        await w.net.settle();
        expect(await w.log()).toEqual(['1:A:1']);
        await w.converged();
    });
});

describe('session: a server in trouble', () => {
    it('R2P-7 / REQ-C10 / REQ-C21: while the storage is down, clients come back ever more slowly, give nothing up, and commit when it is back', async () => {
        const storage = new Outage();
        const w = world({ storage });
        const clients = ['A', 'B', 'C'].map((n) => w.join(n));
        await w.net.settle();
        storage.down = true;
        const connects = () => clients.reduce((n, c) => n + c.session.stats.connects, 0);
        const before = { connects: connects(), loads: storage.loads };
        clients.forEach((c, i) => c.edit(setCell(i, 0, { c: v(`edit ${i}`) })));
        // the first second: a quick retry is fine, a storm is not
        for (let i = 0; i < 100; i++) {
            await w.net.settle();
            w.clock.advance(10);
        }
        expect(connects() - before.connects).toBeLessThanOrEqual(3 * 4);
        // five minutes of outage
        for (let i = 0; i < 300; i++) {
            await w.net.settle();
            w.clock.advance(1000);
        }
        await w.net.settle();
        // delays grow to 15..30 s: about a dozen attempts per client in five minutes, not thousands
        expect(connects() - before.connects).toBeLessThanOrEqual(3 * 30);
        expect(storage.loads - before.loads).toBeLessThanOrEqual(3 * 30);
        expect(storage.appends).toBe(0);
        // nobody gave a changeset up because of the server's own fault
        expect(clients.flatMap((c) => c.resyncs)).toEqual([]);
        expect(clients.flatMap((c) => c.errors.map((e) => e.code)).every((code) => code === 'UNAVAILABLE')).toBe(true);
        storage.down = false;
        // each changeset whose append failed waits before it is tried again, by now up to APPEND_RETRY_MAX_MS
        // (REQ-S44); the last failure was at most that long ago, and the sessions retry within their back-off
        for (let i = 0; i < (LIMITS.APPEND_RETRY_MAX_MS + 30_000) / 1000; i++) {
            await w.net.settle();
            w.clock.advance(1000);
        }
        await w.net.settle();
        expect((await w.log()).map((e) => e.split(':')[1]).sort()).toEqual(['A', 'B', 'C']);
        expect(clients.flatMap((c) => c.resyncs)).toEqual([]);
        await w.converged();
    });

    it('R2P-7 / REQ-C10: after a connection has held for a while, the next trouble is retried at once again', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        // three failures in a row: the fourth attempt waits
        for (let i = 0; i < 3; i++) {
            await w.net.cut(w.net.live('A')[0]!);
            w.clock.advance(30_000);
            await w.net.settle();
            expect(a.session.phase).toBe('live');
        }
        await w.net.cut(w.net.live('A')[0]!);
        w.clock.advance(1);
        expect(w.net.live('A')).toHaveLength(0);
        w.clock.advance(30_000);
        await w.net.settle();
        // now it holds: pings are answered for a minute
        for (let i = 0; i < 4; i++) {
            w.clock.advance(15_000);
            await w.net.settle();
        }
        await w.net.cut(w.net.live('A')[0]!);
        w.clock.advance(1);
        expect(w.net.live('A')).toHaveLength(1);
        await w.net.settle();
        expect(a.session.phase).toBe('live');
    });

    it('REQ-S29 [R2P-10]: a server that shuts down sends its clients away with UNAVAILABLE, and they continue on the next one', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('before') }));
        await w.net.settle();
        const old = w.net.hub;
        await old.close();
        await w.net.settle();
        expect([a.session.phase, b.session.phase]).toEqual(['offline', 'offline']);
        expect([...a.errors, ...b.errors].map((e) => e.code)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
        a.edit(setCell(1, 1, { c: v('typed during the restart') }));
        // the old server refuses whoever still reaches it
        w.clock.advance(1);
        await w.net.settle();
        expect(await old.peek('doc')).toBe(null);
        await w.net.restart(w.newHub());
        for (let i = 0; i < 5; i++) {
            w.clock.advance(1000);
            await w.net.settle();
        }
        expect(b.cell(1, 1)).toBe('typed during the restart');
        expect(await w.log()).toEqual(['1:A:1', '2:A:2']);
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        await w.converged();
    });
});

describe('session: what the server decides at the hello', () => {
    it('LIM-25 / REQ-S16: a permission that is taken away applies from the next hello on, not to the connection that is open', async () => {
        let role: 'writer' | 'reader' = 'writer';
        const w = world({ auth: () => ({ user: 'alice', role }) });
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        role = 'reader';
        a.edit(setCell(0, 0, { c: v('still allowed') }));
        await w.net.settle();
        expect(b.cell(0, 0)).toBe('still allowed');
        expect(a.session.role).toBe('writer');
        await w.net.cut(w.net.live('A')[0]!);
        w.clock.advance(1);
        await w.net.settle();
        expect(a.session.role).toBe('reader');
        const refused = setCell(1, 1, { c: v('no longer') });
        a.edit(refused);
        await w.net.settle();
        expect(a.resyncs.map((r) => [r.reason, r.discarded])).toEqual([['FORBIDDEN', [refused]]]);
        expect(b.cell(1, 1)).toBe(undefined);
        await w.converged();
    });

    it('LIM-26 / REQ-P17: a document that cannot be loaded is retried with growing delays, and each failure is reported', async () => {
        const storage = new Outage();
        const w = world({ storage });
        const a = w.join('A');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('kept') }));
        await w.net.settle();
        await w.net.cut(w.net.live('A')[0]!);
        await w.net.drain(); // the room is unloaded
        const load = storage.load.bind(storage);
        let broken = true;
        storage.load = async (unit: string) => {
            if (broken) throw new Error('corrupt log for doc at byte 17');
            return load(unit);
        };
        const before = a.session.stats.connects;
        for (let i = 0; i < 300; i++) {
            w.clock.advance(1000);
            await w.net.settle();
        }
        const tries = a.session.stats.connects - before;
        expect(tries).toBeGreaterThan(5);
        expect(tries).toBeLessThanOrEqual(30); // five minutes at up to 30 s apart
        expect(a.session.phase).toBe('offline');
        expect(a.errors.length).toBe(tries);
        expect(a.errors.every((e) => e.code === 'INTERNAL' && !e.fatal && /could not be loaded/.test(e.msg))).toBe(true);
        expect(a.stopped).toEqual([]);
        broken = false;
        for (let i = 0; i < 40; i++) {
            w.clock.advance(1000);
            await w.net.settle();
        }
        expect(a.session.phase).toBe('live');
        expect(a.cell(0, 0)).toBe('kept');
        await w.converged();
    });
});

describe('session: staying alive (REQ-P18)', () => {
    it('R2P-14 / REQ-G1 / REQ-C20: a replica that silently differs is found by the next ping when nothing else is going on', async () => {
        const w = world(); // SNAPSHOT_EVERY is far away: no `check` will come
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        b.editor.book.sheets.get('s1')!.cells.set(7, new Map([[3, { c: { v: 'ghost', t: 1 } }]]));
        // A leaves: a digest computed for A's ping would reach B as a `check` (06 REQ-S45, R4P-A2), and this is
        // about the answer to B's own ping
        a.session.close();
        await w.net.settle();
        w.clock.advance(15_000);
        const ping = frames(w.net.live('B')[0]!.up, 'ping')[0]!;
        expect(ping.rev).toBe(1);
        await w.net.settle();
        expect(frames(w.net.live('B')[0]!.seen.down, 'pong')[0]).toEqual(expect.objectContaining({ rev: 1, digest: a.editor.digest() }));
        expect(b.resyncs.map((x) => x.reason)).toEqual(['diverged']);
        expect(b.cell(7, 3)).toBe(undefined);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('R2P-14 / REQ-C20: a ping sent with changes still unconfirmed names no revision, and its answer is not compared', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const link = w.net.live('A')[0]!;
        a.edit(setCell(0, 0, { c: v(1) }));
        w.clock.advance(15_000);
        expect(frames(link.up, 'ping')[0]).not.toHaveProperty('rev');
        await w.net.settle();
        expect(frames(link.seen.down, 'pong')[0]).not.toHaveProperty('digest');
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('R2P-15 / REQ-C11: timers that fire once a minute do not cost a healthy connection', async () => {
        const w = world({ clock: new ThrottledClock() });
        const a = w.join('A');
        await w.net.settle();
        for (let minute = 0; minute < 10; minute++) {
            w.clock.advance(60_000);
            await w.net.settle();
        }
        expect(a.session.stats.connects).toBe(1);
        expect(a.session.phase).toBe('live');
        // ... and a dead one is still noticed, a tick later
        const link = w.net.live('A')[0]!;
        w.clock.advance(60_000);
        link.up.length = 0; // the ping is swallowed
        w.clock.advance(60_000);
        await w.net.settle();
        w.clock.advance(60_000);
        await w.net.settle();
        expect(link.alive).toBe(false);
        expect(a.session.stats.connects).toBe(2);
        expect(a.session.phase).toBe('live');
    });

    it('R2P-16 / REQ-C16 / REQ-C6: when the changeset cannot be handed to the new connection, the session is not "live" without one', async () => {
        const w = world();
        let broken = false;
        const a = w.join('A', { connect: failing(w.net.connector('A'), (m) => broken && m.type === 'submit') });
        const b = w.join('B');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('held') }));
        await w.net.cut(w.net.live('A')[0]!);
        broken = true;
        w.clock.advance(1);
        await w.net.settle(); // hello and welcome get through; the resend throws
        expect(a.session.phase).toBe('offline');
        expect(a.session.settled).toBe(false);
        broken = false;
        for (let i = 0; i < 5; i++) {
            w.clock.advance(1000);
            await w.net.settle();
        }
        expect(a.session.phase).toBe('live');
        expect(b.cell(0, 0)).toBe('held');
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('REQ-C31: a connection that never opens is given up and replaced', async () => {
        const w = world();
        let calls = 0;
        const real = w.net.connector('A');
        const a = w.join('A', { connect: (h) => (calls++ === 0 ? { send: () => {}, close: () => {} } : real(h)) });
        await w.net.settle();
        expect(a.session.phase).toBe('connecting');
        w.clock.advance(45_000);
        expect(calls).toBe(1); // 45 s is the limit, not over it
        w.clock.advance(15_001);
        await w.net.settle();
        expect(calls).toBe(2);
        expect(a.session.phase).toBe('live');
    });

    it('REQ-C32: a server that answers pings but never the hello is given up after the time an answer may take', async () => {
        const w = world();
        const a = w.join('A');
        const first = w.net.live('A')[0]!;
        await w.net.stepDown(first); // open
        await w.net.stepUp(first); // the hello arrives
        first.down.length = 0; // ... and its answer is lost; everything else works
        for (let i = 0; i < 4; i++) {
            w.clock.advance(15_000);
            await w.net.settle();
            expect(frames(first.seen.down, 'pong')).toHaveLength(i + 1);
        }
        expect(first.alive).toBe(true); // 60 s: the limit, not over it
        expect(a.session.phase).toBe('connecting');
        w.clock.advance(15_000);
        await w.net.settle();
        expect(first.alive).toBe(false);
        w.clock.advance(1);
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        expect(a.session.stats.connects).toBe(2);
    });

    it('REQ-C32: a hello that is never answered is not waited for for ever', async () => {
        const w = world();
        const a = w.join('A');
        const first = w.net.live('A')[0]!;
        await w.net.stepDown(first); // the connection opens, the hello is on its way
        expect(frames(first.up, 'hello')).toHaveLength(1);
        first.up.length = 0; // and is swallowed
        for (let i = 0; i < 5; i++) {
            w.clock.advance(15_000);
            first.up.length = 0; // so are the pings
            await w.net.settle();
        }
        w.clock.advance(1);
        await w.net.settle();
        expect(first.alive).toBe(false);
        expect(a.session.phase).toBe('live');
    });
});

describe('session: a server that misbehaves, round 2', () => {
    type Frame = { type: string; [k: string]: unknown };
    const pending = (link: Link, type: string) =>
        link.down.filter((ev): ev is { kind: 'frame'; raw: string } => ev.kind === 'frame' && (JSON.parse(ev.raw) as Frame).type === type);

    it('R2P-12 / REQ-P8: a frame nested deeper than anything walks is refused, not followed into a stack overflow', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        for (const depth of [200, 20_000, 2_000_000]) {
            const deep = `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
            la.down.push({ kind: 'frame', raw: `{"type":"op","rev":${a.session.revision + 1},"client":"X","seq":1,"user":"u","h":"00","ops":[{"t":"sheet.set","sheet":"s1","props":${deep}}]}` });
            await w.net.settle();
            w.clock.advance(5000); // repeated reloads wait (REQ-C3)
            await w.net.settle();
            expect(a.session.phase, `depth ${depth}`).toBe('live');
        }
        expect(a.resyncs.map((r) => r.reason)).toEqual(['protocol', 'protocol', 'protocol']);
        w.clock.advance(5000);
        await w.net.settle();
        b.edit(setCell(0, 0, { c: v('still works') }));
        await w.net.settle();
        expect(a.cell(0, 0)).toBe('still works');
        await w.converged();
    });

    it('R2P-12 / REQ-C33: whatever goes wrong while a message is handled ends in a reload, not in an exception thrown at the transport', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        // an editor that fails in a place nobody expected
        const digest = a.editor.digest.bind(a.editor);
        let fail = true;
        a.editor.digest = () => {
            if (fail) throw new Error('boom');
            return digest();
        };
        const la = w.net.live('A')[0]!;
        la.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'check', rev: 0, digest: 'x' }) });
        await expect(w.net.settle()).resolves.toBeUndefined();
        fail = false;
        // round 10 (REQ-C65): a digest the editor cannot give is the editor's failure, not the server's
        expect(a.resyncs.map((r) => r.reason)).toEqual(['capture-failed']);
        b.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        await w.converged();
    });

    it('REQ-C16 [M17]: a continuation that says the server holds the changeset in flight, without showing it, is not believed', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const op = setCell(0, 0, { c: v('in flight') });
        a.edit(op);
        await w.net.cut(w.net.live('A')[0]!); // the submit is lost
        w.clock.advance(1);
        const link = w.net.live('A')[0]!;
        await w.net.stepDown(link); // open
        await w.net.stepUp(link); // hello
        const welcome = pending(link, 'welcome')[0]!;
        expect(JSON.parse(welcome.raw)).not.toHaveProperty('snapshot');
        welcome.raw = JSON.stringify({ ...(JSON.parse(welcome.raw) as Frame), seq: 1 });
        await w.net.settle();
        // resending would commit it a second time if the server told the truth; the session asks for the state instead
        expect(a.resyncs.map((r) => [r.reason, r.detail])).toEqual([['protocol', 'the server holds a changeset it did not report']]);
        expect(submits(w, 'A')).toEqual([]); // the first one was lost with its connection, and it was not sent again
        expect(a.resyncs[0]!.discarded).toEqual([op]);
        await w.converged();
    });

    it('REQ-C9: an answer to the hello that cannot be read does not leave the session waiting', async () => {
        const w = world();
        const a = w.join('A');
        const first = w.net.live('A')[0]!;
        await w.net.stepDown(first);
        await w.net.stepUp(first);
        const welcome = pending(first, 'welcome')[0]!;
        welcome.raw = welcome.raw.replace('"role":"writer"', '"role":"emperor"');
        await w.net.settle();
        expect(a.errors).toEqual([expect.objectContaining({ code: 'PROTOCOL', fatal: false })]);
        expect(first.alive).toBe(false);
        w.clock.advance(1);
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        expect(a.session.stats.connects).toBe(2);
    });

    it('REQ-P20 / REQ-C27: presence that is too large is refused where it is set', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        expect(() => a.session.setPresence({ note: 'x'.repeat(5000) })).toThrow(/too large/);
        a.session.setPresence({ note: 'fine' });
        await w.net.settle();
        expect(b.session.peers.get('A')?.state).toEqual({ note: 'fine' });
        expect(a.session.stats.connects).toBe(1);
    });

    it('REQ-P29 / REQ-C27: presence with a key that has a backslash is refused where it is set, so the server does not refuse it again after every reconnect', async () => {
        // one-key objects: a key with a backslash in the first place does not seed the engine defect (R4T-F2)
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        a.session.setPresence({ note: 'fine' });
        await w.net.settle();
        expect(() => a.session.setPresence({ '\\': 1 })).toThrow(/key with a backslash/);
        expect(() => a.session.setPresence({ sel: [{ 'a\\b': 1 }] })).toThrow(/key with a backslash/);
        // a backslash in a value is fine
        a.session.setPresence({ note: 'a\\b' });
        w.clock.advance(100); // PRESENCE_INTERVAL_MS (REQ-C41)
        await w.net.settle();
        expect(b.session.peers.get('A')?.state).toEqual({ note: 'a\\b' });
        expect(a.errors).toEqual([]);
        expect(a.session.stats.connects).toBe(1);
    });

    it('REQ-M41 / REQ-P29: an operation with a key that has a backslash is refused by the editor where it is made (validateOp), so no submit carries one', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const why = 'op must be plain JSON with finite numbers and bounded depth';
        expect(a.editor.local(setCell(0, 0, { x: { '\\': 1 } }))).toBe(why);
        expect(a.editor.local({ t: 'rows.set', sheet: 's1', rows: { 0: { custom: { 'a\\b': [1] } } } } as Op)).toBe(why);
        a.edit(setCell(0, 0, { c: v('a\\b'), x: { k: '\\' } })); // in a value it is fine
        await w.net.settle();
        expect(frames(w.net.live('A')[0]!.seen.up, 'submit')).toHaveLength(1);
        expect(a.errors).toEqual([]);
        await w.converged();
    });
});

describe('takeBatch (REQ-C23; R1P-10; LIM-14: a large change goes out as several changesets)', () => {
    const limits = { MAX_OPS_PER_CHANGESET: 3, MAX_CELLS_PER_CHANGESET: 4, MAX_CHANGESET_CHARS: 10_000 };

    it('stops at the operation count', () => {
        const buffer = [0, 1, 2, 3, 4].map((i) => setCell(i, 0, { c: v(i) }));
        expect(takeBatch(buffer, limits)).toHaveLength(3);
        expect(buffer).toHaveLength(2);
    });

    it('splits a cell write that is too big into writes that together are the same', () => {
        const cells: Record<number, Record<number, { c: { v: number; t: number } }>> = {};
        for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) (cells[r] ??= {})[c] = { c: { v: r * 3 + c, t: 2 } };
        const big: Op = { t: 'cells.set', sheet: 's1', cells };
        const buffer: Op[] = [big, insertRows(0)];
        const batches: Op[][] = [];
        while (buffer.length) batches.push(takeBatch(buffer, limits));
        expect(batches.length).toBeGreaterThan(1);
        for (const batch of batches) expect(batch.reduce((n, op) => n + (op.t === 'cells.set' ? Object.values(op.cells).reduce((m, row) => m + Object.keys(row).length, 0) : 0), 0)).toBeLessThanOrEqual(4);
        const start = book(1, 8, 4);
        expect(bookToJson(applied(start, batches.flat()))).toEqual(bookToJson(applied(start, [big, insertRows(0)])));
    });

    it('sends alone what cannot be split', () => {
        const buffer: Op[] = [{ t: 'sheet.insert', sheet: 'n', index: 0, raw: { name: 'x'.repeat(20_000) } }, insertRows(0)];
        expect(takeBatch(buffer, limits)).toHaveLength(1);
    });

    it('R4A-B9 / REQ-C23: a row or column write that is too big is split by its keys into writes that together are the same', () => {
        for (const axis of ['rows', 'cols'] as const) {
            const patch: Record<string, { h?: number; w?: number }> = {};
            for (let i = 0; i < 1000; i++) patch[i] = axis === 'rows' ? { h: 20 + (i % 7) } : { w: 60 + (i % 5) };
            const big = (axis === 'rows' ? { t: 'rows.set', sheet: 's1', rows: patch } : { t: 'cols.set', sheet: 's1', cols: patch }) as Op;
            const small = { MAX_OPS_PER_CHANGESET: 3, MAX_CELLS_PER_CHANGESET: 4, MAX_CHANGESET_CHARS: 2_000 };
            const buffer: Op[] = [big, insertRows(0)];
            const batches: Op[][] = [];
            while (buffer.length) batches.push(takeBatch(buffer, small));
            expect(batches.flat().filter((op) => op.t === big.t).length, axis).toBeGreaterThan(4);
            for (const batch of batches) expect(JSON.stringify(batch).length, axis).toBeLessThanOrEqual(small.MAX_CHANGESET_CHARS + 2);
            const start = book(1, 1000, 1000);
            expect(bookToJson(applied(start, batches.flat())), axis).toEqual(bookToJson(applied(start, [big, insertRows(0)])));
        }
    });
});

describe('session: connections and listeners', () => {
    it('REQ-C7: a connection the session gave up is ignored, whatever still arrives on it', async () => {
        const w = world();
        const real = w.net.connector('A');
        const stale: WireHandlers[] = [];
        const staleSent: string[] = [];
        let calls = 0;
        const a = w.join('A', {
            connect: (h) => {
                if (calls++ > 0) return real(h);
                stale.push(h);
                return { send: (raw) => void staleSent.push(raw), close: () => {} };
            },
        });
        await w.net.settle();
        w.clock.advance(45_000);
        w.clock.advance(15_001); // it never opened: given up and replaced (REQ-C31)
        await w.net.settle();
        expect(calls).toBe(2);
        expect(a.session.phase).toBe('live');
        stale[0]!.open();
        stale[0]!.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'from the connection that was given up', fatal: true }));
        stale[0]!.close();
        w.clock.advance(1);
        await w.net.settle();
        expect(staleSent).toEqual([]); // no hello went out on it
        expect(a.errors).toEqual([]);
        expect(a.session.phase).toBe('live');
        expect(a.session.stats.connects).toBe(2);
        a.edit(setCell(0, 0, { c: v('still served') }));
        await w.net.settle();
        expect(await w.log()).toEqual(['1:A:1']);
    });

    it('REQ-C8 / REQ-C38: a hello names the versions, the document, the key, the number of its connection, a fresh token and the families, and what the session has once it has something', async () => {
        const w = world();
        let tokens = 0;
        const a = w.join('A', { token: () => `t${++tokens}`, families: ['notes'] });
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        await w.net.cut(w.net.live('A')[0]!);
        w.clock.advance(1);
        await w.net.settle();
        const hellos = w.net.links.filter((l) => l.name === 'A').flatMap((l) => [...frames(l.seen.up, 'hello'), ...frames(l.up, 'hello')]);
        const base = { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', families: ['notes'] };
        expect(hellos).toEqual([
            { ...base, conn: 1, token: 't1' },
            { ...base, conn: 2, token: 't2', have: { rev: 1, h: (await w.net.hub.peek('doc'))!.hash } },
        ]);
        expect(a.session.phase).toBe('live');
    });

    it('REQ-C28: a listener that throws breaks neither the session nor the listeners after it; each event goes to the listeners of its moment', async () => {
        const w = world();
        const a = w.join('A');
        const seen: string[] = [];
        const offSecond = a.session.on('commit', () => seen.push('second'));
        a.session.on('commit', () => {
            seen.push('third');
            offSecond();
            a.session.on('commit', () => seen.push('added'));
            throw new Error('a bug in a listener');
        });
        a.session.on('commit', () => seen.push('fourth'));
        a.session.on('phase', () => {
            throw new Error('another bug');
        });
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v(1) }));
        await w.net.settle();
        // the one removed during the event still hears it, the one added during it does not
        expect(seen).toEqual(['second', 'third', 'fourth']);
        a.edit(setCell(0, 1, { c: v(2) }));
        await w.net.settle();
        expect(seen).toEqual(['second', 'third', 'fourth', 'third', 'fourth', 'added']);
        expect(a.session.phase).toBe('live');
        expect(await w.log()).toEqual(['1:A:1', '2:A:2']);
        await w.converged();
    });

    it('INV-10 / REQ-C25: edits made before the first load are reported when the session stops before it', async () => {
        const w = world({ auth: () => null });
        const editor = new ModelEditor(book(1, 8, 4)); // something to edit before the server has said anything
        const a = w.join('A', { editor });
        const early = setCell(0, 0, { c: v('before the first load') });
        expect(editor.local(early)).toBe(null);
        await w.net.settle();
        expect(a.session.phase).toBe('closed');
        expect(a.errors).toEqual([expect.objectContaining({ code: 'AUTH', fatal: true })]);
        expect(a.stopped).toEqual([{ code: 'AUTH', discarded: [early], uncertain: [] }]);
    });

    it('INV-10 / REQ-C25: ... and when it is closed before it', async () => {
        const w = world();
        const editor = new ModelEditor(book(1, 8, 4));
        const a = w.join('A', { editor });
        const early = setCell(0, 0, { c: v('before the first load') });
        expect(editor.local(early)).toBe(null);
        expect(a.session.close()).toEqual({ discarded: [early], uncertain: [] });
    });

    it('REQ-C19 / REQ-C34: when the server gives the session another id, nothing of a continuation is applied before the state settles what became of the changeset in flight', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const op = moveRows(0, 1, 3);
        a.edit(op);
        await w.net.stepUp(w.net.live('A')[0]!); // committed as revision 1 under the id "A"; the ack is on its way
        // the server comes back deriving ids differently (a changed deployment); the ack is lost with the connection
        await w.net.restart(new Hub({ anonymousWriters: true, storage: w.storage, create: () => book(1, 8, 4), room: { clientId: (key) => `v2-${key}` }, now: () => w.clock.t }));
        let applied = 0;
        const apply = a.editor.apply.bind(a.editor);
        a.editor.apply = (ops) => {
            applied++;
            apply(ops);
        };
        w.clock.advance(1);
        await w.net.settle();
        // The continuation held A's own changeset under the old id. Applying it "as somebody else's" on top of
        // the same change made locally would be applying it twice.
        const first = frames(w.net.links.filter((l) => l.name === 'A').at(-1)!.seen.down, 'welcome')[0]!;
        expect(first).toMatchObject({ client: 'v2-A', seq: 0 });
        expect((first.ops as { client: string }[]).map((e) => e.client)).toEqual(['A']);
        expect(applied).toBe(0);
        expect(a.resyncs.map((r) => [r.reason, r.detail, r.discarded, r.uncertain])).toEqual([['protocol', 'the client id changed while a changeset was in flight', [], [op]]]);
        expect(a.session.clientId).toBe('v2-A');
        expect(await w.log()).toEqual(['1:A:1']);
        expect(b.resyncs).toEqual([]);
        await w.converged();
    });
});

/** a storage that refuses every append above a size, as a disk that has room for small appends only (ENOSPC) */
class Capped extends MemoryStorage {
    refused = 0;

    override async append(unit: string, entry: Entry) {
        if (JSON.stringify(entry).length > 50_000) {
            this.refused++;
            throw new Error('ENOSPC: no space left on device');
        }
        return super.append(unit, entry);
    }
}

describe('session: review round 3 (protocol)', () => {
    type Frame = { type: string; [k: string]: unknown };
    const colsInsert = (at: number): Op => ({ t: 'cols.insert', sheet: 's1', at, n: 1 });
    const block = (rows: number, cols: number, x: string | number, r0 = 0): Op => {
        const cells: Record<number, Record<number, unknown>> = {};
        for (let r = r0; r < r0 + rows; r++) {
            cells[r] = {};
            for (let c = 0; c < cols; c++) cells[r]![c] = { c: v(x) };
        }
        return { t: 'cells.set', sheet: 's1', cells } as Op;
    };
    /** deliver everything on one link, in both directions, until it is quiet */
    const run = async (w: World, l: Link) => {
        while ((await w.net.stepDown(l)) || (await w.net.stepUp(l)));
    };
    /** change the first frame of a type that is on its way to a client */
    function tamper(link: Link, type: string, change: (m: Frame) => void): void {
        for (const ev of link.down) {
            if (ev.kind !== 'frame') continue;
            const m = JSON.parse(ev.raw) as Frame;
            if (m.type !== type) continue;
            change(m);
            ev.raw = JSON.stringify(m);
            return;
        }
        throw new Error(`no ${type} frame is on its way to ${link.name}`);
    }
    /** the next connection of a session, once its reconnect timer has fired (not opened yet) */
    const nextLink = (w: World, name: string): Link => {
        for (let i = 0; i < 120 && w.net.live(name).length === 0; i++) w.clock.advance(1000);
        return w.net.live(name)[0]!;
    };
    /** somebody else says hello with a key, on a connection of its own, and goes away again */
    const intruder = async (w: World, key: string, conn: number): Promise<Frame[]> => {
        const sent: string[] = [];
        const peer = w.net.hub.accept({ send: (raw) => void sent.push(raw), close: () => {} });
        await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn }));
        await peer.closed();
        await w.net.drain();
        return sent.map((raw) => JSON.parse(raw) as Frame);
    };

    it('R3P-3 / REQ-C35: transforming local changes against a remote entry is metered; over the budget the session reloads (too-much-work) instead of doing the work', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B', { limits: { MAX_TRANSFORM_WORK: 2000 } });
        await w.net.settle();
        // the unconfirmed changes are discarded as a whole, not merged (LIM-33)
        // one insert in flight, 99 buffered; then A's 20-cell write arrives: 100 pairs of 16 + 5 x (10 + 4 x 8) = 226
        // units each (a column insert rebuilds every row with its cells, 05 REQ-P34), and 500 a transform
        for (let i = 0; i < 100; i++) b.edit(colsInsert(0));
        a.edit(block(5, 4, 'a'));
        await w.net.stepUp(w.net.live('A')[0]!);
        await w.net.settle();
        expect(b.resyncs.map((r) => [r.reason, r.discarded.length, r.uncertain.length])).toEqual([['too-much-work', 99, 0]]);
        // the insert in flight was committed after A's write: the server's transform is within its own budget
        expect(await w.log()).toEqual(['1:A:1', '2:B:1']);
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('REQ-C35 / REQ-P34: the changeset in flight and the buffer share one budget: over it with the one in flight alone, or only with both together, charged what the server charges', async () => {
        for (const [inflight, buffered, limit, expected] of [
            // A's write of 5 rows of 4 cells against a column insert: a pair costs 16 + 5 x (10 + 4 x 8) = 226 units
            // (05 REQ-P34), a transform 500 (SEQ_WORK), the same as on the server
            [100, 0, 2000, [['too-much-work', 0, 0]]], // 100 pairs of 226 units in flight alone
            [10, 0, 2759, [['too-much-work', 0, 0]]], // 500 + 10 x 226 = 2 760 units in flight alone: one over
            [10, 0, 2760, []],
            [10, 10, 5519, [['too-much-work', 10, 0]]], // 2 760 + 2 760 units: each within the budget, not both
            [10, 10, 5520, []],
        ] as const) {
            const w = world();
            const a = w.join('A');
            const pending: (() => void)[] = [];
            const b = w.join('B', { limits: { MAX_TRANSFORM_WORK: limit }, schedule: (fn) => void pending.push(fn) });
            await w.net.settle();
            const pump = () => pending.splice(0).forEach((fn) => fn());
            for (let i = 0; i < inflight; i++) b.edit(colsInsert(0));
            pump(); // one changeset with all of them goes in flight
            for (let i = 0; i < buffered; i++) b.edit(colsInsert(0));
            pump();
            a.edit(block(5, 4, 'a'));
            await w.net.stepUp(w.net.live('A')[0]!);
            await w.net.settle();
            pump();
            await w.net.settle();
            const label = `${inflight} in flight, ${buffered} buffered, budget ${limit}`;
            expect(b.resyncs.map((r) => [r.reason, r.discarded.length, r.uncertain.length]), label).toEqual(expected);
            // the changeset in flight is committed after A's write either way
            expect((await w.log()).slice(0, 2), label).toEqual(['1:A:1', '2:B:1']);
            await w.converged();
        }
    });

    it('R3P-3 / REQ-C35: with the default budget, a 100 000-cell entry against 2 000 unconfirmed column inserts costs about the bound, not 12 s', async () => {
        const w = world({ initial: book(1, 1200, 100) });
        const victim = w.join('V');
        const m = w.join('M');
        await w.net.settle();
        for (let i = 0; i < 2000; i++) victim.edit(colsInsert(0));
        m.edit(block(1000, 100, 1));
        for (const l of w.net.live('M')) while (await w.net.stepUp(l));
        const [vl] = w.net.live('V');
        const t0 = cpuMs();
        while (await w.net.stepDown(vl!));
        const ms = cpuMs() - t0;
        console.log(`R3P-3: the session spent ${Math.round(ms)} ms of CPU on the entry`);
        expect(ms).toBeLessThan(4000);
        await w.net.settle();
        expect(victim.resyncs.map((r) => [r.reason, r.discarded.length])).toEqual([['too-much-work', 1999]]);
        await w.converged();
    }, 60_000);

    it('R3P-4 / REQ-P24 / REQ-C38: the hello of a connection the session already gave up, arriving after the hello of its next one, does not push the next one out', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        // A's closes lag behind what it wrote before them, like a stalled TCP stream (review r3-protocol §5.4)
        w.net.lagCloses = (l) => l.name === 'A';
        for (let round = 1; round <= 5; round++) {
            await w.net.cut(w.net.live('A')[0]!);
            for (let i = 0; i < 100 && w.net.live('A').length === 0; i++) w.clock.advance(100);
            const stalled = w.net.live('A')[0]!;
            await w.net.stepDown(stalled); // it opens, and the hello is written; then nothing moves
            expect(frames(stalled.up, 'hello')).toHaveLength(1);
            // A gives the connection up (the close is stuck behind the hello) and opens the next one
            for (let i = 0; i < 40 && !w.net.live('A').some((l) => l !== stalled); i++) w.clock.advance(15_000);
            expect(w.net.lagging('A')).toEqual([stalled]);
            const fresh = w.net.live('A')[0]!;
            await run(w, fresh);
            expect(a.session.phase, `round ${round}`).toBe('live');
            a.edit(setCell(round, 0, { c: v(`round ${round}`) }));
            // now the stalled stream recovers: its hello, then its close, reach the server
            while (await w.net.stepUp(stalled));
            await w.net.settle();
            expect(a.errors.map((e) => e.code), `round ${round}`).not.toContain('REPLACED');
        }
        expect(a.session.phase).toBe('live');
        expect(a.session.clientId).toBe('A');
        expect((await w.log()).filter((e) => e.includes(':A:'))).toHaveLength(5);
        for (let i = 0; i < 60 && !b.session.settled; i++) {
            w.clock.advance(1000); // B gave its connection up while the network was held still; it catches up
            await w.net.settle();
        }
        expect(b.cell(5, 0)).toBe('round 5');
        expect([...a.resyncs, ...b.resyncs]).toEqual([]);
        await w.converged();
    });

    it('R3P-4 / REQ-C36: renewals of the key that are each followed by a commit under the new key never add up to giving up', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        for (let round = 1; round <= 6; round++) {
            // another holder of A's key, with a connection numbered higher than any of A's
            await intruder(w, a.session.clientId, 1000 * round);
            await w.net.settle();
            w.clock.advance(1000);
            await w.net.settle();
            a.edit(setCell(round, 0, { c: v(round) }));
            await w.net.settle();
            expect(a.session.phase, `round ${round}`).toBe('live');
        }
        expect(a.errors.map((e) => e.code)).toEqual(Array(6).fill('REPLACED'));
        expect(a.stopped).toEqual([]);
        expect(new Set((await w.log()).map((e) => e.split(':')[1])).size).toBe(6);
        await w.converged();
    });

    it('REQ-C36 [X6]: a session that has to renew its key a fourth time without a commit under any of them stops (CLIENT_ID)', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        for (let round = 1; round <= 4; round++) {
            expect(a.session.phase, `round ${round}`).toBe('live');
            await intruder(w, a.session.clientId, 1000 * round);
            await w.net.settle();
            for (let i = 0; i < 60 && a.session.phase !== 'live' && a.session.phase !== 'closed'; i++) {
                w.clock.advance(1000);
                await w.net.settle();
            }
        }
        expect(a.errors.map((e) => e.code)).toEqual(['REPLACED', 'REPLACED', 'REPLACED', 'REPLACED', 'CLIENT_ID']);
        expect(a.stopped.map((s) => s.code)).toEqual(['CLIENT_ID']);
        expect(a.session.phase).toBe('closed');
    });

    it('R3P-4 / REQ-P24: a hello whose number is not larger than that of the connection holding the client id is refused, and the holder stays', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const told = await intruder(w, 'A', 0);
        expect(told.map((m) => [m.type, m.code])).toEqual([['error', 'REPLACED']]);
        await w.net.settle();
        expect(a.errors).toEqual([]);
        expect([...b.session.peers.keys()]).toEqual(['A']);
        a.edit(setCell(0, 0, { c: v('still A') }));
        await w.net.settle();
        expect(await w.log()).toEqual(['1:A:1']);
        await w.converged();
    });

    it('R3P-5 / REQ-C37: by default, timeouts are measured on a monotonic clock: setting the wall clock forward or back changes nothing', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        try {
            const w = world();
            const a = w.join('A', { clock: undefined });
            const b = w.join('B', { clock: undefined });
            await w.net.settle();
            const la = w.net.live('A')[0]!;
            // forward, while a ping is unanswered: the healthy connection is kept
            vi.advanceTimersByTime(15_000);
            vi.setSystemTime(Date.now() + 3_600_000);
            vi.advanceTimersByTime(15_000);
            expect(la.alive).toBe(true);
            await w.net.settle();
            expect(la.alive).toBe(true);
            // back: a connection that went silent is still given up after the ping timeout
            a.edit(setCell(1, 1, { c: v('pending') }));
            vi.advanceTimersByTime(20_000); // the tick sends a ping that is never answered
            vi.setSystemTime(Date.now() - 3_600_000);
            let after = 0;
            while (la.alive && after < 3_600_000) {
                vi.advanceTimersByTime(15_000);
                after += 15_000;
            }
            expect(after).toBeLessThanOrEqual(90_000);
            await w.net.settle();
            vi.advanceTimersByTime(1000);
            await w.net.settle();
            expect(b.cell(1, 1)).toBe('pending');
        } finally {
            vi.useRealTimers();
        }
    });

    it('REQ-C9 [X8]: a welcome nobody asked for is ignored', async () => {
        const w = world();
        const a = w.join('A');
        w.join('B');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('mine') }));
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const welcome = frames(la.seen.down, 'welcome')[0]!;
        la.down.push({ kind: 'frame', raw: JSON.stringify({ ...welcome, snapshot: bookToJson(book(1, 2, 2)) }) });
        await w.net.settle();
        expect(a.resyncs).toEqual([]);
        expect(a.cell(0, 0)).toBe('mine');
        expect(a.session.revision).toBe(1);
        await w.converged();
    });

    it('R2P-7 / REQ-C24 [X17]: UNAVAILABLE on a connection the changeset was not sent on does not take a send back', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        a.edit(setCell(0, 0, { c: v('never arrives') }));
        let l = w.net.live('A')[0]!;
        let lost = 0;
        const loseSubmit = async () => {
            expect(frames(l.up, 'submit')).toHaveLength(1);
            l.up.length = 0;
            lost++;
            await w.net.cut(l);
        };
        await loseSubmit();
        // the next connection is told UNAVAILABLE before the changeset is sent on it
        l = nextLink(w, 'A');
        await w.net.stepDown(l);
        l.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'UNAVAILABLE', msg: 'not now', fatal: false }) });
        await w.net.stepDown(l);
        expect(l.alive).toBe(false);
        for (let i = 0; i < 20 && a.resyncs.length === 0; i++) {
            const cur = nextLink(w, 'A');
            while (frames(cur.up, 'submit').length === 0 && ((await w.net.stepDown(cur)) || (await w.net.stepUp(cur))));
            if (frames(cur.up, 'submit').length) {
                l = cur;
                await loseSubmit();
            }
        }
        expect(a.resyncs.map((r) => r.reason)).toEqual(['undeliverable']);
        expect(lost).toBe(4);
    });

    for (const [delta, fate] of [[1, 'discarded'], [2, 'uncertain']] as const) {
        it(`R2P-6 / REQ-C34 [X19]: a changeset first sent on revision r and not committed is ${fate} when the server says it may have forgotten what was committed below r + ${delta}`, async () => {
            const w = world({ room: { limits: { MAX_BEHIND: 2 } } });
            const a = w.join('A');
            const b = w.join('B');
            await w.net.settle();
            b.edit(setCell(1, 0, { c: v(0) }));
            await w.net.settle();
            expect(a.session.revision).toBe(1);
            const mine = setCell(0, 0, { c: v('mine') });
            a.edit(mine); // first sent on revision 1
            const la = w.net.live('A')[0]!;
            la.up.length = 0; // and lost
            await w.net.cut(la);
            for (let i = 1; i <= 3; i++) {
                b.edit(setCell(1, i, { c: v(i) }));
                await w.net.settle();
            }
            w.clock.advance(1); // A comes back too far behind for a continuation
            const l2 = w.net.live('A')[0]!;
            await w.net.stepDown(l2);
            await w.net.stepUp(l2);
            tamper(l2, 'welcome', (m) => {
                expect(m.snapshot).toBeDefined();
                m.forgot = 1 + delta;
            });
            await w.net.settle();
            expect(a.resyncs.map((r) => [r.discarded, r.uncertain])).toEqual([fate === 'discarded' ? [[mine], []] : [[], [mine]]]);
        });
    }

    it('R3P-1 / REQ-P26 / REQ-C13: an entry with more operations than an entry may have is taken as a protocol error', async () => {
        const w = world();
        const a = w.join('A', { limits: { MAX_OPS_PER_ENTRY: 3 } });
        const b = w.join('B');
        await w.net.settle();
        for (let i = 0; i < 5; i++) b.edit(setCell(0, i % 4, { c: v(i) })); // one, then four in one changeset
        await w.net.settle();
        expect(a.resyncs.map((r) => [r.reason, r.detail])).toEqual([['protocol', 'revision 2 has 4 operations; an entry has at most 3']]);
        await w.converged();
    });

    for (const jitter of [false, true]) {
        it(`R3P-9 / REQ-S44 / REQ-C15: a changeset the storage refuses every time, while it stores the others, is tried a few times and then refused for good (${jitter ? 'jittered' : 'equal'} back-off)`, async () => {
            const storage = new Capped();
            // round 16 (06 REQ-S176): a and b are two people, so two identities (each its token). Under one identity (they
            // were both the anonymous one) a's failed appends cool b down too, and b's changesets wait as well: 10 LIM-146
            const w = world({ storage, auth: (token) => ({ user: token ?? '', role: 'writer' }) });
            let seed = 7;
            const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
            const a = w.join('a', jitter ? { random: rnd, token: 'a' } : { token: 'a' });
            const b = w.join('b', jitter ? { random: rnd, token: 'b' } : { token: 'b' });
            await w.net.settle();
            const big = block(1, 1, 'x'.repeat(100_000));
            a.edit(big);
            for (let t = 0; t < 600; t++) {
                w.clock.advance(1000);
                await w.net.settle();
                if (t % 20 === 0) b.edit(setCell(1 + ((t / 20) % 6), 0, { c: v(`b${t}`) }));
            }
            expect(storage.refused, 'times the changeset was offered to the storage').toBeLessThan(5);
            expect(a.resyncs.map((r) => [r.reason, r.discarded, r.uncertain])).toEqual([['UNSTORABLE', [big], []]]);
            // the others were disconnected by the attempts that failed, never by the waits in between
            expect(b.errors.length).toBeLessThanOrEqual(storage.refused);
            expect(b.resyncs).toEqual([]);
            expect(a.cell(1 + (29 % 6), 0)).toBe('b580');
            await w.converged();
        });
    }
});

/**
 * Review round 4 (protocol, reviewer A), and Q3 of the round-4 storage triage. A catch-up is handled in slices of
 * transform work and gives the thread back in between; frames that arrive meanwhile wait their turn (R4P-A4,
 * REQ-C39, REQ-C40). Presence frames are paced (Q3, REQ-C41).
 */
describe('session: review round 4 (protocol)', () => {
    /** single-cell writes far from row 0, as in the reviewer's r4a-catchup-freeze */
    const write = (i: number, tag = 'a'): Op => setCell(1000 + (i % 1000), i % 4, { c: v(`${tag}${i}`) });
    const writes = (n: number): Op[] => Array.from({ length: n }, (_, i) => write(i));
    const inserts = (n: number): Op[] => Array.from({ length: n }, () => insertRows(0));
    /** a cell write after `n` rows were inserted above it */
    const down = (op: Op, n: number): Op => {
        const c = op as Extract<Op, { t: 'cells.set' }>;
        return { ...c, cells: Object.fromEntries(Object.entries(c.cells).map(([r, row]) => [String(Number(r) + n), row])) } as Op;
    };
    /** fire one timer that is due now (the next slice of a catch-up, an immediate reconnect); false if there is none */
    const due = (w: World): boolean => w.clock.fireNext((dueIn) => dueIn <= 0);
    /** deliver everything and fire what falls due now, until nothing moves */
    const finish = async (w: World): Promise<void> => {
        for (let i = 0; i < 100_000; i++) {
            await w.net.settle();
            if (!due(w)) return;
        }
        throw new Error('does not come to rest');
    };
    /** what the meter charges for one row insert against these local changes (REQ-C35: the changeset in flight, then the buffer) */
    const workOfInsert = (inflight: Op[], buffer: Op[]): number => {
        let work = 0;
        let remote: Op[] = [insertRows(0)];
        for (const local of [inflight, buffer]) {
            if (!local.length) continue;
            const r = transformSeq(remote, local, Number.MAX_SAFE_INTEGER);
            work += r.work;
            remote = r.A1!;
        }
        return work;
    };

    interface Offline {
        w: World;
        a: Client;
        b: Client;
        /** A's connection, with the welcome on its way */
        link: Link;
        /** run A's deferred pump */
        pump: () => void;
        /** B commits one changeset and hears the answer */
        commitB: (op: Op) => Promise<void>;
    }

    /**
     * The reviewer's shape, scaled down. A hands the first `inflight` of `local` to its connection as one
     * changeset; the connection breaks before delivering it (with `committed`: after the server committed it,
     * behind B's changesets, but before A heard of it). A writes the rest of `local` offline. Meanwhile B commits
     * each of `remote` as a changeset of its own; A hears the first `heard` of them before its connection breaks.
     * Returns when the welcome that answers A's next hello is on its way, not yet delivered.
     */
    async function offline(o: { local: Op[]; inflight: number; remote: Op[]; heard?: number; slice?: number; committed?: boolean; room?: RoomOptions }): Promise<Offline> {
        const w = world({ initial: book(1, 2100, 4), ...(o.room ? { room: o.room } : {}) });
        const pending: (() => void)[] = [];
        const a = w.join('A', { schedule: (fn) => void pending.push(fn), ...(o.slice === undefined ? {} : { limits: { CATCHUP_SLICE_WORK: o.slice } }) });
        const b = w.join('B');
        await w.net.settle();
        const pump = () => pending.splice(0).forEach((fn) => fn());
        const commitB = async (op: Op) => {
            b.edit(op);
            const lb = w.net.live('B')[0]!;
            while ((await w.net.stepUp(lb)) || (await w.net.stepDown(lb)));
        };
        o.local.slice(0, o.inflight).forEach((op) => a.edit(op));
        pump();
        const old = w.net.live('A')[0]!;
        expect(frames(old.up, 'submit').map((m) => (m.ops as Op[]).length)).toEqual([o.inflight]);
        for (const [i, op] of o.remote.entries()) {
            await commitB(op);
            if (i < (o.heard ?? 0)) expect(await w.net.stepDown(old)).toBe(true);
        }
        if (o.committed) await w.net.stepUp(old);
        await w.net.cut(old);
        o.local.slice(o.inflight).forEach((op) => a.edit(op));
        pump();
        w.clock.advance(1); // the reconnect timer
        const link = w.net.live('A')[0]!;
        await w.net.stepDown(link); // open: the hello asks to continue from revision 0
        await w.net.stepUp(link);
        expect(link.down.some((d) => d.kind === 'frame' && d.raw.includes('"welcome"'))).toBe(true);
        return { w, a, b, link, pump, commitB };
    }

    it('R4P-A4 / REQ-C39 / LIM-33: a catch-up is handled in slices of transform work: no call into the session handles more than one slice, and the result is that of handling it at once', async () => {
        for (const o of [
            // 40 local writes: 2 040 units an entry (two transforms of 500 and 20 pairs of 16 + 10, 05 REQ-P34), 5 entries
            // a slice of 10 000
            { inflight: 20, local: writes(40), remote: inserts(60), slice: 10_000 },
            // the reviewer's 4 000 local writes and the default slice of 2 000 000: 105 000 units an entry, 20 entries a slice
            { inflight: 2000, local: writes(4000), remote: inserts(30) },
            // the first of B's changesets reached A live and cost 1 020 units then (against the changeset in flight alone:
            // the rest is written offline): that does not count for the catch-up
            { inflight: 20, local: writes(40), remote: inserts(31), heard: 1, slice: 10_000 },
            // ten of them reached A live, 10 200 units in all, more than a slice: none of it counts for the catch-up, whose
            // first call handles 5 entries as the others do (counted, the first slice would end after one: mutant C79)
            { inflight: 20, local: writes(40), remote: inserts(40), heard: 10, slice: 10_000 },
        ]) {
            const behind = o.remote.length - (o.heard ?? 0);
            const label = `${o.local.length} local, ${behind} remote, slice ${o.slice ?? 'default'}${o.heard ? `, ${o.heard} heard live` : ''}`;
            const per = workOfInsert(o.local.slice(0, o.inflight), o.local.slice(o.inflight));
            const k = Math.floor((o.slice ?? 2_000_000) / per) + 1;
            const expected = Array.from({ length: Math.ceil(behind / k) }, (_, i) => Math.min(k, behind - i * k));

            // handled at once
            const once = await offline({ ...o, slice: Number.POSITIVE_INFINITY });
            await once.w.net.stepDown(once.link);
            expect(once.a.session.phase, label).toBe('live');
            const resent = frames(once.link.up, 'submit');
            await finish(once.w);

            // in slices
            const s = await offline(o);
            let entries = 0;
            s.a.session.on('commit', (c) => void (c.own || entries++));
            const perCall: number[] = [];
            const cpu: number[] = [];
            const call = async (f: () => unknown) => {
                entries = 0;
                const t0 = cpuMs();
                await f();
                cpu.push(cpuMs() - t0);
                perCall.push(entries);
                if (s.a.session.phase === 'live') return;
                // unfinished: not live, nothing sent
                expect(s.a.session.phase, label).toBe('offline');
                expect(frames(s.link.up, 'submit'), label).toEqual([]);
            };
            await call(() => s.w.net.stepDown(s.link)); // the welcome
            while (s.a.session.phase !== 'live' && perCall.length <= behind) await call(() => expect(due(s.w), label).toBe(true));
            expect(perCall, label).toEqual(expected);
            expect(s.a.session.stats.slices, label).toBe(expected.length - 1);
            // the same changeset is resent on the same revision, the rest follows as before
            expect(frames(s.link.up, 'submit'), label).toEqual(resent);
            await finish(s.w);
            expect(await s.w.log(), label).toEqual(await once.w.log());
            expect(s.a.editor.digest(), label).toBe(once.a.editor.digest());
            expect(s.a.resyncs, label).toEqual([]);
            await s.w.converged();
            console.log(`R4P-A4 (${label}): ${per} units an entry, ${perCall.length} calls, at most ${Math.round(Math.max(...cpu))} ms of CPU in one`);
        }
    }, 60_000);

    it('R4P-A4 / REQ-C40: op, presence and check frames that arrive while a catch-up is unfinished wait, and are handled after it, in the order they came', async () => {
        // A's changeset is committed as revision 31 while A is away; B's two changesets during A's catch-up are 32
        // and 33, and the room takes a snapshot at 33 (a check)
        const s = await offline({ inflight: 10, local: writes(10), remote: inserts(30), committed: true, slice: 1000, room: { limits: { SNAPSHOT_EVERY: 33 } } });
        const events: string[] = [];
        s.a.session.on('commit', (c) => events.push(`${c.own ? 'own' : 'commit'} ${c.rev}`));
        s.a.session.on('presence', (peers) => {
            const state = peers.get('B')?.state;
            if (state) events.push(`presence ${JSON.stringify(state)}`);
        });
        const digest = s.a.editor.digest.bind(s.a.editor);
        s.a.editor.digest = () => {
            events.push(`digest at ${s.a.session.revision}`);
            return digest();
        };
        await s.w.net.stepDown(s.link); // the welcome: 500 + 10 x (16 + 10) = 760 units an entry, 2 entries a slice of 1 000
        expect(events).toEqual(['commit 1', 'commit 2']);
        await s.commitB(setCell(0, 0, { c: v('b1') }));
        s.b.session.setPresence({ at: 'here' });
        await s.w.net.stepUp(s.w.net.live('B')[0]!);
        await s.commitB(setCell(0, 1, { c: v('b2') }));
        while (await s.w.net.stepDown(s.link)); // all of it reaches A ...
        expect(frames(s.link.seen.down, 'op').map((m) => m.rev)).toEqual([32, 33]);
        expect(frames(s.link.seen.down, 'check').map((m) => m.rev)).toEqual([33]);
        expect(s.a.session.revision).toBe(2); // ... and waits
        expect(s.a.session.stats.held).toBe(4);
        while (s.a.session.phase !== 'live') expect(due(s.w)).toBe(true);
        const commits = Array.from({ length: 30 }, (_, i) => `commit ${i + 1}`);
        expect(events).toEqual([...commits, 'own 31', 'commit 32', 'presence {"at":"here"}', 'commit 33', 'digest at 33']);
        expect(s.a.resyncs).toEqual([]);
        await finish(s.w);
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40: frames keep their order while those before them are handled in slices after the catch-up, also the ack of the changeset resent at its end', async () => {
        // 20 local writes: 2 x (500 + 10 x 26) = 1 520 units an entry, one entry a slice of 1 000
        const s = await offline({ inflight: 10, local: writes(20), remote: inserts(10), slice: 1000 });
        let call: string[] = [];
        s.a.session.on('commit', (c) => call.push(`${c.own ? 'own' : 'commit'} ${c.rev}`));
        s.a.session.on('presence', (peers) => {
            const state = peers.get('B')?.state;
            if (state) call.push(`presence ${JSON.stringify(state)}`);
        });
        const calls: string[][] = [];
        const step = async (f: () => unknown) => {
            call = [];
            await f();
            calls.push(call);
        };
        await step(() => s.w.net.stepDown(s.link));
        await s.commitB(setCell(0, 0, { c: v('b1') })); // revision 11
        s.b.session.setPresence({ at: 'here' });
        await s.w.net.stepUp(s.w.net.live('B')[0]!);
        await s.commitB(setCell(0, 1, { c: v('b2') })); // revision 12
        while (await s.w.net.stepDown(s.link));
        while (s.a.session.phase !== 'live') await step(() => expect(due(s.w)).toBe(true));
        expect(calls).toEqual(Array.from({ length: 10 }, (_, i) => [`commit ${i + 1}`]));
        // the changeset in flight is resent on revision 10; the server commits it after B's two, as 13
        expect(frames(s.link.up, 'submit').map((m) => [m.seq, m.base])).toEqual([[1, 10]]);
        await s.w.net.stepUp(s.link);
        while (await s.w.net.stepDown(s.link)); // the ack reaches A and waits behind B's changesets
        expect(s.a.session.revision).toBe(10);
        calls.length = 0;
        for (;;) {
            call = [];
            if (!due(s.w)) break;
            calls.push(call);
        }
        expect(calls).toEqual([['commit 11'], ['presence {"at":"here"}', 'commit 12'], ['own 13']]);
        await finish(s.w);
        expect(s.a.resyncs).toEqual([]);
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40: the connection breaks during a catch-up: the rest of it and the frames waiting behind it go, nothing goes on from a timer, and the next hello continues from the revision reached', async () => {
        const s = await offline({ inflight: 20, local: writes(40), remote: inserts(60), slice: 5000 }); // 3 entries a slice
        await s.w.net.stepDown(s.link);
        expect(due(s.w)).toBe(true);
        expect(s.a.session.revision).toBe(6);
        await s.commitB(setCell(0, 0, { c: v('b') })); // revision 61: waits behind the catch-up
        await s.w.net.stepDown(s.link);
        await s.w.net.cut(s.link);
        expect(s.a.session.phase).toBe('offline');
        expect(due(s.w)).toBe(false); // no slice is left to run, and the reconnect waits for its back-off
        expect(s.a.session.revision).toBe(6);
        s.w.clock.advance(1000);
        const next = s.w.net.live('A')[0]!;
        await s.w.net.stepDown(next);
        const room = (await s.w.net.hub.peek('doc'))!;
        expect(frames(next.up, 'hello')[0]!.have).toEqual({ rev: 6, h: room.entries().find((e) => e.rev === 6)!.h });
        await finish(s.w);
        expect(s.a.resyncs).toEqual([]);
        expect(writes(40).every((_, i) => s.b.cell(1060 + i, i % 4) === `a${i}`)).toBe(true);
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40 / REQ-C21: an error the server sends before it closes the connection is heard, although it came while a catch-up was unfinished', async () => {
        const s = await offline({ inflight: 20, local: writes(40), remote: inserts(60), slice: 5000 });
        await s.w.net.stepDown(s.link);
        s.w.storage.failNextAppend = true;
        s.b.edit(setCell(0, 0, { c: v('b') }));
        await s.w.net.stepUp(s.w.net.live('B')[0]!); // the room cannot store it and stops: everybody is sent away
        while (await s.w.net.stepDown(s.link));
        expect(s.a.errors).toEqual([{ code: 'UNAVAILABLE', msg: expect.any(String), fatal: false }]);
        expect(s.a.session.phase).toBe('offline');
        expect(s.a.session.revision).toBe(3);
        s.w.clock.advance(1000);
        await finish(s.w);
        expect(s.a.resyncs).toEqual([]);
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40: an entry that makes the session reload ends the catch-up there; the frames that came before the new hello are handled as part of the conversation given up', async () => {
        // A moves a row offline, which has no rule against a row insert (LIM-2); B inserts 12 columns, then rows
        const local = [...writes(39), moveRows(2050, 1, 2060)];
        const remote = [...Array.from({ length: 12 }, (): Op => ({ t: 'cols.insert', sheet: 's1', at: 4, n: 1 })), ...inserts(6)];
        const s = await offline({ inflight: 20, local, remote, slice: 5000 }); // 3 entries a slice
        await s.w.net.stepDown(s.link);
        await s.commitB(setCell(0, 0, { c: v('b') })); // revision 19: waits behind the catch-up
        s.b.session.setPresence({ at: 'here' });
        await s.w.net.stepUp(s.w.net.live('B')[0]!);
        while (await s.w.net.stepDown(s.link));
        for (let i = 0; i < 3; i++) expect(due(s.w)).toBe(true);
        expect(s.a.session.revision).toBe(12);
        expect(s.a.resyncs).toEqual([]);
        expect(due(s.w)).toBe(true); // revision 13 cannot be transformed against the move: A asks for the server's state
        expect(s.a.session.phase).toBe('resyncing');
        expect(s.a.session.revision).toBe(12);
        expect(frames(s.link.up, 'hello').map((m) => m.have)).toEqual([undefined]);
        // B's op and presence came before that hello: they belong to the conversation given up (REQ-C9)
        expect(s.a.session.peers.get('B')?.state ?? null).toBe(null);
        expect(due(s.w)).toBe(false); // nothing of the catch-up is left
        await finish(s.w);
        expect(s.a.resyncs.map((r) => [r.reason, r.discarded.length, r.uncertain.length])).toEqual([['conflict', 40, 0]]);
        expect(s.a.session.peers.get('B')?.state).toEqual({ at: 'here' }); // from the welcome
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40: a reload that starts between two slices ends the catch-up at the next one; the state that answers it waits behind the frames that came before it', async () => {
        const s = await offline({ inflight: 20, local: writes(40), remote: inserts(60), slice: 5000 });
        await s.w.net.stepDown(s.link); // entries 1-3
        await s.commitB(setCell(0, 0, { c: v('b') })); // revision 61: waits
        await s.w.net.stepDown(s.link);
        // the editor fails once to say what changed: A asks for the server's state, on the same connection
        const flush = s.a.editor.flush.bind(s.a.editor);
        let broken = true;
        s.a.editor.flush = () => {
            if (!broken) return flush();
            broken = false;
            throw new Error('cannot tell');
        };
        s.a.edit(setCell(5, 1, { c: v('late') }));
        s.pump();
        expect(s.a.session.phase).toBe('resyncing');
        await s.w.net.stepUp(s.link); // the hello
        await s.w.net.stepDown(s.link); // the state: it waits behind B's op
        expect(s.a.session.revision).toBe(3);
        expect(due(s.w)).toBe(true); // the catch-up stops, B's op is ignored (REQ-C9), the state is loaded
        expect(s.a.session.revision).toBe(61);
        expect(s.a.session.phase).toBe('live');
        expect(s.a.session.stats.remote).toBe(3);
        expect(s.a.resyncs.map((r) => [r.reason, r.discarded.length, r.uncertain.length])).toEqual([['capture-failed', 41, 0]]);
        await finish(s.w);
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40 / REQ-C29: close() during a catch-up says what was not confirmed, and nothing fires afterwards', async () => {
        const s = await offline({ inflight: 20, local: writes(40), remote: inserts(60), slice: 5000 });
        await s.w.net.stepDown(s.link); // entries 1-3
        await s.commitB(setCell(0, 0, { c: v('b') }));
        await s.w.net.stepDown(s.link); // waits
        s.a.edit(setCell(5, 1, { c: v('late') })); // not collected yet
        s.a.session.setPresence({ at: 1 }); // would go out after the catch-up
        s.b.session.close();
        const lost = s.a.session.close();
        // the changeset in flight was handed to a connection: it may have arrived (REQ-C29)
        expect(lost).toEqual({
            discarded: [...writes(40).slice(20).map((op) => down(op, 3)), setCell(5, 1, { c: v('late') })],
            uncertain: writes(20).map((op) => down(op, 3)),
        });
        expect(s.w.clock.timers.size).toBe(0);
        const digest = s.a.editor.digest();
        s.w.clock.advance(120_000);
        await s.w.net.settle();
        expect(s.a.editor.digest()).toBe(digest);
        expect(s.a.session.revision).toBe(3);
        expect(frames(s.link.seen.up, 'presence')).toEqual([]);
    });

    it('R4P-A4 / REQ-C39 / REQ-C41: what is edited between two slices is transformed like the rest, and committed; a presence set meanwhile goes out once, after the catch-up', async () => {
        const s = await offline({ inflight: 20, local: writes(40), remote: inserts(60), slice: 5000 });
        await s.w.net.stepDown(s.link); // entries 1-3: A has three of B's rows
        s.a.edit(setCell(5, 1, { c: v('between') }));
        s.pump(); // offline: collected, not sent
        expect(frames(s.link.up, 'submit')).toEqual([]);
        s.a.session.setPresence({ at: 1 });
        s.a.session.setPresence({ at: 2 });
        const presence = () => frames([...s.link.seen.up, ...s.link.up], 'presence').map((m) => m.state);
        expect(presence()).toEqual([]); // the session is not live yet (REQ-C27)
        for (;;) {
            expect(due(s.w)).toBe(true);
            if (s.a.session.phase === 'live') break;
            expect(presence()).toEqual([]);
        }
        expect(presence()).toEqual([{ at: 2 }]);
        await finish(s.w);
        expect(presence()).toEqual([{ at: 2 }]);
        expect(s.a.resyncs).toEqual([]);
        expect(s.b.cell(5 + 57, 1)).toBe('between'); // moved down by the 57 rows inserted after it was made
        await s.w.converged();
    });

    it('R4P-A4 / REQ-C40: a session with nothing of its own unconfirmed is not settled while frames still wait', async () => {
        // A writes one cell offline. B inserts a row, then removes the rows that hold A's cell: the last entry of
        // A's catch-up transforms A's write away (LIM-11), and B's next changeset waits behind it
        const w = world({ initial: book(1, 2100, 4) });
        const pending: (() => void)[] = [];
        const a = w.join('A', { schedule: (fn) => void pending.push(fn), limits: { CATCHUP_SLICE_WORK: 1 } });
        const b = w.join('B');
        await w.net.settle();
        const commitB = async (op: Op) => {
            b.edit(op);
            const lb = w.net.live('B')[0]!;
            while ((await w.net.stepUp(lb)) || (await w.net.stepDown(lb)));
        };
        await w.net.cut(w.net.live('A')[0]!);
        a.edit(setCell(2050, 1, { c: v('mine') }));
        pending.splice(0).forEach((fn) => fn());
        await commitB(insertRows(0));
        await commitB({ t: 'rows.remove', sheet: 's1', at: 2041, n: 20 });
        w.clock.advance(1); // the reconnect timer
        const link = w.net.live('A')[0]!;
        await w.net.stepDown(link); // open: the hello
        await w.net.stepUp(link);
        await w.net.stepDown(link); // the welcome: revision 1, 526 units against A's write, more than a slice
        expect(a.session.revision).toBe(1);
        await commitB(setCell(0, 0, { c: v('b') })); // revision 3
        await w.net.stepDown(link); // waits
        expect(due(w)).toBe(true); // revision 2 takes A's write away and ends the catch-up; revision 3 still waits
        expect([a.session.phase, a.session.revision, a.session.settled]).toEqual(['live', 2, false]);
        expect(frames(link.up, 'submit')).toEqual([]);
        expect(due(w)).toBe(true);
        expect([a.session.phase, a.session.revision, a.session.settled]).toEqual(['live', 3, true]);
        await w.net.settle();
        expect(a.resyncs).toEqual([]);
        await w.converged();
    });

    it('R4P-A4 / REQ-C40 / REQ-C11: a long catch-up is not taken for a dead connection, as frames that wait still show it is alive; a connection that goes silent during one is still given up', async () => {
        for (const silent of [false, true]) {
            // every entry costs more than a slice of 1 unit: one entry a slice, a second of the clock between slices
            const s = await offline({ inflight: 20, local: writes(40), remote: inserts(150), slice: 1 });
            await s.w.net.stepDown(s.link);
            const connects = s.a.session.stats.connects;
            for (let i = 0; i < 400 && s.a.session.phase === 'offline' && s.link.alive; i++) {
                s.w.clock.t += 1000;
                due(s.w); // the earliest timer that is due: the next slice or the heartbeat
                // pings go up, pongs come back (and wait their turn)
                if (!silent) while ((await s.w.net.stepUp(s.link)) || (await s.w.net.stepDown(s.link)));
            }
            if (silent) {
                // its ping unanswered for longer than PING_TIMEOUT_MS: the connection is given up half-way
                expect(s.link.alive, 'silent').toBe(false);
                expect(s.a.session.revision, 'silent').toBeGreaterThan(30);
                expect(s.a.session.revision, 'silent').toBeLessThan(150);
            } else {
                expect(s.a.session.phase).toBe('live');
                expect(s.w.clock.t).toBeGreaterThan(150_000);
                expect(s.a.session.stats.connects).toBe(connects);
                expect(frames(s.link.seen.up, 'ping').length).toBeGreaterThan(5);
                expect(frames(s.link.seen.down, 'pong').length).toBeGreaterThan(5);
            }
            s.w.clock.advance(1000);
            await finish(s.w);
            expect(s.a.resyncs, `silent: ${silent}`).toEqual([]);
            await s.w.converged();
        }
    }, 60_000);

    it('Q3 / REQ-C41: presence is paced: the first state goes out at once, what is set within the interval only replaces what goes out at its end; leaving is paced the same way', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const sent = () => frames([...la.seen.up, ...la.up], 'presence').map((m) => m.state);
        w.clock.advance(1000);
        a.session.setPresence({ i: 0 });
        for (let i = 1; i <= 9; i++) {
            w.clock.advance(10);
            a.session.setPresence({ i });
        }
        expect(sent()).toEqual([{ i: 0 }]);
        w.clock.advance(9);
        expect(sent()).toEqual([{ i: 0 }]);
        w.clock.advance(1); // PRESENCE_INTERVAL_MS after the first
        expect(sent()).toEqual([{ i: 0 }, { i: 9 }]);
        a.session.setPresence({ i: 10 });
        a.session.setPresence(null);
        expect(sent()).toEqual([{ i: 0 }, { i: 9 }]);
        w.clock.advance(100);
        expect(sent()).toEqual([{ i: 0 }, { i: 9 }, null]);
        // after a quiet interval the next state goes out at once again
        w.clock.advance(500);
        a.session.setPresence({ i: 11 });
        expect(sent()).toEqual([{ i: 0 }, { i: 9 }, null, { i: 11 }]);
        await w.net.settle();
        expect(b.session.peers.get('A')?.state).toEqual({ i: 11 });
    });

    it('Q3 / REQ-C41 / REQ-S40 / LIM-36: an honest session that sets its presence on every mouse move cannot fill the server\'s allowance of waiting frames before its heartbeat gives a silent connection up', async () => {
        const w = world();
        const written: string[] = [];
        const inner = w.net.connector('A');
        const a = w.join('A', {
            connect: (h) => {
                const wire = inner(h);
                return { send: (raw) => void (written.push(raw), wire.send(raw)), close: () => wire.close() };
            },
        });
        await w.net.settle();
        const link = w.net.live('A')[0]!;
        const from = written.length;
        // from now on the server reads nothing from A and sends it nothing; A moves the mouse every millisecond
        for (let i = 0; link.alive && i < 200_000; i++) {
            a.session.setPresence({ x: i });
            // the heartbeat and the end of the interval, nothing more: a timer for every state set within an interval
            // (mutant C100) made each millisecond slower than the last, and this loop ran for hours instead of failing
            if (w.clock.timers.size > 2) expect.fail(`${w.clock.timers.size} timers pending after ${i + 1} presence states (REQ-C41: one interval, one timer)`);
            w.clock.advance(1);
        }
        const stalled = written.slice(from);
        const count = (type: string) => stalled.filter((raw) => (JSON.parse(raw) as { type: string }).type === type).length;
        // the heartbeat gives the connection up at the first tick more than PING_TIMEOUT_MS after its ping: 75 s after
        // the last frame at most (REQ-C11). Until then one presence frame every PRESENCE_INTERVAL_MS (07 REQ-C41)
        expect(w.clock.t).toBe(75_000);
        expect([count('presence'), count('ping'), stalled.length]).toEqual([750, 1, 751]);
        // the server takes all of them at once (maxPendingFrames is 1024 by default)
        const out: string[] = [];
        const peer = w.net.hub.accept({ send: (raw) => void out.push(raw), close: () => void out.push('closed') });
        await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'X', conn: 1 }));
        await Promise.all(stalled.map((raw) => peer.message(raw)));
        await w.net.drain();
        expect(frames(out.filter((raw) => raw !== 'closed'), 'welcome')).toHaveLength(1);
        expect(out.filter((raw) => raw === 'closed' || raw.includes('"error"'))).toEqual([]);
        await peer.closed();
    });

    it('Q3 / REQ-C41: the end of an interval is not waited for on a connection that is gone, nor after close(); the next welcome sends the latest state if there is one', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const states = (l: Link) => frames([...l.seen.up, ...l.up], 'presence').map((m) => m.state);
        const first = w.net.live('A')[0]!;
        a.session.setPresence({ i: 1 });
        a.session.setPresence(null); // waits for the end of the interval ...
        expect(states(first)).toEqual([{ i: 1 }]);
        await w.net.cut(first); // ... which the connection does not live to see
        w.clock.advance(1);
        await w.net.settle();
        const second = w.net.live('A')[0]!;
        w.clock.advance(1000);
        await w.net.settle();
        // nothing after the welcome (the latest state is null, REQ-C27), and nothing left over from the old interval
        expect(states(second)).toEqual([]);
        a.session.setPresence({ i: 2 });
        a.session.setPresence({ i: 3 });
        expect(states(second)).toEqual([{ i: 2 }]);
        expect(a.session.close()).toEqual({ discarded: [], uncertain: [] });
        b.session.close();
        expect(w.clock.timers.size).toBe(0);
    });

    it('REQ-C42 / LIM-AD13: at the snapshot that follows a failed editor, the changes it had captured are reported as discarded', async () => {
        const w = world();
        const a = w.join('A');
        const b = w.join('B');
        await w.net.settle();
        const captured = [setCell(1, 1, { c: v('mine') })];
        // like the capture of 04 REQ-AD59: once it failed, flush throws the same error, with what it had captured, until load
        const flush = a.editor.flush.bind(a.editor);
        const load = a.editor.load.bind(a.editor);
        let failed = true;
        a.editor.flush = () => {
            if (failed) throw Object.assign(new Error('capture-failed'), { captured });
            return flush();
        };
        a.editor.load = (book) => {
            failed = false;
            load(book);
        };
        a.session.pump();
        await w.net.settle();
        expect(a.resyncs.map((r) => [r.reason, r.discarded, r.uncertain])).toEqual([['capture-failed', captured, []]]);
        expect(b.cell(1, 1)).toBe(undefined);
        await w.converged();
    });

    it('REQ-C42 / REQ-C29: a session that stops while its editor has failed reports what the editor had captured, from close() and after a fatal error alike', async () => {
        const captured = [setCell(1, 1, { c: v('mine') })];
        const failing = (): never => {
            throw Object.assign(new Error('capture-failed'), { captured });
        };
        {
            const w = world();
            const a = w.join('A');
            await w.net.settle();
            a.editor.flush = failing;
            expect(a.session.close()).toEqual({ discarded: captured, uncertain: [] });
        }
        {
            const w = world();
            const a = w.join('A');
            await w.net.settle();
            await w.net.cut(w.net.live('A')[0]!);
            a.editor.flush = failing;
            // the server turns out to speak another version: the session stops for good
            w.clock.advance(1);
            const link = w.net.live('A')[0]!;
            await w.net.stepDown(link);
            link.up[0] = link.up[0]!.replace(/"v":\d+/, '"v":1');
            await w.net.settle();
            expect(a.stopped).toEqual([{ code: 'VERSION', discarded: captured, uncertain: [] }]);
        }
        {
            // an editor that fails without saying what it had: the rest is still reported
            const w = world();
            const a = w.join('A');
            await w.net.settle();
            await w.net.cut(w.net.live('A')[0]!);
            const typed = setCell(2, 0, { c: v('typed offline') });
            a.edit(typed);
            a.session.pump();
            a.editor.flush = () => {
                throw new Error('broken');
            };
            expect(a.session.close()).toEqual({ discarded: [typed], uncertain: [] });
        }
    });

    it('R4P-A6 / LIM-4 / REQ-C17: an edit made offline is given up, and reported, when what was committed meanwhile is more than a catch-up may carry, or older than the history the server keeps in memory; three revisions behind', async () => {
        const mine = setCell(5, 0, { c: v('offline') });
        for (const limits of [{ MAX_CATCHUP_CHARS: 2000 }, { MAX_LOG_CHARS: 2000 }]) {
            const label = JSON.stringify(limits);
            const w = world({ room: { limits } });
            const a = w.join('A');
            const b = w.join('B');
            await w.net.settle();
            await w.net.cut(w.net.live('A')[0]!);
            a.edit(mine);
            // three changesets of about 1 000 characters each: no conflict with A's edit
            for (let i = 0; i < 3; i++) {
                b.edit(setCell(i, 1, { c: v('x'.repeat(1000)) }));
                await w.net.settle();
            }
            w.clock.advance(1000);
            await w.net.settle();
            expect(a.session.phase, label).toBe('live');
            expect(a.resyncs.map((r) => [r.reason, r.discarded, r.uncertain]), label).toEqual([['server', [mine], []]]);
            expect(b.cell(5, 0), label).toBe(undefined);
            await w.converged();
        }
    });
});

describe('the WebSocket connector (REQ-C30)', () => {
    class FakeSocket {
        static made: FakeSocket[] = [];
        readyState = 0;
        sent: string[] = [];
        closes = 0;
        onopen: ((ev: unknown) => void) | null = null;
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onclose: ((ev: unknown) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        constructor(readonly url: string) {
            FakeSocket.made.push(this);
        }

        send(data: string) {
            this.sent.push(data);
        }

        close() {
            this.closes++;
            this.readyState = 3;
        }
    }
    const recorder = () => {
        const calls: string[] = [];
        const handlers: WireHandlers = { open: () => calls.push('open'), message: (raw) => calls.push(`message ${typeof raw} ${String(raw)}`), close: () => calls.push('close') };
        return { calls, handlers };
    };

    // pw3: also 07 REQ-C111 (05 REQ-P75) at the connector's level: each message handed on once, in order; a frame sent
    // once; a socket that is not open throws instead of skipping; an error closes, and nothing comes after the close.
    // The pair with a real socket is in packages/server/test/ws.pw3.test.ts.
    it('REQ-C30: one socket per connection at the URL of the moment; what the socket reports is passed on, the close at most once', () => {
        FakeSocket.made = [];
        let n = 0;
        const connect = webSocketConnect(() => `ws://server/${++n}`, FakeSocket);
        const r = recorder();
        const wire = connect(r.handlers);
        const s = FakeSocket.made[0]!;
        expect(s.url).toBe('ws://server/1');
        expect(() => wire.send('early')).toThrow(); // not open: not handed on (07 §1.1)
        s.readyState = 1;
        s.onopen!({});
        s.onmessage!({ data: 'text' });
        s.onmessage!({ data: 42 });
        wire.send('frame');
        expect(s.sent).toEqual(['frame']);
        s.onerror!({});
        expect(s.closes).toBe(1);
        s.onclose!({});
        s.onmessage!({ data: 'late' });
        expect(r.calls).toEqual(['open', 'message string text', 'message string 42', 'close']);
        connect(recorder().handlers);
        expect(FakeSocket.made[1]!.url).toBe('ws://server/2');
        webSocketConnect('ws://fixed', FakeSocket)(recorder().handlers);
        expect(FakeSocket.made[2]!.url).toBe('ws://fixed');
    });

    it('REQ-C30: after Wire.close nothing is reported any more, not even the close', () => {
        FakeSocket.made = [];
        const r = recorder();
        const wire = webSocketConnect('ws://server', FakeSocket)(r.handlers);
        const s = FakeSocket.made[0]!;
        s.readyState = 1;
        s.onopen!({});
        wire.close();
        expect(s.closes).toBe(1);
        s.onmessage!({ data: 'late' });
        s.onerror!({});
        s.onclose!({});
        expect(r.calls).toEqual(['open']);
    });

    it('REQ-C30: a socket that cannot be made is a connection that failed a moment later; with no WebSocket at all, start() throws', async () => {
        const Refusing = class {
            constructor() {
                throw new Error('bad url');
            }
        } as unknown as SocketConstructor;
        const r = recorder();
        webSocketConnect('ws://server', Refusing)(r.handlers);
        expect(r.calls).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(r.calls).toEqual(['close']);
        vi.stubGlobal('WebSocket', undefined);
        try {
            expect(() => webSocketConnect('ws://server')(recorder().handlers)).toThrow(/WebSocket/);
            const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: webSocketConnect('ws://server'), clock: new FakeClock() });
            expect(() => session.start()).toThrow(/WebSocket/);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('session: review round 5 (protocol)', () => {
    /** fire one timer that is due now (the next slice of a catch-up); false if there is none */
    const due = (w: World): boolean => w.clock.fireNext((dueIn) => dueIn <= 0);

    it('R5P-A1 / REQ-C39 / LIM-33: a catch-up without local changes costs no transform work and is still handled in slices: a slice also ends once CATCHUP_SLICE_MS have passed since it began, after the entry that crossed it', async () => {
        const w = world({ initial: book(1, 100, 4) });
        /** applying an entry takes 20 ms of the session's clock (the timers do not move) */
        class Slow extends ModelEditor {
            override apply(ops: readonly Op[]): void {
                w.clock.t += 20;
                super.apply(ops);
            }
        }
        const slow = new Slow(emptyBook());
        const a = w.join('A', { editor: slow });
        const b = w.join('B');
        await w.net.settle();
        await w.net.cut(w.net.live('A')[0]!);
        for (let i = 0; i < 10; i++) {
            b.edit(setCell(i, 0, { c: v(`b${i}`) }));
            await w.net.settle();
        }
        w.clock.advance(1); // the reconnect timer
        const link = w.net.live('A')[0]!;
        await w.net.stepDown(link); // open
        await w.net.stepUp(link); // hello: the welcome brings the 10 entries
        let entries = 0;
        a.session.on('commit', (c) => void (c.own || entries++));
        const perCall: number[] = [];
        const call = async (f: () => unknown) => {
            entries = 0;
            await f();
            perCall.push(entries);
        };
        await call(() => w.net.stepDown(link));
        while (a.session.phase !== 'live' && perCall.length <= 10) await call(() => expect(due(w)).toBe(true));
        // 20, 40, 60 ms: the third entry crosses 50 ms and ends the slice
        expect(perCall).toEqual([3, 3, 3, 1]);
        expect(a.session.stats.slices).toBe(3);
        expect(slow.digest()).toBe((await w.net.hub.peek('doc'))!.digest());
        // an entry that takes longer than a slice by itself is not split: one entry a call
        const one = world({ initial: book(1, 100, 4) });
        class Slower extends ModelEditor {
            override apply(ops: readonly Op[]): void {
                one.clock.t += 80;
                super.apply(ops);
            }
        }
        const slower = new Slower(emptyBook());
        const a2 = one.join('A', { editor: slower });
        const b2 = one.join('B');
        await one.net.settle();
        await one.net.cut(one.net.live('A')[0]!);
        for (let i = 0; i < 3; i++) {
            b2.edit(setCell(i, 0, { c: v(`b${i}`) }));
            await one.net.settle();
        }
        one.clock.advance(1);
        const link2 = one.net.live('A')[0]!;
        await one.net.stepDown(link2);
        await one.net.stepUp(link2);
        let calls = 1;
        await one.net.stepDown(link2);
        while (a2.session.phase !== 'live' && calls <= 3 && due(one)) calls++;
        expect([calls, a2.session.stats.slices, a2.session.phase]).toEqual([3, 2, 'live']);
        expect(slower.digest()).toBe((await one.net.hub.peek('doc'))!.digest());
    });

    it('R5P-B2 / REQ-C29 / INV-10: a session that stops reports what was not confirmed once: close() called from the listener of the fatal error reports nothing more, and `stopped` reports it once', async () => {
        let deny = false;
        const w = world({ auth: () => (deny ? null : { user: 'u', role: 'writer' }) });
        const a = w.join('a');
        await w.net.settle();
        const reported: Lost[] = [];
        a.session.on('error', (e) => {
            if (e.fatal) reported.push(a.session.close());
        });
        a.session.on('stopped', (s) => void reported.push({ discarded: s.discarded, uncertain: s.uncertain }));
        // one changeset handed to the connection and not answered, one more in the buffer
        a.edit(setCell(0, 0, { c: v('one') }));
        a.edit(setCell(1, 0, { c: v('two') }));
        const link = w.net.live('a')[0]!;
        expect(link.up.some((r) => r.includes('"submit"'))).toBe(true);
        deny = true;
        await w.net.cut(link);
        w.clock.advance(1);
        await w.net.settle();
        expect(a.stopped).toHaveLength(1);
        const all = reported.flatMap((l) => [...l.discarded, ...l.uncertain]);
        expect(all, 'each of the two edits, once').toHaveLength(2);
        expect(all).toEqual(expect.arrayContaining([setCell(0, 0, { c: v('one') }), setCell(1, 0, { c: v('two') })]));
        expect(reported[0]).toEqual({ discarded: [], uncertain: [] }); // the close() inside the listener
        expect(a.session.close()).toEqual({ discarded: [], uncertain: [] });
    });

    it('R5P-B3 / REQ-C28: a listener that is async and rejects, or returns a promise of another realm that rejects, is no unhandled rejection; the session goes on', async () => {
        const { runInNewContext } = await import('node:vm');
        const unhandled: unknown[] = [];
        const onUnhandled = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', onUnhandled);
        try {
            const w = world();
            const a = w.join('a');
            const b = w.join('b');
            a.session.on('commit', async () => {
                throw new Error('the listener is down');
            });
            a.session.on('presence', () => runInNewContext('(async () => { throw new Error("a listener of another realm is down") })()') as void);
            await w.net.settle();
            a.edit(setCell(0, 0, { c: v('a') }));
            b.edit(setCell(1, 0, { c: v('b') }));
            b.session.setPresence({ at: 1 });
            await w.net.settle();
            w.clock.advance(1000);
            await w.net.settle();
            for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
            expect(unhandled).toEqual([]);
            await w.converged();
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('R5P-A4 [Z1] / REQ-C27: a presence set before the first welcome goes out with the welcome; the others see it', async () => {
        const w = world();
        const b = w.join('b');
        await w.net.settle();
        const a = w.join('a');
        // the connection is not open yet: the presence waits for the welcome
        a.session.setPresence({ at: 'early' });
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        const sent = w.net.links.filter((l) => l.name === 'a').flatMap((l) => l.seen.up).filter((r) => r.startsWith('{"type":"presence"'));
        expect(sent.length, 'presence frames a sent').toBe(1);
        expect(b.session.peers.get(a.session.clientId)?.state).toEqual({ at: 'early' });
    });

    it('R5P-B7 [C7] / REQ-C41: a burst of presence states inside one interval leaves one timer behind, and nothing is sent after the interval but its last state', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        const la = w.net.live('A')[0]!;
        const sent = () => [...la.seen.up, ...la.up].map((r) => JSON.parse(r) as { type: string; state?: unknown }).filter((m) => m.type === 'presence').map((m) => m.state);
        w.clock.advance(1000);
        a.session.setPresence({ i: 0 });
        for (let i = 1; i <= 5; i++) {
            w.clock.advance(5);
            a.session.setPresence({ i });
        }
        // 100 steps of 100 ms: whatever was pending has long ended; a session that is not asked again sends nothing more
        for (let k = 0; k < 100; k++) w.clock.advance(100);
        expect(sent()).toEqual([{ i: 0 }, { i: 5 }]);
    });

    it('R4A-B9 / REQ-C23: setting a property of more rows than one changeset holds goes out as several changesets, all committed, instead of being discarded as TOO_LARGE', async () => {
        const w = world({ initial: book(1, 3000, 4) });
        const limits = { MAX_CHANGESET_CHARS: 4_000, MAX_FRAME_CHARS: 16_000 };
        const a = w.join('a', { limits });
        const b = w.join('b');
        await w.net.settle();
        const rows: Record<string, { h: number }> = {};
        for (let i = 0; i < 3000; i++) rows[i] = { h: 21 + (i % 3) };
        a.edit({ t: 'rows.set', sheet: 's1', rows } as Op);
        for (let i = 0; i < 200 && !a.session.settled; i++) await w.net.settle();
        expect(a.resyncs).toEqual([]);
        expect((await w.log()).length).toBeGreaterThan(10);
        await w.converged();
        expect(b.resyncs).toEqual([]);
    });
});

