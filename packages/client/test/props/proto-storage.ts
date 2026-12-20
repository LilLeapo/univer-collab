/**
 * The protocol batch's refusing storage (`proto-no-endless-retry`, `proto-limits`): a `MemoryStorage` that refuses every
 * append of a changeset carrying `mark` in its operations, and stores the others; snapshots taken, refused, or refused
 * with 06 REQ-S57's mark (`reload`). Every call that reached it is logged with the time of the test's clock, in order.
 *
 * Test side only (10 LIM-130).
 */
import type { Entry } from '@univer-collab/protocol';
import { MemoryStorage, type StoredSnapshot } from '../../../server/src/index';

export type StorageEvent = { what: 'fail' | 'store' | 'snap' | 'snap-refused'; at: number };

export class RefusingStorage extends MemoryStorage {
    readonly log: StorageEvent[] = [];
    constructor(private readonly o: { now: () => number; mark: string; snaps: 'take' | 'refuse' | 'mark' }) {
        super();
    }
    override async append(unit: string, entry: Entry): Promise<void> {
        if (JSON.stringify(entry.ops).includes(this.o.mark)) {
            this.log.push({ what: 'fail', at: this.o.now() });
            throw new Error('the storage refuses this changeset');
        }
        await super.append(unit, entry);
        this.log.push({ what: 'store', at: this.o.now() });
    }
    override async saveSnapshot(unit: string, snapshot: StoredSnapshot): Promise<void> {
        if (this.o.snaps !== 'take') {
            this.log.push({ what: 'snap-refused', at: this.o.now() });
            throw this.o.snaps === 'mark' ? Object.assign(new Error('the storage refuses snapshots'), { reload: true }) : new Error('the storage refuses snapshots');
        }
        await super.saveSnapshot(unit, snapshot);
        this.log.push({ what: 'snap', at: this.o.now() });
    }
}
