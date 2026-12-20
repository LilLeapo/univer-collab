/**
 * L5 over the file storage (R6SB-6): the whole-system simulation of sim.test.ts, stored on a `FileStorage` in a
 * temporary directory instead of a `MemoryStorage`. An append the scheduler fails leaves half its line in the log
 * (its write stops half-way and its truncation fails), which the next load must cut; a load now and then finds a
 * storage that remembers nothing, as a new process would; the options of the storage differ from run to run
 * (rewrites at every snapshot or never, small tails, small pieces, one remembered document). A few runs here;
 * `SIM_RUNS` runs more.
 */
import type { SimDisk, SimReport } from '../src/sim';
import type { Entry } from '../../protocol/src/index';
import type { StoredSnapshot } from '../../server/src/index';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seeded } from '../src/rng';
import { simulate } from '../src/sim';

const tear = vi.hoisted(() => ({ next: false, torn: 0 }));
vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    let tearing = false;
    return {
        ...fs,
        // the torn append: half the line is written, then the disk fails, and so does taking it back
        writeSync: (fd: number, buf: Uint8Array, off = 0, len = buf.length - off) => {
            if (!tear.next) return fs.writeSync(fd, buf, off, len);
            tear.next = false;
            tearing = true;
            tear.torn++;
            fs.writeSync(fd, buf, off, Math.max(1, Math.floor(len / 2)));
            throw new Error('storage unavailable: the disk failed half-way through a write');
        },
        ftruncateSync: (fd: number, len?: number) => {
            if (tearing) {
                tearing = false;
                throw new Error('storage unavailable: the truncation failed too');
            }
            return fs.ftruncateSync(fd, len);
        },
    };
});

const { FileStorage } = await import('../../server/src/index');
type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;

const RUNS = Number(process.env.SIM_RUNS ?? 40);
/** QB4 of the OT review (round 7): a turn of the event loop between two runs; `simulate` awaits only microtasks, and a file
 * that runs past about a minute without one ends in vitest's RPC timeout (exit 1) although every test passed */
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
const NO_REMOVALS = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** a file storage with the simulation's two faults; `forget`: the chance that a load finds it remembering nothing */
class SimFile extends FileStorage implements SimDisk {
    failNextAppend = false;
    failNextSnapshot = false;
    constructor(root: string, opts: Options, private readonly forget: () => boolean) {
        super(root, opts);
    }

    override async load(unit: string) {
        if (this.forget()) this.close();
        return super.load(unit);
    }

    override async append(unit: string, entry: Entry) {
        if (this.failNextAppend) {
            this.failNextAppend = false;
            tear.next = true;
        }
        try {
            await super.append(unit, entry);
        } finally {
            tear.next = false;
        }
    }

    override async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
        if (this.failNextSnapshot) {
            this.failNextSnapshot = false;
            throw new Error('storage unavailable');
        }
        return super.saveSnapshot(unit, snapshot);
    }
}

function fileDisk(seed: number): () => SimDisk {
    const rng = seeded(seed);
    const pick = <T>(xs: readonly T[]): T => xs[rng.int(0, xs.length - 1)]!;
    const opts: Options = {
        fsync: false,
        compactAboveBytes: pick([0, 2000, Number.POSITIVE_INFINITY]),
        keepTail: pick([0, 1, 3, 6000]),
        keepTailBytes: pick([300, 32 * 1024 * 1024]),
        chunkBytes: pick([7, 64, 1024 * 1024]),
        maxRemembered: pick([1, 65_536]),
    };
    return () => {
        const root = mkdtempSync(join(tmpdir(), 'univer-collab-simfile-'));
        dirs.push(root);
        return new SimFile(root, opts, () => rng.int(0, 3) === 0);
    };
}

describe('simulation over FileStorage (R6SB-6)', () => {
    it(`R6SB-6 / REQ-S3 / INV-6 / INV-10: torn appends, failed snapshots, outages and restarts, stored in files (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const weights = { restart: 8, storage: 10, snapfail: 6, outage: 3 };
        const room = { limits: { SNAPSHOT_EVERY: 5 } };
        tear.torn = 0;
        for (let i = 0; i < RUNS; i++) {
            const seed = 20_000 + i;
            reports.push(await simulate({ seed, steps: 300, accounting: true, gen: NO_REMOVALS, weights, room, disk: fileDisk(seed) }));
            for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
            await turn();
        }
        const commits = reports.reduce((n, r) => n + r.commits, 0);
        const restarts = reports.reduce((n, r) => n + r.restarts, 0);
        console.log('file storage', JSON.stringify({ runs: RUNS, commits, restarts, torn: tear.torn }));
        expect(commits).toBeGreaterThan(RUNS * 5);
        expect(restarts).toBeGreaterThan(0);
        expect(tear.torn).toBeGreaterThan(0);
    });
});
