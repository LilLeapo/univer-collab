/**
 * A changeset's original frame, sent again, is never committed twice, across restarts that widen or narrow the window
 * of what can be sent again (family "dedup": RWP2-A1).
 *
 * - LD1, 05 REQ-P76 (1), REQ-P4, 06 REQ-S12, REQ-S6 step 4b, 08 INV-6: a document written by an honest writer that
 *   stays (based on the latest revision every time) and by writers that commit one to three changesets each and leave,
 *   on one storage over one to three runs of the hub (a restart with SNAPSHOT_EVERY and MAX_BEHIND drawn afresh: wider,
 *   narrower or the same), where the exact frames of the writers that left are sent again under their keys, on new
 *   connections, at the start of a later run or after more commits: the stored log never holds one client's changeset
 *   (client, seq) twice; an answer to a frame sent again is never an `ack` of a revision other than the one its
 *   changeset was committed at; the honest writers are never refused.
 *
 * Writers never reuse a sequence number (a key holder that writes something new numbers it afresh: 05 REQ-P76, not a
 * frame sent again). Generated: the runs (each run's SNAPSHOT_EVERY 1–4 and MAX_BEHIND 1–3 or 100), the writers of each
 * run (key, changesets), the honest writer's commits after them, which recorded frames are sent again and when.
 *
 * Harness: real `Hub`s over one recorded `MemoryStorage` (its `append` wrapped on the instance to record what is stored),
 * connections of the hub batch's `wire` (in-memory, the test writes every frame); no session, no clock but `now: () => 0`.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { ServerMessage } from '@univer-collab/protocol';
import { book } from '../../../ot/test/helpers';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { Hub, MemoryStorage } from '../../src/index';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';

const SEED = propsSeed(20271431);
const ROWS = 40;
const COLS = 4;

interface Run {
    snapshotEvery: number;
    maxBehind: number;
    /** frames of earlier writers sent again at the start of the run (indexes into what was recorded) */
    early: number[];
    writers: { key: number; submits: number }[];
    honest: number;
    late: number[];
}

const runArb: fc.Arbitrary<Run> = fc.record({
    snapshotEvery: fc.integer({ min: 1, max: 4 }),
    maxBehind: fc.oneof({ weight: 2, arbitrary: fc.integer({ min: 1, max: 3 }) }, { weight: 1, arbitrary: fc.constant(100) }),
    early: fc.array(fc.nat(20), { maxLength: 3 }),
    writers: fc.array(fc.record({ key: fc.integer({ min: 0, max: 2 }), submits: fc.integer({ min: 1, max: 3 }) }), { minLength: 0, maxLength: 2 }),
    honest: fc.oneof({ weight: 1, arbitrary: fc.integer({ min: 0, max: 2 }) }, { weight: 3, arbitrary: fc.integer({ min: 3, max: 8 }) }),
    late: fc.array(fc.nat(20), { maxLength: 2 }),
});

interface Stored {
    rev: number;
    client: string;
    seq: number;
}

const cellOp = (mark: string, n: number): Op => ({ t: 'cells.set', sheet: 's1', cells: { [n % ROWS]: { [n % COLS]: { c: { v: mark, t: 1 } } } } }) as unknown as Op;
const answer = (f: ServerMessage): string | null => (f.type === 'ack' ? `ack ${f.seq}@${f.rev}` : f.type === 'reject' ? `reject ${f.seq} ${f.code}` : null);

describe('late: a frame sent again is committed once, whatever the restarts did to the window', () => {
    it('LD1: no changeset of a client is stored twice; an answer to a frame sent again acks no other revision', async () => {
        await checkAsync(SEED, 1500, fc.asyncProperty(fc.array(runArb, { minLength: 2, maxLength: 3 }), async (runs) => {
            const storage = new MemoryStorage();
            const stored: Stored[] = [];
            const append = storage.append.bind(storage);
            storage.append = async (unit, entry) => {
                await append(unit, entry);
                stored.push({ rev: entry.rev, client: entry.client, seq: entry.seq });
            };
            const head = (): number => stored.at(-1)?.rev ?? 0;
            const seqs = new Map<string, number>();
            const nextSeq = (key: string): number => {
                const n = (seqs.get(key) ?? 0) + 1;
                seqs.set(key, n);
                return n;
            };
            // the frames of writers that left: key, text, seq, the revision it was committed at
            const recorded: { key: string; raw: string; seq: number; rev: number }[] = [];
            const resent: { key: string; seq: number; rev: number; answers: string[] }[] = [];
            const refusedHonest: string[] = [];
            let conn = 0;
            let marks = 0;
            let hub: Hub | null = null;
            const open: Wire[] = [];
            const connect = async (h: Hub, key: string): Promise<Wire> => {
                const w = wire(h, `${key}#${++conn}`);
                open.push(w);
                await w.peer.message(helloFrame(key, { conn, families: [] }));
                await flushAll(1);
                return w;
            };
            const leave = async (w: Wire): Promise<void> => {
                const i = open.indexOf(w);
                if (i >= 0) open.splice(i, 1);
                await w.peer.closed();
            };
            /** an honest submit (based on the latest revision); the answer */
            const submit = async (w: Wire, key: string): Promise<{ raw: string; seq: number; said: string | null }> => {
                const seq = nextSeq(key);
                const raw = submitFrame(seq, head(), [cellOp(`${key}:${++marks}`, marks)]);
                const from = w.frames.length;
                await w.peer.message(raw);
                await flushAll(1);
                const said = w.frames.slice(from).map(answer).find((x) => x !== null && (x.startsWith(`ack ${seq}@`) || x.startsWith(`reject ${seq} `))) ?? null;
                return { raw, seq, said };
            };
            const resend = async (h: Hub, i: number): Promise<void> => {
                if (recorded.length === 0) return;
                const r = recorded[i % recorded.length]!;
                const w = await connect(h, r.key);
                const from = w.frames.length;
                await w.peer.message(r.raw);
                await flushAll(1);
                resent.push({ key: r.key, seq: r.seq, rev: r.rev, answers: w.frames.slice(from).map(answer).filter((x): x is string => x !== null) });
                await leave(w);
            };
            try {
                for (const run of runs) {
                    for (const w of [...open]) await leave(w);
                    if (hub) await hub.close();
                    const h = new Hub({ anonymousWriters: true, storage, create: () => book(1, ROWS, COLS), room: { clientId: (key: string) => key, limits: { SNAPSHOT_EVERY: run.snapshotEvery, MAX_BEHIND: run.maxBehind } }, now: () => 0 });
                    hub = h;
                    const b = await connect(h, 'b');
                    for (const i of run.early) await resend(h, i);
                    for (const x of run.writers) {
                        const key = `x${x.key}`;
                        const w = await connect(h, key);
                        for (let i = 0; i < x.submits; i++) {
                            const s = await submit(w, key);
                            if (s.said?.startsWith('ack ')) recorded.push({ key, raw: s.raw, seq: s.seq, rev: Number(s.said.split('@')[1]) });
                            else refusedHonest.push(`${key} seq ${s.seq}: ${s.said}`);
                        }
                        await leave(w);
                    }
                    for (let i = 0; i < run.honest; i++) {
                        const s = await submit(b, 'b');
                        if (!s.said?.startsWith('ack ')) refusedHonest.push(`b seq ${s.seq}: ${s.said}`);
                    }
                    for (const i of run.late) await resend(h, i);
                }
            } finally {
                for (const w of [...open]) await leave(w);
                if (hub) await hub.close();
            }
            const twice = new Map<string, number[]>();
            for (const e of stored) twice.set(`${e.client}/${e.seq}`, [...(twice.get(`${e.client}/${e.seq}`) ?? []), e.rev]);
            const dup = [...twice].filter(([, revs]) => revs.length > 1);
            holds(dup.length === 0, 'REQ-P76,REQ-S12,INV-6', () => `the stored log holds a client's changeset more than once: ${show(dup)} (frames sent again and their answers: ${show(resent)})`);
            const wrong = resent.filter((r) => r.answers.some((a) => a.startsWith(`ack ${r.seq}@`) && a !== `ack ${r.seq}@${r.rev}`));
            holds(wrong.length === 0, 'REQ-P76,REQ-P4', () => `a frame sent again was acked at another revision than its changeset's: ${show(wrong)}`);
            holds(refusedHonest.length === 0, 'REQ-S6', () => `an honest writer (based on the latest revision) was refused: ${show(refusedHonest)}`);
        }));
    }, 600_000);
});
