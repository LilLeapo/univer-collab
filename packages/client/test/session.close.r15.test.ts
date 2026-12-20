/**
 * Round 15 of the protocol review (07 REQ-C81, REQ-C68, REQ-C78, REQ-C51 point 3, 08 INV-10; R15P-B1, R15P-B2; record
 * docs/reviews/2026-12-11-r15-triage-protocol.md). Reviewer B's R15P-B1 (the clock's `now`, read while a batch was in a
 * local of `pumpNow`) and R15P-B2 (the transport's `send`, after it wrote the frame) were the third and fourth findings
 * about host code that calls `close()` at an unlucky moment (R14P-B1 before them: timers). One case at a time is not
 * enough; this is the property over all of them.
 *
 * Rows: every point where the session calls host code: the options (`random`, `schedule`, `token`, `connect` before and
 * after it made the link, `newKey`, `firstSeq`), the clock (`now`, `setTimeout` before and after it made the timer,
 * `clearTimeout`), the Wire (`send` before and after it wrote the frame, `close` before and after), the editor (`flush`,
 * `apply`, `load`, each before and after it did its work, `digest`) and a listener of every event. Columns: every place in
 * the session's steps where that call happens: the row's K-th call, K swept over every call the scenario makes, named by
 * the session's frames on the stack. In each cell, `close()` is called inside the host's function; seven scenarios
 * (reconnects with edits both ways and a back-off, repeated resyncs, a catch-up in slices, a paced presence state, a key
 * taken over and renewed, refused edits, a fatal stop with an edit in flight), each on both networks: one that drops what the client wrote before it closed, and one that
 * delivers it (`Net.lagCloses`, as TCP does).
 *
 * Checked in every world, for every local edit (INV-10): committed exactly once, or reported discarded exactly once
 * (and not committed), or reported uncertain exactly once; never both, never neither, never twice; and (REQ-C78) after
 * the step that closed the session no timer of its is armed, and none fires on the closed session.
 *
 * Fails on the old code: OLD=session with the old config (R15P-B1: the clock's `now` in `pumpNow`; R15P-B2: the Wire's
 * `send` after it wrote the frame, on the network that delivers).
 *
 * Round 16 (R16P-B2, R16P-B4 (1); 07 REQ-C84, REQ-C51 point 4): the table checked INV-10 and timers only, and a close()
 * inside the clock's `now()`, `connect`, `random`, `newKey`, `firstSeq`, `schedule` or the editor's `onDirty`
 * registration left the rest of the step running on the closed session (reviewer B's p3: `commit {own}`, `presence` and
 * `error` events after `closed`, a `connect` on a closed session, the editor's listeners left registered). Now checked as
 * well, in every world where the close() inside the host's function closed the session: after that close() returned, no
 * event (but the `stopped` that reports what the flush in which it closed handed over, REQ-C58), no call of any host
 * function of the rows (but the release of what the call that closed it handed back: the timer of that `setTimeout`, the
 * Wire of that `connect`), and no registration with the editor; and at the end no registration of the closed session
 * is left on the editor. Rows added: the editor's `onDirty` and `onRefused` registrations. Each event has a second
 * listener, so that the listeners after the one that closed it are seen too.
 *
 * Round 17 (record docs/reviews/2026-12-12-r17-triage-protocol.md):
 * - R17P-B1 (07 REQ-C84, REQ-C51 point 1, 08 INV-10): the criterion of the second listener of `resync` changes. It was
 *   "not called once the first one closed the session", which wrote REQ-C84's letter into the table and hid what it cost:
 *   the account of what a snapshot welcome took was heard by the closing listener only (the reports were collected in
 *   that listener, so INV-10 held in the table and not for the host's other listeners). Now: the second listener hears
 *   every `resync` the first one heard, with the same account, once each; for every other event the old criterion holds.
 * - R17P-B5 (07 REQ-C84, REQ-C63, B's mutant B24): every row was "close(), then return". Now every row whose host function
 *   may throw within its contract (the options, the Wire's `send` before it wrote and its `close`, the editor's calls
 *   before their work, every listener) is swept a second time with "close(), then throw": the same checks hold. Not the
 *   clock (trusted, 10 LIM-105), not what a function throws after it did its work (`send` after it wrote: 07 §1.1, B's
 *   QB6; the editor's flush after it took its edits: 04 REQ-AD59), not the editor's registrations (start() passes on what
 *   they throw, REQ-C64).
 */
import type { Op } from '@univer-collab/ot';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import type { Lost } from '../src/index';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));

const EVENTS = ['phase', 'ready', 'commit', 'error', 'resync', 'presence', 'stopped', 'refused'] as const;
const ROWS = [
    'random', 'schedule', 'token', 'connect', 'connect-after', 'newKey', 'firstSeq',
    'clock.now', 'clock.setTimeout', 'clock.setTimeout-after', 'clock.clearTimeout',
    'wire.send', 'wire.send-after', 'wire.close', 'wire.close-after',
    'editor.flush', 'editor.flush-after', 'editor.apply', 'editor.apply-after', 'editor.load', 'editor.load-after', 'editor.digest',
    'editor.onDirty', 'editor.onRefused',
    ...EVENTS.map((e) => `listener.${e}` as const),
] as const;
type Row = (typeof ROWS)[number];
/** R17P-B5: the rows whose host function may throw within its contract, swept again with "close(), then throw" */
const THROWING: readonly Row[] = [
    'random', 'schedule', 'token', 'connect', 'newKey', 'firstSeq', 'wire.send', 'wire.close',
    'editor.flush', 'editor.apply', 'editor.load', 'editor.digest', ...EVENTS.map((e) => `listener.${e}` as const),
];
const SCENARIOS = ['reconnect', 'resync', 'catchup', 'presence', 'replaced', 'refused', 'fatal'] as const;
type Scenario = (typeof SCENARIOS)[number];
/** the most calls of one row in one scenario the sweep goes to (no scenario makes more of any row; see `swept`) */
const MOST_K = 120;

/** an editor whose next flush hands over `next` (a resync: an operation no frame can carry), and that can refuse */
class Ed extends ModelEditor {
    next: Op[] | null = null;
    hook: (row: Row, ok?: boolean) => void = () => {};
    /** R16P-B2: whether the session was closed by the host (the test's `closedByHost`), to tell the rest of a call from what follows it */
    closed: () => boolean = () => false;
    private refusedCb: ((r: unknown) => void) | null = null;
    /** R16P-B2: registrations made and not yet released (`onDirty`, `onRefused`) */
    live = 0;
    override onDirty(cb: () => void): () => void {
        this.hook('editor.onDirty');
        const un = super.onDirty(cb);
        return this.held(un);
    }
    private held(un: () => void): () => void {
        this.live++;
        let done = false;
        return () => {
            if (!done) {
                done = true;
                this.live--;
            }
            un();
        };
    }
    override flush(final?: boolean): Op[] {
        const before = this.closed();
        this.hook('editor.flush');
        let out = super.flush(final);
        if (this.next !== null) {
            out = this.next;
            this.next = null;
        }
        // the rest of the call in which the host closed the session is the host's, not the session's
        this.hook('editor.flush-after', !before);
        return out;
    }
    override apply(ops: readonly Op[]): void {
        const before = this.closed();
        this.hook('editor.apply');
        super.apply(ops);
        this.hook('editor.apply-after', !before);
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        const before = this.closed();
        this.hook('editor.load');
        super.load(b);
        this.hook('editor.load-after', !before);
    }
    override digest(): string {
        this.hook('editor.digest');
        return super.digest();
    }
    onRefused(cb: (r: unknown) => void): () => void {
        this.hook('editor.onRefused');
        this.refusedCb = cb;
        return this.held(() => void (this.refusedCb = null));
    }
    refuse(m: string): void {
        this.refusedCb?.({ reason: 'locked', op: cell(m) });
    }
}

/** an operation whose text cannot be written (its `toJSON` throws): the flush failed, and the session resyncs */
const poisoned = (): Op[] => [{ t: 'cells.set', sheet, cells: { 0: { 0: { c: { v: 'p_x', t: 1 }, x: { toJSON() { throw new Error('no'); } } } } } } as unknown as Op];

/** a memory storage that keeps the text of every entry it stored: what was committed, and how often */
class Kept extends MemoryStorage {
    readonly appended: string[] = [];
    override async append(unit: string, entry: Parameters<MemoryStorage['append']>[1]): Promise<void> {
        await super.append(unit, entry);
        this.appended.push(JSON.stringify(entry.ops));
    }
}

interface World {
    fired: boolean;
    place: string;
    problems: string[];
}

async function one(row: Row, K: number, scenario: Scenario, lag: boolean, throws = false): Promise<World> {
    const clock = new FakeClock();
    const storage = new Kept();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    net.lagCloses = () => lag;
    let session: Session | null = null;
    let calls = 0;
    let fired = false;
    let place = '';
    let armedAfter = -1;
    let firesClosed = 0;
    // R16P-B2: the close() inside the host's function closed the session (it was not closed before, and not in a stop
    // already under way: a fatal error's listener's close() is told of nothing, and the fatal error ends the step itself)
    let closedByHost = false;
    /** what the call that closed it handed back, which the session may still release: a timer, a Wire */
    let timerBack: unknown;
    let wireBack: unknown;
    const after: string[] = [];
    const seen = (name: string, ok = false): void => {
        if (closedByHost && !ok) after.push(name);
    };
    const armed = new Set<unknown>();
    const reports: { discarded: string[]; uncertain: string[] }[] = [];
    const report = (l: Lost) => void reports.push({ discarded: marksOf(l.discarded), uncertain: marksOf(l.uncertain) });
    const placeOf = (): string =>
        (new Error().stack ?? '')
            .split('\n')
            .filter((l) => /client\/src\/session\.ts/.test(l))
            .map((l) => /at (?:new )?([\w.$<>]+(?: \[as \w+\])?) \(/.exec(l)?.[1] ?? `session.ts:${/session\.ts:(\d+)/.exec(l)?.[1]}`)
            .filter((n) => n !== 'Session.emit')
            .slice(0, 2)
            .join(' < ');
    const hook = (name: Row, ok = false): void => {
        // R16P-B2: every host call and every event after the close() that closed the session, but releases
        if (!name.startsWith('listener.')) seen(name, ok);
        if (name !== row || fired || !session) return;
        if (++calls !== K) return;
        fired = true;
        place = placeOf();
        const was = session.phase;
        report(session.close());
        closedByHost = was !== 'closed' && session.phase === 'closed';
        // REQ-C78: what is armed once the step that closed it has returned
        queueMicrotask(() => (armedAfter = armed.size));
        // R17P-B5: and then the host's function throws
        if (throws) throw new Error(`${row} throws after it closed the session`);
    };
    const myClock = {
        now: () => {
            hook('clock.now');
            return clock.now();
        },
        setTimeout: (fn: () => void, ms: number) => {
            const before = closedByHost;
            hook('clock.setTimeout');
            const h = clock.setTimeout(() => {
                armed.delete(h);
                if (session?.phase === 'closed') firesClosed++;
                fn();
            }, ms);
            armed.add(h);
            hook('clock.setTimeout-after', !before);
            if (!before && closedByHost) timerBack = h;
            return h;
        },
        clearTimeout: (h: unknown) => {
            hook('clock.clearTimeout', h !== undefined && h === timerBack);
            armed.delete(h);
            clock.clearTimeout(h);
        },
    };
    const base = net.connector('A');
    const ed = new Ed(emptyBook());
    ed.hook = hook;
    ed.closed = () => closedByHost;
    let keys = 0;
    let badToken = false;
    session = new Session({
        unit: 'doc',
        editor: ed,
        connect: (h: Parameters<ReturnType<Net['connector']>>[0]) => {
            const before = closedByHost;
            hook('connect');
            const w = base(h);
            hook('connect-after', !before);
            const wire = {
                send: (raw: string) => {
                    const sending = closedByHost;
                    hook('wire.send');
                    w.send(raw);
                    hook('wire.send-after', !sending);
                },
                close: () => {
                    const closing = closedByHost;
                    hook('wire.close', wire === wireBack);
                    w.close();
                    hook('wire.close-after', wire === wireBack || !closing);
                },
            };
            if (!before && closedByHost) wireBack = wire;
            return wire;
        },
        clock: myClock,
        random: () => (hook('random'), 0.5),
        schedule: (f: () => void) => {
            hook('schedule');
            queueMicrotask(f);
        },
        // the scenario `fatal`: a token no server takes stops the session (AUTH, a `stopped` event)
        token: () => (hook('token'), badToken ? 5 : undefined),
        newKey: () => (hook('newKey'), `A.key${keys++}`),
        firstSeq: () => (hook('firstSeq'), 0),
        limits: scenario === 'catchup' ? { CATCHUP_SLICE_WORK: 0, CATCHUP_SLICE_MS: 0 } : {},
    } as never);
    /** R17P-B1: the accounts each listener of `resync` heard, one per event */
    const heard: [string[], string[]] = [[], []];
    const account = (l: Lost): string => JSON.stringify([marksOf(l.discarded), marksOf(l.uncertain)]);
    for (const e of EVENTS) session.on(e, ((...a: unknown[]) => {
        if (e === 'resync' || e === 'stopped') report(a[0] as Lost);
        if (e === 'resync') heard[0].push(account(a[0] as Lost));
        // R16P-B2: no event after the close() that closed the session, but the `stopped` of REQ-C58 (what the flush in
        // which it closed handed over)
        if (closedByHost && !(e === 'stopped' && (row === 'editor.flush' || row === 'editor.flush-after'))) after.push(`event ${e}`);
        hook(`listener.${e}`);
    }) as never);
    // R16P-B2: a second listener of every event, which the session must not call once the first one closed it. R17P-B1:
    // but `resync`, whose account every listener hears (REQ-C84, REQ-C51 point 1): heard as the first one heard it
    for (const e of EVENTS) session.on(e, ((...a: unknown[]) => {
        if (e === 'resync') heard[1].push(account(a[0] as Lost));
        else if (closedByHost && !(e === 'stopped' && (row === 'editor.flush' || row === 'editor.flush-after'))) after.push(`event ${e} (second listener)`);
    }) as never);
    const other = new ModelEditor(emptyBook());
    const b = new Session({ unit: 'doc', editor: other, connect: net.connector('B'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'B.key', firstSeq: () => 0 } as never);
    const run = async (rounds = 6, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    const cut = async () => {
        for (const l of net.live('A')) await net.cut(l);
    };
    const mine: string[] = [];
    let pos = 0;
    const edit = (m: string) => {
        if (session!.phase === 'closed') return;
        const p = pos++;
        if (ed.local(cell(m, Math.floor(p / 3) % 6, p % 3)) === null) mine.push(m);
    };
    session.start();
    b.start();
    await run(3);
    if (scenario === 'reconnect') {
        edit('m_1');
        // an edit of the other session while this one is connected: applied from an `op` frame
        other.local(cell('b_live', 7, 0));
        await run(1, 50);
        for (let i = 0; i < 4; i++) {
            edit(`m_c${i}`);
            other.local(cell(`b_${i}`, 7, i % 3));
            await cut();
            await run(2, 400);
        }
        // two connections lost with no commit between: the second waits a back-off, drawn with `random`
        await cut();
        await run(1, 10);
        await cut();
        await run(3, 1000);
    } else if (scenario === 'fatal') {
        edit('m_1');
        await run(1, 50);
        edit('m_2');
        session.pump();
        badToken = true;
        await cut();
        await run(3, 300);
    } else if (scenario === 'resync') {
        for (let i = 0; i < 3; i++) {
            ed.next = poisoned();
            session.pump();
            await run(3, 400);
            edit(`m_r${i}`);
            await run(1, 100);
        }
    } else if (scenario === 'catchup') {
        edit('m_1');
        await run(2, 100);
        await cut();
        for (let i = 0; i < 4; i++) other.local(cell(`b_${i}`, 5, i % 3));
        edit('m_2');
        await run(8, 300);
    } else if (scenario === 'replaced') {
        edit('m_1');
        const thief = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('T'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'A.key0', firstSeq: () => 0 } as never);
        thief.start();
        edit('m_2');
        await run(2, 50);
        edit('m_3');
        await run(6, 300);
    } else if (scenario === 'refused') {
        edit('m_1');
        ed.refuse('m_no1');
        await run(1, 50);
        edit('m_2');
        ed.refuse('m_no2');
        await run(3, 300);
    } else {
        session.setPresence({ n: 1 });
        session.setPresence({ n: 2 });
        edit('m_1');
        for (let i = 0; i < 4; i++) {
            session.setPresence({ n: 3 + i });
            await run(1, 40);
        }
        await cut();
        session.setPresence({ n: 9 });
        await run(5, 120);
    }
    await run(10, 1000);
    // the session that never closed accounts for what it still holds, as a host does when it stops
    if (!fired && session.phase !== 'closed') report(session.close());
    await run(3, 1000);
    const problems: string[] = [];
    for (const m of mine) {
        const committed = storage.appended.filter((t) => t.includes(`"${m}"`)).length;
        const discarded = reports.reduce((n, r) => n + r.discarded.filter((x) => x === m).length, 0);
        const uncertain = reports.reduce((n, r) => n + r.uncertain.filter((x) => x === m).length, 0);
        if (committed > 1) problems.push(`${m} committed ${committed} times`);
        if (discarded + uncertain > 1) problems.push(`${m} reported ${discarded + uncertain} times`);
        if (committed > 0 && discarded > 0) problems.push(`${m} committed AND reported discarded`);
        if (committed === 0 && discarded + uncertain === 0) problems.push(`${m} neither committed nor reported`);
    }
    if (fired && armedAfter > 0) problems.push(`${armedAfter} session timer(s) armed after the step that closed it`);
    if (firesClosed > 0) problems.push(`${firesClosed} session timer(s) fired on the closed session`);
    // R16P-B2: after the close() that closed it, nothing (REQ-C84); and nothing of it left registered on the editor
    if (after.length > 0) problems.push(`after closed: ${[...new Set(after)].join(', ')}`);
    if (session.phase === 'closed' && ed.live > 0) problems.push(`${ed.live} registration(s) left on the editor of the closed session`);
    // R17P-B1: every listener of `resync` heard each account once, also after the first one closed the session
    if (heard[1].join('|') !== heard[0].join('|')) problems.push(`resync: the second listener heard ${heard[1].length} account(s) (${heard[1].join(' ')}), the first ${heard[0].length} (${heard[0].join(' ')})`);
    return { fired, place, problems };
}

describe('R15P-B1, R15P-B2 / 07 REQ-C81, REQ-C68, REQ-C78, INV-10: close() inside every host call, at every place it is made', () => {
    it('every edit is committed once or reported once, never both, never neither, on both networks; no timer outlives the close', async () => {
        const problems: string[] = [];
        /** row -> place -> closes there */
        const table = new Map<Row, Map<string, number>>();
        let worlds = 0;
        let closes = 0;
        let thrown = 0;
        let swept = 0;
        for (const throws of [false, true]) {
            for (const lag of [false, true]) {
                for (const scenario of SCENARIOS) {
                    for (const row of ROWS) {
                        if (throws && !THROWING.includes(row)) continue;
                        for (let K = 1; K <= MOST_K; K++) {
                            const w = await one(row, K, scenario, lag, throws);
                            worlds++;
                            if (!w.fired) break;
                            swept = Math.max(swept, K);
                            closes++;
                            if (throws) thrown++;
                            const at = table.get(row) ?? new Map<string, number>();
                            at.set(w.place, (at.get(w.place) ?? 0) + 1);
                            table.set(row, at);
                            for (const p of w.problems) problems.push(`${throws ? 'close, throw' : 'close'} / ${lag ? 'delivering' : 'dropping'} / ${scenario} / ${row} K=${K} at ${w.place}: ${p}`);
                        }
                    }
                }
            }
        }
        const cells = [...table.values()].reduce((n, m) => n + m.size, 0);
        console.log(`R15CLOSE ${worlds} worlds, ${closes} closes inside host code (${thrown} of them followed by a throw), ${table.size} of ${ROWS.length} rows reached, ${cells} (row, place) cells, the most calls of one row in one scenario ${swept}; ${problems.length} problems`);
        for (const [row, at] of table) console.log(`R15CLOSE   ${row}: ${[...at].map(([p, n]) => `${p} (${n})`).join('; ')}`);
        for (const p of problems.slice(0, 60)) console.log(`R15CLOSE ! ${p}`);
        // the sweep went to the end of every row in every scenario
        expect(swept).toBeLessThan(MOST_K);
        // every row is reached somewhere (a row no scenario reaches would be a column of nothing)
        expect(ROWS.filter((r) => !table.has(r))).toEqual([]);
        expect(problems).toEqual([]);
    }, 1_800_000);
});
