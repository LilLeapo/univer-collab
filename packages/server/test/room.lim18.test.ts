/**
 * 10 LIM-18 / 03 §8 Q3-2 (second spec review SR2-A1, from reviewer A's `lim18` probe): two writers rename two
 * sheets to the same name at once, and the name the later one is given (03 T-P3, `dedupeName`) is already taken.
 * The transform cannot see that (T-1), so T-2 does not hold. Pinned here, as LIM-18 states them:
 *   - the documented case (03 §8's example: a third sheet has the name): the server refuses the later changeset
 *     (only the first is stored); the later writer's session resyncs with `apply-failed` before that refusal can
 *     matter, because the first writer's entry, transformed against its rename, fails the editor's check
 *     (07 REQ-C13 step 7); it reports its rename discarded, in the transformed form (07 §8.3);
 *   - the asymmetric case (the first writer's sheet had the name until its own rename): the server commits the
 *     later changeset as the deduplicated rename; the later writer's session still resyncs with `apply-failed`, and
 *     reports nothing discarded;
 *   - in both the server and the two sessions end on the same document, and the first writer sees no resync.
 * `apply-failed` is outside the set 08 INV-13 and 09 §1.2 item 5 expect; LIM-18 is the stated exception, and the
 * last case shows why the random worlds never meet it.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { ResyncInfo } from '../../client/src/session';
import type { Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { applied, dedupeName, extractBook, hashStr, precheck, transform } from '@univer-collab/ot';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { LONG_NAME, WIDE_NAMES } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { Hub, MemoryStorage } from '../src/index';

/** dedupeName('P', 's2'): the name the later rename of s2 is given (03 T-P3) */
const P2 = 'P_0551';
const a: Op = { t: 'sheet.set', sheet: 's1', props: { name: 'P' } };
const b: Op = { t: 'sheet.set', sheet: 's2', props: { name: 'P' } };
const b1: Op = { t: 'sheet.set', sheet: 's2', props: { name: P2 } };

const asymmetric = (): Book => extractBook({ name: 'w', sheets: { s1: { name: P2 }, s2: { name: 'B' } }, sheetOrder: ['s1', 's2'] });
const documented = (): Book =>
    extractBook({ name: 'w', sheets: { s1: { name: 'A' }, s2: { name: 'B' }, s3: { name: P2 } }, sheetOrder: ['s1', 's2', 's3'] });

class Recording implements Storage {
    readonly appended: Entry[] = [];
    readonly inner = new MemoryStorage();
    load(u: string) { return this.inner.load(u); }
    create(u: string, s: StoredSnapshot) { return this.inner.create(u, s); }
    async append(u: string, e: Entry) {
        await this.inner.append(u, e);
        this.appended.push(JSON.parse(JSON.stringify(e)) as Entry);
    }
    saveSnapshot(u: string, s: StoredSnapshot) { return this.inner.saveSnapshot(u, s); }
}

/** A renames s1 to "P", B renames s2 to "P"; A's submit reaches the server first, then everything is delivered. */
async function race(start: () => Book) {
    const clock = new FakeClock();
    const storage = new Recording();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => start(), now: () => clock.t });
    const net = new Net(hub);
    const mk = (name: string) => {
        const editor = new ModelEditor(start());
        const tasks: (() => void)[] = [];
        let ids = 0;
        const session = new Session({
            unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (fn) => tasks.push(fn),
            newKey: () => `${name}.${ids++}`, firstSeq: () => 0,
        });
        const resyncs: ResyncInfo[] = [];
        session.on('resync', (i) => resyncs.push(i));
        session.start();
        return { session, editor, resyncs, drain: () => { while (tasks.length) tasks.shift()!(); } };
    };
    const A = mk('A');
    const B = mk('B');
    await net.settle();
    A.drain();
    B.drain();
    await net.settle();
    expect([A.session.phase, B.session.phase]).toEqual(['live', 'live']);
    expect(A.editor.local(a)).toBe(null);
    expect(B.editor.local(b)).toBe(null);
    A.drain();
    B.drain();
    const la = net.live('A')[0]!;
    const lb = net.live('B')[0]!;
    while (await net.stepUp(la));
    while (await net.stepUp(lb));
    for (let i = 0; i < 5; i++) {
        await net.settle();
        A.drain();
        B.drain();
    }
    await net.settle();
    const room = await (hub as unknown as { rooms: Map<string, Promise<{ digest(): string } | null>> }).rooms.get('doc');
    const names = (book: Book) => book.order.map((id) => `${id}:${String(book.sheets.get(id)!.props.name)}`);
    return {
        stored: storage.appended.map((e) => e.ops),
        digests: [A.editor.digest(), B.editor.digest(), room!.digest()],
        names: [names(A.editor.book), names(B.editor.book)],
        A: A.resyncs.map((r) => r.reason),
        B: B.resyncs.map((r) => ({ reason: r.reason, detail: r.detail, discarded: r.discarded, uncertain: r.uncertain })),
        phases: [A.session.phase, B.session.phase],
    };
}

const failed = { reason: 'apply-failed', detail: 'remote operation sheet.set is not valid here: sheet name already in use' };

describe('SR2-A1 / 10 LIM-18 / 03 §8 Q3-2: a deduplicated name that is already taken', () => {
    it('the name is the one 03 T-P3 gives', () => {
        expect(dedupeName('P', 's2')).toBe(P2);
    });

    it('the asymmetric case at the transform: b1 passes on S·a, a1 fails on S·b', () => {
        const S = asymmetric();
        expect([precheck(S, a), precheck(S, b)]).toEqual([null, null]);
        const r = transform(a, b);
        expect(r.conflict).toBeUndefined();
        expect(r.b1).toEqual([b1]);
        expect(r.a1).toEqual([b1, a]);
        const first = (state: Book, ops: Op[]) => ops.map((op, i) => precheck(applied(state, ops.slice(0, i)), op)).find((x) => x !== null) ?? null;
        expect({ b1: first(applied(S, [a]), r.b1!), a1: first(applied(S, [b]), r.a1!) }).toEqual({ b1: null, a1: 'sheet name already in use' });
    });

    it('the documented case: the server stores only the first rename; the later writer resyncs with apply-failed and reports its rename discarded', async () => {
        const r = await race(documented);
        expect(r.stored).toEqual([[a]]);
        expect(r.A).toEqual([]);
        // the rename is reported in the form the transform gave it (07 §8.3)
        expect(r.B).toEqual([{ ...failed, discarded: [b1], uncertain: [] }]);
        expect(r.names).toEqual([['s1:P', 's2:B', `s3:${P2}`], ['s1:P', 's2:B', `s3:${P2}`]]);
        expect(new Set(r.digests).size).toBe(1);
        expect(r.phases).toEqual(['live', 'live']);
    });

    it('the asymmetric case: the server commits the later changeset as the deduplicated rename; its writer still resyncs with apply-failed and discards nothing', async () => {
        const r = await race(asymmetric);
        expect(r.stored).toEqual([[a], [b1]]);
        expect(r.A).toEqual([]);
        expect(r.B).toEqual([{ ...failed, discarded: [], uncertain: [] }]);
        // the same document as when the name is free: the later rename keeps its deduplicated name
        expect(r.names).toEqual([['s1:P', `s2:${P2}`], ['s1:P', `s2:${P2}`]]);
        expect(new Set(r.digests).size).toBe(1);
        expect(r.phases).toEqual(['live', 'live']);
    });

    it('the random worlds never meet it: no generated name is a deduplicated one, and the default sheet ids give different suffixes', () => {
        // a taken deduplicated name is either a name of the pools (packages/testkit/src/gen.ts: NAMES, WIDE_NAMES,
        // the initial "Tab<n>", and the Univer simulation's POOL_NAMES and "N<nn>"), none of which ends in "_" and four
        // hex digits, or another deduplicated name, given to another sheet id with the same four digits
        const suffix = /_[0-9a-f]{4}$/;
        expect(['Sheet1', 'Data', 'Plan', LONG_NAME, 'Tab1', 'Tab2', 'Tab3', ...WIDE_NAMES].filter((n) => suffix.test(n))).toEqual([]);
        // the default profile's ids (genBook's s1-s3, NEW_SHEET_IDS), which the model simulations use
        const ids = ['s1', 's2', 's3', 'n1', 'n2', 'n@*!'];
        expect(new Set(ids.map((id) => hashStr(id).slice(0, 4))).size).toBe(ids.length);
    });
});
