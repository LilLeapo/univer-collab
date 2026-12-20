/**
 * A memory storage whose calls the test may hold and let go (in order, or all), and refuse; it records which call began
 * when (`clock`, a mark the test moves: before, during and after a close, say).
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import { MemoryStorage } from '../../src/index';

export type Op = 'load' | 'create' | 'append' | 'saveSnapshot';
/** A memory storage whose calls the test may hold and let go, and which records when each call began. */
export class HeldStorage extends MemoryStorage {
    readonly calls: { op: Op; at: number }[] = [];
    readonly held: { op: Op; go: () => void }[] = [];
    clock = 0;
    hold: (op: Op) => boolean = () => false;
    refuse: (op: Op, entry?: Entry) => unknown = () => null;
    private async gate(op: Op): Promise<void> {
        this.calls.push({ op, at: this.clock });
        if (this.hold(op)) await new Promise<void>((go) => this.held.push({ op, go }));
    }
    release(n = Infinity): number {
        const out = this.held.splice(0, n);
        for (const h of out) h.go();
        return out.length;
    }
    override async load(unit: string) {
        await this.gate('load');
        return super.load(unit);
    }
    override async create(unit: string, s: StoredSnapshot) {
        await this.gate('create');
        return super.create(unit, s);
    }
    override async append(unit: string, e: Entry) {
        await this.gate('append');
        const no = this.refuse('append', e);
        if (no) throw no;
        return super.append(unit, e);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        await this.gate('saveSnapshot');
        const no = this.refuse('saveSnapshot');
        if (no) throw no;
        return super.saveSnapshot(unit, s);
    }
}

