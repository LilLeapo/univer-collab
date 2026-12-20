/**
 * Storages that fail the way a deployment's storage can (06 REQ-S44, REQ-S57; 10 LIM-30), for the property test of
 * the hub's ledger of failed appends (`server/test/hub.ledger.prop.test.ts`) and the ledger tests folded from the
 * reviews (`server/test/hub.ledger.test.ts`). Each is a `MemoryStorage` behind a rule that sees every write and the
 * test's clock and lets it through, refuses it, or refuses it with the mark of REQ-S57 (`reload: true`: nothing more
 * is taken for this document until it is loaded again). Loads and creates always go through.
 */
import type { Entry } from '../../protocol/src/index';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import type { Rng } from './rng';
import { MemoryStorage } from '../../server/src/index';

/** One write, as the rule sees it: what it is and how long its text is. */
export type Write = { kind: 'append'; unit: string; entry: Entry; size: number } | { kind: 'snapshot'; unit: string; snapshot: StoredSnapshot; size: number };
/** What a rule makes of a write. */
export type Outcome = 'ok' | 'refuse' | 'reload';

export interface StorageModel {
    readonly name: string;
    /** called for every append and every snapshot, before it reaches the storage */
    write(w: Write, now: number): Outcome;
    /** called for every load (a model that needs one to recover hears of it here) */
    load?(unit: string, now: number): void;
    /**
     * Milliseconds on the test's clock before a write answers (R7P-A3: a storage whose failures come back only after
     * its own timeout), given the outcome `write` decided when the write began. Needs a `ModelStorage` made with a timer.
     */
    delay?(w: Write, outcome: Outcome, now: number): number;
}

/** A refusal with the mark of REQ-S57, or a plain one. */
export function refusal(outcome: 'refuse' | 'reload', what: string): Error {
    return outcome === 'reload' ? Object.assign(new Error(`${what} refused; load the document again`), { reload: true }) : new Error(`${what} refused`);
}

/**
 * A `MemoryStorage` behind a model. It counts what it was asked and what it did, and tells `stored` of every entry it
 * took (the test learns from it when each edit became durable).
 */
export class ModelStorage implements Storage {
    readonly inner = new MemoryStorage();
    readonly counts = { appends: 0, appendsRefused: 0, snapshots: 0, snapshotsRefused: 0, loads: 0, pending: 0 };
    stored: ((entry: Entry, now: number) => void) | null = null;
    refused: ((w: Write, outcome: Outcome, now: number) => void) | null = null;
    /** told of every load (R9P-A3: what an outage costs is counted in loads) */
    loaded: ((unit: string, now: number) => void) | null = null;
    /** `later`: a timer on the test's clock, for models that delay their answers (`StorageModel.delay`) */
    constructor(public model: StorageModel, private readonly now: () => number, private readonly later?: (fn: () => void, ms: number) => void) {}

    /** the answer comes after the model's delay; the outcome was decided when the write began */
    private async wait(w: Write, outcome: Outcome): Promise<void> {
        const ms = this.model.delay?.(w, outcome, this.now()) ?? 0;
        if (ms <= 0) return;
        if (!this.later) throw new Error(`${this.model.name}: a model that delays needs a ModelStorage with a timer`);
        this.counts.pending++;
        await new Promise<void>((resolve) => this.later!(resolve, ms));
        this.counts.pending--;
    }

    load(unit: string) {
        this.counts.loads++;
        this.loaded?.(unit, this.now());
        this.model.load?.(unit, this.now());
        return this.inner.load(unit);
    }

    create(unit: string, snapshot: StoredSnapshot) {
        return this.inner.create(unit, snapshot);
    }

    async append(unit: string, entry: Entry) {
        this.counts.appends++;
        const w: Write = { kind: 'append', unit, entry, size: JSON.stringify(entry).length };
        const outcome = this.model.write(w, this.now());
        await this.wait(w, outcome);
        if (outcome !== 'ok') {
            this.counts.appendsRefused++;
            this.refused?.(w, outcome, this.now());
            throw refusal(outcome, `append of revision ${entry.rev}`);
        }
        await this.inner.append(unit, entry);
        this.stored?.(entry, this.now());
    }

    async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
        this.counts.snapshots++;
        const w: Write = { kind: 'snapshot', unit, snapshot, size: JSON.stringify(snapshot).length };
        const outcome = this.model.write(w, this.now());
        await this.wait(w, outcome);
        if (outcome !== 'ok') {
            this.counts.snapshotsRefused++;
            this.refused?.(w, outcome, this.now());
            throw refusal(outcome, `snapshot of revision ${snapshot.rev}`);
        }
        await this.inner.saveSnapshot(unit, snapshot);
    }
}

const ok = (): Outcome => 'ok';

/** Takes everything. */
export const healthy = (): StorageModel => ({ name: 'healthy', write: ok });

/**
 * Refuses every write in [from, to): an outage with an end (or none, `to = Infinity`). `marked`: every refusal with
 * the mark of REQ-S57 (a storage that says "load again" to everything while it is down).
 */
export function outage(from: number, to: number, marked = false): StorageModel {
    return { name: marked ? 'outage-marked' : 'outage', write: (_w, now) => (now >= from && now < to ? (marked ? 'reload' : 'refuse') : 'ok') };
}

/**
 * Refuses every snapshot from `from` on (a database whose record size the document's snapshot exceeds), or only
 * those larger than `above` characters (a disk nearly full); takes every append. `marked`: every refusal with the mark
 * of REQ-S57 (a storage that asks for a load after any failed write, to be safe).
 */
export function snapshotsRefused(from = 0, above = 0, marked = false): StorageModel {
    return {
        name: marked ? 'snapshots-marked' : above ? 'snapshots-above-size' : 'snapshots-refused',
        write: (w, now) => (w.kind === 'snapshot' && now >= from && w.size > above ? (marked ? 'reload' : 'refuse') : 'ok'),
    };
}

/** Refuses every append in [from, to), takes every snapshot (only the log is broken). */
export function appendsRefused(from: number, to: number): StorageModel {
    return { name: 'appends-refused', write: (w, now) => (w.kind === 'append' && now >= from && now < to ? 'refuse' : 'ok') };
}

/** Refuses the entries `poisoned` picks, whenever they are tried; takes everything else. */
export function poison(poisoned: (e: Entry) => boolean): StorageModel {
    return { name: 'poison', write: (w) => (w.kind === 'append' && poisoned(w.entry) ? 'refuse' : 'ok') };
}

/**
 * R9P-A1: refuses the entries `poisoned` picks every time they are tried, with the mark of REQ-S57, and takes
 * everything else. As REQ-S57 says of a marked refusal, it then takes nothing more for the document until it is loaded
 * again; after a load, everything but those entries. (A storage that asks for a load after any failed write, to be
 * safe, and whose record size one entry exceeds: 06 REQ-S44's rationale, 10 LIM-30 (6).)
 */
export function poisonMarked(poisoned: (e: Entry) => boolean): StorageModel & { stale: boolean } {
    const m = {
        name: 'poison-marked',
        stale: false,
        write(w: Write): Outcome {
            if (m.stale) return 'reload';
            if (w.kind === 'append' && poisoned(w.entry)) {
                m.stale = true;
                return 'reload';
            }
            return 'ok';
        },
        load() {
            m.stale = false;
        },
    };
    return m;
}

/** Refuses every write, entry or snapshot, whose text is longer than `limit` characters (a record size limit). */
export function sizeLimit(limit: number): StorageModel {
    return { name: 'size-limit', write: (w) => (w.size > limit ? 'refuse' : 'ok') };
}

/** Each write in [from, to) fails with probability num/den. */
export function intermittent(rng: Rng, num: number, den: number, from: number, to: number): StorageModel {
    return { name: 'intermittent', write: (_w, now) => (now >= from && now < to && rng.int(1, den) <= num ? 'refuse' : 'ok') };
}

/**
 * From `at` on (once), the storage takes nothing for the document until it is loaded again: it refuses every write,
 * with the mark of REQ-S57 (`marked`) or without it (it does not say so, LIM-30).
 */
export function needsReload(at: number, marked: boolean): StorageModel & { stale: boolean; began: number | null } {
    const m = {
        name: marked ? 'reload-marked' : 'reload-unmarked',
        stale: false,
        began: null as number | null,
        write(_w: Write, now: number): Outcome {
            if (m.began === null && now >= at) {
                m.began = now;
                m.stale = true;
            }
            return m.stale ? (marked ? 'reload' : 'refuse') : 'ok';
        },
        load() {
            m.stale = false;
        },
    };
    return m;
}

/**
 * A chance failure of one write of `kind`: the first such write from `from` on fails once. With `afterRefusedSnapshot`,
 * the first one after a snapshot was refused (R7SB-5: the periodic snapshot is refused, and the very next append
 * fails by chance, before any append was stored after the refusal). Wraps another model, whose refusals count.
 * `marked`: the chance failure carries the mark of REQ-S57 (R7P-A1: "plain and marked").
 */
export function chance(base: StorageModel, kind: 'append' | 'snapshot', from: number, afterRefusedSnapshot = false, marked = false): StorageModel & { at: number | null } {
    let seen = !afterRefusedSnapshot;
    const m = {
        name: `${base.name}+chance-${kind}${marked ? '-marked' : ''}${afterRefusedSnapshot ? '-after-refused-snapshot' : ''}`,
        at: null as number | null,
        write(w: Write, now: number): Outcome {
            const outcome = base.write(w, now);
            if (w.kind === 'snapshot' && outcome !== 'ok' && now >= from) seen = true;
            if (outcome === 'ok' && m.at === null && w.kind === kind && now >= from && seen) {
                m.at = now;
                return marked ? 'reload' : 'refuse';
            }
            return outcome;
        },
        load: base.load?.bind(base),
        delay: base.delay?.bind(base),
    };
    return m;
}

/**
 * R7P-A3: `base`, answering slowly. Each write `base` refuses is refused only `ms` later (a network storage whose own
 * timeout is longer than the session's ACK_TIMEOUT_MS of 60 s, 10 LIM-45); with `alsoTaken`, each write it takes is
 * taken `ms` later too. The outcome is decided when the write begins.
 */
export function slowly(base: StorageModel, ms: number, alsoTaken = false): StorageModel {
    return {
        name: `${base.name}+slow-${ms / 1000}s${alsoTaken ? '-all' : ''}`,
        write: (w, now) => base.write(w, now),
        load: base.load?.bind(base),
        delay: (_w, outcome) => (outcome !== 'ok' || alsoTaken ? ms : 0),
    };
}

/** Each model in turn decides: the first that does not let a write through has its way. */
export function both(name: string, ...models: StorageModel[]): StorageModel {
    return {
        name,
        write: (w, now) => {
            for (const m of models) {
                const outcome = m.write(w, now);
                if (outcome !== 'ok') return outcome;
            }
            return 'ok';
        },
        load: (unit, now) => {
            for (const m of models) m.load?.(unit, now);
        },
    };
}
