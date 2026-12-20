/**
 * Family work-meter (R3P-3, R4P-A4, R5P-A1): what the session does for one frame or one timer is bounded by its own
 * meters, deterministically (transform work units, 05 REQ-P25, and the session's clock), not by time measured.
 *
 * - W1, 07 REQ-C35 (R3P-3): a remote entry against local unconfirmed changes is given up (`too-much-work`, a resync)
 *   exactly when transforming the changeset in flight and then the buffer against it would take more than
 *   MAX_TRANSFORM_WORK in all, as `transformSeq` (the reference, with the same budget passed on) counts it.
 * - W2, 07 REQ-C39 / REQ-C40 (R4P-A4, R5P-A1): a catch-up goes in slices: with CATCHUP_SLICE_WORK 0 (and local changes,
 *   so that every entry costs work) or with CATCHUP_SLICE_MS 0, one frame or one timer applies at most one remote entry
 *   to the editor; frames that arrive meanwhile wait their turn; a connection that breaks in the middle leaves nothing of
 *   its catch-up behind; the session ends in step, never resyncing as if the history did not fit together (`protocol`).
 * - W3, 07 REQ-C40 / REQ-C29 (R4P-A4): an error the server sent (VERSION, AUTH, NOT_FOUND, scripted on A's connection)
 *   while a catch-up was unfinished waits its turn, and is heard (the session stops with that code) also when the
 *   connection closes before its turn came; every account kept.
 *
 * Generator: W1 the budget (below every transform's work, or across the range of the two transforms' work), A's
 * changes (cell writes of 1 to 30 cells, row or column inserts; sent or held, or all held so that the changeset in flight
 * and the buffer are both there), 1 to 3 remote entries; W2/W3 slicing by work or by time, 2 to 10 entries behind, 1 to 3
 * local edits, what happens during the catch-up (W2: remote edits, frames, timers, cuts, edits; W3: 0 to 2 slices
 * before the close).
 *
 * The white-box part (said so in the batch record): W1 reads the session's changeset in flight and buffer when an entry
 * arrives (a wrapper of its `onEntry` on the instance), to give the reference what the session transforms; W3 reads
 * whether its catch-up is unfinished (for the generator check only).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { type Op, transformSeq } from '@univer-collab/ot';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { SHEET, World } from './world';

const SEED = propsSeed(20271212);
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

type Local = { k: 'cols' | 'rows'; at: number } | { k: 'cells'; n: number };
const localArb: fc.Arbitrary<Local> = fc.oneof(
    fc.record({ k: fc.constantFrom<'cols' | 'rows'>('cols', 'rows'), at: fc.integer({ min: 0, max: 5 }) }),
    fc.record({ k: fc.constant<'cells'>('cells'), n: fc.integer({ min: 1, max: 30 }) }),
);
const localOp = (l: Local, mark: string): Op => (l.k === 'cells'
    ? { t: 'cells.set', sheet: SHEET, cells: Object.fromEntries(Array.from({ length: Math.ceil(l.n / 6) }, (_, r) => [r, Object.fromEntries(Array.from({ length: Math.min(6, l.n - r * 6) }, (_, c) => [c, { c: { v: r === 0 && c === 0 ? mark : 'x', t: 1 } }]))])) }
    : { t: l.k === 'cols' ? 'cols.insert' : 'rows.insert', sheet: SHEET, at: l.at, n: 1 }) as unknown as Op;
const remoteOp = (n: number, k: number): Op => (k === 0
    ? { t: 'cells.set', sheet: SHEET, cells: Object.fromEntries(Array.from({ length: Math.ceil(n / 6) }, (_, r) => [r, Object.fromEntries(Array.from({ length: Math.min(6, n - r * 6) }, (_, c) => [c, { c: { v: 'r', t: 1 } }]))])) }
    : { t: k === 1 ? 'rows.insert' : 'cols.insert', sheet: SHEET, at: n % 6, n: 1 + (n % 3) }) as unknown as Op;

describe('session work meter', () => {
    it('W1: a remote entry is given up exactly when the reference transform of the local changes against it exceeds the budget', async () => {
        // the budget: below every transform's work (about 500 units at least for these operations), or across the range of
        // the changeset in flight's and the buffer's work (about 500 to 2 000 each), so that the entry is given up at the
        // first transform, at the second, or not at all
        await checkAsync(SEED, 1200, fc.asyncProperty(
            fc.oneof(fc.integer({ min: 0, max: 400 }), fc.integer({ min: 400, max: 4_000 }), fc.integer({ min: 400, max: 4_000 })),
            fc.array(fc.tuple(localArb, fc.boolean()), { minLength: 1, maxLength: 8 }),
            // nothing reaches the server: the changeset in flight and the buffer are both there when the remote entry comes
            fc.boolean(),
            fc.array(fc.tuple(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 2 })), { minLength: 1, maxLength: 3 }),
            async (budget, locals, hold, remotes) => {
                const w = new World({ peer: true, schedule: 'sync', limits: { MAX_TRANSFORM_WORK: budget } });
                await w.begin();
                const s = w.session as unknown as { onEntry: (e: { rev: number; client: string; ops: Op[] }) => void; inflight: { ops: Op[] } | null; buffer: Op[]; serverRev: number; client: string; reason?: string };
                const verdicts: { want: boolean; got: boolean; work: string }[] = [];
                const onEntry = s.onEntry;
                s.onEntry = function (e) {
                    const fresh = e.rev === s.serverRev + 1 && e.client !== s.client && s.reason === undefined && w.editor.failure === null;
                    const inflight = s.inflight ? copy(s.inflight.ops) : null;
                    const buffer = [...copy(s.buffer), ...copy((w.editor as unknown as { pending: Op[] }).pending)];
                    onEntry.call(this, e);
                    if (!fresh) return;
                    let left = budget;
                    let remote = copy(e.ops);
                    let want = false;
                    const work: number[] = [];
                    if (inflight) {
                        const r = transformSeq(remote, inflight, left);
                        work.push(r.work);
                        if (r.exceeded) want = true;
                        else if (r.conflict) return;
                        else {
                            left -= r.work;
                            remote = r.A1;
                        }
                    }
                    if (!want && buffer.length) {
                        const r = transformSeq(remote, buffer, left);
                        work.push(r.work);
                        if (r.exceeded) want = true;
                        else if (r.conflict) return;
                    }
                    verdicts.push({ want, got: s.reason === 'too-much-work', work: `${show(work)} of ${budget}` });
                };
                // A's changes: the first goes in flight, the rest wait in the buffer; one that is not held reaches the server
                for (const [l, held] of locals) {
                    w.editWith((m) => localOp(l, m));
                    if (!held && !hold) await w.up(1);
                }
                for (const [n, k] of remotes) await w.peerOp(remoteOp(n, k));
                await w.down(20);
                await w.finish();
                for (const v of verdicts) holds(v.want === v.got, 'REQ-C35', () => `the reference ${v.want ? 'exceeds' : 'stays within'} the budget (work ${v.work}), the session ${v.got ? 'gave the entry up' : 'took it'}`);
            },
        ));
    }, 120_000);

    it('W2: a catch-up goes in slices of at most one entry per frame or timer, frames wait their turn, and a broken one leaves nothing behind', async () => {
        await checkAsync(SEED + 1, 1500, fc.asyncProperty(
            fc.constantFrom<'work' | 'time'>('work', 'time'),
            fc.integer({ min: 2, max: 10 }),
            fc.integer({ min: 1, max: 3 }),
            fc.array(fc.constantFrom('peer', 'down', 'fire', 'cut', 'edit'), { maxLength: 12 }),
            async (by, behind, edits, during) => {
                const limits = by === 'work' ? { CATCHUP_SLICE_WORK: 0, CATCHUP_SLICE_MS: 2 ** 31 } : { CATCHUP_SLICE_WORK: 2 ** 31, CATCHUP_SLICE_MS: 0 };
                const w = new World({ peer: true, limits, backoff: { minMs: 250, maxMs: 1_000 } });
                await w.begin();
                await w.cut();
                for (let i = 0; i < behind; i++) await w.peerEdit(i);
                for (let i = 0; i < edits; i++) w.edit();
                // reconnect: open, hello, welcome with the entries A missed
                for (let i = 0; i < 6 && w.net.live('A').length === 0; i++) await w.advance(500);
                await w.down(1);
                await w.up(4);
                for (const d of during) {
                    if (d === 'peer') await w.peerEdit(behind + 1);
                    else if (d === 'down') await w.down(1);
                    else if (d === 'fire') await w.fireNext();
                    else if (d === 'cut') await w.cut();
                    else w.edit();
                }
                const healed = await w.heal(30, true, true, 1_000);
                const step = healed ? await w.inStep() : 'not healed';
                const most = Math.max(0, ...w.appliesIn.values());
                const reasons = [...w.resyncReasons];
                await w.finish();
                holds(most <= 1, 'REQ-C39', () => `one frame or timer applied ${most} entries in a catch-up sliced by ${by}`);
                holds(!reasons.includes('protocol'), 'REQ-C40,INV-13', () => `resynced for ${show(reasons)}`);
                holds(step === null, 'REQ-C39,INV-1', () => `${step}`);
                holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
            },
        ));
    }, 120_000);

    it('W3: an error the server sent while a catch-up was unfinished is heard, also when the connection closes before its turn', async () => {
        let all = 0;
        let waiting = 0;
        await checkAsync(SEED + 2, 600, fc.asyncProperty(
            fc.constantFrom<'work' | 'time'>('work', 'time'),
            fc.integer({ min: 2, max: 10 }),
            fc.integer({ min: 1, max: 3 }),
            fc.constantFrom('VERSION', 'AUTH', 'NOT_FOUND'),
            // slices that go on (timers fired) between the error and the close
            fc.integer({ min: 0, max: 2 }),
            async (by, behind, edits, code, fired) => {
                const limits = by === 'work' ? { CATCHUP_SLICE_WORK: 0, CATCHUP_SLICE_MS: 2 ** 31 } : { CATCHUP_SLICE_WORK: 2 ** 31, CATCHUP_SLICE_MS: 0 };
                const w = new World({ peer: true, limits, backoff: { minMs: 250, maxMs: 1_000 } });
                await w.begin();
                await w.cut();
                for (let i = 0; i < behind; i++) await w.peerEdit(i);
                for (let i = 0; i < edits; i++) w.edit();
                // reconnect: the connection opens, the hello goes up, the welcome with the entries A missed comes down
                for (let i = 0; i < 6 && w.net.live('A').length === 0; i++) await w.advance(500);
                await w.down(1);
                await w.up(1);
                await w.down(1);
                if (w.session.phase === 'closed' || w.linkA()?.alive !== true) return w.finish();
                all++;
                // white-box: the catch-up the welcome began is unfinished (its next slice waits for a timer): the error waits
                // behind it (REQ-C40)
                if ((w.session as unknown as { catchup: unknown }).catchup !== null) waiting++;
                await w.frame(JSON.stringify({ type: 'error', code, msg: 'stop (the property)', fatal: false }));
                for (let i = 0; i < fired; i++) await w.fireNext();
                await w.cut();
                await w.heal(20, true, true, 4_000);
                const phase: string = (w.session as { phase: string }).phase;
                const stopped = w.views[1].stopped.map((x) => x.code);
                await w.finish();
                holds(phase === 'closed' && stopped.length === 1 && stopped[0] === code, 'REQ-C40,REQ-C29', () => `the server's ${code}, sent ${fired} slice(s) before the connection closed, left the session ${phase} with stopped events ${show(stopped)}`);
                holds(w.accounts() === null, 'INV-10,REQ-C29', () => `${w.accounts()}`);
            },
        ));
        holds(waiting * 2 >= all, 'generator', () => `the error waited behind a catch-up in only ${waiting} of ${all} worlds`);
    }, 120_000);
});
