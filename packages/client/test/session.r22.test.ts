/**
 * Round 22 of the protocol review (docs/reviews/2026-12-13-r22-triage-protocol.md), the session:
 *
 * - R22P-B3 (07 REQ-C89, REQ-C57, REQ-C85; 08 INV-10; 10 LIM-182 (1), (2)): the final flush of a stop (close(), a fatal
 *   frame) that ran out of the host's stack at its call was taken for a failed flush (`owed = 'again'`): the editor was
 *   never asked again, and what it still held was in no account (reviewer B's p3: 3 depths of 141 in a cold process, the
 *   project's ModelEditor 3 of 261; q3: close() returned nothing, without throwing). It is owed to the next close() now,
 *   which asks the editor again (at most REASKS times). The first `describe` of this file is B's p3 on the real stack,
 *   before anything else here has run a close() (10 QB5: the windows move once the session's functions are warm).
 * - R22P-B2 (07 REQ-C27 point 1, REQ-C88; 05 REQ-P68): `setPresence` measures the state as the server does, by the text
 *   of what it read, written again, and sends that text; a `JSON.rawJSON` value is written as the host gave it (`1e5`: 3
 *   characters; the server's `100000`: 6), and a state the session took was refused by the server after every welcome
 *   (reviewer B's q2: 86 connections in 40 minutes, nothing committed). And a presence the server refuses is not sent
 *   again: the session drops its state (REQ-C88), so that it cannot loop if the two checks ever disagree again.
 * - R22P-B1 (07 REQ-C80; 05 REQ-P63, REQ-P67): a raw JSON value counts as long as its text; the engine's own "Invalid
 *   string length" is "presence state is too large" (B's q1: 381 MiB written before the refusal, or the engine's
 *   RangeError out of `setPresence`).
 * - REQ-C90 (the audit of R22P-B2's class): a ping's `t` is a finite number whatever the clock gives.
 * - QB1 (07 REQ-C84): a stop whose `shut()` threw before it let the connection go calls nothing of the host's when that
 *   connection opens.
 * - R22P-B4: reviewer B's killers of U01 and U05 (B's k22.test.ts): `stackOut` takes only the engine's own shape.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS, parseClientMessage } from '@univer-collab/protocol';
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
const rawJSON = (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON;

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

/** an editor whose flushes are scripted: each flush takes the next entry of `script`, the real flush when there is none */
class Scripted extends ModelEditor {
    script: ((final: boolean) => unknown)[] = [];
    override flush(final: boolean): never {
        const f = this.script.shift();
        return (f ? f(final) : super.flush(final)) as never;
    }
}

/**
 * `fn` called with `slack` frames of `down` left above the deepest frame the stack holds. Reviewer B's deep.mjs measured
 * the room first (a binary search of descents) and then descended again to the room less `slack`: when V8 changed the tier
 * of the descending function between the two (its optimized code installed or thrown away, which depends on timing), the
 * second descent ended far from the stack's end, and the whole sweep returned (it happened once in the final runs of
 * round 22: "close() not called at 0, threw at 0, returned at 261"). Here one descent both measures and uses: it goes
 * down until the stack runs out, and on the way back the frame `slack` above the deepest one calls `fn`; whatever the
 * frames' tier, `fn` has the room of exactly those `slack` frames
 */
function atDepth(slack: number, fn: () => unknown): { value: unknown } | { error: unknown } {
    let deepest = -1;
    let out: { value: unknown } | { error: unknown } | undefined;
    const down = (d: number): void => {
        try {
            down(d + 1);
        } catch {
            if (deepest < 0) deepest = d;
        }
        if (d === deepest - slack) {
            try {
                out = { value: fn() };
            } catch (e) {
                out = { error: e };
            }
        }
    };
    down(0);
    // a slack of a frame or two: the throw of the call itself found no room to be caught in that frame
    return out ?? { error: new RangeError('the stack ran out at the call') };
}

/**
 * reviewer B's p3-final-flush-fat (its control, the project's ModelEditor): at each depth a new world, a live session whose
 * editor holds two edits; phase 1 calls close() at `slack` frames from the stack's end in every world and nothing else of
 * the session (calling it shallow in between warms its functions and moves the window, 10 QB5); phase 2 calls close() on a
 * shallow stack until it returns twice. An edit that is not committed, not reported and still in the editor is lost
 */
async function finalFlushScan(from: number, to: number): Promise<{ depths: number; threw: number; returned: number; threwAt: string; lost: string[] }> {
    const made: { slack: number; w: ReturnType<typeof world>; a: ReturnType<ReturnType<typeof world>['mk']>; r: ReturnType<typeof atDepth> }[] = [];
    for (let slack = from; slack <= to; slack++) {
        const w = world();
        const a = w.mk('A', new ModelEditor(emptyBook()));
        a.session.start();
        await w.run(4);
        a.editor.local(cell('m_y', 1, 0));
        a.editor.local(cell('m_z', 2, 0));
        made.push({ slack, w, a, r: atDepth(slack, () => a.session.close()) });
    }
    const lost: string[] = [];
    const threwAt: number[] = [];
    for (const { slack, w, a, r } of made) {
        if ('error' in r) threwAt.push(slack);
        const got: string[] = [];
        if ('value' in r) got.push(...marksOf([...(r.value as Lost).discarded, ...(r.value as Lost).uncertain]));
        let returned = 0;
        for (let i = 0; i < 6 && returned < 2; i++) {
            try {
                const l = a.session.close();
                returned++;
                got.push(...marksOf([...l.discarded, ...l.uncertain]));
            } catch {
                returned = 0;
            }
        }
        const heard = a.lost.flatMap((l) => marksOf([...l.discarded, ...l.uncertain]));
        const history = await w.history();
        for (const m of ['m_y', 'm_z']) if (!got.includes(m) && !heard.includes(m) && !history.includes(m)) lost.push(`${slack}: ${m}`);
    }
    const span = threwAt.length ? `${threwAt[0]}-${threwAt[threwAt.length - 1]}` : 'none';
    return { depths: to - from + 1, threw: threwAt.length, returned: made.length - threwAt.length, threwAt: span, lost };
}

describe("R22P-B3 / 07 REQ-C89, 08 INV-10: the final flush of close() at the real stack's end (cold: nothing before it here)", () => {
    it("reviewer B's p3 (control: the project's ModelEditor): close() at 0 to 900 frames from the stack's end, two edits in the editor: each is in an account at every depth", async () => {
        const t = cpuMs();
        // the old code lost both edits at 439 and 440 frames (the first close() threw at 0 to 452 and returned above)
        const r = await finalFlushScan(0, 900);
        console.log(`R22P-B3 (cold): ${r.depths} depths: close() threw at ${r.threw} (slack ${r.threwAt}), returned at ${r.returned}; lost ${r.lost.length ? r.lost.join(', ') : 'none'} (${(cpuMs() - t).toFixed(0)} ms of thread CPU)`);
        // the sweep crosses the depth where close() first returns; where in it the window of B3 lies depends on how warm
        // the session's functions are (10 QB5): the deterministic form is below
        expect(r.threw).toBeGreaterThan(0);
        expect(r.returned).toBeGreaterThan(0);
        expect(r.lost).toEqual([]);
    });
});

/** a live session A whose editor holds m_y and m_z, and whose next flush is scripted by `next` */
async function holding(next?: (final: boolean) => unknown) {
    const w = world();
    const ed = new Scripted(emptyBook());
    const a = w.mk('A', ed);
    a.session.start();
    await w.run(4);
    ed.local(cell('m_y', 1, 0));
    ed.local(cell('m_z', 2, 0));
    if (next) ed.script.push(next);
    return { w, ed, a };
}

/** close() `n` times: what each did, and what the ones that returned returned */
function closeTimes(a: { session: Session }, n: number): { calls: string[]; returned: string[] } {
    const calls: string[] = [];
    const returned: string[] = [];
    for (let i = 0; i < n; i++) {
        try {
            const l = a.session.close();
            calls.push('returned');
            returned.push(...marksOf([...l.discarded, ...l.uncertain]));
        } catch (e) {
            calls.push(`threw ${(e as Error).name}`);
        }
    }
    return { calls, returned };
}

const engineStackOut = (): never => {
    throw new RangeError(STACK);
};

describe('R22P-B3 / 07 REQ-C89: a final flush that ran out of the stack at its call is owed to the next close(), which asks the editor again', () => {
    it("reviewer B's q3 close: the editor's final flush throws the engine's RangeError before it takes anything: close() lets it out, the next close() returns both edits (before: close() returned nothing, the editor still held them)", async () => {
        const { ed, a } = await holding(engineStackOut);
        expect(closeTimes(a, 3)).toEqual({ calls: ['threw RangeError', 'returned', 'returned'], returned: ['m_y', 'm_z'] });
        expect(ed.flush(false)).toEqual([]);
        expect(a.session.phase).toBe('closed');
    });

    it("reviewer B's q3 fatal: a fatal frame whose stop's final flush runs out of the stack at its call: the next close() returns both edits", async () => {
        const { w, ed, a } = await holding(engineStackOut);
        const link = w.net.links.filter((l) => l.name === 'A').at(-1)!;
        let threw = '';
        try {
            link.handlers.message('{"type":"error","code":"AUTH","msg":"token expired","fatal":true}');
        } catch (e) {
            threw = (e as Error).name;
        }
        await w.run(2);
        const r = closeTimes(a, 2);
        const heard = a.lost.flatMap((l) => marksOf([...l.discarded, ...l.uncertain]));
        expect([...r.returned, ...heard].sort()).toEqual(['m_y', 'm_z']);
        expect(ed.flush(false)).toEqual([]);
        expect(a.session.phase).toBe('closed');
        void threw;
    });

    it("reviewer B's q3 pump (unchanged): a flush the session asks for that runs out of the stack is a failed flush: reloaded, both edits reported discarded", async () => {
        const { w, a } = await holding(engineStackOut);
        try {
            a.session.pump();
        } catch {
            // the pump may let it out
        }
        await w.run(8);
        const heard = a.lost.flatMap((l) => marksOf([...l.discarded, ...l.uncertain]));
        const history = await w.history();
        expect(['m_y', 'm_z'].filter((m) => !heard.includes(m) && !history.includes(m))).toEqual([]);
    });

    it('at most REASKS times: a final flush that runs out of the stack at every call: close() lets it out twice, the third takes it for a failed flush and returns (10 LIM-182 (1): what the editor holds then is in no account)', async () => {
        const { ed, a } = await holding(engineStackOut);
        ed.script.push(engineStackOut, engineStackOut);
        expect(closeTimes(a, 4).calls).toEqual(['threw RangeError', 'threw RangeError', 'returned', 'returned']);
        expect(a.session.phase).toBe('closed');
    });

    it("what a final flush that ran out of the stack captured is the session's at once, and is not asked for again: m_c once, then the editor's m_y and m_z", async () => {
        const { a } = await holding(() => {
            throw Object.assign(new RangeError(STACK), { captured: [cell('m_c', 3, 0)] });
        });
        const r = closeTimes(a, 3);
        expect(r.calls).toEqual(['threw RangeError', 'returned', 'returned']);
        expect(r.returned.sort()).toEqual(['m_c', 'm_y', 'm_z']);
    });

    it('a final flush that fails otherwise (an Error, a RangeError in other words) is a failed flush at once, as before: close() returns at once', async () => {
        for (const make of [() => new Error('boom'), () => new RangeError('Invalid array length')]) {
            const { a } = await holding(() => {
                throw make();
            });
            expect(closeTimes(a, 2).calls).toEqual(['returned', 'returned']);
        }
    });
});

// ---- R22P-B2, R22P-B1: the presence state ----

/** a live session A (and B, which hears A's presence) whose frames to the server are seen (`up`), and which the transport may refuse */
async function presenceWorld(opts: { refuse?: (raw: string) => boolean } = {}) {
    const w = world();
    const up: string[] = [];
    let connections = 0;
    const connect = (handlers: Parameters<ReturnType<Net['connector']>>[0]) => {
        connections++;
        const wire = w.net.connector('A')(handlers);
        let refused = false;
        return {
            send: (raw: string) => {
                up.push(raw);
                if (refused) return;
                // a server whose check disagrees with the session's: it refuses the presence as the Hub does (06 REQ-S40's
                // `refuse`: error PROTOCOL, not fatal, and the connection closed)
                if (opts.refuse?.(raw)) {
                    refused = true;
                    w.clock.setTimeout(() => {
                        handlers.message(JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'presence: too large', fatal: false }));
                        handlers.close();
                        wire.close();
                    }, 1);
                    return;
                }
                wire.send(raw);
            },
            close: () => wire.close(),
        };
    };
    const a = w.mk('A', new ModelEditor(emptyBook()), { connect });
    const b = w.mk('B', new ModelEditor(emptyBook()));
    a.session.start();
    b.session.start();
    await w.run(4);
    const states = () => [...b.session.peers.values()].map((p) => JSON.stringify(p.state));
    return { w, a, b, up, states, connections: () => connections };
}

const presenceFrames = (up: string[]) => up.filter((raw) => raw.startsWith('{"type":"presence"'));

describe("R22P-B2 / 07 REQ-C27 point 1, 05 REQ-P68: setPresence measures what the server measures, the state it read written again, and sends that", () => {
    it("reviewer B's q2: a state of 1 000 references to JSON.rawJSON('1e5') (4 007 characters as written, 7 007 as the server writes it) is too large; the control of the same length the server keeps", async () => {
        const { w, a, states } = await presenceWorld();
        const raw = { a: Array.from({ length: 1000 }, () => rawJSON('1e5')) };
        expect(JSON.stringify(raw).length).toBe(4007);
        expect(JSON.stringify(JSON.parse(JSON.stringify(raw))).length).toBe(7007);
        expect(() => a.session.setPresence(raw as never)).toThrow('presence state is too large');
        const control = { a: Array.from({ length: 571 }, () => 100000) };
        expect(JSON.stringify(control).length).toBeLessThanOrEqual(LIMITS.MAX_PRESENCE_CHARS);
        a.session.setPresence(control);
        await w.run(4);
        expect(states()).toEqual([JSON.stringify(control)]);
    });

    // raw texts whose text as the server writes it again is longer, the same, or shorter
    const forms: [string, string][] = [
        ['1e5', '100000'],
        ['1E2', '100'],
        ['1e20', '100000000000000000000'],
        ['1e21', '1e+21'],
        ['1.5e3', '1500'],
        ['-1e5', '-100000'],
        ['"\ud800"', '"\\ud800"'],
        ['-0', '0'],
        ['1.0', '1'],
        ['0.0000001', '1e-7'],
        ['123456789012345678901234567890', '1.2345678901234568e+29'],
        ['1e400', 'null'],
        ['true', 'true'],
    ];

    for (const [text, canonical] of forms) {
        it(`JSON.rawJSON(${JSON.stringify(text)}), written again ${canonical}: what is sent is that text, the server's parser takes the frame and measures the same; a state long only as the server writes it is too large`, async () => {
            const { w, a, up, states } = await presenceWorld();
            a.session.setPresence({ a: rawJSON(text) } as never);
            await w.run(2);
            const sent = presenceFrames(up).at(-1)!;
            expect(sent).toBe(`{"type":"presence","state":{"a":${canonical}}}`);
            const parsed = parseClientMessage(sent);
            expect(parsed.ok).toBe(true);
            if (parsed.ok && parsed.msg.type === 'presence') expect(JSON.stringify(parsed.msg.state)).toBe(`{"a":${canonical}}`);
            expect(states()).toEqual([`{"a":${canonical}}`]);
            if (canonical.length > text.length) {
                // as many references as the session's own text allows, the server's text over the limit
                const n = Math.floor((LIMITS.MAX_PRESENCE_CHARS - 8) / (text.length + 1));
                const state = { a: Array.from({ length: n }, () => rawJSON(text)) };
                expect(JSON.stringify(state).length).toBeLessThanOrEqual(LIMITS.MAX_PRESENCE_CHARS);
                if (JSON.stringify(JSON.parse(JSON.stringify(state))).length > LIMITS.MAX_PRESENCE_CHARS) expect(() => a.session.setPresence(state as never)).toThrow('presence state is too large');
            }
        });
    }

    it('a raw string with an escape is refused as before (its text is not read back as written)', async () => {
        const { a } = await presenceWorld();
        expect(() => a.session.setPresence({ a: rawJSON('"\\u0041"') } as never)).toThrow('presence state cannot be read back');
    });

    it('300 random states with raw values: whatever setPresence takes, the server takes, and its measure is the length of the text sent', async () => {
        const { w, a, up } = await presenceWorld();
        const rnd = seeded(22);
        const pieces = ['1e5', '1E2', '1e20', '1e21', '-0', '1.0', '7', '"x"', '"\ud83d"', 'null', 'false', '0.1e1', '2e-7', '1e300'];
        let taken = 0;
        for (let i = 0; i < 300; i++) {
            const n = rnd.int(0, 1200);
            const state = { a: Array.from({ length: n }, () => rawJSON(pieces[rnd.int(0, pieces.length - 1)]!)) };
            const before = up.length;
            try {
                a.session.setPresence(state as never);
            } catch (e) {
                expect((e as Error).message).toBe('presence state is too large');
                expect(JSON.stringify(JSON.parse(JSON.stringify(state))).length).toBeGreaterThan(LIMITS.MAX_PRESENCE_CHARS);
                continue;
            }
            taken++;
            w.clock.advance(200);
            await w.net.settle();
            const sent = presenceFrames(up.slice(before)).at(-1);
            if (sent === undefined) continue;
            const parsed = parseClientMessage(sent);
            expect(parsed.ok, sent.slice(0, 80)).toBe(true);
        }
        expect(taken).toBeGreaterThan(50);
        expect(a.errors).toEqual([]);
    });
});

describe('R22P-B2 / 07 REQ-C88: a presence the server refuses is not sent again (the session cannot loop on it)', () => {
    it("a server that refuses A's state ({big: …}, 'presence: too large'): A drops it, reconnects once, and stays connected for 40 minutes, committing an edit every 10 s; the host heard why (before: refused after every welcome)", async () => {
        const { w, a, up, connections } = await presenceWorld({ refuse: (raw) => raw.includes('"big"') });
        a.session.setPresence({ big: 1 });
        await w.run(4);
        let k = 0;
        for (let m = 0; m < 40 * 6; m++) {
            a.editor.local(cell(`m_e${k++}`, 3, 0));
            await w.run(1, 10_000);
        }
        await w.run(10);
        expect(a.errors.map((e) => `${e.code} ${e.msg}`)).toEqual(['PROTOCOL presence: too large']);
        expect(connections()).toBe(2);
        expect(presenceFrames(up).filter((raw) => raw.includes('"big"'))).toHaveLength(1);
        const history = await w.history();
        const heard = a.lost.flatMap((l) => marksOf([...l.discarded, ...l.uncertain]));
        expect(history.length + heard.length).toBeGreaterThanOrEqual(k);
        expect(history.length).toBeGreaterThanOrEqual(k - 2);
        // a state set afterwards is sent and kept
        a.session.setPresence({ ok: 1 });
        await w.run(4);
        expect(presenceFrames(up).at(-1)).toBe('{"type":"presence","state":{"ok":1}}');
    });
});

describe('R22P-B1 / 07 REQ-C80: a raw JSON value counts as long as its text', () => {
    it("reviewer B's q1: one raw number of 2 * 10^5 digits referred to 2 000 times is too large at once (before: 381 MiB written first); of 2.7 * 10^5 digits too (before: the engine's RangeError)", async () => {
        const { a } = await presenceWorld();
        for (const size of [200_000, 270_000]) {
            const raw = rawJSON('1'.repeat(size));
            const state = { a: Array.from({ length: 2000 }, () => raw) };
            const t = cpuMs();
            let threw = '';
            try {
                a.session.setPresence(state as never);
            } catch (e) {
                threw = `${(e as Error).name}: ${(e as Error).message}`;
            }
            const spent = cpuMs() - t;
            expect(threw).toBe('Error: presence state is too large');
            expect(spent).toBeLessThan(100);
        }
    });

    it("the engine's own words for a text too long (V8's 'Invalid string length') are 'presence state is too large'; another RangeError of a toJSON goes on as it was", async () => {
        const { a } = await presenceWorld();
        expect(() =>
            a.session.setPresence({
                a: {
                    toJSON() {
                        throw new RangeError('Invalid string length');
                    },
                },
            } as never)
        ).toThrow('presence state is too large');
        expect(() =>
            a.session.setPresence({
                a: {
                    toJSON() {
                        throw new RangeError('Invalid array length');
                    },
                },
            } as never)
        ).toThrow('Invalid array length');
    });
});

describe("07 REQ-C90 (the audit of R22P-B2's class): a ping's t is a finite number, whatever the clock gives", () => {
    it('a clock whose now() gives NaN: the pings carry t 0, the server answers them, and the session keeps its one connection (before: every ping was refused, PROTOCOL "ping: bad t", and the session reconnected)', async () => {
        const w = world();
        let nan = false;
        const clock = { now: () => (nan ? Number.NaN : w.clock.now()), setTimeout: (f: () => void, ms: number) => w.clock.setTimeout(f, ms), clearTimeout: (h: unknown) => w.clock.clearTimeout(h) };
        let connections = 0;
        const connect = (h: Parameters<ReturnType<Net['connector']>>[0]) => {
            connections++;
            return w.net.connector('A')(h);
        };
        const a = w.mk('A', new ModelEditor(emptyBook()), { clock, connect });
        a.session.start();
        await w.run(4);
        nan = true;
        await w.run(120, 1000);
        expect(a.errors).toEqual([]);
        expect(connections).toBe(1);
        expect(w.net.links.flatMap((l) => l.seen.up).filter((raw) => raw.startsWith('{"type":"ping"')).every((raw) => (JSON.parse(raw) as { t: unknown }).t !== null)).toBe(true);
    });
});

describe('QB1 / 07 REQ-C84: a stop whose shut() threw before it let the connection go calls nothing of the host when that connection opens', () => {
    it("close() while connecting, the clock's clearTimeout running out of the stack twice: when the connection then opens, the token function is not called", async () => {
        const w = world();
        let failing = 0;
        const clock = {
            now: () => w.clock.now(),
            setTimeout: (f: () => void, ms: number) => w.clock.setTimeout(f, ms),
            clearTimeout: (h: unknown) => {
                if (failing > 0) {
                    failing--;
                    throw new RangeError(STACK);
                }
                w.clock.clearTimeout(h);
            },
        };
        let tokens = 0;
        let closed = false;
        const a = w.mk('A', new ModelEditor(emptyBook()), {
            clock,
            token: () => {
                if (closed) tokens++;
                return 't';
            },
        });
        a.session.start();
        failing = 2;
        closed = true;
        let threw = '';
        try {
            a.session.close();
        } catch (e) {
            // the clock's RangeError, in the stop's shut() and in the one the end of the step does again (10 LIM-105, RESHUTS)
            threw = (e as Error).name;
        }
        expect(threw).toBe('RangeError');
        // the transport's `open` comes next
        await w.run(4);
        expect(a.session.phase).toBe('closed');
        expect(tokens).toBe(0);
        expect(w.net.live('A')).toEqual([]);
    });
});

// ---- R22P-B4: reviewer B's k22 killers ----

/** the final flush of close() hands over a good edit and an element whose toJSON throws `make()`; close() is called three times */
async function closeWith(make: () => unknown) {
    const w = world();
    const ed = new Scripted(emptyBook());
    const a = w.mk('A', ed);
    a.session.start();
    await w.run(4);
    ed.script.push((final) =>
        final
            ? [
                  cell('m_good'),
                  {
                      toJSON() {
                          throw make();
                      },
                  },
              ]
            : []
    );
    const calls: string[] = [];
    const returned: string[] = [];
    for (let i = 0; i < 3; i++) {
        try {
            const l = a.session.close();
            calls.push('returned');
            returned.push(...marksOf([...l.discarded, ...l.uncertain]));
        } catch (e) {
            calls.push(`threw ${typeof e}`);
        }
    }
    return { calls, returned, errors: a.errors.map((e) => e.code) };
}
const NOT_STACK_AT_ONCE = { calls: ['returned', 'returned', 'returned'], returned: ['m_good'], errors: ['CAPTURE_FAILED'] };

describe("R22P-B4 / 07 REQ-C71: stackOut takes only the engine's own shape (reviewer B's k22)", () => {
    it("U01: a message that is an object (its toString answers the engine's text) is no engine message: the element is no operation at once", async () => {
        const make = () => {
            const e = Object.create(RangeError.prototype) as object;
            Object.defineProperty(e, 'message', { value: { toString: () => STACK }, enumerable: false, configurable: true, writable: true });
            return e;
        };
        expect(await closeWith(make)).toEqual(NOT_STACK_AT_ONCE);
    });

    it("U05: a plain object with an own `name` of RangeError and the engine's message is no RangeError of any realm (its prototype's own name decides, not its own)", async () => {
        expect(await closeWith(() => ({ name: 'RangeError', message: STACK }))).toEqual(NOT_STACK_AT_ONCE);
        const o = Object.create(Error.prototype) as object;
        Object.defineProperty(o, 'name', { value: 'RangeError', configurable: true });
        Object.defineProperty(o, 'message', { value: STACK, configurable: true });
        expect(await closeWith(() => o)).toEqual(NOT_STACK_AT_ONCE);
    });

    it("control: the engine's RangeError of this realm is the stack running out (the first two close() calls throw, the third returns the edit)", async () => {
        const w = world();
        const ed = new Scripted(emptyBook());
        const a = w.mk('A', ed);
        a.session.start();
        await w.run(4);
        let left = 2;
        const op = cell('m_deep');
        ed.script.push((final) => (final ? [cell('m_good'), { toJSON: () => (left-- > 0 ? engineStackOut() : op) }] : []));
        expect(closeTimes(a, 3).calls).toEqual(['threw RangeError', 'threw RangeError', 'returned']);
    });
});
