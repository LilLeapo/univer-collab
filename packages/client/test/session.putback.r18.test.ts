/**
 * Round 18 of the protocol review (record docs/reviews/2026-12-12-r18-triage-protocol.md), R18P-B4: reviewer B's killers
 * of six one-line mutants of 07 REQ-C85's put-back and undo (`copyHanded`, `capturedOf`, `flushEditor`, `unconfirmed`)
 * that survived every project test: N03 (the marks by identity undone oldest first), N05 (the "cannot be read" mark not
 * undone), N12 (a snapshot welcome takes any exception of its final flush for a failed editor and loads), N14 (the fault
 * of an earlier copy dropped), N16 (`unconfirmed` copies one item of `handed` only), N35 (no `stopped` for the edits of an
 * earlier copy when the stop came inside it). B's `k18-hook.mjs`, `k18-seq.mjs`, `k18-closein.mjs`, `k18-undo.mjs`.
 *
 * The copy is cut short as a stack that runs out would cut it, but deterministically (B's method): the K-th call of a
 * Map/WeakMap/Set/WeakSet method (and of Array's `push`, for the `seq` and `closein` cases) made while `copyHanded` runs
 * throws a RangeError, once; K goes over every call the copy makes. The host then goes on from a shallow stack. An
 * overflow inside one of the session's own `attempt`s is taken for the failure of what it runs (10 LIM-182 (2)): those Ks
 * are counted apart (`absorbed`) and not judged, as B's probes do.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const overflow = () => new RangeError('Maximum call stack size exceeded');

/** the injection: armed around one host call; `push` counted only when asked (the `seq` and `closein` cases) */
const hook = { armed: false, push: false, K: 0, count: 0, fired: 0 };
let inside = false;
/** whether the call is made inside `copyHanded` (the stack is read; not again from inside its own reading) */
function inCopy(): boolean {
    if (inside) return false;
    inside = true;
    try {
        return /copyHanded/.test(new Error().stack ?? '');
    } finally {
        inside = false;
    }
}
const saved: [Record<string, unknown>, string, unknown][] = [];
const limit = Error.stackTraceLimit;
beforeAll(() => {
    Error.stackTraceLimit = 60;
    const protos: [object, string[]][] = [
        [Map.prototype, ['get', 'set', 'has', 'delete']],
        [WeakMap.prototype, ['get', 'set', 'has', 'delete']],
        [Set.prototype, ['add', 'has', 'delete']],
        [WeakSet.prototype, ['add', 'has', 'delete']],
        [Array.prototype, ['push']],
    ];
    for (const [proto, names] of protos)
        for (const name of names) {
            const p = proto as Record<string, (...a: unknown[]) => unknown>;
            const orig = p[name]!;
            saved.push([p, name, orig]);
            const isPush = proto === Array.prototype;
            p[name] = function (this: unknown, ...a: unknown[]) {
                if (hook.armed && (!isPush || hook.push) && inCopy()) {
                    hook.count++;
                    if (hook.count === hook.K) {
                        hook.fired++;
                        hook.armed = false;
                        throw overflow();
                    }
                }
                return orig.apply(this, a);
            };
        }
});
afterAll(() => {
    for (const [p, name, orig] of saved) p[name] = orig;
    Error.stackTraceLimit = limit;
});
/** `f` with the K-th call armed; the number of times it fired, and whether `f` threw */
function armed(k: number, push: boolean, f: () => void): { fired: number; threw: boolean } {
    Object.assign(hook, { armed: true, push, K: k, count: 0, fired: 0 });
    let threw = false;
    try {
        f();
    } catch {
        threw = true;
    } finally {
        hook.armed = false;
    }
    return { fired: hook.fired, threw };
}

async function world(editor: ModelEditor) {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
    const heard: Lost[] = [];
    const errors: string[] = [];
    let resyncs = 0;
    session.on('resync', (i) => {
        resyncs++;
        heard.push({ discarded: i.discarded, uncertain: i.uncertain });
    });
    session.on('stopped', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('error', (e) => void errors.push(e.code));
    const run = async (rounds = 4, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    session.start();
    await run();
    expect(session.phase).toBe('live');
    const room = (await hub.peek('doc'))!;
    const returned: Lost[] = [];
    const close = () => {
        try {
            returned.push(session.close());
        } catch {
            // the next one returns it
        }
    };
    /** the accounts of each mark (reports and history) */
    const accounts = (m: string) =>
        [...heard, ...returned].flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).filter((x) => x === m).length + room.entries().flatMap((e) => marksOf(e.ops)).filter((x) => x === m).length;
    return { clock, net, session, run, room, close, returned, errors, accounts, resyncs: () => resyncs, link: () => net.links.filter((l) => l.name === 'A').at(-1)! };
}

describe("R18P-B4 / 07 REQ-C85, REQ-C69 point 3: B's k18-hook (N03): the final flush fails, its copy is cut short at every call; the next close() takes it whole", () => {
    const x = cell('m_x', 0, 0);
    const y = cell('m_y', 1, 0);
    const cases = {
        repeat: { captured: [x, x, y], expect: { m_x: 2, m_y: 1 }, told: 0 },
        repeat3: { captured: [x, y, x, x], expect: { m_x: 3, m_y: 1 }, told: 0 },
        bad: { captured: [x, 'junk', x], expect: { m_x: 2 }, told: 1 },
        unreadable: { captured: null, expect: {}, told: 1 },
        plain: { captured: undefined, expect: { m_x: 2, m_y: 1 }, told: 0 },
    } as const;
    for (const [name, c] of Object.entries(cases))
        it(name, async () => {
            const bad: string[] = [];
            let fired = 0;
            for (let k = 1; k <= 80; k++) {
                class E extends ModelEditor {
                    failed = true;
                    override flush(final?: boolean): Op[] {
                        if (this.failed || !final) return super.flush(final);
                        this.failed = true;
                        if (c.captured === undefined) return [x, x, y];
                        const err = new Error('editor failed');
                        if (c.captured === null)
                            Object.defineProperty(err, 'captured', {
                                get() {
                                    throw new Error('getter threw');
                                },
                            });
                        else Object.assign(err, { captured: c.captured });
                        throw err;
                    }
                }
                const ed = new E(emptyBook());
                const w = await world(ed);
                ed.failed = false;
                const r = armed(k, false, () => w.returned.push(w.session.close()));
                fired += r.fired;
                for (let i = 0; i < 4 && ((r.threw && w.session.phase !== 'closed') || w.returned.length === 0); i++) w.close();
                for (let i = 0; i < 2; i++) w.close();
                // LIM-182 (2): an overflow inside one of the session's `attempt`s refuses the element; not judged
                if (r.fired > 0 && !r.threw) continue;
                const problems: string[] = [];
                for (const [m, want] of Object.entries(c.expect)) if (w.accounts(m) !== want) problems.push(`${m}: ${w.accounts(m)} accounts, expected ${want}`);
                const told = w.errors.filter((e) => e === 'CAPTURE_FAILED').length;
                if (told !== c.told) problems.push(`CAPTURE_FAILED told ${told} times, expected ${c.told}`);
                if (problems.length) bad.push(`K ${k}: ${problems.join('; ')}`);
            }
            expect(fired, 'some K cut the copy short').toBeGreaterThan(0);
            expect(bad).toEqual([]);
        });
});

describe("R18P-B4 / 07 REQ-C85, REQ-C42, REQ-C57: B's k18-seq (N12, N14, N16): a copy cut short, then the host goes on", () => {
    class E extends ModelEditor {
        failNext = false;
        loadedWithHanded = 0;
        sess: Session | null = null;
        override load(...args: Parameters<ModelEditor['load']>): ReturnType<ModelEditor['load']> {
            if (this.sess && (this.sess as unknown as { handed: unknown[] }).handed.length > 0) this.loadedWithHanded++;
            return super.load(...args);
        }
        override flush(final?: boolean): Op[] {
            if (this.failNext && !final) {
                this.failNext = false;
                throw Object.assign(new Error('editor failed'), { captured: super.flush(final) });
            }
            return super.flush(final);
        }
    }
    for (const sc of ['pump2', 'close2', 'fault', 'welcome'] as const)
        it(sc, async () => {
            const bad: string[] = [];
            let quiet = 0;
            let fired = 0;
            for (let k = 1; k <= 60 && quiet < 6; k++) {
                const ed = new E(emptyBook());
                const w = await world(ed);
                ed.sess = w.session;
                let f1 = 0;
                if (sc === 'pump2' || sc === 'close2') {
                    // both edits on one cell: the value that ends up there is the last one's
                    ed.local(cell('m_x', 0, 0));
                    f1 = armed(k, true, () => w.session.pump()).fired;
                    ed.local(cell('m_y', 0, 0));
                    if (sc === 'pump2') {
                        try {
                            w.session.pump();
                        } catch {
                            // a pump that throws: the next one takes it
                        }
                        await w.run(6, 1000);
                    }
                    for (let i = 0; i < 3; i++) w.close();
                } else if (sc === 'fault') {
                    ed.failNext = true;
                    ed.local(cell('m_x', 0, 0));
                    f1 = armed(k, true, () => w.session.pump()).fired;
                    try {
                        w.session.pump();
                    } catch {
                        // as above
                    }
                    await w.run(8, 1000);
                    for (let i = 0; i < 3; i++) w.close();
                } else {
                    ed.local(cell('m_x', 0, 0));
                    w.session.pump();
                    ed.local(cell('m_y', 1, 0));
                    // armed for the snapshot welcome's own handling: the copy of its final flush is the one cut short
                    const s = w.session as unknown as { onWelcome: (...a: unknown[]) => unknown };
                    const onWelcome = s.onWelcome;
                    s.onWelcome = function (this: unknown, ...a: unknown[]) {
                        Object.assign(hook, { armed: true, push: true, K: k, count: 0, fired: 0 });
                        try {
                            return onWelcome.apply(this, a);
                        } finally {
                            hook.armed = false;
                            f1 = Math.max(f1, hook.fired);
                        }
                    };
                    try {
                        w.link().handlers.message('{"type":"error","code":"PROTOCOL","msg":"scripted","fatal":false}');
                    } catch {
                        // the frame's guard
                    }
                    for (let i = 0; i < 8; i++) {
                        try {
                            w.clock.advance(1000);
                            await w.net.settle();
                        } catch {
                            // as above
                        }
                    }
                    for (let i = 0; i < 3; i++) w.close();
                }
                fired += f1 ? 1 : 0;
                quiet = f1 ? 0 : quiet + 1;
                const told = w.errors.filter((e) => e === 'CAPTURE_FAILED').length;
                // LIM-182 (2): an overflow inside one of the session's `attempt`s (an element refused, CAPTURE_FAILED told)
                if (f1 > 0 && told > 0) continue;
                const problems: string[] = [];
                for (const m of sc === 'fault' ? ['m_x'] : ['m_x', 'm_y']) if (w.accounts(m) !== 1) problems.push(`${m}: ${w.accounts(m)} accounts`);
                const order = w.room.entries().flatMap((e) => marksOf(e.ops));
                if (sc === 'pump2' && order.length === 2 && order.indexOf('m_x') > order.indexOf('m_y')) problems.push(`history order ${order.join(',')}`);
                if (sc === 'fault' && w.resyncs() < 1) problems.push('the editor failed and was not reloaded');
                if (ed.loadedWithHanded > 0) problems.push(`loaded ${ed.loadedWithHanded} time(s) with an uncopied flush`);
                if (problems.length) bad.push(`K ${k}: ${problems.join('; ')}`);
            }
            expect(fired, 'some K cut the copy short').toBeGreaterThan(0);
            expect(bad).toEqual([]);
        });
});

describe("R18P-B4 / 07 REQ-C85, REQ-C57: B's k18-closein (N35): the copy of an earlier flush closes the session (an element's toJSON)", () => {
    it('the edit is reported once, by the stop', async () => {
        const bad: string[] = [];
        let quiet = 0;
        let fired = 0;
        for (let k = 1; k <= 40 && quiet < 6; k++) {
            let sess: Session | null = null;
            let closeOnCopy = false;
            class E extends ModelEditor {
                override flush(final?: boolean): Op[] {
                    return super.flush(final).map(
                        (o) =>
                            ({
                                toJSON() {
                                    if (closeOnCopy) {
                                        closeOnCopy = false;
                                        sess!.close();
                                    }
                                    return o;
                                },
                            }) as unknown as Op
                    );
                }
            }
            const ed = new E(emptyBook());
            const w = await world(ed);
            sess = w.session;
            ed.local(cell('m_x', 0, 0));
            const r = armed(k, true, () => w.session.pump());
            quiet = r.fired ? 0 : quiet + 1;
            if (!r.fired) continue;
            fired++;
            closeOnCopy = true;
            try {
                w.session.pump();
            } catch {
                // the next close() has it
            }
            await w.run(1, 10);
            for (let i = 0; i < 3; i++) w.close();
            if (w.errors.includes('CAPTURE_FAILED')) continue;
            if (w.accounts('m_x') !== 1) bad.push(`K ${k}: m_x ${w.accounts('m_x')} accounts`);
        }
        expect(fired, 'some K cut the copy short').toBeGreaterThan(0);
        expect(bad).toEqual([]);
    });
});

describe("R18P-B4 / 07 REQ-C85, REQ-C75: B's k18-undo (N05): a failure whose `captured` cannot be read is told once, also when the tell threw at its call", () => {
    it('one CAPTURE_FAILED', async () => {
        class E extends ModelEditor {
            failNext = false;
            override flush(final?: boolean): Op[] {
                if (this.failNext && !final) {
                    this.failNext = false;
                    const err = new Error('editor failed');
                    Object.defineProperty(err, 'captured', {
                        get() {
                            throw new Error('captured cannot be read');
                        },
                    });
                    throw err;
                }
                return super.flush(final);
            }
        }
        const ed = new E(emptyBook());
        const w = await world(ed);
        const s = w.session as unknown as { tell: (...a: unknown[]) => unknown };
        const tell = s.tell;
        let thrown = 0;
        s.tell = function (this: unknown, ...a: unknown[]) {
            if (!thrown++) throw overflow();
            return tell.apply(this, a);
        };
        ed.failNext = true;
        ed.local(cell('m_x', 0, 0));
        for (let i = 0; i < 2; i++)
            try {
                w.session.pump();
            } catch {
                // the first one: the tell threw at its call
            }
        await w.run(6, 1000);
        expect(thrown).toBeGreaterThanOrEqual(1);
        expect(w.errors.filter((e) => e === 'CAPTURE_FAILED').length).toBe(1);
    });
});
