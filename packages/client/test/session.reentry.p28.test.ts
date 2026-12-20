/**
 * Round 28 of the protocol review (docs/reviews/2026-12-15-r28-triage-protocol.md), the family of reviewer A's R28P-A1
 * (07 REQ-C68, REQ-C79): one call of the host's (and one timer, one event of the transport) ends after a bounded number of
 * steps, whatever the host's code the session calls during it does. Every host function the session calls in a step
 * re-enters one public method (or all of them) on EVERY call it gets: the clock's `now`, `setTimeout`, `clearTimeout`; the
 * transport's `connect`, `send`, `close`; the editor's `flush`, `apply`, `load`, `digest`, its registrations and what they
 * return, and what its methods hand over (each element's `toJSON`, the array's `length`, a failure's `captured`, the
 * thenable `load` returns); `schedule`, `token`, `random`; every event's listener. The world (a real Hub and Net, a
 * second session that edits) goes through connecting, local edits, presence, remote edits, a flush put back (an element
 * that throws the stack's RangeError once), a failed flush with `captured`, a refusal, an element that is no operation
 * (a reload), a cut connection and close().
 * Counted, not timed: the re-entries made inside each call of the host's, of a timer, of a transport event, of the
 * `schedule` callback (an "entry"), and those made outside any (a microtask: REQ-C103's fallback). Past GUARD re-entries
 * in one entry the host's code stops re-entering (so that the old code, which never returned, ends) and the world fails.
 * Every entry must stay at or below BOUND. The table of the most re-entries in one entry, by host function and method, is
 * printed (the record has it).
 * A world's re-entries are cut at WORLD in all: some hosts make an endless conversation of bounded entries, each a call
 * of theirs or a frame (a clock whose `now()` asks for a tick at every frame pings at every pong; a `send` that sets a new
 * presence state with every presence frame sends one at every interval, REQ-C52): the host's choice, not a call that does
 * not return. The table marks such a world "cut"; it never hides an entry past BOUND (an entry is counted on its own).
 */
import type { Op } from '@univer-collab/ot';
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
const STACK = 'Maximum call stack size exceeded';
/** past this many re-entries in one entry the host's code stops re-entering, and the world fails */
const GUARD = 2000;
/** the most re-entries in one entry this file allows (the measured most is printed with the table) */
const BOUND = 120;
/** the most re-entries in one world: past it the host's code stops re-entering (an endless conversation of bounded entries) */
const WORLD = 5000;

const HOSTS = [
    'clock.now', 'clock.setTimeout', 'clock.clearTimeout',
    'connect', 'wire.send', 'wire.close',
    'editor.flush', 'editor.apply', 'editor.load', 'editor.digest', 'editor.onDirty', 'editor.onRefused', 'editor.unsubscribe',
    'op.toJSON', 'array.length', 'failure.captured', 'load.then',
    'schedule', 'token', 'random',
    'on.phase', 'on.resync', 'on.ready', 'on.error', 'on.stopped', 'on.commit', 'on.presence', 'on.refused',
] as const;
type Host = (typeof HOSTS)[number] | 'every';
const METHODS = ['pump', 'tick', 'setPresence', 'start', 'close', 'getters', 'all'] as const;
type Method = (typeof METHODS)[number];

class Hooked extends ModelEditor {
    script: (() => unknown)[] = [];
    refusedCb: ((r: unknown) => void) | null = null;
    constructor(private readonly hit: (h: Host) => void) {
        super(emptyBook());
    }
    override flush(final?: boolean): Op[] {
        this.hit('editor.flush');
        const f = this.script.shift();
        const out = f ? f() : super.flush(final);
        if (!Array.isArray(out)) return out as Op[];
        const hit = this.hit;
        const wrapped = out.map((op: unknown) =>
            op !== null && typeof op === 'object' && !('toJSON' in (op as object))
                ? {
                      toJSON: () => {
                          hit('op.toJSON');
                          return op;
                      },
                  }
                : op
        );
        return new Proxy(wrapped, {
            get(t, k, r) {
                if (k === 'length') hit('array.length');
                return Reflect.get(t, k, r) as unknown;
            },
        }) as unknown as Op[];
    }
    override apply(ops: readonly Op[]): void {
        this.hit('editor.apply');
        super.apply(ops);
    }
    override load(book: Parameters<ModelEditor['load']>[0]): void {
        this.hit('editor.load');
        super.load(book);
        const hit = this.hit;
        // a thenable (05 REQ-P57: its `then` called once, at the end of the step)
        return {
            then: (res: (v: unknown) => void) => {
                hit('load.then');
                res(undefined);
            },
        } as unknown as void;
    }
    override digest(): string {
        this.hit('editor.digest');
        return super.digest();
    }
    override onDirty(cb: () => void): () => void {
        this.hit('editor.onDirty');
        const off = super.onDirty(cb);
        return () => {
            this.hit('editor.unsubscribe');
            off();
        };
    }
    onRefused(cb: (r: unknown) => void): () => void {
        this.hit('editor.onRefused');
        this.refusedCb = cb;
        return () => {
            this.hit('editor.unsubscribe');
            this.refusedCb = null;
        };
    }
}

interface Result { most: number; mostAt: string; loose: number; guarded: string[]; entries: number; cut: boolean; seen: string[]; called: Set<string> }

async function sweepWorld(host: Host, method: Method, interval0: boolean): Promise<Result> {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    let depth = 0;
    let count = 0;
    let most = 0;
    let mostAt = '';
    let loose = 0;
    let entries = 0;
    const guarded: string[] = [];
    let total = 0;
    let s: Session | null = null;
    let states = 0;
    const reenter = (): void => {
        const x = s;
        if (!x) return;
        const call = (f: () => unknown): void => {
            try {
                f();
            } catch {
                // the host's code takes what the session's method threw
            }
        };
        if (method === 'pump' || method === 'all') call(() => x.pump());
        if (method === 'tick' || method === 'all') call(() => x.tick());
        if (method === 'setPresence' || method === 'all') call(() => x.setPresence({ r: ++states }));
        if (method === 'start' || method === 'all') call(() => x.start());
        if (method === 'close') call(() => x.close());
        if (method === 'getters' || method === 'all') call(() => [x.phase, x.role, x.user, x.caps, x.revision, x.settled, x.peers, x.stats]);
    };
    const called = new Set<string>();
    const hit = (h: Host): void => {
        called.add(h);
        if (host !== 'every' && h !== host) return;
        if (++total > WORLD) return;
        if (depth === 0) {
            if (++loose > GUARD) return;
        } else if (++count > GUARD) {
            if (count === GUARD + 1) guarded.push(h);
            return;
        }
        reenter();
    };
    const entry = <T>(what: string, f: () => T): T => {
        if (depth === 0) {
            count = 0;
            entries++;
        }
        depth++;
        try {
            return f();
        } finally {
            depth--;
            if (depth === 0 && count > most) {
                most = count;
                mostAt = what;
            }
        }
    };
    const ed = new Hooked(hit);
    const connector = net.connector('A');
    const session = new Session({
        unit: 'doc',
        editor: ed,
        connect: (h: { open(): void; message(raw: string): void; close(): void }) => {
            hit('connect');
            const w = connector({
                open: () => entry('open', () => h.open()),
                message: (raw: string) => entry('message', () => h.message(raw)),
                close: () => entry('close', () => h.close()),
            } as never);
            return {
                send: (raw: string) => {
                    hit('wire.send');
                    w.send(raw);
                },
                close: () => {
                    hit('wire.close');
                    w.close();
                },
            };
        },
        clock: {
            now: () => {
                hit('clock.now');
                return clock.t;
            },
            setTimeout: (f: () => void, ms: number) => {
                hit('clock.setTimeout');
                return clock.setTimeout(() => entry('timer', f), ms);
            },
            clearTimeout: (t: unknown) => {
                hit('clock.clearTimeout');
                clock.clearTimeout(t as never);
            },
        },
        token: () => {
            hit('token');
            return 'a-token';
        },
        random: () => {
            hit('random');
            return 0.5;
        },
        schedule: (f: () => void) => {
            hit('schedule');
            clock.setTimeout(() => entry('schedule', f), 0);
        },
        newKey: () => 'A.key',
        firstSeq: () => 0,
        ...(interval0 ? { limits: { PRESENCE_INTERVAL_MS: 0 } } : {}),
    } as never);
    for (const ev of ['phase', 'resync', 'ready', 'error', 'stopped', 'commit', 'presence', 'refused'] as const) session.on(ev, () => hit(`on.${ev}` as Host));
    const seen: string[] = [];
    session.on('phase', (p) => void seen.push(p));
    session.on('error', (e) => void seen.push(`${e.code}: ${e.msg.slice(0, 80)}`));
    session.on('resync', (i) => void seen.push(`resync ${i.reason}: ${String(i.detail).slice(0, 100)}`));
    s = session;
    const b = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('B'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'B.key', firstSeq: () => 0 } as never);
    const bed = (b as unknown as { editor: ModelEditor }).editor;
    const run = async (rounds: number, ms = 1000): Promise<void> => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            loose = Math.min(loose, GUARD + 1);
            clock.advance(ms);
        }
        await net.settle();
    };
    const call = (what: string, f: () => unknown): void => {
        try {
            entry(what, f);
        } catch {
            // REQ-C85: the stack's RangeError of the put-back flush; what start() or setPresence() throw for the host's code
        }
    };
    b.start();
    call('start', () => session.start());
    await run(4);
    ed.local(cell('m_1', 1, 0));
    call('pump', () => session.pump());
    await run(2);
    call('setPresence', () => session.setPresence({ at: 1 }));
    await run(2);
    bed.local(cell('m_r', 2, 0));
    b.pump();
    await run(2);
    // a flush put back: an element that throws the stack's RangeError once (REQ-C85); the heartbeat copies it again
    let thrown = 0;
    ed.script.push(() => [
        cell('m_2', 3, 0),
        {
            toJSON: () => {
                if (thrown++ === 0) throw new RangeError(STACK);
                return cell('m_3', 4, 0);
            },
        },
    ]);
    call('pump', () => session.pump());
    await run(17);
    // a failed flush with what it captured (a getter), then a refusal, then an element that is no operation (a reload)
    ed.script.push(() => {
        const failure = new Error('the editor failed');
        Object.defineProperty(failure, 'captured', {
            get: () => {
                hit('failure.captured');
                return [cell('m_4', 5, 0)];
            },
        });
        throw failure;
    });
    call('pump', () => session.pump());
    await run(4);
    call('refused', () => ed.refusedCb?.({ reason: 'not here' }));
    ed.script.push(() => [cell('m_5', 6, 0), { t: 'nope' }]);
    call('pump', () => session.pump());
    await run(4);
    // the room's digest checked by the editor's (07 REQ-C20): a heartbeat with nothing local
    await run(25);
    call('tick', () => session.tick());
    const link = net.live('A')[0];
    if (link) await net.cut(link);
    await run(10);
    // a close() from inside the copy of a flush: what the flush handed over is reported in `stopped` (REQ-C58)
    ed.script.push(() => [cell('m_6', 7, 0), { toJSON: () => (session.close(), cell('m_7', 8, 0)) }]);
    call('pump', () => session.pump());
    call('close', () => session.close());
    await run(2);
    b.close();
    return { most, mostAt, loose, guarded, entries, cut: total > WORLD, seen, called };
}

describe("R28P-A1's family / 07 REQ-C68, REQ-C79, REQ-C104: every host function re-entering a public method on every call; each call of the host's, timer and transport event ends after at most BOUND re-entries", () => {
    const table: string[] = [];
    let measured = 0;
    for (const host of [...HOSTS, 'every'] as Host[]) {
        it(`${host}`, async () => {
            const rows: string[] = [];
            for (const method of METHODS) {
                for (const interval0 of method === 'setPresence' || method === 'all' ? [false, true] : [false]) {
                    const r = await sweepWorld(host, method, interval0);
                    measured = Math.max(measured, r.most);
                    rows.push(`${method}${interval0 ? '/0ms' : ''}: ${r.most}${r.guarded.length ? ' GUARD' : ''}${r.loose > 0 ? ` (+${r.loose} outside)` : ''}${r.cut ? ' cut' : ''}`);
                    expect(r.guarded, `${host} re-entering ${method}${interval0 ? ' (presence interval 0)' : ''}: an entry (${r.mostAt}) reached GUARD`).toEqual([]);
                    expect(r.loose, `${host} re-entering ${method}: re-entries outside any entry`).toBeLessThanOrEqual(GUARD);
                    expect(r.most, `${host} re-entering ${method}${interval0 ? ' (presence interval 0)' : ''}: the most re-entries in one entry (${r.mostAt})`).toBeLessThanOrEqual(BOUND);
                    // a close() from the first call of the host function ends the world's own steps early (the driver's calls remain)
                    if (method !== 'close') expect(r.entries, `the world went through its steps: ${r.seen.slice(0, 12).join(' | ')}`).toBeGreaterThan(20);
                    if (method !== 'close' && host !== 'every') expect(r.called.has(host), `${host} was called in the world (${r.seen.join(' | ')})`).toBe(true);
                }
            }
            table.push(`${host.padEnd(20)} ${rows.join(', ')}`);
            if (host === 'every') console.log(`the most re-entries in one entry, by host function and method (BOUND ${BOUND}; measured most ${measured}):\n${table.join('\n')}`);
        });
    }
});
