/**
 * The hub's ledger of failed appends (06 REQ-S44, REQ-S70, REQ-S71, REQ-S72) against models of failing storages
 * (`testkit/src/storages.ts`): the real Hub, Room and Session on the in-memory network and a fake clock, with the
 * default limits and the sessions' default back-off. Every run picks a storage model, a number of writers (1, 2, 65),
 * whether a reader is online, and whether everybody leaves for a while (the room is unloaded and loaded again).
 * Every writer edits its own row now and then (every 1 to 4 minutes; with 65 writers, every 5 to 20); each edit writes
 * a value that names it, so the test knows when it was made, when the storage took it, and whether its author was told
 * it was discarded.
 *
 * The properties (06 REQ-S44; the bounds are the ones REQ-S70..S72 state, with M = APPEND_RETRY_MAX_MS and B the
 * session's longest back-off):
 *   L1  from the moment the storage takes every append, every edit is stored within 2M + B
 *   L2  a changeset the storage keeps refusing while it takes other writes is refused (UNSTORABLE) and its author told,
 *       within MAX_APPEND_FAILURES × (M + B) (the others edit every 1 to 4 minutes); the other writers' edits are
 *       stored within M + MAX_APPEND_FAILURES × B
 *   L3  while the storage refuses everything, a room somebody is connected to stops at most 2 + ⌊D / M⌋ times in D;
 *       if the storage marks its refusals (REQ-S57), all or some of them, at most 2 + RAMP + ⌊D / M⌋ (RAMP = 8 with
 *       the default limits)
 *   L4  while the storage refuses everything, nothing is refused UNSTORABLE
 *   L5  the hub keeps at most APPEND_LEDGER_SIZE records per ledger, and forgets a ledger nobody failed in for 2M once
 *       its document has no room (REQ-S92) and had no connection for M (REQ-S126)
 *   L6  the cases 10 LIM-30 and LIM-58 list happen as written
 *   L7  the cost of an outage (10 LIM-58 (1), R7P-A4): while the storage refuses everything, a writer with something to
 *       send connects at most once per RECONNECT_FLOOR (the shortest back-off once it has grown, 15 s) beyond the
 *       first BACKOFF_RAMP connections and one per stop; a reader once per stop and once per silence the room causes
 *       (a storage that answers slowly holds the room's queue, 07 REQ-C11); every connection costs at most two
 *       presence frames to each other member
 *   L8  what an outage costs the server (10 LIM-58 (1), R9P-A3, A4): the document is loaded again only after a stop
 *       (2 + the stops in the outage, with or without members), however often its writers connect; and no snapshot of an
 *       unload is made while it is down (at most one, from before it went down)
 *   L8R and after the storage recovered (10 LIM-58 (1), 06 REQ-S206; the pw2 fix, reviewer A's RWP-A3): from when it
 *       takes appends again to the end of the run, once (the room the outage left) + the stops in that window, with or
 *       without members. L8 counted the loads in the outage only, where REQ-S206 is about those after it
 * and in every run: nothing stored twice, every edit stored or reported, every replica equal to the room, the stored
 * log replays to it.
 *
 * Round 7 added the reviewer's models (R7P-A1..A4): snapshots refused with the mark and one append failing by chance,
 * plain or marked (`marked-chance`, `marked-chance-marked`); the same storage with no failed append, everybody's
 * connection dropping three times a second apart just before writer 0 edits (`marked-blips`); and an outage whose
 * refusals come back only 70 s or 120 s after each write, longer than the session's ACK_TIMEOUT_MS (`slow-70`,
 * `slow-120`). Round 8 added storages that mark only some of their refusals (R8P-A1): snapshots refused, the mark by
 * turns or at random, one append failing by chance (`marked-alt-chance`, `marked-coin-chance`), and an outage whose
 * refusals carry the mark at random (`outage-mixed`). Round 9 (R9P-A1..A4) added a changeset the storage refuses with the
 * mark every time while it stores the others (`poison-marked`: L2 with the mark), a marked outage whose refusals come back
 * 40 s or 70 s late (`marked-slow-40`, `marked-slow-70`), a marked outage of an hour in which writers come one at a time
 * for 9 minutes in every 20 while the reader stays, its link dropping once in each gap (`marked-visits-blip`), and the
 * plain outage with a lone writer first (`outage-alone`), and L8. For these the network is the loose one below (it never waits for the hub to be idle: a write that
 * answers on the test's clock would keep it busy), and the driver delivers what an edit sends at once instead of at
 * its next step (the review's §5.2: a submit 10 to 15 s late misses the document's short waits).
 *
 * LEDGER_RUNS (default 60: every model with 1, 2 and 65 writers, readers and unloads mixed; the round-7 models begin
 * with a lone writer); LEDGER_FIRST (seed of the first run, 1000); LEDGER_ONLY (one model). Each run prints nothing
 * unless it breaks a property; the summary prints the table of models × properties broken. LEDGER_IDENTITY=own (round 25,
 * R25P-B1: the measure of 10 LIM-217): every writer authenticates as a user of its own (`w0`, `w1`, …); by default all of
 * them are the one user `w` (06 REQ-S168, REQ-S181: one identity's turn and one ledger account).
 *
 * The wrap-up of rounds 25 and 26 (R26P-A1 = R26P-B1, 06 REQ-S206): L8 broke under LEDGER_IDENTITY=own (slow-120, 2
 * writers, an unload: seed 1047, 9 loads with 3 stops; seed 2047, 12): the turn of REQ-S168 sent a writer away while the
 * document was up, and its room was unloaded at every release. So every default run also runs `OWN_L8`, a named list of
 * worlds with an outage under identities of their own (the second test below; every property is checked, L8 among them);
 * LEDGER_IDENTITY, LEDGER_RUNS, LEDGER_FIRST and LEDGER_ONLY do not change it, and LEDGER_OWN_L8=0 leaves it out.
 *
 * The pw2 fix (reviewer A's RWP-A3): L8R, checked in every run with an outage, the default run (under either identity, as
 * LEDGER_IDENTITY says) and OWN_L8 (identities of their own) alike: it counts what the run recorded, and costs no run of
 * its own.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Connect, Lost, ResyncInfo, WireHandlers } from '../../client/src/session';
import type { Rng } from '../../testkit/src/rng';
import type { StorageModel } from '../../testkit/src/storages';
import type { Peer, RoomEvent } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS, parseServerMessage } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { appendsRefused, both, chance, healthy, intermittent, ModelStorage, needsReload, outage, poison, poisonMarked, sizeLimit, slowly, snapshotsRefused } from '../../testkit/src/storages';
import { Hub, Room } from '../src/index';

const RUNS = Number(process.env.LEDGER_RUNS ?? 60);
const FIRST = Number(process.env.LEDGER_FIRST ?? 1000);
const ONLY = process.env.LEDGER_ONLY;
const OWN = process.env.LEDGER_IDENTITY === 'own';

const { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M, MAX_APPEND_FAILURES: MAX } = LIMITS;
/** the session's longest back-off between two connections (07, `backoff.maxMs` by default) */
const B = 30_000;
/** what the bounds leave for the steps of this driver (one second), a hello, a probe and an answer */
const SLACK = 5_000;
const S = 1000;
const MIN = 60 * S;
/** the bounds the spec states (REQ-S70, REQ-S71, REQ-S72) */
const L1_BOUND = 2 * M + B + SLACK;
/**
 * REQ-S71 (1) states M + (2 MAX − 1) B when the others send a changeset every B; here they edit every 1 to 4 minutes,
 * and with snapshots refused each strike waits for one of their edits: a bound of the run's own pace
 */
const L2_REFUSED = MAX * (M + B) + SLACK;
/** REQ-S71 (2): the forced append, and a reconnect for each failure of it (each stops the room) */
const L2_OTHERS = M + MAX * B + SLACK;
/**
 * REQ-S72: the stops of a room somebody is connected to while the storage refuses everything for `ms`. Without the
 * mark of REQ-S57: the first failure, perhaps a forced append at once (the first was a strike), then one forced
 * append per M. With the mark every refused probe stops the room too, and the document's wait paces them: R·2, R·4,
 * … up to M, RAMP waits shorter than M.
 */
const RAMP = Math.ceil(Math.log2(M / R)) - 1;
const l3Stops = (ms: number, marked: boolean) => 2 + (marked ? RAMP : 0) + Math.floor(ms / M);
/** the fault starts here */
const TF = 60 * S;
/** APPEND_LEDGER_SIZE of hub.ts */
const LEDGER_SIZE = 1024;

const MODELS = [
    'healthy',
    'chance-append',
    'chance-snapshot',
    'outage',
    'outage-marked',
    'snapshots-refused',
    'snapshots-marked',
    'snapshots-above-size',
    'nearly-full',
    'appends-refused',
    'poison',
    'size-limit',
    'intermittent',
    'reload-marked',
    'reload-unmarked',
    // round 7 (R7P-A1..A4)
    'marked-chance',
    'marked-chance-marked',
    'marked-blips',
    'slow-70',
    'slow-120',
    // round 8 (R8P-A1): only some refusals of snapshots marked
    'marked-alt-chance',
    'marked-coin-chance',
    'outage-mixed',
    // round 9 (R9P-A1..A4): one changeset refused with the mark every time while the others are stored; a marked
    // outage whose refusals come back 40 s or 70 s late; a marked outage of an hour, writers coming and going and the
    // reader's link dropping once in each gap; a plain outage with a lone writer (what each of its connections costs)
    'poison-marked',
    'marked-slow-40',
    'marked-slow-70',
    'marked-visits-blip',
    'outage-alone',
] as const;
type ModelName = (typeof MODELS)[number];

/** writers, reader, unload: every writer count in each round of 15 runs, readers and unloads mixed (all 12 after 180 runs) */
const VARIANTS: [number, boolean, boolean][] = [
    [1, true, false],
    [2, false, true],
    [65, true, true],
    [1, false, true],
    [2, true, false],
    [65, false, false],
    [1, false, false],
    [2, true, true],
    [65, true, false],
    [1, true, true],
    [2, false, false],
    [65, false, true],
];
/** R7P-A1, A2 are about a lone writer: the round-7 models of marked snapshots start with one (no reader, no unload; an unload; a reader) */
const LONE_FIRST = [6, 3, 0, 9, 1, 2, 4, 5, 7, 8, 10, 11];
const loneFirst = (model: ModelName) => model.startsWith('marked-') || model === 'outage-alone';
const variant = (model: ModelName, j: number): [number, boolean, boolean] => {
    const [writers, reader, unload] = VARIANTS[loneFirst(model) ? LONE_FIRST[j % LONE_FIRST.length]! : j % VARIANTS.length]!;
    // R9P-A2: the reader stays (its link drops once in each gap), and nobody else holds the room
    return model === 'marked-visits-blip' ? [writers, true, false] : [writers, reader, unload];
};
/**
 * R26P-A1 (06 REQ-S206, 10 LIM-58 (1)): the worlds with an outage run under identities of their own in every default run:
 * the three that broke L8 before (slow-120, 2 writers: an unload, seeds 1047 and 2047; no unload, seed 1010, the world of
 * the p25 record's "15 times", which runs under LEDGER_ONLY=slow-120), and each model with an outage with 2 writers, an
 * unload and no reader (the variant of the first two), and with 2 writers and a reader, at seeds of their own
 */
const OUTAGE_MODELS: ModelName[] = ['outage', 'outage-marked', 'nearly-full', 'outage-mixed', 'marked-slow-40', 'marked-slow-70', 'marked-visits-blip', 'outage-alone', 'slow-70', 'slow-120'];
const OWN_L8: Spec[] = [
    { model: 'slow-120', writers: 2, reader: false, unload: true, seed: 1047, own: true },
    { model: 'slow-120', writers: 2, reader: false, unload: true, seed: 2047, own: true },
    { model: 'slow-120', writers: 2, reader: false, unload: false, seed: 1010, own: true },
    ...OUTAGE_MODELS.flatMap((model, k): Spec[] => [
        { model, writers: 2, reader: false, unload: true, seed: 3000 + 2 * k, own: true },
        { model, writers: 2, reader: true, unload: false, seed: 3001 + 2 * k, own: true },
    ]),
];
/** L7: the shortest wait between two connections once the back-off has grown (07 §5.4: 15 to 30 s), and the connections before that (0, 0.25 … 16 s) */
const RECONNECT_FLOOR = B / 2;
const RAMP_CONNS = 8;

interface Spec {
    model: ModelName;
    writers: number;
    reader: boolean;
    unload: boolean;
    seed: number;
    /** every writer a user of its own (`OWN_L8`); left out: as LEDGER_IDENTITY says */
    own?: boolean;
}

/** What a storage model means for the properties. Times are on the run's clock. */
interface Plan {
    storage: StorageModel;
    /** the storage takes every append from then on (L1); undefined: never; a function: learned during the run */
    takesAppendsFrom: () => number | undefined;
    /** it refuses everything in this window (L3, L4) */
    outage?: [number, number];
    /** a changeset may be refused UNSTORABLE (the storage refuses appends while it takes something else) */
    refusals: 'none' | 'poison' | 'any';
    /** writer 0 makes one edit the storage refuses (L2), at this time */
    poisonAt?: number;
    /** no more edits after this */
    editUntil: number;
    /** everybody's connection drops at these times (R7P-A1: each drop empties the room, which is unloaded) */
    drops?: number[];
    /** writer 0's first edit after its first is at this time (just after the drops), whatever its pace */
    lead?: number;
    /** the storage answers slowly (R7P-A3): a session gives up a connection the room holds up, so L7 does not apply */
    slow?: boolean;
    /** the outage's refusals carry the mark of REQ-S57, all or some (L3's bound with the mark) */
    marked?: boolean;
    /**
     * R9P-A2: writers come and go in the outage: from TF to its end, writer k mod N is there `stay` of every `every`
     * (the k-th slot); the others are away (their connections refused at once). Before and after it, everybody is there.
     */
    visits?: { stay: number; every: number };
    /** R9P-A2: the reader's connection (only the reader's) drops at these times */
    readerDrops?: number[];
}

const PAD = 'y'.repeat(40);
/** each edit of a writer writes the next cell of its row, so that the document (and its snapshot) grows */
const COLS = 40;
const BIG = 'z'.repeat(20_000);
/** the initial state: a document whose snapshot is larger than an entry (a few filled rows at the bottom) */
function initial() {
    const b = book(1, 80, COLS);
    const s1 = b.sheets.get('s1')!;
    for (let r = 70; r < 80; r++) s1.cells.set(r, new Map([[3, { c: v('x'.repeat(300)) }]]));
    return b;
}

function plan(model: ModelName, rng: Rng): Plan {
    const editUntil = TF + 25 * MIN;
    switch (model) {
        case 'healthy':
            return { storage: healthy(), takesAppendsFrom: () => 0, refusals: 'none', editUntil };
        case 'chance-append': {
            const m = chance(healthy(), 'append', TF + rng.int(0, 10) * MIN);
            return { storage: m, takesAppendsFrom: () => m.at ?? undefined, refusals: 'none', editUntil };
        }
        case 'chance-snapshot':
            return { storage: chance(healthy(), 'snapshot', TF + rng.int(0, 10) * MIN), takesAppendsFrom: () => 0, refusals: 'none', editUntil };
        case 'outage':
        case 'outage-marked': {
            const end = TF + 40 * MIN;
            return { storage: outage(TF, end, model === 'outage-marked'), takesAppendsFrom: () => end, outage: [TF, end], refusals: 'none', editUntil: end + 5 * MIN, marked: model === 'outage-marked' };
        }
        case 'snapshots-refused': {
            // R7SB-5's order: the periodic snapshot is refused, and the very next append fails by chance
            const m = chance(snapshotsRefused(0), 'append', TF, true);
            return { storage: m, takesAppendsFrom: () => m.at ?? undefined, refusals: 'none', editUntil };
        }
        case 'snapshots-marked':
            // every snapshot refused with the mark from TF on: each stops the room (REQ-S57); appends are taken
            return { storage: snapshotsRefused(TF, 0, true), takesAppendsFrom: () => 0, refusals: 'none', editUntil };
        case 'snapshots-above-size': {
            // a disk nearly full: from the fault on, a snapshot a little larger than the first one after it does not fit
            let above = Infinity;
            const sized: StorageModel = {
                name: 'snapshots-above-size',
                write: (w, now) => {
                    if (w.kind !== 'snapshot' || now < TF) return 'ok';
                    if (above === Infinity) above = w.size + 150;
                    return w.size > above ? 'refuse' : 'ok';
                },
            };
            const m = chance(sized, 'append', TF, true);
            return { storage: m, takesAppendsFrom: () => m.at ?? undefined, refusals: 'none', editUntil };
        }
        case 'nearly-full': {
            // R6P-A3, R7SA-2: the snapshots stop fitting first, then nothing does for 40 minutes, then the appends
            // fit again and the snapshots still do not
            const from = TF + 3 * MIN;
            const end = from + 40 * MIN;
            return { storage: both('nearly-full', snapshotsRefused(TF), outage(from, end)), takesAppendsFrom: () => end, outage: [from, end], refusals: 'none', editUntil: end + 5 * MIN };
        }
        case 'appends-refused': {
            const end = TF + 20 * MIN;
            return { storage: appendsRefused(TF, end), takesAppendsFrom: () => end, refusals: 'any', editUntil: end + 5 * MIN };
        }
        case 'poison':
            return { storage: poison((e) => JSON.stringify(e.ops).includes('|POISON')), takesAppendsFrom: () => undefined, refusals: 'poison', poisonAt: TF + 30 * S, editUntil };
        case 'size-limit':
            // a record size limit: every snapshot of this document and the one large edit are over it
            return { storage: sizeLimit(2000), takesAppendsFrom: () => undefined, refusals: 'poison', poisonAt: TF + 30 * S, editUntil };
        case 'intermittent': {
            const end = TF + 20 * MIN;
            return { storage: intermittent(rng, 1, 4, TF, end), takesAppendsFrom: () => end, refusals: 'any', editUntil: end + 5 * MIN };
        }
        case 'reload-marked':
        case 'reload-unmarked': {
            const m = needsReload(TF + rng.int(0, 5) * MIN, model === 'reload-marked');
            return { storage: m, takesAppendsFrom: () => m.began ?? undefined, refusals: 'none', editUntil };
        }
        case 'marked-chance':
        case 'marked-chance-marked': {
            // R7P-A1, A2: every snapshot refused with the mark from TF on, every append taken but one, which fails
            // by chance (plainly, or with the mark)
            const m = chance(snapshotsRefused(TF, 0, true), 'append', TF + rng.int(0, 5) * MIN, false, model === 'marked-chance-marked');
            return { storage: m, takesAppendsFrom: () => m.at ?? undefined, refusals: 'none', editUntil };
        }
        case 'marked-blips':
            // R7P-A1 with no failed append: every snapshot refused with the mark, every append taken; everybody's
            // connection drops three times a second apart, and writer 0 edits right after
            return { storage: snapshotsRefused(0, 0, true), takesAppendsFrom: () => 0, refusals: 'none', editUntil, drops: [TF - 3 * S, TF - 2 * S, TF - S], lead: TF };
        case 'marked-alt-chance':
        case 'marked-coin-chance': {
            // R8P-A1: every snapshot refused from TF on, only some refusals with the mark (by turns, the first marked;
            // or at random), every append taken but one, which fails by chance (plainly)
            const coin = seeded(rng.int(1, 1_000_000_000));
            let n = 0;
            const marked = () => (model === 'marked-alt-chance' ? n++ % 2 === 0 : coin.int(0, 1) === 1);
            const base: StorageModel = { name: model, write: (w, now) => (w.kind === 'snapshot' && now >= TF ? (marked() ? 'reload' : 'refuse') : 'ok') };
            const m = chance(base, 'append', TF + rng.int(0, 5) * MIN);
            return { storage: m, takesAppendsFrom: () => m.at ?? undefined, refusals: 'none', editUntil };
        }
        case 'outage-mixed': {
            // R8P-A1: an outage of 40 minutes whose refusals carry the mark at random (REQ-S72 (1): the bound with the mark)
            const end = TF + 40 * MIN;
            const coin = seeded(rng.int(1, 1_000_000_000));
            const m: StorageModel = { name: model, write: (_w, now) => (now >= TF && now < end ? (coin.int(0, 1) === 1 ? 'reload' : 'refuse') : 'ok') };
            return { storage: m, takesAppendsFrom: () => end, outage: [TF, end], refusals: 'none', editUntil: end + 5 * MIN, marked: true };
        }
        case 'poison-marked':
            // R9P-A1: writer 0's poisoned edit refused with the mark every time; after it, nothing for the document
            // until a load (REQ-S57); everything else taken
            return { storage: poisonMarked((e) => JSON.stringify(e.ops).includes('|POISON')), takesAppendsFrom: () => undefined, refusals: 'poison', poisonAt: TF + 30 * S, editUntil };
        case 'marked-slow-40':
        case 'marked-slow-70': {
            // R9P-A4: a marked outage of 30 minutes whose refusals come back 40 s or 70 s after each write
            const end = TF + 30 * MIN;
            const ms = (model === 'marked-slow-40' ? 40 : 70) * S;
            return { storage: slowly(outage(TF, end, true), ms), takesAppendsFrom: () => end + ms, outage: [TF, end + ms], refusals: 'none', editUntil: end + 5 * MIN, slow: true, marked: true };
        }
        case 'marked-visits-blip': {
            // R9P-A2: a marked outage of an hour; writers there 9 minutes in every 20, one at a time; the reader's link
            // drops once in each gap (19 minutes into each slot), and its session connects again after its back-off
            const end = TF + 60 * MIN;
            return { storage: outage(TF, end, true), takesAppendsFrom: () => end, outage: [TF, end], refusals: 'none', editUntil: end + 5 * MIN, marked: true, visits: { stay: 9 * MIN, every: 20 * MIN }, readerDrops: [0, 1, 2].map((k) => TF + k * 20 * MIN + 19 * MIN) };
        }
        case 'outage-alone': {
            // R9P-A3: the plain outage of 'outage', a lone writer first (each of its connections loads the document?)
            const end = TF + 40 * MIN;
            return { storage: outage(TF, end), takesAppendsFrom: () => end, outage: [TF, end], refusals: 'none', editUntil: end + 5 * MIN };
        }
        case 'slow-70':
        case 'slow-120': {
            // R7P-A3: an outage of 20 minutes whose refusals come back only 70 s or 120 s after each write
            // (longer than ACK_TIMEOUT_MS), then a healthy storage; a write begun in the outage fails after the delay
            const end = TF + 20 * MIN;
            const ms = (model === 'slow-70' ? 70 : 120) * S;
            return { storage: slowly(outage(TF, end), ms), takesAppendsFrom: () => end + ms, outage: [TF, end + ms], refusals: 'none', editUntil: end + 5 * MIN, slow: true };
        }
    }
}

interface Edit {
    writer: number;
    at: number;
    stored: number[];
    discarded?: { at: number; reason: string };
    poison: boolean;
}

const MARK = /"(w\d+#\d+)\|(POISON)?/g;
function marks(x: unknown): string[] {
    return [...JSON.stringify(x).matchAll(MARK)].map((m) => m[1]!);
}

interface RunResult {
    spec: Spec;
    broken: Map<string, string[]>;
    stats: Record<string, unknown>;
}

type Down = { kind: 'open' } | { kind: 'frame'; raw: string } | { kind: 'close' };

/** One connection of the loose network. */
class LooseLink {
    readonly up: string[] = [];
    readonly down: Down[] = [];
    /** the client still uses it */
    alive = true;
    /** the server closed its side (and told the hub) */
    serverClosed = false;
    peer!: Peer;
    constructor(readonly name: string, readonly handlers: WireHandlers) {}
}

/**
 * The network of these runs. Unlike the testkit's `Net`, it never waits for the hub to be idle (`Net.drain` awaits
 * `hub.idle()`, and a storage that answers on the test's clock keeps the hub busy until the clock moves, R7P-A3, the
 * review's §5.2). Frames move in order on each connection; the hub's work runs between the turns of `settle`, which
 * returns once two turns moved nothing. Every frame the server sends passes the client's parser (05 REQ-P30).
 */
class LooseNet {
    readonly links: LooseLink[] = [];
    readonly refused: { link: string; error: string }[] = [];
    /** an observer of every frame delivered to a client */
    onDown?: (link: LooseLink, raw: string) => void;
    constructor(private readonly hub: Hub) {}

    connector(name: string): Connect {
        return (handlers) => {
            const link = new LooseLink(name, handlers);
            link.peer = this.hub.accept({
                send: (raw) => {
                    const parsed = parseServerMessage(raw);
                    if (!parsed.ok) this.refused.push({ link: name, error: parsed.error });
                    if (link.alive) link.down.push({ kind: 'frame', raw });
                },
                close: () => {
                    if (!link.alive || link.serverClosed) return;
                    // what the server sent before still arrives, then the close; what the client sent is lost
                    link.serverClosed = true;
                    link.down.push({ kind: 'close' });
                    link.up.length = 0;
                    void link.peer.closed();
                },
            });
            link.down.push({ kind: 'open' });
            this.links.push(link);
            return {
                send: (raw) => {
                    if (link.alive) link.up.push(raw);
                },
                close: () => this.kill(link),
            };
        };
    }

    private kill(link: LooseLink): void {
        if (!link.alive) return;
        link.alive = false;
        link.up.length = 0;
        link.down.length = 0;
        if (!link.serverClosed) void link.peer.closed();
    }

    live(): LooseLink[] {
        return this.links.filter((l) => l.alive);
    }

    /** The network breaks a connection: what was on its way is lost, both ends find out. */
    async cut(link: LooseLink): Promise<void> {
        if (!link.alive) return;
        this.kill(link);
        link.handlers.close();
        await this.settle();
    }

    /** Deliver everything that can move now, and let the hub work, until nothing moves. */
    async settle(): Promise<void> {
        let idle = 0;
        for (let i = 0; i < 1_000_000; i++) {
            let moved = false;
            for (const link of [...this.links]) {
                while (link.alive && link.up.length) {
                    void link.peer.message(link.up.shift()!);
                    moved = true;
                }
                while (link.alive && link.down.length) {
                    const ev = link.down.shift()!;
                    moved = true;
                    if (ev.kind === 'open') link.handlers.open();
                    else if (ev.kind === 'frame') {
                        this.onDown?.(link, ev.raw);
                        link.handlers.message(ev.raw);
                    } else {
                        link.alive = false;
                        link.up.length = 0;
                        link.down.length = 0;
                        link.handlers.close();
                    }
                }
            }
            await new Promise((resolve) => setImmediate(resolve));
            if (moved) idle = 0;
            else if (++idle >= 2) return;
        }
        throw new Error('the network does not come to rest');
    }
}

async function run(spec: Spec): Promise<RunResult> {
    const rng = seeded(spec.seed);
    const clock = new FakeClock();
    const broken = new Map<string, string[]>();
    const fail = (property: string, what: string) => {
        const list = broken.get(property) ?? [];
        if (list.length < 3) list.push(what);
        broken.set(property, list);
    };
    let room: Room | null = null;
    const p = plan(spec.model, rng);
    const storage = new ModelStorage(p.storage, () => clock.t, (fn, ms) => clock.setTimeout(fn, ms));
    const edits = new Map<string, Edit>();
    const stops: number[] = [];
    const unstorable: number[] = [];
    storage.stored = (entry: Entry, now) => {
        for (const m of marks(entry.ops)) edits.get(m)?.stored.push(now);
    };
    const poisonTries: number[] = [];
    storage.refused = (w, _o, now) => {
        if (w.kind === 'append' && JSON.stringify(w.entry.ops).includes('|POISON')) poisonTries.push(now);
    };
    /** L8 (R9P-A3): when the document was loaded, and when a snapshot no verdict asked for (an unload's) was refused */
    const loads: number[] = [];
    storage.loaded = (_unit, now) => loads.push(now);
    const unloadSnapshots: number[] = [];
    /** stops of a room nobody was connected to: the snapshot of an unload, refused with the mark (LIM-58) */
    const emptyStops: number[] = [];
    const refs = () => (hub as unknown as { refs: Map<string, number> }).refs.get('doc') ?? 0;
    const onEvent = (e: RoomEvent) => {
        if (e.type === 'failed') (refs() > 0 ? stops : emptyStops).push(clock.t);
        // the snapshot of `flush` and the periodic one are named 'snapshot', a probe's 'probe snapshot' (06 §3.11)
        if (e.type === 'error' && e.msg.startsWith('snapshot failed')) unloadSnapshots.push(clock.t);
        if (e.type === 'reject' && e.code === 'UNSTORABLE') unstorable.push(clock.t);
    };
    const hub = new Hub({
        storage,
        create: initial,
        room: { clientId: (k) => k, limits: { SNAPSHOT_EVERY: 4 }, onEvent },
        now: () => clock.t,
        authenticate: (token) => ({ user: token ?? 'w', role: token === 'reader' ? 'reader' : 'writer' }),
    });
    const net = new LooseNet(hub);
    // everybody away (the room is unloaded): a connection is refused at once
    let away = false;
    const unloadAt = TF + 2 * MIN;
    const unloadEnd = TF + 6 * MIN;
    /** L7: when each client's connections reached the hub, and when a presence frame reached a client */
    const connected = new Map<string, number[]>();
    const presence: number[] = [];
    net.onDown = (_l, raw) => {
        if (raw.startsWith('{"type":"presence"')) presence.push(clock.t);
    };
    /** R9P-A2: a writer away in the outage (`visits`): its connections are refused at once, as everybody's in the unload */
    const awayAt = (index: number, reader: boolean, t: number): boolean => {
        const vs = p.visits;
        if (!vs || reader || !p.outage || t < TF || t >= p.outage[1]) return false;
        const k = Math.floor((t - TF) / vs.every);
        return k % spec.writers !== index || t - TF - k * vs.every >= vs.stay;
    };
    const connector = (name: string, index: number, reader: boolean): Connect => {
        const real = net.connector(name);
        return (handlers) => {
            if (!away && !awayAt(index, reader, clock.t)) {
                connected.set(name, [...(connected.get(name) ?? []), clock.t]);
                return real(handlers);
            }
            clock.setTimeout(() => handlers.close(), 0);
            return { send: () => {}, close: () => {} };
        };
    };

    interface Client {
        name: string;
        index: number;
        session: Session;
        editor: ModelEditor;
        resyncs: ResyncInfo[];
        stopped: Lost[];
        next: number;
        count: number;
        reader: boolean;
    }
    const clients: Client[] = [];
    const join = (name: string, index: number, reader: boolean): Client => {
        let n = 0;
        const editor = new ModelEditor(emptyBook());
        const r = seeded(spec.seed * 131 + index);
        const session = new Session({
            unit: 'doc',
            editor,
            connect: connector(name, index, reader),
            clock,
            schedule: (fn) => fn(),
            random: () => r.int(0, 999_999) / 1_000_000,
            newKey: () => (n++ === 0 ? name : `${name}~${n}`),
            firstSeq: () => 0,
            token: reader ? 'reader' : (spec.own ?? OWN) ? name : undefined,
        });
        const c: Client = { name, index, session, editor, resyncs: [], stopped: [], next: rng.int(1, 20) * S, count: 0, reader };
        session.on('resync', (info) => {
            c.resyncs.push(info);
            for (const m of marks(info.discarded)) {
                const e = edits.get(m);
                if (e && !e.discarded) e.discarded = { at: clock.t, reason: info.reason };
            }
            for (const m of marks(info.uncertain)) fail('safety', `${m} reported uncertain (${info.reason})`);
        });
        session.on('stopped', (lost) => c.stopped.push(lost));
        session.start();
        clients.push(c);
        return c;
    };
    const writers = Array.from({ length: spec.writers }, (_, i) => join(`w${i}`, i, false));
    if (spec.reader) join('r', 99, true);

    const edit = (c: Client, poisoned = false) => {
        const marker = `${c.name}#${++c.count}`;
        const value = `${marker}|${poisoned ? `POISON${BIG}` : PAD}`;
        const op: Op = setCell(c.index, c.count % COLS, { c: v(value) });
        if (c.editor.local(op) !== null) throw new Error(`${marker}: the editor refused the edit`);
        edits.set(marker, { writer: c.index, at: clock.t, stored: [], poison: poisoned });
    };

    /** links the network no longer needs (it walks all of them on every step) */
    const prune = () => {
        for (let i = net.links.length - 1; i >= 0; i--) {
            const l = net.links[i]!;
            if (!l.alive && l.up.length === 0 && l.down.length === 0) net.links.splice(i, 1);
        }
    };
    const ledgers = () => (hub as unknown as { ledgers: Map<string, { records: Map<string, unknown> }> }).ledgers;

    await net.settle();
    let poisonMade = false;
    const hardEnd = p.editUntil + L1_BOUND + 5 * MIN;
    let maxRecords = 0;
    /** the next moment something can happen: a timer of a session, an edit, the start or end of the unload */
    const nextEvent = () => {
        let at = hardEnd;
        for (const tm of clock.timers.values()) at = Math.min(at, tm.at);
        if (clock.t < p.editUntil) for (const c of writers) at = Math.min(at, c.next);
        if (p.poisonAt !== undefined && !poisonMade) at = Math.min(at, p.poisonAt);
        for (const u of spec.unload ? [unloadAt, unloadEnd] : []) if (u > clock.t) at = Math.min(at, u);
        for (const d of p.drops ?? []) if (d > clock.t) at = Math.min(at, d);
        for (const d of p.readerDrops ?? []) if (d > clock.t) at = Math.min(at, d);
        if (p.visits && p.outage) {
            // the start and the end of the next visit, and the end of the outage
            const k = Math.floor((clock.t - TF) / p.visits.every);
            for (const b of [TF + (k + 1) * p.visits.every, TF + k * p.visits.every + p.visits.stay, p.outage[1]]) if (b > clock.t) at = Math.min(at, b);
        }
        if (p.editUntil > clock.t) at = Math.min(at, p.editUntil);
        // whole seconds, at least one
        return Math.max(clock.t + S, Math.ceil(at / S) * S);
    };
    while (clock.t < hardEnd) {
        clock.advance(nextEvent() - clock.t);
        prune();
        await net.settle();
        room = await hub.peek('doc');
        const t = clock.t;
        if (spec.unload && t >= unloadAt && t < unloadEnd && !away) {
            away = true;
            for (const l of net.live()) await net.cut(l);
        }
        if (away && t >= unloadEnd) away = false;
        // R7P-A1: everybody's connection drops (each drop empties the room, which is unloaded)
        if (p.drops?.includes(t)) for (const l of net.live()) await net.cut(l);
        // R9P-A2: a writer whose visit ended leaves; the reader's link drops once in each gap (its session comes back)
        if (p.visits) for (const c of writers) if (awayAt(c.index, false, t)) for (const l of net.live()) if (l.name === c.name) await net.cut(l);
        if (p.readerDrops?.includes(t)) for (const l of net.live()) if (l.name === 'r') await net.cut(l);
        if (t < p.editUntil) {
            for (const c of writers) {
                if (t < c.next) continue;
                edit(c);
                // many writers edit less often each (the cost of a run is in the edits each replica applies)
                const next = t < TF ? TF + rng.int(0, 120) * S : t + rng.int(60, 240) * S * (spec.writers > 2 ? 5 : 1);
                c.next = t < TF && p.lead !== undefined && c.index === 0 ? p.lead : next;
            }
            if (p.poisonAt !== undefined && !poisonMade && t >= p.poisonAt) {
                poisonMade = true;
                edit(writers[0]!, true);
            }
            // what an edit sends reaches the hub now, as on a real network, not at the driver's next step 10 to 15 s
            // later: the document's short waits race with it (the review's §5.2)
            await net.settle();
        }
        const l = ledgers().get('doc');
        if (l) maxRecords = Math.max(maxRecords, l.records.size);
        if (t >= p.editUntil && [...edits.values()].every((e) => e.stored.length > 0 || e.discarded) && writers.every((c) => c.session.settled)) break;
    }
    await net.settle();
    room = await hub.peek('doc');
    /** the end of the run (L8R): what the checks of L5 below load is not the run's */
    const runEnd = clock.t;

    // ---- the properties ---------------------------------------------------------------------------------------
    const from = p.takesAppendsFrom();
    /** an edit pending while everybody was away is measured from their return */
    const start = (e: Edit, after: number) => {
        let s = Math.max(e.at, after);
        if (spec.unload && s < unloadEnd) s = Math.max(s, unloadEnd);
        return s;
    };
    const lone = spec.model === 'size-limit' && spec.writers === 1;
    const refusedOne = [...edits.values()].find((e) => e.poison);
    /** made by the author of the changeset the storage refuses while it waited: built on it, discarded with it (07) */
    const behind = (e: Edit) => !!refusedOne?.discarded && e.writer === refusedOne.writer && e.at >= refusedOne.at && e.at <= refusedOne.discarded.at;
    for (const [m, e] of edits) {
        if (e.stored.length > 1) fail('safety', `${m} stored ${e.stored.length} times`);
        if (e.stored.length && e.discarded) fail('safety', `${m} stored and reported discarded (${e.discarded.reason})`);
        if (!e.stored.length && !e.discarded && !lone) fail(from !== undefined ? 'L1' : 'L2', `${m} (made at ${e.at / S} s) neither stored nor reported by ${clock.t / S} s`);
        if (e.discarded) {
            const allowed = e.discarded.reason === 'UNSTORABLE' && (p.refusals === 'any' || (p.refusals === 'poison' && (e.poison || behind(e))));
            if (!allowed) fail(p.outage ? 'L4' : 'L2', `${m} discarded: ${e.discarded.reason} at ${e.discarded.at / S} s`);
        }
        // L1: once the storage takes every append
        if (from !== undefined && e.stored.length && e.stored[0]! - start(e, from) > L1_BOUND) fail('L1', `${m} made at ${e.at / S} s, stored at ${e.stored[0]! / S} s (the storage takes appends from ${from / S} s)`);
        // L2: the others are not held up by the changeset the storage refuses
        if (p.refusals === 'poison' && !e.poison && e.stored.length && e.stored[0]! - start(e, 0) > L2_OTHERS && !lone) fail('L2', `${m} made at ${e.at / S} s, stored only at ${e.stored[0]! / S} s`);
    }
    if (p.refusals === 'poison' && !lone) {
        const pe = refusedOne;
        if (!pe) fail('L2', 'no poison edit was made');
        else if (!pe.discarded) fail('L2', `the changeset the storage refuses was not refused (tried ${poisonTries.length} times)`);
        else {
            if (pe.discarded.at - start(pe, 0) > L2_REFUSED) fail('L2', `refused only ${(pe.discarded.at - pe.at) / S} s after it was made`);
            if (poisonTries.length > MAX) fail('L2', `the changeset the storage refuses was tried ${poisonTries.length} times`);
        }
    }
    if (lone) {
        // L6 / LIM-30: alone in a document where nothing else can be stored, it is neither refused nor stored; the
        // author's edits wait behind it, and the room stops at most once every 2M after the first failure
        const pe = [...edits.values()].find((e) => e.poison);
        if (!pe || pe.discarded || pe.stored.length) fail('L6', `LIM-30: the changeset alone in a document that takes nothing else ${pe?.discarded ? 'was refused' : 'was stored'}`);
        const first = poisonTries[0];
        if (first !== undefined) {
            const after = stops.filter((s) => s >= first);
            if (after.length > 1 + Math.floor((clock.t - first) / (2 * M))) fail('L6', `LIM-30: the room stopped ${after.length} times in ${(clock.t - first) / S} s with one changeset nobody can store`);
        }
    }
    if (p.outage) {
        const [o0, o1] = p.outage;
        const inside = stops.filter((s) => s >= o0 && s < o1).length;
        if (inside > l3Stops(o1 - o0, !!p.marked)) fail('L3', `the room stopped ${inside} times in an outage of ${(o1 - o0) / MIN} minutes`);
        const refused = unstorable.filter((s) => s >= o0).length;
        if (refused) fail('L4', `${refused} changesets refused UNSTORABLE in or after the outage`);
    }
    if (p.refusals === 'none' && unstorable.length) fail(p.outage ? 'L4' : 'L1', `${unstorable.length} changesets refused UNSTORABLE`);
    if (maxRecords > LEDGER_SIZE) fail('L5', `${maxRecords} records in one ledger`);
    // LIM-58: only a storage that marks its refusals stops a room at its unload
    if (emptyStops.length && !['outage-marked', 'reload-marked', 'snapshots-marked', 'marked-chance', 'marked-chance-marked', 'marked-blips', 'marked-alt-chance', 'marked-coin-chance', 'outage-mixed', 'poison-marked', 'marked-slow-40', 'marked-slow-70', 'marked-visits-blip'].includes(spec.model)) fail('L6', `${emptyStops.length} stops of a room nobody was connected to`);

    // ---- L7: the cost of an outage (10 LIM-58 (1), R7P-A4) -------------------------------------------------------
    const within = (list: number[], [o0, o1]: [number, number]) => list.filter((x) => x >= o0 && x < o1).length;
    let writerConns = 0;
    if (p.outage && !p.slow) {
        const stopsIn = within(stops, p.outage);
        const d = p.outage[1] - p.outage[0];
        // a writer with something to send is sent away at every try and comes back after its back-off; one with
        // nothing to send stays, and comes back once after each stop (and once after an unload)
        const writerCap = RAMP_CONNS + 2 + stopsIn + Math.ceil(d / RECONNECT_FLOOR);
        for (const c of clients) {
            const n = within(connected.get(c.name) ?? [], p.outage);
            if (!c.reader) writerConns = Math.max(writerConns, n);
            // R9P-A2: and once after each drop of its link
            const cap = c.reader ? 2 + stopsIn + within(p.readerDrops ?? [], p.outage) : writerCap;
            if (n > cap) fail('L7', `${c.name} connected ${n} times in an outage of ${d / MIN} minutes with ${stopsIn} stops (at most ${cap})`);
        }
        // each connection: a notice of its arrival and of its departure to every other member there
        const conns = clients.reduce((sum, c) => sum + within(connected.get(c.name) ?? [], p.outage!), 0);
        const frames = within(presence, p.outage);
        if (frames > 2 * (clients.length - 1) * conns) fail('L7', `${frames} presence frames for ${conns} connections of ${clients.length} members`);
    }

    // ---- L8: what an outage costs the server (10 LIM-58 (1), R9P-A3, A4) -----------------------------------------
    let loadsIn = 0;
    if (p.outage) {
        // the room is loaded again only after a stop (it is dead), and once after an unload that came before the
        // document went down; no snapshot of an unload is made while the document is down (one before it went down)
        loadsIn = within(loads, p.outage);
        const bound = 2 + within(stops, p.outage) + within(emptyStops, p.outage);
        if (loadsIn > bound) fail('L8', `the document was loaded ${loadsIn} times in an outage of ${(p.outage[1] - p.outage[0]) / MIN} minutes with ${within(stops, p.outage)} stops (at most ${bound})`);
        const unloads = within(unloadSnapshots, p.outage);
        if (unloads > 1) fail('L8', `${unloads} snapshots of an unload refused in the outage`);
    }
    // ---- L8R: and after the storage recovered (10 LIM-58 (1), 06 REQ-S206; the pw2 fix, reviewer A's RWP-A3) ---------
    let loadsAfter = 0;
    if (p.outage) {
        // from when the storage takes appends again to the end of the run: the room the outage left is loaded once (it was
        // dead or unloaded), and again only after a stop in that window (with or without members); a writer that the turn
        // or its cool-down sends away joins the room kept for it (REQ-S206), never loads it
        const w0 = from ?? p.outage[1];
        loadsAfter = within(loads, [w0, runEnd + 1]);
        const bound = 1 + within(stops, [w0, runEnd + 1]) + within(emptyStops, [w0, runEnd + 1]);
        if (loadsAfter > bound) fail('L8R', `the document was loaded ${loadsAfter} times in the ${((runEnd - w0) / S).toFixed(0)} s after the storage recovered at ${w0 / S} s, with ${within(stops, [w0, runEnd + 1])} stops (at most ${bound}); loads at ${loads.filter((x) => x >= w0 && x <= runEnd).map((x) => x / S).join(',')}`);
    }

    // ---- every run: replicas, storage, frames -----------------------------------------------------------------
    if (net.refused.length) fail('safety', `the client's parser refused ${net.refused.length} frames of the server`);
    for (const c of clients) if (c.stopped.length) fail('safety', `${c.name} stopped`);
    if (room && !room.dead) {
        const reopened = await Room.open('doc', storage.inner, { clientId: (k) => k });
        if (!reopened || reopened.digest() !== room.digest() || reopened.head !== room.head) fail('safety', 'the stored log does not replay to the room');
        for (const c of clients) if (c.session.settled && c.editor.digest() !== room.digest()) fail('safety', `${c.name} differs from the room`);
    }

    // ---- L5: forgotten ----------------------------------------------------------------------------------------
    for (const c of clients) c.session.close();
    await net.settle();
    clock.advance(2 * M + S);
    const late = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('late'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'late', firstSeq: () => 0 });
    late.start();
    await net.settle();
    // REQ-S92 (R8P-A2): not while the document has a room; once it is unloaded again. REQ-S126 (round 10, R10P-A2): nor
    // for M after its last connection; then the next sweep (here: a hello for another document) forgets it
    late.close();
    await net.settle();
    clock.advance(M + S);
    const other = new Session({ unit: 'other', editor: new ModelEditor(emptyBook()), connect: net.connector('other'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'other', firstSeq: () => 0 });
    other.start();
    await net.settle();
    other.close();
    await net.settle();
    if (ledgers().size) fail('L5', `a ledger is kept ${(3 * M) / S} s after the last failure and M after its last connection, and a load and an unload later`);

    const stats = {
        edits: edits.size,
        stored: [...edits.values()].filter((e) => e.stored.length).length,
        discarded: [...edits.values()].filter((e) => e.discarded).length,
        stops: stops.length,
        emptyStops: emptyStops.length,
        unstorable: unstorable.length,
        appends: storage.counts.appends,
        appendsRefused: storage.counts.appendsRefused,
        snapshotsRefused: storage.counts.snapshotsRefused,
        connections: [...connected.values()].reduce((sum, l) => sum + l.length, 0),
        presence: presence.length,
        writerConnsInOutage: writerConns,
        loads: loads.length,
        loadsInOutage: loadsIn,
        loadsAfterOutage: loadsAfter,
        unloadSnapshots: unloadSnapshots.length,
        minutes: Math.round(clock.t / MIN),
        cpuMs: 0,
    };
    return { spec, broken, stats };
}

describe('the ledger of failed appends against failing storages (06 REQ-S44, REQ-S70, REQ-S71, REQ-S72; 10 LIM-30)', () => {
    it(`${RUNS} runs from seed ${FIRST}${ONLY ? ` (${ONLY} only)` : ''}`, async () => {
        const t0 = process.threadCpuUsage();
        const results: RunResult[] = [];
        for (let i = 0; i < RUNS; i++) {
            const model = ONLY ? (ONLY as ModelName) : MODELS[i % MODELS.length]!;
            const j = ONLY ? i : Math.floor(i / MODELS.length);
            const [writers, reader, unload] = variant(model, j);
            const c0 = process.threadCpuUsage();
            const r = await run({ model, writers, reader, unload, seed: FIRST + i });
            const c1 = process.threadCpuUsage(c0);
            r.stats.cpuMs = Math.round((c1.user + c1.system) / 1000);
            results.push(r);
            // let the worker talk to vitest between runs
            await new Promise((resolve) => setImmediate(resolve));
        }
        const cpu = process.threadCpuUsage(t0);
        // the table: for each model, the properties some run broke (and in how many runs)
        const props = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L8R', 'safety'];
        const rows: string[] = [`| model | runs | ${props.join(' | ')} |`, `|---|---|${props.map(() => '---').join('|')}|`];
        for (const model of MODELS) {
            const rs = results.filter((r) => r.spec.model === model);
            if (!rs.length) continue;
            rows.push(`| ${model} | ${rs.length} | ${props.map((pr) => String(rs.filter((r) => r.broken.has(pr)).length || '·')).join(' | ')} |`);
        }
        console.log(`ledger property runs: ${results.length}, thread CPU ${Math.round((cpu.user + cpu.system) / 1000)} ms\n${rows.join('\n')}`);
        const bad = results.filter((r) => r.broken.size);
        for (const r of bad.slice(0, 40)) console.log(`${JSON.stringify(r.spec)} ${JSON.stringify(r.stats)}\n  ${[...r.broken].map(([k, v]) => `${k}: ${v.join('; ')}`).join('\n  ')}`);
        if (process.env.LEDGER_STATS) for (const r of results) console.log(`${JSON.stringify(r.spec)} ${JSON.stringify(r.stats)}`);
        expect(bad.map((r) => `${r.spec.model} ${r.spec.writers}${r.spec.reader ? 'R' : ''}${r.spec.unload ? 'U' : ''} #${r.spec.seed}: ${[...r.broken.keys()].join(',')}`)).toEqual([]);
    }, 3_600_000);

    // R26P-A1 = R26P-B1 (the wrap-up of rounds 25 and 26; 06 REQ-S206, 10 LIM-58 (1)): L8 under identities of their own
    it.skipIf(process.env.LEDGER_OWN_L8 === '0')(`L8 under identities of their own: ${OWN_L8.length} worlds with an outage (OWN_L8)`, async () => {
        const t0 = process.threadCpuUsage();
        const bad: RunResult[] = [];
        for (const spec of OWN_L8) {
            const r = await run(spec);
            if (r.broken.size) bad.push(r);
            await new Promise((resolve) => setImmediate(resolve));
        }
        const cpu = process.threadCpuUsage(t0);
        console.log(`ledger property runs under identities of their own (OWN_L8): ${OWN_L8.length}, thread CPU ${Math.round((cpu.user + cpu.system) / 1000)} ms`);
        for (const r of bad) console.log(`${JSON.stringify(r.spec)} ${JSON.stringify(r.stats)}\n  ${[...r.broken].map(([k, v]) => `${k}: ${v.join('; ')}`).join('\n  ')}`);
        expect(bad.map((r) => `${r.spec.model} ${r.spec.writers}${r.spec.reader ? 'R' : ''}${r.spec.unload ? 'U' : ''} #${r.spec.seed} own: ${[...r.broken.keys()].join(',')}`)).toEqual([]);
    }, 3_600_000);
});
