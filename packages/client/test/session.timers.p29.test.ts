/**
 * Round 29 of the protocol review (docs/reviews/2026-12-15-r29-triage-protocol.md), reviewer B's R29P-B2 and its family
 * (07 REQ-C107, 10 LIM-105): every timer of the session (the heartbeat, a catch-up's next slice, the reconnect, a resync's
 * back-off, the presence interval, the presence timer past AFTERS, and the `schedule` option's callback) times every way
 * the host's clock may throw once inside that timer's step (its `now()`, its `setTimeout`, its `clearTimeout`, and its
 * `now()` throwing the stack's RangeError, as the host's stack running out would), then an honest clock for ten minutes:
 * the session is `live` again, at the room's revision, every edit committed (one made before, one after), the heartbeat
 * goes on (pings in the last five minutes), the latest presence state goes out, and nothing escapes into the clock.
 * Which way can be reached in which step is pinned too (REACHED): a step that calls no `clearTimeout` cannot have it throw.
 * Before the fix the heartbeat's chain (armed again after its tick) and the slice's (armed by `proceed`) ended at one
 * throw: no ping for ever (B's e3a), `offline` for ever behind a healthy connection (B's e3b); the latest presence state
 * waited for the host's next one.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import { describe, expect, it } from 'vitest';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;

type Kind = 'heartbeat' | 'giveUp' | 'slice' | 'reconnect' | 'resyncTimer' | 'presenceTimer' | 'presenceLater' | 'schedule';
type Fault = 'now' | 'setTimeout' | 'clearTimeout' | 'stack';
/** the room's log as stored: its length is the room's revision */
class Store extends MemoryStorage {
    readonly log: Entry[] = [];
    override async append(unit: string, entry: Entry): Promise<void> {
        await super.append(unit, entry);
        this.log.push(entry);
    }
}

const KINDS: Kind[] = ['heartbeat', 'giveUp', 'slice', 'reconnect', 'resyncTimer', 'presenceTimer', 'presenceLater', 'schedule'];
const FAULTS: Fault[] = ['now', 'setTimeout', 'clearTimeout', 'stack'];
/** the session's function that armed a timer (the caller of `later`), and which timer that is */
const KIND_OF: Record<string, Kind> = { armTick: 'heartbeat', armSlice: 'slice', proceed: 'slice', afterClose: 'reconnect', resync: 'resyncTimer', pacePresence: 'presenceTimer', presenceLater: 'presenceLater' };
/**
 * the ways that can be reached in each timer's step: the others are calls that step does not make (`giveUp`: the
 * heartbeat's step that gives up a connection that does not answer, the only timer's step that lets go of timers)
 */
const REACHED: Record<Kind, Fault[]> = {
    heartbeat: ['now', 'setTimeout', 'stack'],
    giveUp: ['now', 'setTimeout', 'clearTimeout', 'stack'],
    slice: ['now', 'setTimeout', 'stack'],
    reconnect: ['now', 'stack'],
    resyncTimer: ['now', 'stack'],
    presenceTimer: ['now', 'stack'],
    presenceLater: ['now', 'stack'],
    schedule: ['now', 'stack'],
};

/**
 * `second`: once the first fault has thrown, the next call of that kind in the same timer's step throws once too.
 * `alone`: B never starts, so nothing from the hub gives A a step of its own (each step's end arms what is missing)
 */
async function world(kind: Kind, fault: Fault, second: Fault | null = null, alone = false) {
    const fc = new FakeClock();
    const storage = new Store();
    const log: string[] = [];
    const hub = new Hub({ storage, create: () => initial, now: () => fc.t, anonymousWriters: true });
    const net = new Net(hub);
    const inj = { armed: false, inside: 0, fired: 0, kinds: new Set<string>() };
    const hit = (f: Fault): void => {
        if (!inj.armed || inj.inside === 0) return;
        if (fault === f && inj.fired === 0) {
            inj.fired++;
            throw f === 'stack' ? new RangeError('Maximum call stack size exceeded') : new Error('the host clock');
        }
        if (second === f && inj.fired === 1) {
            inj.fired++;
            throw new Error('the host clock, again');
        }
    };
    let escaped = 0;
    const wrap = (k: string, fn: () => void) => () => {
        const mine = k === (kind === 'giveUp' ? 'heartbeat' : kind);
        if (mine) inj.inside++;
        try {
            fn();
        } catch {
            escaped++;
        } finally {
            if (mine) inj.inside--;
        }
    };
    const callerOfLater = (): string => {
        const m = /at (?:Session\.)?later [^\n]*\n\s*at (?:Session\.)?([\w$]+)/.exec(new Error().stack ?? '');
        return m ? m[1]! : '?';
    };
    const clock = {
        now: () => {
            hit('now');
            hit('stack');
            return fc.t;
        },
        setTimeout: (fn: () => void, ms: number) => {
            hit('setTimeout');
            const k = KIND_OF[callerOfLater()] ?? '?';
            inj.kinds.add(k);
            return fc.setTimeout(wrap(k, fn), ms);
        },
        clearTimeout: (t: unknown) => {
            hit('clearTimeout');
            fc.clearTimeout(t as never);
        },
    };
    const frames: { t: number; raw: string }[] = [];
    let sets = 0;
    let setting = false;
    let a!: Session;
    const connector = net.connector('A');
    /** the connections up to this one swallow what A writes from now on (half-open: no close comes) */
    let conns = 0;
    let deadUpTo = 0;
    const edA = new ModelEditor(initial);
    a = new Session({
        unit: 'doc',
        editor: edA,
        connect: (h: never) => {
            const w = connector(h) as { send(raw: string): void; close(): void };
            const no = ++conns;
            return {
                send: (raw: string) => {
                    frames.push({ t: fc.t, raw });
                    if (no <= deadUpTo) return;
                    w.send(raw);
                    if (setting && sets < 12 && raw.startsWith('{"type":"presence"')) a.setPresence({ n: ++sets });
                },
                close: () => w.close(),
            };
        },
        clock,
        random: () => 0.5,
        schedule: (f: () => void) => {
            hit('setTimeout');
            inj.kinds.add('schedule');
            fc.setTimeout(wrap('schedule', f), 0);
        },
        newKey: () => 'A.key',
        firstSeq: () => 0,
        limits: { ...(kind === 'slice' ? { CATCHUP_SLICE_MS: 0 } : {}), ...(kind === 'presenceLater' ? { PRESENCE_INTERVAL_MS: 0 } : {}) },
    } as never);
    const edB = new ModelEditor(initial);
    const b = new Session({ unit: 'doc', editor: edB, connect: net.connector('B'), clock: fc, random: () => 0.5, schedule: () => {}, newKey: () => 'B.key', firstSeq: () => 0 } as never);
    a.on('error', (e) => void log.push(`error ${e.code}`));
    a.on('resync', (e) => void log.push(`resync ${e.reason}`));
    a.start();
    if (!alone) b.start();
    const settle = async (n: number, ms: number): Promise<void> => {
        for (let i = 0; i < n; i++) {
            await net.settle();
            fc.advance(ms);
        }
        await net.settle();
    };
    await settle(4, 1000);
    expect(a.phase).toBe('live');
    const linkA = () => net.live('A')[0]!;
    if (kind === 'giveUp') {
        // the connection goes half-open: nothing A writes arrives any more, and no close comes
        deadUpTo = conns;
        await settle(1, 16_000); // the heartbeat's ping, swallowed
    }
    // an edit made before: its pump is the `schedule` option's callback
    edA.local(cell('m_before', 1, 0));
    if (kind !== 'schedule') await settle(1, 1);
    inj.armed = true;
    switch (kind) {
        case 'heartbeat':
            fc.advance(16_000);
            break;
        case 'giveUp':
            // until the heartbeat gives the connection up (the ping and the changeset unanswered)
            for (let i = 0; i < 12 && inj.fired === 0; i++) await settle(1, 15_000);
            break;
        case 'slice':
            for (const l of net.live('A')) await net.cut(l);
            for (let i = 0; i < 6; i++) {
                edB.local(cell(`m_b${i}`, i, 1));
                b.pump();
                await net.settle();
            }
            fc.advance(1);
            await net.settle(); // the welcome: handled in slices, the first slice's timer waits
            fc.advance(1);
            break;
        case 'reconnect':
            await net.cut(linkA());
            fc.advance(1);
            break;
        case 'resyncTimer': {
            const r = a as unknown as { resync(reason: string, detail: string): void };
            inj.armed = false;
            r.resync('conflict', 'one');
            await net.settle();
            r.resync('conflict', 'two'); // n = 1: the hello goes out from the back-off timer
            inj.armed = true;
            fc.advance(100_000);
            break;
        }
        case 'presenceTimer':
            inj.armed = false;
            a.setPresence({ x: 1 });
            inj.armed = true;
            a.setPresence({ x: 2 }); // inside the interval: it goes out from the timer
            fc.advance(2_000);
            break;
        case 'presenceLater':
            setting = true;
            a.setPresence({ n: 0 }); // the end of its step reaches AFTERS: the last one goes out from a timer of 0 ms
            setting = false;
            fc.advance(1);
            break;
        case 'schedule':
            fc.advance(1);
            break;
    }
    await net.settle();
    inj.armed = false;
    const t0 = fc.t;
    const latest = kind === 'presenceTimer' ? '{"x":2}' : kind === 'presenceLater' ? `{"n":${sets}}` : null;
    // an honest clock from here on: ten minutes
    await settle(40, 15_000);
    // by itself: before any later edit or presence state (a later one pumps and arms all the same)
    const pingsQuiet = frames.filter((f) => f.t > t0 && f.raw.startsWith('{"type":"ping"')).length;
    const committedQuiet = ['m_before'].filter((m) => JSON.stringify(storage.log).includes(m));
    const lastPresence = frames.filter((f) => f.raw.startsWith('{"type":"presence"')).at(-1)?.raw ?? null;
    edA.local(cell('m_after', 2, 0));
    a.setPresence({ after: 1 });
    const t1 = fc.t;
    await settle(20, 15_000);
    const pings = frames.filter((f) => f.t > t1 && f.raw.startsWith('{"type":"ping"')).length;
    const presenceAfter = frames.some((f) => f.t >= t1 && f.raw.includes('"after":1'));
    const stored = JSON.stringify(storage.log);
    const out = {
        fired: inj.fired,
        escaped,
        phase: a.phase,
        rev: (a as unknown as { serverRev: number }).serverRev,
        hubRev: storage.log.length,
        committed: ['m_before', 'm_after'].filter((m) => stored.includes(m)),
        pings,
        pingsQuiet,
        committedQuiet,
        presenceAfter,
        latestWentOut: latest === null || (lastPresence !== null && lastPresence.includes(latest)),
        log,
    };
    a.close();
    b.close();
    await hub.close();
    return out;
}

describe("R29P-B2 family / 07 REQ-C107, 10 LIM-105: every timer of the session, the host's clock throwing once in its step", () => {
    for (const kind of KINDS)
        for (const fault of FAULTS)
            it(`${kind} × ${fault}: ${REACHED[kind].includes(fault) ? 'thrown once' : 'never called in that step'}; then live, at the room's revision, both edits committed, the heartbeat and presence go on`, async () => {
                const r = await world(kind, fault);
                expect(r.fired, `the clock threw in the ${kind}'s step (${JSON.stringify(r.log)})`).toBe(REACHED[kind].includes(fault) ? 1 : 0);
                expect(r.escaped, 'escaped into the clock').toBe(0);
                expect(r.phase).toBe('live');
                expect(r.rev).toBe(r.hubRev);
                expect(r.committed).toEqual(['m_before', 'm_after']);
                // by itself, before the edit made after: the edit made before (C538: a pump whose clock threw after the
                // flush left it in the buffer, with nothing in flight), and the heartbeat (40 in the ten minutes)
                expect(r.committedQuiet, 'committed before any later edit').toEqual(['m_before']);
                expect(r.pingsQuiet, 'pings in the ten quiet minutes').toBeGreaterThanOrEqual(30);
                // PING_INTERVAL_MS 15 s: 20 in five minutes
                expect(r.pings, 'pings in the last five minutes').toBeGreaterThanOrEqual(18);
                expect(r.presenceAfter, 'a presence state set afterwards goes out').toBe(true);
                expect(r.latestWentOut, 'the latest presence state set before goes out').toBe(true);
            });

    it("heartbeat × now, then its setTimeout in the same step, A alone in the room: the heartbeat goes on by itself (C533: it arms its next timer before the tick, so the end of the step has nothing to arm)", async () => {
        // A alone in the room: B's frames gave A steps, whose ends armed the heartbeat all the same
        const r = await world('heartbeat', 'now', 'setTimeout', true);
        expect(r.escaped, 'escaped into the clock').toBe(0);
        expect(r.phase).toBe('live');
        expect(r.committedQuiet).toEqual(['m_before']);
        expect(r.pingsQuiet, 'pings in the ten quiet minutes').toBeGreaterThanOrEqual(30);
        expect(r.committed).toEqual(['m_before', 'm_after']);
    });
});
