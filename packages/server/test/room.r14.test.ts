/**
 * Round 14 of the protocol review, reviewer A's doubt QA1 (06 REQ-S151, 10 LIM-138; record
 * docs/reviews/2026-12-10-r14-triage-protocol.md): since round 13 the text of the `op` frame that live members receive is
 * written in step 5e, before `append`, while the room's log (what a later `welcome` resends) holds the entry object it
 * handed to `append`. The two are the same as long as the storage does not change the entry it is given, which the
 * storage contract (06 §4) does not say in so many words. Here: the storages of this repository leave it as it was, so a
 * live member, a later welcome and a load all give the same text; and what a storage that changes it does (LIM-138).
 */
import type { Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity, Storage, StoredSnapshot } from '../src/index';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { FileStorage, frameText, MemoryStorage, Room } from '../src/index';
import { healthy, ModelStorage } from '../../testkit/src/storages';

const dirs: string[] = [];
afterAll(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** a storage that adds a field to every entry it is given, and changes its user (what LIM-138 is about) */
class Changing implements Storage {
    constructor(private readonly inner: Storage) {}
    load(unit: string) {
        return this.inner.load(unit);
    }
    create(unit: string, snapshot: StoredSnapshot) {
        return this.inner.create(unit, snapshot);
    }
    async append(unit: string, entry: Entry) {
        (entry as Entry & { at?: number }).at = 1;
        (entry as { user: string }).user = 'someone else';
        await this.inner.append(unit, entry);
    }
    saveSnapshot(unit: string, snapshot: StoredSnapshot) {
        return this.inner.saveSnapshot(unit, snapshot);
    }
}

const hello = (key: string, have?: { rev: number; h: string }) => ({ type: 'hello' as const, v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: 1, ...(have ? { have } : {}) });
const who = (user: string): Identity => ({ user, role: 'writer' }) as Identity;

/** A writes one changeset while B is there; then C, who has revision 0, joins. The texts each was given */
async function course(storage: Storage) {
    const room = (await Room.create('doc', storage, book(1, 4, 4), { clientId: (k: string) => k }))!;
    const got = new Map<string, ServerMessage[]>();
    const conn = (name: string): Connection => {
        got.set(name, []);
        return { send: (m) => void got.get(name)!.push(m), close: () => {} };
    };
    const a = conn('A');
    await room.join(a, hello('A'), who('a'));
    const first = got.get('A')!.find((m) => m.type === 'welcome') as { rev: number; h: string };
    await room.join(conn('B'), hello('B'), who('b'));
    await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') }), setCell(1, 2, { c: v('a longer text') })] });
    const live = got.get('B')!.find((m) => m.type === 'op')!;
    await room.join(conn('C'), hello('C', { rev: first.rev, h: first.h }), who('c'));
    const welcome = got.get('C')!.find((m) => m.type === 'welcome') as { ops?: Entry[] };
    const loaded = await storage.load('doc');
    return { live: frameText(live), resent: welcome.ops?.map((e) => JSON.stringify({ type: 'op', ...e })), loaded: loaded?.entries.map((e) => JSON.stringify({ type: 'op', ...e })) };
}

describe("QA1 (reviewer A) / 06 REQ-S151, 10 LIM-138: the entry the room hands to append is what it sent and resends", () => {
    const kinds: [string, () => Storage][] = [
        ['MemoryStorage', () => new MemoryStorage()],
        [
            'FileStorage',
            () => {
                const dir = mkdtempSync(join(tmpdir(), 'uc-room-r14-'));
                dirs.push(dir);
                return new FileStorage(dir, { fsync: false });
            },
        ],
        ['the test storage (testkit ModelStorage)', () => new ModelStorage(healthy(), () => 0)],
    ];
    for (const [name, make] of kinds) {
        it(`${name} leaves the entry as it was: a live member, a later welcome and a load give the same text`, async () => {
            const { live, resent, loaded } = await course(make());
            expect(live.startsWith('{"type":"op","rev":1,')).toBe(true);
            expect(resent).toEqual([live]);
            expect(loaded).toEqual([live]);
        });
    }

    it('LIM-138: a storage that changes the entry inside append: the live member has the text written before, a later welcome the changed entry', async () => {
        const { live, resent, loaded } = await course(new Changing(new MemoryStorage()));
        expect(live).not.toContain('someone else');
        expect(resent).toHaveLength(1);
        expect(resent![0]).toContain('"user":"someone else"');
        expect(resent![0]).not.toBe(live);
        expect(loaded).toEqual(resent);
    });
});
