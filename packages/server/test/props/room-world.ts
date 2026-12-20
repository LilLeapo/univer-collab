/**
 * A room on a storage the test answers call by call, with a guard that records what the room tells it and answers its
 * verdicts as the test says, and connections that record the frames they get and answer `send` as the test says. For the
 * properties of the commit pipeline (06 §3.10), the probe (REQ-S44 point 5), the stop (§3.4, REQ-S177, REQ-S179), the
 * storage calls the guard hears of (REQ-S180), the refusals it is told of (REQ-S154), the records a welcome clears
 * (REQ-S130), the unload's snapshot (REQ-S101), and the queue (REQ-S181, REQ-S187, REQ-S205).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { AppendGuard, Connection, Identity, Refusal, Storage, StoredSnapshot } from '../../src/index';
import type { Entry } from '@univer-collab/protocol';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { MemoryStorage } from '../../src/index';

export type Plan = 'ok' | 'plain' | 'marked' | 'throw' | 'defer';
export type StorageOp = 'load' | 'create' | 'append' | 'saveSnapshot';

/** a refusal with the mark of REQ-S57, or a plain one */
export const refusalOf = (marked: boolean): Error => (marked ? Object.assign(new Error('refused; load the document again'), { reload: true }) : new Error('refused'));

/** One event of the room's, in the order it happened: what it told the guard, what it asked of the storage. */
export type Ev =
    | { k: 'verdict'; client: string; seq: number; who: string | undefined; v: string; refusal?: number }
    | { k: 'failed'; client: string; seq: number; reload: boolean; who: string | undefined }
    | { k: 'stored'; client: string; seq: number; who: string | undefined }
    | { k: 'known'; client: string; seq: number }
    | { k: 'snapshot'; outcome: string; probe: boolean }
    | { k: 'told'; client: string; seq: number; refusal: number | undefined }
    | { k: 'away'; who: string; stop: boolean | undefined }
    | { k: 'busy'; on: boolean }
    | { k: 'down' }
    | { k: 'call'; op: StorageOp; id: number }
    | { k: 'settled'; op: StorageOp; id: number; outcome: Plan | 'error' };

interface Held {
    id: number;
    op: StorageOp;
    go: (outcome: 'ok' | 'plain' | 'marked') => void;
}

/**
 * A storage that asks `plan` how to answer each call: at once (stored, refused, refused with the mark, thrown
 * synchronously) or later (`defer`: held until the test lets it go with an outcome).
 */
export class ScriptStorage implements Storage {
    readonly inner = new MemoryStorage();
    readonly held: Held[] = [];
    readonly counts: Record<StorageOp, number> = { load: 0, create: 0, append: 0, saveSnapshot: 0 };
    private next = 0;
    constructor(
        private readonly trace: Ev[],
        public plan: (op: StorageOp) => Plan = () => 'ok'
    ) {}

    private run<T>(op: StorageOp, inner: () => Promise<T> | T): Promise<T> {
        const id = ++this.next;
        this.counts[op]++;
        this.trace.push({ k: 'call', op, id });
        const p = this.plan(op);
        const answer = (o: 'ok' | 'plain' | 'marked'): Promise<T> => {
            this.trace.push({ k: 'settled', op, id, outcome: o });
            return o === 'ok' ? Promise.resolve(inner()) : Promise.reject(refusalOf(o === 'marked'));
        };
        if (p === 'throw') {
            this.trace.push({ k: 'settled', op, id, outcome: 'throw' });
            throw refusalOf(false);
        }
        if (p !== 'defer') return answer(p);
        return new Promise<T>((resolve, reject) => {
            this.held.push({ id, op, go: (o) => void answer(o).then(resolve, reject) });
        });
    }

    load(unit: string) {
        return this.run('load', () => this.inner.load(unit));
    }
    create(unit: string, s: StoredSnapshot) {
        return this.run('create', () => this.inner.create(unit, s));
    }
    append(unit: string, e: Entry) {
        return this.run('append', () => this.inner.append(unit, e));
    }
    saveSnapshot(unit: string, s: StoredSnapshot) {
        return this.run('saveSnapshot', () => this.inner.saveSnapshot(unit, s));
    }
    /** lets the oldest held call go */
    release(outcome: 'ok' | 'plain' | 'marked'): boolean {
        const h = this.held.shift();
        if (!h) return false;
        h.go(outcome);
        return true;
    }
}

/** A guard that records every call and answers verdicts as `plan` says (a refusal numbered from 1). */
export class RecordingGuard implements AppendGuard {
    refusals = 0;
    isDown = false;
    constructor(
        private readonly trace: Ev[],
        public plan: (client: string, seq: number) => 'go' | 'wait' | 'probe' | 'refuse' = () => 'go',
        private readonly hooks: { failed?: () => void } = {}
    ) {}
    verdict(client: string, seq: number, who?: string, out?: Refusal): 'go' | 'wait' | 'probe' | 'refuse' {
        const v = this.plan(client, seq);
        const e: Ev = { k: 'verdict', client, seq, who, v };
        if (v === 'refuse') {
            e.refusal = ++this.refusals;
            if (out) out.refusal = e.refusal;
        }
        this.trace.push(e);
        return v;
    }
    failed(client: string, seq: number, reload: boolean, who?: string): void {
        this.trace.push({ k: 'failed', client, seq, reload, who });
        this.hooks.failed?.();
    }
    stored(client: string, seq: number, who?: string): void {
        this.trace.push({ k: 'stored', client, seq, who });
    }
    known(client: string, seq: number): void {
        this.trace.push({ k: 'known', client, seq });
    }
    snapshot(outcome: 'stored' | 'refused' | 'reload', probe: boolean): void {
        this.trace.push({ k: 'snapshot', outcome, probe });
    }
    down(): boolean {
        this.trace.push({ k: 'down' });
        return this.isDown;
    }
    told(client: string, seq: number, refusal?: number): void {
        this.trace.push({ k: 'told', client, seq, refusal });
    }
    away(who: string, stop?: boolean): void {
        this.trace.push({ k: 'away', who, stop });
    }
    busy(on: boolean): void {
        this.trace.push({ k: 'busy', on });
    }
}

/** what a connection's `send` answers: nothing, true, false, or a promise that fulfils with true / false or rejects */
export type SendAnswer = 'none' | 'true' | 'false' | 'later-true' | 'later-false' | 'later-reject';

export interface Conn {
    readonly name: string;
    readonly identity: Identity;
    readonly key: string;
    readonly conn: Connection;
    readonly frames: ServerMessage[];
    closed: boolean;
    /** what `send` answers for each frame (default 'none') */
    answer: (msg: ServerMessage) => SendAnswer;
    /** the promises `send` handed out, settled by `settleSends` */
    readonly later: { msg: ServerMessage; settle: () => void }[];
    /** what `send` answered for each frame */
    readonly answered: Map<ServerMessage, SendAnswer>;
}

export function connOf(name: string, identity: Identity, key = name): Conn {
    const c: Conn = {
        name,
        identity,
        key,
        frames: [],
        closed: false,
        answer: () => 'none',
        later: [],
        answered: new Map(),
        conn: {
            send: (msg: ServerMessage) => {
                c.frames.push(msg);
                const a = c.answer(msg);
                c.answered.set(msg, a);
                if (a === 'none') return undefined;
                if (a === 'true') return true;
                if (a === 'false') return false;
                return new Promise((resolve, reject) => {
                    c.later.push({ msg, settle: () => (a === 'later-true' ? resolve(true) : a === 'later-false' ? resolve(false) : reject(new Error('the transport could not send'))) });
                });
            },
            close: () => void (c.closed = true),
        },
    };
    return c;
}

export function settleSends(conns: readonly Conn[]): void {
    for (const c of conns) for (const l of c.later.splice(0)) l.settle();
}

export const hello = (key: string, extra: Partial<Extract<ClientMessage, { type: 'hello' }>> = {}): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, ...extra });

export const submit = (seq: number, base: number, ops: Op[]): Extract<ClientMessage, { type: 'submit' }> => ({ type: 'submit', seq, base, ops });

/** settles every pending microtask chain a few levels deep (the room's queue, `settle`, the hub's chains) */
export async function turns(n = 40): Promise<void> {
    for (let i = 0; i < n; i++) await Promise.resolve();
}

/** a few macrotask turns, for chains that go through `setImmediate`-free promise hops only */
export async function drain(): Promise<void> {
    for (let i = 0; i < 4; i++) {
        await turns();
        await new Promise((r) => setImmediate(r));
    }
}

export type { Book };
