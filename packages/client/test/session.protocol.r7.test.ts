/**
 * Round 7 of the protocol review, reviewer B, the session's side (spec 07; record
 * docs/reviews/2026-12-08-r7-triage-protocol.md):
 *
 * - INV-10 from every listener (R7P-B1, R7P-B6, REQ-C51): after any event it emits the session looks whether a listener
 *   closed it, and does nothing more then: no load, no event, no timer. What a snapshot welcome took from the queues
 *   and has not reported yet is reported by that close().
 * - What the session is given is refused where it is given (REQ-C52, REQ-C53): a presence limit above the protocol's
 *   (R7P-B7), families with holes (R7P-B4).
 * - An acknowledgement whose hash differs renews the key but does not count towards the CLIENT_ID stop (REQ-C54; the
 *   OT review's R6T-B2, QB2).
 * - close() with an editor whose unsubscribe throws leaves nothing running (REQ-C55, QB3).
 * - What the project's tests did not pin (R7P-B9; reviewer B's surviving mutants S06, S12, S15, S17, S20, S23, S30, S31,
 *   and the C79 slice meter is in session.test.ts).
 *
 * The session talks to the test itself here (`scripted`): every frame it sends is kept, and the test hands it the
 * frames a server would, so that each case is exactly the one named.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Connect, Lost, SessionOptions, WireHandlers } from '../src/session';
import { describe, expect, it } from 'vitest';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { chainHash, LIMITS } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock } from '../../testkit/src/net';
import { ModelEditor } from '../src/editor';
import { Session } from '../src/session';

const G = 'g0';
const EVENTS = ['phase', 'resync', 'ready', 'error', 'stopped', 'commit', 'presence', 'refused'] as const;

/** a ModelEditor that counts its loads */
class WatchedEditor extends ModelEditor {
    loads = 0;
    override load(b: Book): void {
        this.loads++;
        super.load(b);
    }
}

interface Conn {
    sent: string[];
    h: WireHandlers;
    closed: boolean;
    /** a frame for which this returns true is not written: `send` throws (a socket that is closing) */
    refuse?: (raw: string) => boolean;
}

/** One session; its only partner is the test. Connections open at once; reconnects wait for their timer. */
function scripted(o: { session?: Partial<SessionOptions>; editor?: ModelEditor } = {}) {
    const clock = new FakeClock();
    const conns: Conn[] = [];
    const connect: Connect = (h) => {
        const c: Conn = { sent: [], h, closed: false };
        conns.push(c);
        h.open();
        return {
            send: (raw) => {
                if (c.refuse?.(raw)) throw new Error('the socket is closing');
                c.sent.push(raw);
            },
            close: () => void (c.closed = true),
        };
    };
    const editor = o.editor ?? new WatchedEditor(emptyBook());
    let n = 0;
    const session = new Session({ unit: 'doc', editor, connect, clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? 'A' : `A#${n}`), firstSeq: () => 0, ...o.session });
    /** every report of unconfirmed edits, where it came from */
    const told: { where: string; lost: Lost }[] = [];
    session.on('resync', (i) => void told.push({ where: `resync ${i.reason}`, lost: i }));
    session.on('stopped', (i) => void told.push({ where: `stopped ${i.code}`, lost: i }));
    const events: string[] = [];
    for (const ev of EVENTS) session.on(ev, (x: unknown) => void events.push(ev === 'phase' ? `phase ${String(x)}` : ev));
    const conn = () => conns.at(-1)!;
    const frames = (c = conn()) => c.sent.map((raw) => JSON.parse(raw) as Record<string, unknown> & { type: string });
    const last = (type: string, c = conn()) => frames(c).filter((f) => f.type === type).at(-1);
    const tell = (msg: object, c = conn()) => c.h.message(JSON.stringify(msg));
    /** what a welcome with the server's state says; `client` is the key of the newest hello (the identity) */
    const welcome = (w: { rev?: number; h?: string; seq?: number; forgot?: number; state?: Book; ops?: object[] } = {}) => ({
        type: 'welcome',
        rev: w.rev ?? 0,
        h: w.h ?? G,
        client: String(last('hello')!.key),
        seq: w.seq ?? 0,
        forgot: w.forgot ?? 0,
        role: 'writer',
        user: 'u',
        peers: [],
        caps: { families: [], exclusive: false },
        ...(w.ops ? { ops: w.ops } : { snapshot: bookToJson(w.state ?? book(1, 8, 4)) }),
    });
    const edit = (op: Op) => expect(editor.local(op)).toBe(null);
    /** the ops of every report that holds a cell written with `text`, by where it came from */
    const reported = (text: string) => told.filter((t) => JSON.stringify([...t.lost.discarded, ...t.lost.uncertain]).includes(`"${text}"`)).map((t) => t.where);
    return { clock, conns, conn, session, editor, told, events, frames, last, tell, welcome, edit, reported };
}

/** An entry of another client at `rev`, chained onto `prev`. */
const entry = (rev: number, prev: string, ops: Op[], client = 'B', seq = rev) => ({ rev, client, seq, user: 'b', ops, h: chainHash(prev, client, seq, ops) });

describe('REQ-C51 / INV-10 (R7P-B1): close() from a listener while a snapshot welcome is handled', () => {
    /**
     * A is live; one edit is in flight (its frame lost on the way), one waits behind it; the server says error{PROTOCOL}
     * (start again), so the next welcome carries the server's state. `ev` is the event in whose listener close() is
     * called while that welcome is handled.
     */
    async function scenario(ev: 'presence' | 'phase' | 'resync' | 'error') {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        expect(s.session.phase).toBe('live');
        s.edit(setCell(0, 0, { c: v('mine') }));
        s.edit(setCell(1, 0, { c: v('mine2') }));
        expect(s.frames().filter((f) => f.type === 'submit')).toHaveLength(1);
        const editor = s.editor as WatchedEditor;
        let at: { loads: number; events: number; sent: number } | null = null;
        s.session.on(ev, (x: unknown) => {
            if (at || (ev === 'phase' && x !== 'live')) return;
            at = { loads: editor.loads, events: s.events.length, sent: s.conns.reduce((n, c) => n + c.sent.length, 0) };
            const lost = s.session.close();
            s.told.push({ where: `close() in ${ev}`, lost });
            at.events = s.events.length;
        });
        s.tell({ type: 'error', code: 'PROTOCOL', msg: 'start again', fatal: false });
        s.clock.advance(0); // the reconnect
        if (!at) s.tell(s.welcome());
        s.clock.advance(120_000);
        return { s, at: at as { loads: number; events: number; sent: number } | null, editor };
    }

    for (const ev of ['presence', 'phase', 'resync', 'error'] as const) {
        it(`REQ-C51: close() in a '${ev}' listener: each unconfirmed edit is reported exactly once, nothing is loaded, emitted, sent or left on a timer afterwards`, async () => {
            const { s, at, editor } = await scenario(ev);
            expect(at, 'the listener closed the session').not.toBeNull();
            expect(s.session.phase).toBe('closed');
            expect(s.reported('mine'), 'the edit in flight is reported in').toHaveLength(1);
            expect(s.reported('mine2'), 'the edit that waited is reported in').toHaveLength(1);
            expect(editor.loads, 'loads after close()').toBe(at!.loads);
            expect(s.events.slice(at!.events), 'events after close() returned').toEqual([]);
            expect(s.conns.reduce((n, c) => n + c.sent.length, 0), 'frames sent after close()').toBe(at!.sent);
            expect(s.clock.timers.size, 'timers of the closed session').toBe(0);
        });
    }

    it('REQ-C51: close() in a \'ready\' listener at the first load: the edits made before it are reported once, by close(), and no resync follows the close', async () => {
        const s = scripted({ editor: new WatchedEditor(book(1, 8, 4)) });
        s.session.start();
        s.edit(setCell(0, 0, { c: v('early') })); // before the first load: the session takes it at the welcome
        let lost: Lost | null = null;
        let after = -1;
        s.session.on('ready', () => {
            lost = s.session.close();
            after = s.events.length;
        });
        s.tell(s.welcome());
        expect(lost).not.toBeNull();
        expect(JSON.stringify(lost!.discarded)).toContain('"early"');
        expect(s.reported('early'), 'reported by events too').toEqual([]);
        expect(s.events.slice(after), 'events after close() returned').toEqual([]);
        expect(s.clock.timers.size).toBe(0);
    });

    it('REQ-C51: close() in a \'phase\' listener on \'live\' of a snapshot welcome returns what the welcome took from the queues; the resync event does not follow', async () => {
        const { s } = await scenario('phase');
        expect(s.told.map((t) => t.where)).toEqual(['close() in phase']);
        expect(JSON.stringify(s.told[0]!.lost)).toContain('"mine2"');
    });
});

describe('REQ-C51 (R7P-B6): close() from a phase listener leaves no timer', () => {
    it('REQ-C51: the connection is cut and close() is called on \'offline\': no reconnect timer', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.session.on('phase', (p) => void (p === 'offline' && s.session.close()));
        s.conn().h.close();
        expect(s.session.phase).toBe('closed');
        expect(s.clock.timers.size, 'timers of the closed session').toBe(0);
        s.clock.advance(60_000);
        expect(s.conns).toHaveLength(1);
    });

    it('REQ-C51: a second resync in a row (its snapshot request waits for the backoff) and close() on \'resyncing\': no timer', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        // a check whose digest is not this state: diverged, the snapshot is asked for at once
        s.tell({ type: 'check', rev: 0, digest: 'not this state' });
        expect(s.last('hello')).not.toHaveProperty('have');
        s.tell(s.welcome());
        expect(s.session.phase).toBe('live');
        s.session.on('phase', (p) => void (p === 'resyncing' && s.session.close()));
        s.tell({ type: 'check', rev: 0, digest: 'not this state either' });
        expect(s.session.phase).toBe('closed');
        expect(s.clock.timers.size, 'timers of the closed session').toBe(0);
    });

    it('REQ-C51: the heartbeat gives the connection up and close() is called on \'offline\': the heartbeat is not armed again', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.session.on('phase', (p) => void (p === 'offline' && s.session.close()));
        // no pong ever comes: after PING_TIMEOUT_MS the tick gives the connection up
        for (let t = 0; t < 120_000 && s.session.phase !== 'closed'; t += 1000) s.clock.advance(1000);
        expect(s.session.phase).toBe('closed');
        expect(s.clock.timers.size, 'timers of the closed session').toBe(0);
    });
});

describe('REQ-C52 (R7P-B7): limits.MAX_PRESENCE_CHARS may only lower the protocol\'s', () => {
    const make = (limits: SessionOptions['limits']) => () => scripted({ session: { limits } });

    for (const bad of [LIMITS.MAX_PRESENCE_CHARS + 1, 10_000, -1, 1.5, Number.NaN, Infinity]) {
        it(`REQ-C52: ${bad} is refused at construction (every server refuses a larger state, after every welcome)`, () => {
            expect(make({ MAX_PRESENCE_CHARS: bad })).toThrow(RangeError);
            expect(make({ MAX_PRESENCE_CHARS: bad })).toThrow(/^Session: limits\.MAX_PRESENCE_CHARS must be a whole number from 0 to 4096 \(the server's\), got /);
        });
    }

    it('REQ-C52: the protocol\'s value, a lower one and undefined are taken, and a lower one is what setPresence enforces', () => {
        expect(make({ MAX_PRESENCE_CHARS: LIMITS.MAX_PRESENCE_CHARS })).not.toThrow();
        expect(make({ MAX_PRESENCE_CHARS: undefined })).not.toThrow();
        const s = scripted({ session: { limits: { MAX_PRESENCE_CHARS: 20 } } });
        expect(() => s.session.setPresence({ note: 'x'.repeat(20) })).toThrow('presence state is too large');
        expect(() => s.session.setPresence({ n: 1 })).not.toThrow();
    });
});

describe('REQ-C53 / REQ-P39 (R7P-B4): families with holes are refused, and the session keeps a copy', () => {
    const holey = (): string[] => {
        const a = ['cf', 'dv', 'x'];
        delete a[1];
        return a;
    };
    for (const [name, make] of [['an array with a hole', holey], ['new Array(2)', () => new Array<string>(2)]] as const) {
        it(`REQ-C53: ${name} is refused at construction (its hello would carry null, which every server refuses as VERSION)`, () => {
            expect(() => scripted({ session: { families: make() } })).toThrow(/^Session: families must be an array of at most 64 names of 1 to 128 characters/);
        });
    }

    it('REQ-C53: what the hello carries and what remote operations are checked against is the array as it was given, not as it is changed afterwards', () => {
        const families = ['cf'];
        const s = scripted({ session: { families } });
        families.push('');
        families[0] = 'dv';
        s.session.start();
        expect(s.last('hello')!.families).toEqual(['cf']);
        s.tell(s.welcome());
        // an opaque operation of family "dv" is not one this session applies
        const ops = [{ t: 'opaque', family: 'dv', muts: [{ id: 'x.mutation', params: {} }] }] as unknown as Op[];
        s.tell({ type: 'op', ...entry(1, G, ops) });
        expect(s.session.phase).toBe('resyncing');
    });
});

describe('REQ-C54 (R6T-B2, QB2 of the OT review): an acknowledgement whose hash differs renews the key, and does not count towards CLIENT_ID', () => {
    it('REQ-C54: five changesets in a row are acknowledged with another hash: each is reported once as uncertain, the session goes on under a new key each time and does not stop', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        const keys = new Set<string>([String(s.last('hello')!.key)]);
        for (let i = 0; i < 5; i++) {
            s.edit(setCell(i, 0, { c: v(`d${i}`) }));
            const submit = s.last('submit')!;
            const hellos = s.frames().filter((f) => f.type === 'hello').length;
            s.tell({ type: 'ack', seq: submit.seq, rev: 1, h: 'f'.repeat(64) });
            s.clock.advance(60_000); // the backoff of the second resync in a row and after
            expect(s.session.phase, `round ${i}: ${JSON.stringify(s.told.at(-1) ?? null)}`).not.toBe('closed');
            expect(s.frames().filter((f) => f.type === 'hello').length, `round ${i}: a hello for the state`).toBe(hellos + 1);
            keys.add(String(s.last('hello')!.key));
            s.tell(s.welcome());
            expect(s.reported(`d${i}`), `round ${i}`).toEqual(['resync diverged']);
            expect(JSON.stringify(s.told.at(-1)!.lost.uncertain)).toContain(`"d${i}"`);
        }
        expect(keys.size, 'a new key each time').toBe(6);
        expect(s.events).not.toContain('stopped');
        expect(s.session.phase).toBe('live');
    });

    it('REQ-C36 still holds: a welcome that says the id is in use, four times in a row with nothing acknowledged, stops the session with CLIENT_ID', () => {
        const s = scripted({ session: { firstSeq: () => 10 } });
        s.session.start();
        for (let i = 0; i < 4; i++) s.tell(s.welcome({ seq: 3 })); // seq 3 is outside (seq0, seq]: somebody else's
        expect(s.session.phase).toBe('closed');
        expect(s.told.map((t) => t.where)).toEqual(['stopped CLIENT_ID']);
    });
});

describe('REQ-C55 (QB3): close() with an editor whose unsubscribe function throws', () => {
    class BadUnsubscribe extends ModelEditor {
        override onDirty(cb: () => void): () => void {
            super.onDirty(cb);
            return () => {
                throw new Error('already disposed');
            };
        }
    }

    it('REQ-C55, REQ-C65 (round 10): the throw reaches nobody: close() returns what was unconfirmed, after the timers are cancelled and the connection let go (07 REQ-C5: the contract says it does not throw; LIM-75)', () => {
        const s = scripted({ editor: new BadUnsubscribe(emptyBook()) });
        s.session.start();
        s.tell(s.welcome());
        s.edit(setCell(0, 0, { c: v('kept') }));
        const lost = s.session.close();
        // round 10: it was thrown to the caller, and what close() returns was lost with it (INV-10)
        expect(JSON.stringify([...lost.discarded, ...lost.uncertain])).toContain('kept');
        expect(s.session.phase).toBe('closed');
        expect(s.clock.timers.size, 'timers').toBe(0);
        expect(s.conn().closed, 'the connection is let go').toBe(true);
    });

    it('REQ-C55: a fatal error from the server with such an editor still says what was lost (stopped), once, and leaves nothing running', () => {
        const s = scripted({ editor: new BadUnsubscribe(emptyBook()) });
        s.session.start();
        s.tell(s.welcome());
        s.edit(setCell(0, 0, { c: v('lost') }));
        s.tell({ type: 'error', code: 'VERSION', msg: 'go away', fatal: true });
        expect(s.reported('lost')).toEqual(['stopped VERSION']);
        expect(s.session.phase).toBe('closed');
        expect(s.clock.timers.size, 'timers').toBe(0);
    });
});

/**
 * R7P-B9: reviewer B's mutants of session.ts that the project's tests did not kill (S06, S12, S15, S17, S20, S23, S30,
 * S31): each case below is the one its rule is for.
 */
describe('R7P-B9: what the session tests did not pin', () => {
    it('REQ-C34 row 1 (S06): a changeset whose send threw was never handed to a connection: at a snapshot welcome that forgot clients, it is discarded, not uncertain', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.conn().refuse = (raw) => raw.startsWith('{"type":"submit"');
        s.edit(setCell(0, 0, { c: v('never sent') }));
        expect(s.conns).toHaveLength(1);
        s.clock.advance(0); // the reconnect after the failed send
        expect(s.conns).toHaveLength(2);
        // the server has moved on and forgot what clients committed before revision 5 (05 REQ-P10)
        s.tell(s.welcome({ rev: 9, h: 'h9', forgot: 5 }));
        expect(s.told).toHaveLength(1);
        expect(JSON.stringify(s.told[0]!.lost.discarded)).toContain('"never sent"');
        expect(s.told[0]!.lost.uncertain).toEqual([]);
    });

    it('REQ-C45 (S12): the part of a changeset in flight that a catch-up made too long goes back BEFORE the later edits, and everything is sent in the order it was made', () => {
        const s = scripted({ session: { limits: { MAX_OPS_PER_CHANGESET: 1 } } });
        s.session.start();
        s.tell(s.welcome());
        s.edit({ t: 'rows.remove', sheet: 's1', at: 2, n: 4 });
        s.edit(setCell(2, 1, { c: v('after') })); // made after the removal, in the rows it left
        expect(s.frames().filter((f) => f.type === 'submit')).toHaveLength(1);
        s.conn().h.close(); // the frame is lost with its connection
        s.clock.advance(0);
        expect(s.last('hello')!.have).toEqual({ rev: 0, h: G });
        // B inserted a row inside the removed range: A's removal becomes two
        const insert = entry(1, G, [{ t: 'rows.insert', sheet: 's1', at: 4, n: 1 }]);
        s.tell(s.welcome({ rev: 1, h: insert.h, ops: [insert] }));
        let h = insert.h;
        const sent: string[] = [];
        for (let rev = 2; rev <= 4; rev++) {
            const submit = s.last('submit')!;
            const ops = submit.ops as Op[];
            sent.push(ops.map((op) => op.t).join('+'));
            h = chainHash(h, 'A', submit.seq as number, ops);
            s.tell({ type: 'ack', seq: submit.seq, rev, h });
        }
        expect(sent).toEqual(['rows.remove', 'rows.remove', 'cells.set']);
        expect(s.told).toEqual([]);
        expect(s.session.settled).toBe(true);
    });

    it('REQ-C16 (S15): a catch-up that reaches the announced revision with another history hash is not taken: the session asks for the state', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.conn().h.close();
        s.clock.advance(0);
        const e = entry(1, G, [setCell(3, 3, { c: v('b') })]);
        s.tell(s.welcome({ rev: 1, h: 'c'.repeat(64), ops: [e] }));
        expect(s.session.phase).toBe('resyncing');
        expect(s.last('hello')).not.toHaveProperty('have');
    });

    it('REQ-C14 (S17): an ack for the changeset in flight at a revision the session has already reached is ignored', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.edit(setCell(0, 0, { c: v('mine') }));
        const submit = s.last('submit')!;
        s.tell({ type: 'op', ...entry(1, G, [setCell(3, 3, { c: v('b') })]) });
        expect(s.session.revision).toBe(1);
        s.tell({ type: 'ack', seq: submit.seq, rev: 1, h: 'a'.repeat(64) });
        expect(s.session.phase).toBe('live');
        expect(s.frames().filter((f) => f.type === 'hello')).toHaveLength(1);
    });

    it('REQ-P5 / REQ-C14 (S20): an entry under this session\'s id with a seq that is not the changeset in flight is a protocol error', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.edit(setCell(0, 0, { c: v('mine') }));
        const seq = s.last('submit')!.seq as number;
        s.tell({ type: 'op', ...entry(1, G, [setCell(1, 1, { c: v('x') })], 'A', seq + 5) });
        expect(s.session.phase).toBe('resyncing');
        s.tell(s.welcome({ rev: 1, h: 'h1' }));
        expect(s.told.map((t) => `${t.where}: ${(t.lost as { detail?: string }).detail}`)).toEqual(['resync protocol: the history holds a changeset of ours that is not in flight']);
    });

    it('REQ-C18 (S23): a welcome whose seq is the number the session started from names a changeset this session never sent: it takes a new key', () => {
        const s = scripted({ session: { firstSeq: () => 5 } });
        s.session.start();
        expect(s.last('hello')!.key).toBe('A');
        s.tell(s.welcome({ seq: 5 }));
        expect(s.frames().filter((f) => f.type === 'hello')).toHaveLength(2);
        expect(s.last('hello')!.key).toBe('A#2');
    });

    it('REQ-C18 (S30): after error{PROTOCOL} the next hello asks for the state, not for a continuation', () => {
        const s = scripted();
        s.session.start();
        s.tell(s.welcome());
        s.tell({ type: 'error', code: 'PROTOCOL', msg: 'start again', fatal: false });
        s.clock.advance(0);
        expect(s.conns).toHaveLength(2);
        expect(s.last('hello')).not.toHaveProperty('have');
    });

    it('REQ-C21 (S31): error{NOT_FOUND} stops the session (fatal), and it does not connect again', () => {
        const s = scripted();
        s.session.start();
        s.tell({ type: 'error', code: 'NOT_FOUND', msg: 'no such document', fatal: true });
        expect(s.session.phase).toBe('closed');
        expect(s.told.map((t) => t.where)).toEqual(['stopped NOT_FOUND']);
        s.clock.advance(60_000);
        expect(s.conns).toHaveLength(1);
    });
});
