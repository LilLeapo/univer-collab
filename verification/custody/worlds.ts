/**
 * The worlds of the custody check (see .claude/skills/verify-session-custody/SKILL.md). Each is a fixed script over the real
 * Hub, the testkit's Net and a fake clock, with two real sessions (A, B) and ModelEditor hosts. Every local edit carries a
 * mark (`m<k>_c0`); at the end, with an honest host, every session is closed and 08 INV-10 is checked with the testkit's
 * `checkAccounting`. Between `arm()` and `disarm()` the probes of session.ts are live: the check makes one of them throw.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../packages/server/src/index.ts';
import { ModelEditor } from '../../packages/client/src/editor.ts';
import { Session } from '../../packages/client/src/session.ts';
import { checkAccounting } from '../../packages/testkit/src/check.ts';
import { FakeClock, Net } from '../../packages/testkit/src/net.ts';
import { genBook } from '../../packages/testkit/src/gen.ts';
import { seeded } from '../../packages/testkit/src/rng.ts';

type Probes = { armed: boolean; count: number; fireAt: number; fired: number; ids: number[] | null; kinds: Set<string>; table: { line: number; fn: string; kind: string; text: string }[] };
export const probes = (globalThis as unknown as { __ucf: Probes }).__ucf;
const fire = (globalThis as unknown as { __ucfp: (id: number) => void }).__ucfp;

/** The host's fault points: each call into the host's code below may throw the stack's RangeError (with plenty of stack: in
 * scope by RWP-B1, R28P-A2, R28P-A3). A listener throws after it has taken the report (the session did deliver it). */
const hostPoint = (name: string): number => {
    probes.table.push({ line: 0, fn: name, kind: 'host', text: `the host's ${name}` });
    return probes.table.length - 1;
};
const H = {
    flush: hostPoint('editor.flush'),
    toJSON: hostPoint("element's toJSON"),
    apply: hostPoint('editor.apply'),
    load: hostPoint('editor.load'),
    digest: hostPoint('editor.digest'),
    now: hostPoint('clock.now'),
    setTimeout: hostPoint('clock.setTimeout'),
    clearTimeout: hostPoint('clock.clearTimeout'),
    listener: hostPoint('listener'),
};

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row: number, col: number): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const overflow = (): RangeError => new RangeError('Maximum call stack size exceeded');

class Store extends MemoryStorage {
    readonly log: Entry[] = [];
    override async append(unit: string, entry: Entry): Promise<void> {
        await super.append(unit, entry);
        this.log.push(JSON.parse(JSON.stringify(entry)) as Entry);
    }
}

/** A fake clock whose timer callbacks cannot stop the others (what escapes is counted), and whose clearTimeout can throw. */
class Clock extends FakeClock {
    escaped = 0;
    clearThrows = 0;
    override now(): number {
        fire(H.now);
        return super.now();
    }
    override setTimeout(fn: () => void, ms: number): unknown {
        fire(H.setTimeout);
        return super.setTimeout(fn, ms);
    }
    override clearTimeout(handle: unknown): void {
        fire(H.clearTimeout);
        if (this.clearThrows > 0) {
            this.clearThrows--;
            throw overflow();
        }
        super.clearTimeout(handle);
    }
    override advance(ms: number): void {
        const until = this.t + ms;
        for (;;) {
            let best: number | undefined;
            for (const [id, t] of this.timers) if (t.at <= until && (best === undefined || t.at < this.timers.get(best)!.at)) best = id;
            if (best === undefined) break;
            const t = this.timers.get(best)!;
            this.timers.delete(best);
            this.t = Math.max(this.t, t.at);
            try {
                t.fn();
            } catch {
                this.escaped++;
            }
        }
        this.t = until;
    }
}

/** A ModelEditor host that can hand over elements whose `toJSON` throws the stack's RangeError, or closes the session first. */
class Host extends ModelEditor {
    throws = 0;
    closeFirst: (() => void) | null = null;
    override flush(final?: boolean): Op[] {
        fire(H.flush);
        const ops = super.flush(final);
        const plan = final ? { n: 0, close: null } : { n: this.throws, close: this.closeFirst };
        if (!final && ops.length > 0) {
            this.throws = 0;
            this.closeFirst = null;
        }
        // every element is the host's object: its toJSON is host code (the scripted faults ride on the last one)
        return ops.map(
            (op, i) =>
                ({
                    ...op,
                    toJSON: () => {
                        fire(H.toJSON);
                        if (i === ops.length - 1) {
                            const close = plan.close;
                            plan.close = null;
                            if (close !== null) close();
                            if (plan.n > 0) {
                                plan.n--;
                                throw overflow();
                            }
                        }
                        return op;
                    },
                }) as unknown as Op
        ) as Op[];
    }
    override apply(ops: readonly Op[]): void {
        fire(H.apply);
        super.apply(ops);
    }
    override load(book: Parameters<ModelEditor['load']>[0]): void {
        fire(H.load);
        super.load(book);
    }
    override digest(): string {
        fire(H.digest);
        return super.digest();
    }
}

type Lost = { discarded: readonly unknown[]; uncertain: readonly unknown[] };

export type Outcome = {
    /** null: every edit has exactly one account (INV-10, INV-6); otherwise the testkit's sentence */
    verdict: string | null;
    /** exceptions the host's own calls received during the window (allowed: the host called and the call threw) */
    hostThrew: number;
    /** exceptions that escaped into a timer or the network (07 REQ-C107 says none) */
    escaped: number;
    phases: string;
};

export async function world(name: string): Promise<Outcome> {
    const clock = new Clock();
    const store = new Store();
    const hub = new Hub({ storage: store, create: () => initial, now: () => clock.t, anonymousWriters: true } as never);
    const net = new Net(hub);
    const marks = new Map<string, string>();
    const reports: Lost[] = [];
    let k = 0;
    let hostThrew = 0;
    let escaped = 0;
    const make = (who: string) => {
        const editor = new Host(initial);
        const session = new Session({ unit: 'doc', editor, connect: net.connector(who), clock, random: () => 0.5, schedule: () => {}, newKey: () => `${who}.key`, firstSeq: () => 0 } as never);
        session.on('stopped', (i: Lost) => {
            reports.push(i);
            fire(H.listener);
        });
        session.on('resync', (i: Lost) => {
            reports.push(i);
            fire(H.listener);
        });
        return { who, editor, session };
    };
    const A = make('A');
    const B = make('B');
    const edit = (s: { who: string; editor: Host }, row: number) => {
        const m = `m${++k}_c0`;
        let refused: string | null = null;
        try {
            refused = s.editor.local(cell(m, row, s.who === 'A' ? 0 : 1));
        } catch {
            // ModelEditor.local throws only from its listeners (the session's onDirty), after the edit is pending
            hostThrew++;
        }
        if (refused === null) marks.set(m, s.who);
    };
    const host = (f: () => unknown) => {
        try {
            f();
        } catch {
            hostThrew++;
        }
    };
    /** the host calls close() and keeps what it returns (a throwing close() owes it to the next one) */
    const close = (s: { session: Session }) =>
        host(() => {
            reports.push(s.session.close() as Lost);
        });
    const settle = async () => {
        try {
            await net.settle();
        } catch {
            escaped++;
        }
    };
    const pass = async (ms: number) => {
        await settle();
        clock.advance(ms);
        await settle();
    };

    A.session.start();
    B.session.start();
    for (let i = 0; i < 4; i++) await pass(1000);
    if (A.session.phase !== 'live' || B.session.phase !== 'live') throw new Error(`world ${name}: the sessions did not come up`);

    probes.count = 0;
    probes.fired = -1;
    probes.armed = true;
    try {
        switch (name) {
            case 'edits': {
                // plain traffic: local and remote edits, a heartbeat with its digest, a broken connection, edits offline,
                // the reconnect and its catch-up
                edit(A, 1);
                edit(A, 2);
                host(() => A.session.pump());
                edit(B, 1);
                host(() => B.session.pump());
                await pass(16_000);
                edit(A, 3);
                host(() => A.session.pump());
                const link = net.live('A')[0];
                if (link) await net.cut(link);
                edit(A, 4);
                host(() => A.session.pump());
                edit(B, 2);
                host(() => B.session.pump());
                await pass(5_000);
                await pass(5_000);
                host(() => A.session.pump());
                await pass(1_000);
                break;
            }
            case 'putback': {
                // 07 REQ-C85: a copy runs out of stack (an element's toJSON throws the RangeError) and the flush is put back;
                // a ping is out, so the hub's digest arrives while the flush waits (R29P-B4's path); then the next pump
                host(() => A.session.tick());
                edit(A, 1);
                edit(A, 2);
                A.editor.throws = 1;
                host(() => A.session.pump());
                await pass(0);
                await pass(16_000);
                host(() => A.session.pump());
                await pass(1_000);
                break;
            }
            case 'closeInCopy': {
                // 07 REQ-C103 (RWP-B1): the host's toJSON closes the session during the copy, then runs out of stack
                edit(A, 1);
                edit(A, 2);
                A.editor.closeFirst = () => close(A);
                A.editor.throws = 1;
                host(() => A.session.pump());
                await pass(1_000);
                break;
            }
            case 'stopDebt': {
                // 07 REQ-C85, REQ-C108 (R28P-A3): a close() whose clearTimeout runs out of stack twice owes its Lost to the next
                // close(); one changeset in flight, one edit buffered
                edit(A, 1);
                host(() => A.session.pump());
                edit(A, 2);
                host(() => A.session.pump());
                clock.clearThrows = 2;
                close(A);
                close(A);
                await pass(1_000);
                break;
            }
            case 'closeAfterPutback': {
                // 07 REQ-C108 (R28P-A3, the reviewer's M7): m1 waits in the buffer (the connection is cut); the host's toJSON
                // closes the session during a copy, and that close() throws twice in clearTimeout (10 LIM-105), owing its Lost;
                // then the toJSON runs out of stack and the flush is put back. The host's next close() takes the owed Lost,
                // and the end of its step copies the put-back flush: the check's fault there (a toJSON that runs out again)
                // makes close() throw, and the Lost is owed again to the close() after it. One scripted toJSON throw: with the
                // check's one, a flush is copied at most RECOPIES (2) times before its element is no operation (10 LIM-182
                // (2), accepted: then the edit is in no account by design)
                const link = net.live('A')[0];
                if (link) await net.cut(link);
                edit(A, 1);
                host(() => A.session.pump());
                edit(A, 2);
                A.editor.closeFirst = () => {
                    clock.clearThrows = 2;
                    close(A);
                };
                A.editor.throws = 1;
                host(() => A.session.pump());
                close(A);
                await pass(1_000);
                break;
            }
            default:
                throw new Error(`no world ${name}`);
        }
    } finally {
        probes.armed = false;
    }

    // the honest host: time passes, then it closes every session (again if a close throws) and keeps what close() returns
    for (let i = 0; i < 6; i++) await pass(16_000);
    for (const s of [A, B]) {
        for (let i = 0; i < 4; i++) {
            try {
                reports.push(s.session.close() as Lost);
                break;
            } catch {
                /* the host calls again */
            }
        }
    }
    await settle();
    await hub.close();
    escaped += clock.escaped;
    return { verdict: checkAccounting(marks, store.log, reports), hostThrew, escaped, phases: `${A.session.phase}/${B.session.phase}` };
}

export const WORLDS = ['edits', 'putback', 'closeInCopy', 'stopDebt', 'closeAfterPutback'] as const;
