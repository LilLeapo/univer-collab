/**
 * The protocol batch's scripted peer (`proto-*.prop.test.ts`, the `props` project, 09 §3.1): one `Session` of the test whose
 * connection is the test's own, so that a property hands it any frame a server could send, at any time (07: the session
 * takes what arrives as untrusted), and reads every frame it sends. Time is a fake clock the property moves; nothing waits
 * for wall time. Every session a property opens is closed at the end of its run (`end`), and the clock then holds no
 * timer of the session's.
 *
 * Test side only (10 LIM-130: nothing here is under `packages/*\/src`).
 */
import type { Book, Op } from '@univer-collab/ot';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { chainHash, type Entry } from '@univer-collab/protocol';
import { book } from '../../../ot/test/helpers';
import { type Clock, type Editor, ModelEditor, Session, type SessionOptions, type WireHandlers } from '../../src/index';

/** A fake clock: timers fire only when the property moves the time (`advance`). */
export class FakeClock implements Clock {
    t = 0;
    private next = 1;
    readonly timers = new Map<number, { at: number; fn: () => void }>();
    /** what a timer's callback threw (07 REQ-C107: nothing may reach the clock) */
    readonly escaped: unknown[] = [];
    now(): number {
        return this.t;
    }
    setTimeout(fn: () => void, ms: number): unknown {
        const id = this.next++;
        const d = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0;
        this.timers.set(id, { at: this.t + d, fn });
        return id;
    }
    clearTimeout(h: unknown): void {
        this.timers.delete(h as number);
    }
    /** move the time by `ms`, firing every timer that falls due, in order of its due time */
    advance(ms: number, after?: () => void): void {
        const until = this.t + ms;
        for (let guard = 0; guard < 100_000; guard++) {
            let best: [number, { at: number; fn: () => void }] | null = null;
            for (const e of this.timers) if (e[1].at <= until && (best === null || e[1].at < best[1].at)) best = e;
            if (best === null) break;
            this.timers.delete(best[0]);
            if (best[1].at > this.t) this.t = best[1].at;
            try {
                best[1].fn();
            } catch (e) {
                this.escaped.push(e);
            }
            after?.();
        }
        if (this.t < until) this.t = until;
    }
}

export interface Link {
    handlers: WireHandlers;
    sent: string[];
    /** the session asked the transport to close it */
    closed: boolean;
    opened: boolean;
}

export interface PeerOptions {
    editor?: Editor;
    limits?: SessionOptions['limits'];
    key?: string;
    /** what the options object holds besides the rig's own (replaces them) */
    options?: Partial<SessionOptions>;
    /** the initial document the scripted server welcomes with */
    book?: Book;
}

/** the document of every scripted welcome unless a property gives another */
export const ROOM_BOOK = (): Book => book(1, 8, 6);

/** A session on a connection the property scripts. */
export class Peer {
    readonly clock = new FakeClock();
    readonly links: Link[] = [];
    readonly session: Session;
    readonly editor: Editor;
    /** what the session's listeners heard */
    readonly events: { name: string; args: unknown[] }[] = [];
    /** what `connect` threw or handed to the transport's handlers that came back out (07 REQ-C107: nothing may) */
    readonly escaped: unknown[] = [];
    readonly tasks: (() => void)[] = [];
    /** the server's revision and history hash, as the scripted server keeps them */
    rev = 0;
    h = '';
    readonly key: string;

    constructor(readonly o: PeerOptions = {}) {
        this.editor = o.editor ?? new ModelEditor(emptyBook());
        this.key = o.key ?? 'k1';
        let keys = 0;
        const options: SessionOptions = {
            unit: 'doc',
            editor: this.editor,
            connect: (handlers) => {
                const link: Link = { handlers, sent: [], closed: false, opened: false };
                this.links.push(link);
                return {
                    send: (raw: string) => void link.sent.push(raw),
                    close: () => void (link.closed = true),
                };
            },
            clock: this.clock,
            random: () => 0.5,
            schedule: (fn) => void this.tasks.push(fn),
            newKey: () => (keys++ === 0 ? this.key : `${this.key}.${keys}`),
            firstSeq: () => 0,
            ...(o.limits ? { limits: o.limits } : {}),
            ...o.options,
        };
        this.session = new Session(options);
        for (const ev of ['phase', 'resync', 'ready', 'error', 'stopped', 'commit', 'presence', 'refused'] as const) {
            this.session.on(ev, ((...args: unknown[]) => void this.events.push({ name: ev, args })) as never);
        }
    }

    get link(): Link | undefined {
        return this.links.at(-1);
    }

    /** the frames the session sent on its current connection (or every connection), parsed */
    frames(all = false): Record<string, unknown>[] {
        const raws = all ? this.links.flatMap((l) => l.sent) : (this.link?.sent ?? []);
        return raws.map((r) => JSON.parse(r) as Record<string, unknown>);
    }

    /** run what the session deferred through `schedule` */
    runTasks(): void {
        for (let i = 0; i < 100 && this.tasks.length; i++) for (const f of this.tasks.splice(0)) f();
    }

    /** the transport says the current connection is open */
    open(): void {
        const l = this.link;
        if (!l) return;
        l.opened = true;
        this.guard(() => l.handlers.open());
    }

    /** a frame of the server's (an object is written with JSON.stringify) on the current connection */
    deliver(msg: unknown): void {
        const l = this.link;
        if (!l) return;
        this.guard(() => l.handlers.message(typeof msg === 'string' ? msg : JSON.stringify(msg)));
    }

    /** the transport says the current connection is gone */
    drop(): void {
        const l = this.link;
        if (!l) return;
        this.guard(() => l.handlers.close());
    }

    private guard(f: () => void): void {
        try {
            f();
        } catch (e) {
            this.escaped.push(e);
        }
    }

    /** the last hello the session sent on the current connection */
    hello(): Record<string, unknown> | undefined {
        return this.frames().filter((m) => m.type === 'hello').at(-1);
    }

    /** a welcome with a snapshot of `b` (the server's revision and hash are what the property says) */
    welcome(o: { book?: Book; rev?: number; h?: string; seq?: number; forgot?: number; client?: string; role?: 'writer' | 'reader'; families?: string[]; exclusive?: boolean; peers?: unknown[] } = {}): void {
        this.rev = o.rev ?? this.rev;
        this.h = o.h ?? this.h;
        this.deliver({
            type: 'welcome',
            rev: this.rev,
            h: this.h,
            client: o.client ?? this.clientOf(),
            seq: o.seq ?? 0,
            forgot: o.forgot ?? 0,
            snapshot: bookToJson(o.book ?? this.o.book ?? ROOM_BOOK()),
            role: o.role ?? 'writer',
            user: 'u',
            peers: o.peers ?? [],
            caps: { families: o.families ?? [], exclusive: o.exclusive ?? true },
        });
    }

    /** the client id the scripted server derives: the key of the last hello */
    clientOf(): string {
        return String(this.hello()?.key ?? this.key);
    }

    /** start, open, answer the hello: the session is live */
    live(o: Parameters<Peer['welcome']>[0] = {}): void {
        this.session.start();
        this.open();
        this.welcome(o);
        this.runTasks();
    }

    /** an entry of another client's, committed next on the scripted server's history */
    entry(ops: Op[], client = 'other', seq = 1): Entry {
        const e: Entry = { rev: this.rev + 1, client, seq, user: 'v', ops, h: chainHash(this.h, client, seq, ops) };
        this.rev = e.rev;
        this.h = e.h;
        return e;
    }

    /** acknowledge the session's last submit on the current connection as committed next */
    ack(): boolean {
        const s = this.frames().filter((m) => m.type === 'submit').at(-1) as { seq: number; ops: Op[] } | undefined;
        if (!s) return false;
        const h = chainHash(this.h, this.clientOf(), s.seq, s.ops);
        this.rev++;
        this.h = h;
        this.deliver({ type: 'ack', seq: s.seq, rev: this.rev, h });
        return true;
    }

    /** the events of `name` the listeners heard */
    heard(name: string): unknown[][] {
        return this.events.filter((e) => e.name === name).map((e) => e.args);
    }

    /** the end of a run: close() until it returns, and the clock holds none of the session's timers */
    end(): void {
        for (let i = 0; i < 4; i++) {
            try {
                this.session.close();
                break;
            } catch {
                // the stack's RangeError may come out of a close() (10 LIM-182 (1)); once more
            }
        }
        this.clock.timers.clear();
        this.tasks.length = 0;
    }
}

/** a cell write of the test's: sheet s1, row r, column c, the value `v` */
export const cell = (r: number, c: number, v: string | number): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v, t: typeof v === 'number' ? 2 : 1 } } } } }) as unknown as Op;
