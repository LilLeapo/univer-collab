/**
 * L5 (spec 09): whole-system simulation. Several sessions edit one document through a hub while a seeded
 * scheduler decides the order of every delivery, breaks connections, fires timers (also late), fails the
 * storage (once, or for a while), lets a send fail, and restarts the server. Afterwards everything is delivered
 * and the run is checked (spec 09 REQ-T2 lists what must be checked):
 *   INV-C1  every replica equals the server, and the stored log replays to the same state (REQ-S3); with the model's
 *           editor also at every remote commit of a session that holds nothing unconfirmed (round 12, QB6)
 *   INV-6   no changeset is committed twice; revisions are consecutive
 *   INV-10  every local change is in the committed history, or was reported as discarded (then it is not in the
 *           history), or was reported as uncertain (only where the profile can produce that)
 *   INV-13  nobody had to reload for a reason that means a bug (apply failure, divergence, protocol error)
 *   REQ-P30 every frame the server sent passes the client's parser
 * To reach what only a repeated frame or an early stop shows (R6P-B7), the scheduler also delivers a committed
 * submit a second time, an entry a session has applied a second time (05 REQ-P4, REQ-P1), and, where the profile
 * says so, stops a session right after a reject, before the snapshot it asked for (07 REQ-C29), or by a fatal frame
 * (`fatalStops`, round 16). What a session reports in its `stopped` events counts for INV-10 as what it reports in its
 * `resync` events and what `close()` returns (R16P-B4: the simulation did not listen to `stopped`).
 */
import type { Book, Op } from '../../ot/src/index';
import type { Editor, Lost, ResyncInfo, SessionLimits } from '../../client/src/index';
import type { Entry } from '../../protocol/src/index';
import type { RoomOptions, Storage, StoredSnapshot } from '../../server/src/index';
import type { GenOptions } from './gen';
import type { Link } from './net';
import { applyOp, bookToJson, canon, cloneBook, emptyBook, extractSheet, sheetToRaw } from '../../ot/src/index';
import { LIMITS, parseWritten } from '../../protocol/src/index';
import { ModelEditor, Session } from '../../client/src/index';
import { clientIdOf, Hub, MemoryStorage, Room } from '../../server/src/index';
import { checkAccounting, checkHistory, checkInvariants, checkStopAfterReject } from './check';
import { genBook, genOp } from './gen';
import { FakeClock, Net } from './net';
import { type Rng, seeded, weighted } from './rng';

/**
 * 05 REQ-P58 (round 13, R13P-B1): a copy of what was written as JSON (a value, or the text itself), read back by the
 * protocol's rules (`parseWritten`): JSON.parse in a process with LIM-46's shape misread escaped keys of custom data, and
 * the simulation then accused the system of what its own copy did. What cannot be read back as written throws.
 */
function copied(x: unknown, what: string): unknown {
    const r = parseWritten(typeof x === 'string' ? x : JSON.stringify(x));
    if ('fault' in r) throw new Error(`${what}: its text ${r.fault}`);
    return r.value;
}

/**
 * What the simulation stores on (R6SB-6): any storage, with the two faults the scheduler injects. `MemoryStorage`
 * is one; a test can give a `FileStorage` that tears the append it fails.
 */
export type SimDisk = Storage & { failNextAppend: boolean; failNextSnapshot: boolean };

/** Storage as one server process sees it: once the process is dead, nothing it still tries reaches the disk. */
class ProcessStorage implements Storage {
    dead = false;
    constructor(private readonly inner: SimDisk, private readonly record: Entry[], private readonly faults: { outage: number }) {}

    load(unit: string) {
        return this.inner.load(unit);
    }

    create(unit: string, snapshot: StoredSnapshot) {
        return this.inner.create(unit, snapshot);
    }

    async append(unit: string, entry: Entry) {
        if (this.dead) throw new Error('process is gone');
        if (this.faults.outage > 0) throw new Error('storage is down');
        await this.inner.append(unit, entry);
        this.record.push(copied(entry, 'an entry appended') as Entry);
    }

    async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
        if (this.dead) throw new Error('process is gone');
        // a storage that is down refuses snapshots too, so the room's probe sees an outage (R4P-A3)
        if (this.faults.outage > 0) throw new Error('storage is down');
        await this.inner.saveSnapshot(unit, snapshot);
    }
}

export interface SimClient {
    name: string;
    session: Session;
    editor: Editor;
    resyncs: ResyncInfo[];
    errors: { code: string; msg: string; fatal: boolean }[];
    /** may only read: its edits are undone and reported (FORBIDDEN) */
    reader: boolean;
    /** started with a key another client holds too */
    shared: boolean;
    /** deferred flushes the session asked for */
    tasks: (() => void)[];
    /** Make one local edit; returns the marker it wrote, if it wrote one. */
    edit(rng: Rng, tag: string): Promise<string | undefined> | string | undefined;
    /** canonical replicated state of what the editor really holds */
    state(): string;
    /**
     * Wait for what the editor still works on by itself, such as a formula engine that calculates after an edit.
     * Called only once the steps are over, in every round of coming to rest, before the network is settled (a client
     * the scheduler stopped is not asked). A kit that waited after every edit instead never let a remote write land
     * in the middle of a calculation; with this hook it can leave that to the end of the run.
     */
    settle?(): Promise<void> | void;
    /**
     * Make the editor fail as 04 REQ-AD59 has it: what it had not handed out goes into the `captured` of its failure, and
     * every `flush` and `apply` throws that failure until the next `load` (`fragile`). Whether it is failed now.
     */
    fail?(): void;
    failed?(): boolean;
    dispose?(): void;
    /**
     * what `close()` returned when the scheduler stopped the session (`stops`), or what its `stopped` event reported when
     * the scheduler stopped it by a fatal frame (`fatalStops`); it takes no part afterwards
     */
    stopped?: Lost;
    /** R16P-B4 (round 16, 08 INV-10): every `stopped` event the session emitted (07 §1.3) */
    told: (Lost & { code: string })[];
    /** the scheduler stopped it by a fatal frame (`fatalStops`): its fatal error is the scheduler's */
    fatalStop?: boolean;
}

export interface SimKit {
    /** Build the editor side of a client. The session is attached by the simulation. */
    client(name: string, index: number): Omit<SimClient, 'session' | 'resyncs' | 'errors' | 'tasks' | 'name' | 'reader' | 'shared' | 'stopped' | 'told' | 'fatalStop'>;
}

export interface SimOptions {
    seed: number;
    clients?: number;
    steps?: number;
    room?: RoomOptions;
    gen?: GenOptions;
    /**
     * Relative weights of the scheduler's choices. `storage`: the next append fails. `outage`: appends and
     * snapshots fail for a number of steps. `snapfail`: the next snapshot cannot be saved. `jump`: time passes
     * without timers firing (they fire late afterwards, like in a throttled tab). `sendfail`: the next frame a client
     * sends throws. `replayUp`: a submit of a live connection that the room has committed reaches it again (05 REQ-P4:
     * the same answer, nothing committed twice). `replayDown`: an entry a live connection's session has had reaches it
     * again (05 REQ-P1: ignored). Neither happens on one TCP connection; they stand for what REQ-P4 and REQ-P1 guard
     * against, which the simulation could not reach before (R6P-B7: B-X1, B-X5).
     */
    weights?: Partial<Record<'edit' | 'task' | 'up' | 'down' | 'cut' | 'timer' | 'restart' | 'storage' | 'outage' | 'snapfail' | 'jump' | 'sendfail' | 'replayUp' | 'replayDown', number>>;
    /**
     * The chance that a session whose changeset in flight the server has just rejected is stopped (`close()`) right
     * there, before the snapshot it asked for arrives (07 REQ-C29; R6P-B7, B-X8). Its losses count as reported
     * (INV-10); none may be uncertain. Default 0.
     */
    stops?: number;
    /**
     * K31 (round 10, reviewer B's SB8): the chance, after each step, that a session with a changeset sent and not
     * answered is stopped (`close()`) right there, its connection cut first half the time (the submit is lost on the
     * way). What it reports then is the `uncertain` branch of `unconfirmed()` (07 REQ-C29), which no stop of the
     * simulation reached before: its stops came only after a reject. Counted in `stops`. Default 0.
     */
    stopsInFlight?: number;
    /**
     * Round 13 (R13P-B6, reviewer B's `s3-factors`, `s4-stops-diag`): a session the scheduler stopped (`stops`,
     * `stopsInFlight`) is replaced by a new client in its place (a fresh editor and key, never a shared one; it joins with a
     * snapshot), so that a run keeps its live replicas. Three clients with `stopsInFlight` .04 had one or two left for most
     * of a run (26 remote applies in 20 runs, 119 without), and a replica that dropped every 7th remote operation was found
     * in 0 of 60 runs (20 of 60 without the stops). Default false: the runs of the profiles that do not set it are as before.
     */
    replaceStopped?: boolean;
    /**
     * Round 16 (R16P-B4, reviewer B's 5.2): the chance, after each step, that a live session with nothing waiting in front of
     * a frame is stopped by a fatal frame (`NOT_FOUND`) delivered to it there and then, instead of by `close()`: what it gives
     * up is reported in its `stopped` event (07 REQ-C29), which the simulation never saw (a sabotaged session whose `stopped`
     * reported nothing passed 150 of 150 runs). Counted in `stops`; replaced as the other stops are (`replaceStopped`).
     * Default 0.
     */
    fatalStops?: number;
    /**
     * every local edit that has a place for it carries a unique text (`mark`), and the run counts where each one ended
     * up (`checkAccounting`, INV-10; needs a profile without removals, which take a mark away with what they remove)
     */
    accounting?: boolean;
    /** how many of the clients (the last ones) may only read */
    readers?: number;
    /** the first two clients start with the same key (a copied profile); their numberings do not meet (05 REQ-P10, LIM-24) */
    sharedKey?: boolean;
    /**
     * Whether a `resync` may report a loss as "uncertain" in this run. Without a shared key and with the default
     * limits nothing can make a reload unsure, so there it is a failure. Not the stops: what a stop of `stopsInFlight`
     * reports is uncertain by design (07 REQ-C29) and is only counted (round 11, reviewer B's QB3).
     */
    uncertain?: boolean;
    kit?: SimKit;
    initial?: Book;
    /** opaque families the clients say they support */
    families?: readonly string[];
    /**
     * A client's close lags behind what it wrote before it (a stalled stream): a hello written on a connection the
     * session has already given up may reach the server after the hello of its next connection (R3P-4).
     */
    lagging?: boolean;
    /**
     * Limits of the sessions alone (07 §1.1), on top of `room.limits`. A tiny `CATCHUP_SLICE_WORK` makes catch-ups
     * go on from timers, so that deliveries, edits, cuts and restarts fall between their slices (R4P-A4, REQ-C39).
     */
    session?: Partial<SessionLimits>;
    /** What the document is stored on (R6SB-6); made once per run. Default: a `MemoryStorage`. */
    disk?: () => SimDisk;
    /**
     * K33 (round 11, R11P-B8): the chance, at every event a session emits (`presence`, `phase`, `commit`, `resync`), that
     * a listener of the host's calls the session's `pump()` there and then (07 REQ-C68: a host that flushes on every
     * change). The random runs had no world where `pump()` comes while a `welcome` is handled, and missed R11P-B1.
     * Default 0.
     */
    reentry?: number;
    /**
     * K33: the chance, after each step, that the editor of a client fails as 04 REQ-AD59 has it (`SimClient.fail`) until
     * the session loads it again; a failed editor takes no edits. Its reloads (`capture-failed`, `apply-failed`) are then
     * expected. Needs a kit whose editors can fail (the model kit's can). Default 0.
     */
    fragile?: number;
}

export interface SimReport {
    seed: number;
    edits: number;
    commits: number;
    resyncs: Record<string, number>;
    discarded: number;
    uncertain: number;
    restarts: number;
    cuts: number;
    marked: number;
    /** catch-ups that went on from a timer, and frames that waited behind one (the sessions' stats, REQ-C39, REQ-C40) */
    slices: number;
    held: number;
    /** frames delivered a second time (`replayUp`, `replayDown`), and sessions stopped right after a reject (`stops`) */
    replays: number;
    stops: number;
    /** K33: `pump()` calls the host's listeners made from inside an event (`reentry`), and editors made to fail (`fragile`) */
    reentries: number;
    failures: number;
}

export function replicatedState(b: Book): string {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
}

/** Reasons to reload that are part of the design. Anything else is a defect. */
const EXPECTED_RESYNC: ReadonlySet<string> = new Set(['conflict', 'CONFLICT', 'TOO_OLD', 'UNSUPPORTED', 'server', 'undeliverable']);
/**
 * The only ways a transformed changeset may be invalid where it lands (T-2 covers the rest): a resource limit that
 * concurrent changes reach together, or the bound on what one changeset moves. The detail is the room's
 * `operation N (type): why`. The final tidy (wrap-up reviewer A's RW-A3): the bound on the merges of a sheet (02
 * REQ-M55, `too many merged cells`) is such a limit (10 LIM-200: of two concurrent operations that cross it together
 * the later one is refused, and its author reloads); `sim.bound.test.ts` reaches it, no world of `gen` comes near it.
 */
const APPLY_FAILED_BY_LIMIT = /^operation \d+ \([a-z.]+\): (a sheet must keep at least one (row|column)|too many (rows|columns|sheets)|too many cells, rows and merges moved by one changeset|too many merged cells)$/;
/** What a session that finds its key in other hands may say (07 §9: REQ-C18, REQ-C19). */
const SHARED_KEY_RESYNC = /^(client id was in use|the client id changed while a changeset was in flight|the history holds a changeset of ours that is not in flight)$/;

/**
 * R7P-B9: write `tag` into exactly one place of `op` that the transforms keep and every report carries, so that every
 * copy of the operation holds it once (`checkAccounting` counts them): the content of one cell (not a formula's), the
 * custom data of one row or column, a sheet's tab colour, the book's name, the tab colour of a new sheet, the parameters
 * of a plugin's first mutation. It marked only cell writes, and every cell of one. Round 8 (R8P-B7): an insert of rows
 * or columns carries its mark in its count `n`, which every transform keeps (an insert is moved, never split or merged;
 * a removal could take it away, and the profiles that count marks have none): `n` is `inserts` (this client's inserts
 * so far) times 8 plus the client's number, plus 1, so no two inserts of a run of at most 8 clients share it, and the
 * mark is `<kind>:<n>` (`checkAccounting` counts the inserts by their count). The kinds without such a place (moves and
 * removals of rows, columns and sheets, merges) are not marked (10 LIM-74). The tag, if written.
 */
function mark(op: Op, tag: string, inserts = { n: 0 }): string | undefined {
    switch (op.t) {
        case 'rows.insert':
        case 'cols.insert': {
            const client = Number(/_c(\d+)$/.exec(tag)?.[1]);
            if (!Number.isInteger(client) || client >= 8) return undefined;
            op.n = inserts.n++ * 8 + client + 1;
            return `${op.t}:${op.n}`;
        }
        case 'cells.set':
            for (const row of Object.values(op.cells)) {
                for (const patch of Object.values(row)) {
                    if (patch.c && typeof patch.c === 'object' && !('f' in patch.c)) {
                        patch.c = { v: tag, t: 1 };
                        return tag;
                    }
                }
            }
            return undefined;
        case 'rows.set':
        case 'cols.set': {
            const lines = op.t === 'rows.set' ? op.rows : op.cols;
            const first = Object.keys(lines)[0];
            if (first === undefined) return undefined;
            lines[first] = { ...lines[first], custom: { m: tag } };
            return tag;
        }
        case 'sheet.set':
            op.props.tabColor = tag;
            return tag;
        case 'book.set':
            op.props.name = tag;
            return tag;
        case 'sheet.insert':
            // in the normal form sheet.insert requires (02 REQ-M28)
            op.raw = sheetToRaw(extractSheet({ ...op.raw, tabColor: tag }), op.sheet);
            return tag;
        case 'opaque':
        case 'exclusive': {
            const first = op.muts[0]!;
            op.muts[0] = { id: first.id, params: { m: tag, was: first.params } };
            return tag;
        }
        default:
            return undefined;
    }
}

/** what the failure of a FragileEditor says; a resync for anything else is no failure the scheduler made */
const SIMULATED_FAILURE = /the editor could not capture \(simulated\)/;

/** a ModelEditor that can fail as 04 REQ-AD59 has it (K33): sticky until the next `load`, its `captured` taken once */
class FragileEditor extends ModelEditor {
    failure: Error | null = null;
    fail(): void {
        if (this.failure) return;
        this.failure = Object.assign(new Error('the editor could not capture (simulated)'), { captured: ModelEditor.prototype.flush.call(this) });
        // it says so, as an editor that has something to hand over does: the session's next flush finds the failure
        for (const l of [...(this as unknown as { listeners: Set<() => void> }).listeners]) l();
    }
    override flush(final?: boolean): Op[] {
        if (this.failure) throw this.failure;
        return super.flush(final);
    }
    override apply(ops: readonly Op[]): void {
        if (this.failure) throw this.failure;
        super.apply(ops);
    }
    override load(book: Book): void {
        this.failure = null;
        super.load(book);
    }
}

export const modelKit = (gen: GenOptions, accounting: boolean): SimKit => ({
    client: () => {
        const editor = new FragileEditor(emptyBook());
        const inserts = { n: 0 };
        return {
            editor,
            fail: () => editor.fail(),
            failed: () => editor.failure !== null,
            edit: (rng, tag) => {
                const op = genOp(rng, editor.book, gen);
                if (!op) return undefined;
                const m = accounting ? mark(op, tag, inserts) : undefined;
                if (editor.local(op) !== null) throw new Error(`generated operation refused: ${JSON.stringify(op)}`);
                return m;
            },
            state: () => replicatedState(editor.book),
        };
    },
});

export async function simulate(opts: SimOptions): Promise<SimReport> {
    // round 9, reviewer B's QB4: the mark of an insert (`mark`) is unique among at most 8 clients; with more, the inserts
    // of clients 8 and on keep the generator's counts and collide with the marks of others (false INV-6 and INV-10)
    if (opts.accounting === true && (opts.clients ?? 3) > 8) throw new RangeError(`simulate: the accounting counts the marks of at most 8 clients, not ${opts.clients}`);
    const rng = seeded(opts.seed);
    const gen: GenOptions = opts.gen ?? { weights: { opaque: 0, exclusive: 1 } };
    const kit = opts.kit ?? modelKit(gen, opts.accounting === true);
    const initial = opts.initial ?? genBook(rng);
    initial.opaque.clear();
    const disk: SimDisk = opts.disk?.() ?? new MemoryStorage();
    const committed: Entry[] = [];
    const roomEvents: string[] = [];
    const faults = { outage: 0 };
    let proc = new ProcessStorage(disk, committed, faults);
    const clock = new FakeClock();
    const newHub = () =>
        new Hub({
            storage: proc,
            create: () => initial,
            authenticate: (token) => ({ user: token ?? 'anonymous', role: token === 'reader' ? 'reader' : 'writer' }),
            room: { ...opts.room, onEvent: (e) => { if (e.type === 'failed' || e.type === 'error') roomEvents.push(`${e.type}: ${e.msg}`); } },
            now: () => clock.t,
        });
    const net = new Net(newHub());
    if (opts.lagging) net.lagCloses = () => true;
    const report: SimReport = { seed: opts.seed, edits: 0, commits: 0, resyncs: {}, discarded: 0, uncertain: 0, restarts: 0, cuts: 0, marked: 0, slices: 0, held: 0, replays: 0, stops: 0, reentries: 0, failures: 0 };
    const where = () => `seed ${opts.seed}`;

    const clients: SimClient[] = [];
    const n = opts.clients ?? 3;
    /** what the checks that run inside the sessions' events found (thrown after the step that caused them) */
    const problems: string[] = [];
    /** K33: `settled` says nothing is unconfirmed: no changeset in flight, nothing in the buffer */
    const unsettled = (c: SimClient): string | null => {
        const s = c.session as unknown as { inflight: unknown; buffer: readonly unknown[] };
        return c.session.settled && (s.inflight !== null || s.buffer.length > 0) ? `${where()}: ${c.name} says it is settled while it holds ${s.inflight !== null ? 'a changeset in flight' : `${s.buffer.length} edit(s) in its buffer`}` : null;
    };
    /**
     * Round 12 (reviewer B's QB6): the server's state at each revision, from the first replica loaded (its book is the
     * room's at its revision) and the entries stored since, in their order; undefined where the stored entries do not
     * reach it, or skip a revision. Only for the model's kit (its editor's book is the state; another kit's state may be
     * costly to read at every commit).
     */
    let base: { book: Book; rev: number } | null = null;
    let fed = 0;
    const states = new Map<number, string>();
    const serverAt = (rev: number): string | undefined => {
        if (!base) return undefined;
        while (base.rev < rev && fed < committed.length) {
            const e = committed[fed++]!;
            if (e.rev <= base.rev) continue;
            if (e.rev !== base.rev + 1) return undefined;
            for (const op of e.ops) applyOp(base.book, op);
            base.rev = e.rev;
            states.set(e.rev, replicatedState(base.book));
        }
        return states.get(rev);
    };
    /** per client: the next frame it sends throws (a socket that closed under it) */
    const sendFails = new Map<string, boolean>();
    /** each client's place (the last `readers` places read only), a replacement's that of the client it replaces */
    const places = new Map<SimClient, number>();
    /** a client in place `i`, started; `fresh`: a replacement (R13P-B6), which never shares a key */
    const spawn = (i: number, name: string, fresh: boolean): void => {
        const parts = kit.client(name, i);
        const tasks: (() => void)[] = [];
        const reader = i >= n - (opts.readers ?? 0);
        const shared = !fresh && opts.sharedKey === true && i < 2;
        let ids = 0;
        let numberings = 0;
        const inner = net.connector(name);
        const session = new Session({
            unit: 'doc',
            editor: parts.editor,
            connect: (handlers) => {
                const wire = inner(handlers);
                return {
                    send: (raw) => {
                        if (sendFails.get(name)) {
                            sendFails.set(name, false);
                            throw new Error('socket is closed');
                        }
                        wire.send(raw);
                    },
                    close: () => wire.close(),
                };
            },
            clock,
            random: () => rng.int(0, 999) / 1000,
            schedule: (fn) => tasks.push(fn),
            newKey: () => (shared && ids++ === 0 ? 'shared' : `${name}.${ids++}`),
            // holders of one key are told apart by their numbering only; it is random in production, disjoint here
            ...(shared ? { firstSeq: () => (i + 1) * 1e9 + numberings++ * 1e6 } : {}),
            ...(reader ? { token: 'reader' } : {}),
            families: opts.families,
            limits: { ...opts.room?.limits, ...opts.session },
        });
        const c: SimClient = { ...parts, name, session, resyncs: [], errors: [], tasks, reader, shared, told: [] };
        session.on('resync', (info) => c.resyncs.push(info));
        session.on('error', (e) => c.errors.push(e));
        // R16P-B4 (INV-10): what a stop reports in the event, counted as what close() returns
        session.on('stopped', (info) => c.told.push(info));
        if (opts.kit === undefined) {
            const book = () => (parts.editor as ModelEditor).book;
            session.on('ready', () => {
                if (base) return;
                base = { book: cloneBook(book()), rev: session.revision };
                states.set(base.rev, replicatedState(base.book));
            });
            // QB6 (round 12): a replica that holds nothing unconfirmed equals the server's state at its revision right after
            // it applied a remote entry (07 §1.3: the `commit` of a remote entry comes after the editor applied it). Checked
            // as it happens, not only at the end: a reload (a fragile editor's, K33) put such a replica right again and hid
            // one that lost or doubled a remote operation (B's `s1c-power`: 69 of 300 runs found it with `fragile` .03, 183
            // without)
            session.on('commit', (info) => {
                if (info.own) return;
                const inner = session as unknown as { inflight: unknown; buffer: readonly unknown[] };
                if (inner.inflight !== null || inner.buffer.length > 0) return;
                const want = serverAt(info.rev);
                if (want !== undefined && replicatedState(book()) !== want) problems.push(`${where()}: ${name} differs from the server at revision ${info.rev}, right after applying it (INV-C1)`);
            });
        }
        // K33 (round 11, reviewer B's SB17): a session that says it is settled holds nothing unconfirmed, at every event
        // it emits (the commit of its changeset in flight comes while the buffer may still hold the next edits)
        for (const event of ['phase', 'presence', 'commit', 'resync', 'ready'] as const) {
            session.on(event, () => {
                const why = unsettled(c);
                if (why) problems.push(why);
                if (opts.reentry && c.stopped === undefined && rng.int(1, 1000) <= opts.reentry * 1000) {
                    report.reentries++;
                    session.pump();
                }
            });
        }
        clients.push(c);
        places.set(c, i);
        session.start();
    };
    for (let i = 0; i < n; i++) spawn(i, `c${i}`, false);
    /**
     * R13P-B6: a client the scheduler stopped is replaced, when the profile says so; named on from the last (`c3`, `c4` …
     * for three clients: the checker's marks name their client so). With the accounting, no more than `c7`: the marks of
     * inserts are unique among 8 clients only (round 9, QB4; a ninth client's insert kept the generator's count, and
     * collided with another's mark)
     */
    let replaced = 0;
    const replace = (stopped: SimClient): void => {
        if (opts.replaceStopped && !(opts.accounting && n + replaced >= 8)) spawn(places.get(stopped)!, `c${n + replaced++}`, true);
    };

    const marks = new Map<string, SimClient>();
    const w = { edit: 300, task: 250, up: 300, down: 300, cut: 20, timer: 60, restart: 3, storage: 3, outage: 1, snapfail: 2, jump: 6, sendfail: 6, replayUp: 4, replayDown: 4, ...(opts.weights ?? {}) };
    const idOf = opts.room?.clientId ?? clientIdOf;
    /**
     * The submits a live connection delivered whose changeset the room has committed, under the key its connection
     * holds now (a submit of an id the connection gave up would arrive as another id's, which no network does).
     */
    const committedSubmits = (link: Link): string[] => {
        const done = new Set(committed.map((e) => `${e.client}:${e.seq}`));
        const out: { key: string; raw: string }[] = [];
        let key = '';
        for (const raw of link.seen.up) {
            const m = copied(raw, 'a frame a session sent') as { type: string; key?: string; seq?: number };
            if (m.type === 'hello') key = m.key!;
            else if (m.type === 'submit' && key && done.has(`${idOf(key)}:${m.seq}`)) out.push({ key, raw });
        }
        return out.filter((x) => x.key === key).map((x) => x.raw);
    };
    const smallBudget = (opts.room?.limits?.MAX_TRANSFORM_WORK ?? LIMITS.MAX_TRANSFORM_WORK) < LIMITS.MAX_TRANSFORM_WORK;
    const appendsFail = w.storage > 0 || w.outage > 0;
    const steps = opts.steps ?? 300;
    let tagSeq = 0;
    for (let step = 0; step < steps; step++) {
        const action = weighted(rng, Object.entries(w).filter(([, x]) => x > 0) as [keyof typeof w, number][]);
        const c = clients[rng.int(0, clients.length - 1)]!;
        switch (action) {
            case 'edit': {
                if (c.session.phase === 'connecting' || c.session.phase === 'closed' || c.failed?.()) break;
                const tag = `m${tagSeq++}_${c.name}`;
                const m = await c.edit(rng, tag);
                report.edits++;
                if (m) marks.set(m, c);
                break;
            }
            case 'task':
                c.tasks.shift()?.();
                break;
            case 'up': {
                const links = [...net.live(), ...net.lagging()].filter((l) => l.up.length || l.closing);
                if (links.length) await net.stepUp(links[rng.int(0, links.length - 1)]!);
                break;
            }
            case 'down': {
                const links = net.live().filter((l) => l.down.length);
                if (!links.length) break;
                const link = links[rng.int(0, links.length - 1)]!;
                const owner = clients.find((x) => x.name === link.name)!;
                const was = owner.session.phase;
                const delivered = link.seen.down.length;
                await net.stepDown(link);
                // 07 REQ-C29 (B-X8): the frame was a reject of the changeset in flight, which made the session ask for
                // the server's state; it stops before that arrives
                const rejected = was === 'live' && owner.session.phase === 'resyncing' && link.seen.down.length > delivered && link.seen.down.at(-1)!.startsWith('{"type":"reject"');
                // one session at least goes on, so that the room is still there at the end to be compared with
                const others = clients.some((x) => x !== owner && x.stopped === undefined);
                if (rejected && others && opts.stops && rng.int(1, 1000) <= opts.stops * 1000) {
                    owner.stopped = owner.session.close();
                    report.stops++;
                    const why = checkStopAfterReject(owner.stopped);
                    if (why) throw new Error(`${where()}: ${owner.name} ${why}`);
                    replace(owner);
                }
                break;
            }
            case 'replayUp': {
                // 05 REQ-P4: a committed changeset's submit again gets the same answer, and nothing is committed twice (B-X1)
                const options = net.live().flatMap((l) => committedSubmits(l).map((raw) => [l, raw] as const));
                if (!options.length) break;
                const [link, raw] = options[rng.int(0, options.length - 1)]!;
                link.up.push(raw);
                report.replays++;
                break;
            }
            case 'replayDown': {
                // 05 REQ-P1: an entry a session has applied already is ignored (B-X5)
                const options = net.live().flatMap((l) => l.seen.down.filter((raw) => raw.startsWith('{"type":"op"')).map((raw) => [l, raw] as const));
                if (!options.length) break;
                const [link, raw] = options[rng.int(0, options.length - 1)]!;
                link.down.push({ kind: 'frame', raw });
                report.replays++;
                break;
            }
            case 'cut': {
                const links = net.live();
                if (links.length) {
                    await net.cut(links[rng.int(0, links.length - 1)]!);
                    report.cuts++;
                }
                break;
            }
            case 'timer':
                clock.fireNext();
                break;
            case 'restart': {
                // a crash: the old process gets no chance to store anything more
                proc.dead = true;
                proc = new ProcessStorage(disk, committed, faults);
                await net.restart(newHub());
                report.restarts++;
                break;
            }
            case 'storage':
                disk.failNextAppend = true;
                break;
            case 'outage':
                faults.outage = rng.int(10, 80);
                break;
            case 'snapfail':
                disk.failNextSnapshot = true;
                break;
            case 'jump':
                clock.t += rng.int(1000, 90_000);
                break;
            case 'sendfail':
                sendFails.set(c.name, true);
                break;
        }
        if (opts.stopsInFlight && rng.int(1, 1000) <= opts.stopsInFlight * 1000) {
            // K31: the session's changeset in flight, as the session holds it (sent on a connection: `wired`)
            const out = clients.filter((x) => x.stopped === undefined && x.session.phase !== 'closed' && (x.session as unknown as { inflight: { wired: boolean } | null }).inflight?.wired === true);
            const owner = out.length ? out[rng.int(0, out.length - 1)]! : undefined;
            if (owner && clients.some((x) => x !== owner && x.stopped === undefined)) {
                const link = net.live().find((l) => l.name === owner.name);
                if (link && rng.int(0, 1) === 0) {
                    await net.cut(link);
                    report.cuts++;
                }
                owner.stopped = owner.session.close();
                report.stops++;
                replace(owner);
            }
        }
        if (opts.fatalStops && rng.int(1, 1000) <= opts.fatalStops * 1000) {
            // R16P-B4: a fatal frame, delivered at once (a session behind a catch-up or held frames would only queue it)
            const live = clients.filter((x) => {
                const inner = x.session as unknown as { catchup: unknown; held: readonly unknown[] };
                return x.stopped === undefined && x.session.phase !== 'closed' && x.session.phase !== 'connecting' && inner.catchup === null && inner.held.length === 0 && net.live().some((l) => l.name === x.name && !l.down.some((d) => d.kind === 'open'));
            });
            const owner = live.length ? live[rng.int(0, live.length - 1)]! : undefined;
            if (owner && clients.some((x) => x !== owner && x.stopped === undefined)) {
                const link = net.live().find((l) => l.name === owner.name)!;
                const before = owner.told.length;
                link.down.unshift({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'NOT_FOUND', msg: 'stopped by the simulation (fatalStops)', fatal: true }) });
                await net.stepDown(link);
                if (owner.session.phase !== 'closed' || owner.told.length !== before + 1) throw new Error(`${where()}: ${owner.name} was sent a fatal frame and is ${owner.session.phase}, with ${owner.told.length - before} stopped event(s)`);
                owner.fatalStop = true;
                owner.stopped = owner.told.at(-1)!;
                report.stops++;
                replace(owner);
            }
        }
        if (opts.fragile && rng.int(1, 1000) <= opts.fragile * 1000) {
            const f = clients.filter((x) => x.stopped === undefined && x.fail && !x.failed?.());
            if (f.length) {
                f[rng.int(0, f.length - 1)]!.fail!();
                report.failures++;
            }
        }
        if (faults.outage > 0) faults.outage--;
        await net.drain();
        for (const x of clients) {
            const why = unsettled(x);
            if (why) problems.push(why);
        }
        if (problems.length) throw new Error(problems[0]);
    }

    // ---- let everything come to rest ------------------------------------------------------------------------
    disk.failNextAppend = false;
    disk.failNextSnapshot = false;
    faults.outage = 0;
    sendFails.clear();
    let rest = false;
    for (let round = 0; round < 400 && !rest; round++) {
        for (const c of clients) if (c.stopped === undefined) await c.settle?.();
        await net.settle();
        for (const c of clients) while (c.tasks.length) c.tasks.shift()!();
        await net.settle();
        rest = clients.every((c) => c.stopped !== undefined || (c.session.settled && c.tasks.length === 0)) && net.live().every((l) => l.up.length === 0 && l.down.length === 0) && net.lagging().length === 0;
        if (problems.length) throw new Error(problems[0]);
        if (!rest) clock.advance(20_000);
    }
    const fail = (msg: string): never => {
        throw new Error(`${where()}: ${msg}`);
    };
    // 05 REQ-P30: a frame of the server that a session's parser refuses is the server's defect, whatever followed
    if (net.refused.length) fail(`the server sent ${net.refused.length} frame(s) the client's parser refuses (REQ-P30), the first: ${JSON.stringify(net.refused[0])}`);
    for (const c of clients) {
        if (c.errors.some((e) => e.fatal) && !(c.fatalStop && c.errors.filter((e) => e.fatal).length === 1)) fail(`${c.name} stopped: ${JSON.stringify(c.errors)}`);
        // R16P-B4 (INV-10): a session emits `stopped` only when it stops, and once (07 §1.3); none here stops but by the
        // scheduler, and only its fatal frame makes the event (close() reports in what it returns)
        if (c.told.length > (c.fatalStop ? 1 : 0)) fail(`${c.name} emitted ${c.told.length} stopped event(s)${c.fatalStop ? ' for one fatal stop' : ', though nothing stopped it by a fatal error'}: ${JSON.stringify(c.told.map((t) => t.code))}`);
        // only another holder of the key can take over a session's connection (REQ-P24, R3P-4)
        if (!c.shared && c.errors.some((e) => e.code === 'REPLACED')) fail(`${c.name} was told REPLACED, but nobody else holds its key`);
    }
    if (!rest) fail(`did not come to rest: ${clients.map((c) => `${c.name}=${c.session.phase}`).join(' ')}`);

    // ---- checks ---------------------------------------------------------------------------------------------
    const room = (await net.hub.peek('doc')) ?? fail('no room at the end');
    const server = replicatedState(room.state());
    const inv = checkInvariants(room.state());
    if (inv) fail(`server state breaks an invariant: ${inv}`);
    for (const c of clients) {
        // a session the scheduler stopped (`stops`) is no replica any more; what it gave up is checked below (INV-10)
        if (c.stopped === undefined) {
            if (c.state() !== server) fail(`${c.name} differs from the server (INV-C1)\nclient: ${c.state().slice(0, 1500)}\nserver: ${server.slice(0, 1500)}`);
            if (c.editor.digest() !== room.digest()) fail(`${c.name}: digest differs from the server`);
            if (c.session.revision !== room.head) fail(`${c.name} is at revision ${c.session.revision}, the server at ${room.head}`);
        } else if (!c.fatalStop) {
            report.discarded += c.stopped.discarded.length;
            report.uncertain += c.stopped.uncertain.length;
        }
        for (const t of c.told) {
            report.discarded += t.discarded.length;
            report.uncertain += t.uncertain.length;
        }
        for (const r of c.resyncs) {
            report.resyncs[r.reason] = (report.resyncs[r.reason] ?? 0) + 1;
            report.discarded += r.discarded.length;
            report.uncertain += r.uncertain.length;
            if (r.uncertain.length && !opts.uncertain) fail(`${c.name} reported a loss as uncertain where nothing can make it unsure: ${r.reason} (${r.detail})`);
            const expected =
                EXPECTED_RESYNC.has(r.reason) ||
                (r.reason === 'APPLY_FAILED' && APPLY_FAILED_BY_LIMIT.test(r.detail ?? '')) ||
                // the budget of one transform is reached only when a profile makes it small (REQ-P25, REQ-C35)
                (smallBudget && r.reason === 'too-much-work') ||
                // refused for good after failing to be stored while others were: only where appends fail (REQ-S44)
                (appendsFail && r.reason === 'UNSTORABLE') ||
                (c.reader && r.reason === 'FORBIDDEN') ||
                (c.shared && r.reason === 'protocol' && SHARED_KEY_RESYNC.test(r.detail ?? '')) ||
                // K33: an editor made to fail (04 REQ-AD59) is reloaded; only for the failure the scheduler made (QB6, round 12:
                // an `apply-failed` of a replica that lost or doubled a remote operation passed as the fragile editor's)
                (opts.fragile !== undefined && opts.fragile > 0 && (r.reason === 'capture-failed' || r.reason === 'apply-failed') && SIMULATED_FAILURE.test(r.detail ?? ''));
            if (!expected) fail(`${c.name} had to reload for a reason that should not happen (INV-13): ${r.reason} (${r.detail})`);
        }
    }
    // REQ-S3: what is stored replays to the live state
    const reopened = (await Room.open('doc', disk, opts.room)) ?? fail('the document cannot be reopened from storage');
    if (reopened.digest() !== room.digest() || reopened.head !== room.head || reopened.hash !== room.hash) fail('the stored document does not replay to the live state (REQ-S3)');
    // INV-6
    const history = checkHistory(committed);
    if (history) fail(history);
    report.commits = committed.length;
    // INV-10
    if (opts.accounting) {
        report.marked = marks.size;
        // R7P-B9: counted over every report of every session (resync events, and what close() returned at a stop); round 16
        // (R16P-B4): and its stopped events (a fatal stop's report is its event)
        const reports = clients.flatMap((c) => [...c.resyncs, ...c.told, ...(c.stopped && !c.fatalStop ? [c.stopped] : [])]);
        const why = checkAccounting(new Map([...marks].map(([m, c]) => [m, c.name])), committed, reports);
        if (why) fail(why);
    }
    // a room only ever stops, or fails to snapshot, because the storage was made to fail
    for (const e of roomEvents) if (!/storage unavailable|storage is down|process is gone/.test(e)) fail(`the room reported trouble of its own: ${e}`);
    for (const c of clients) {
        report.slices += c.session.stats.slices;
        report.held += c.session.stats.held;
        const told = c.told.length;
        const left = c.session.close();
        if (left.discarded.length || left.uncertain.length) fail(`${c.name} was settled but still held ${JSON.stringify(left)}`);
        if (c.told.length !== told) fail(`${c.name} emitted a stopped event when it was closed at the end: ${JSON.stringify(c.told.slice(told))}`);
        c.dispose?.();
    }
    return report;
}
