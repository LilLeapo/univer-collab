/**
 * Family client-id (R1P-6, R11P-B6, R12P-B8, R13P-QB4, R2S-2, R2S-8, R6T-B2): the key a session proves itself with, and the
 * client id the server derives from it.
 *
 * - K1, 07 REQ-C66 / REQ-C70 / REQ-C77: the default keys of one process are distinct and are ids, whatever the random
 *   sources give (crypto's getRandomValues that throws, fills nothing or the same bytes every time; randomUUID that throws,
 *   gives the same id, one too long for the count, no string; Math.random that throws, gives NaN or a constant) and
 *   whatever somebody else writes into the shared count on `globalThis` between them (no count, a fraction, NaN, the
 *   largest safe integers, the count as it was); a source that filled nothing is no source; a session without `newKey`
 *   is made and started without a throw (its default key passes its own check).
 * - K2, 07 REQ-C70 (R12P-B8): two copies of the session module in one process (two bundles) never give one key twice.
 * - K3, 07 REQ-C18 / REQ-C21 / REQ-C54, 08 INV-10 (R1P-6, R2S-2, R2S-8): two sessions that share a key (each numbering its
 *   changesets from its own start, the higher numbers arriving first or later), with edits both ways and cuts: every edit
 *   of A's keeps one account, A comes back in step under a key of its own, and it never resyncs as if the history had
 *   a conflict (`conflict`, `apply-failed`): a changeset sent under an id given up is never laid on the edit as somebody
 *   else's.
 * - K5, 07 REQ-C18 / REQ-C21 / REQ-C16, 08 INV-10 (R1P-6, R2S-2, R2S-8): a second session with A's key starts at any
 *   step (its hello pushes A's connection out: REPLACED, perhaps with a changeset in flight that becomes an orphan),
 *   commits under its own numbering (from 0 or 100, A's from 0, 50 or 1000) and leaves after a while, or stays: every edit
 *   of A's keeps one account (an orphan is never resent and committed twice), A comes back in step under a key of its
 *   own, and never resyncs for `conflict` or `apply-failed`.
 * - K4, 07 REQ-C54 (R6T-B2): acknowledgements whose hash differs from the history's, as often as the generator likes,
 *   never end the session: each one renews the key without counting it and resyncs (`diverged`).
 */
import { describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { emptyBook } from '@univer-collab/ot';
import { isId } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show, total } from '../../../testkit/src/props/harness';
import { FakeClock } from '../../../testkit/src/net';
import { ModelEditor, Session, type WireHandlers } from '../../src/index';
import { doStep, planArb, play, stepsArb, verdict, type Weights } from './drive';
import { SITES, World } from './world';

const SEED = propsSeed(20271208);
const KEYS_MADE = Symbol.for('@univer-collab/client: default keys made');

type Grv = 'real' | 'zeros' | 'throws' | 'constant' | 'absent';
type Uuid = 'real' | 'constant' | 'long' | 'number' | 'throws' | 'absent';
type Rnd = 'real' | 'constant' | 'nan' | 'throws';
type Preset = 'keep' | 'garbage' | 'fraction' | 'nan' | 'safe-2' | 'safe-1' | 'negative' | 'restore';

/** runs `f` with crypto and Math.random replaced as told; puts them back */
async function withSources<T>(grv: Grv, uuid: Uuid, long: number, rnd: Rnd, f: () => Promise<T> | T): Promise<T> {
    const g = globalThis as unknown as Record<string, unknown>;
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const real = globalThis.crypto;
    const random = Math.random;
    const fake: Record<string, unknown> = {};
    if (grv !== 'absent') fake.getRandomValues = (a: Uint8Array) => {
        if (grv === 'throws') throw new Error('no randomness (the property)');
        if (grv === 'constant') a.fill(0x11);
        if (grv === 'real') real.getRandomValues(a);
        return a;
    };
    if (uuid !== 'absent') fake.randomUUID = () => {
        if (uuid === 'throws') throw new Error('no uuid (the property)');
        if (uuid === 'constant') return 'uuid-0';
        if (uuid === 'long') return 'u'.repeat(long);
        if (uuid === 'number') return 5;
        return real.randomUUID();
    };
    Object.defineProperty(globalThis, 'crypto', { value: fake, configurable: true, writable: true });
    if (rnd !== 'real') Math.random = () => {
        if (rnd === 'throws') throw new Error('no Math.random (the property)');
        return rnd === 'nan' ? Number.NaN : 0.5;
    };
    try {
        return await f();
    } finally {
        if (desc) Object.defineProperty(globalThis, 'crypto', desc);
        else delete g.crypto;
        Math.random = random;
    }
}

/** the key a session of `S` without `newKey` says hello with; a session without `newKey` that cannot be made or started
 * (its own check refusing the key it made itself) has a default key that is no id (REQ-C70) */
function defaultKey(S: typeof Session): string {
    let h: WireHandlers | null = null;
    const sent: string[] = [];
    total('REQ-C70,REQ-C66', 'a session without newKey (made, started, opened, closed)', () => {
        const s = new S({ unit: 'doc', editor: new ModelEditor(emptyBook()), clock: new FakeClock(), firstSeq: () => 0, connect: (x) => {
            h = x;
            return { send: (raw) => void sent.push(raw), close: () => {} };
        } });
        s.start();
        (h as WireHandlers | null)?.open();
        s.close();
    });
    const hello = sent.map((raw) => JSON.parse(raw) as { type: string; key?: unknown }).find((m) => m.type === 'hello');
    return String(hello?.key);
}

const sourcesArb = fc.record({
    grv: fc.constantFrom<Grv>('real', 'zeros', 'throws', 'constant', 'absent'),
    uuid: fc.constantFrom<Uuid>('real', 'constant', 'long', 'number', 'throws', 'absent'),
    long: fc.constantFrom(63, 64, 65, 120, 127, 128, 200),
    rnd: fc.constantFrom<Rnd>('real', 'constant', 'nan', 'throws'),
});

describe('session client id', () => {
    it('K1: default keys are distinct ids whatever the random sources give and whatever is written into the shared count', async () => {
        await checkAsync(SEED, 400, fc.asyncProperty(sourcesArb, fc.array(fc.constantFrom<Preset>('keep', 'keep', 'garbage', 'fraction', 'nan', 'safe-2', 'safe-1', 'negative', 'restore'), { minLength: 2, maxLength: 7 }), async ({ grv, uuid, long, rnd }, presets) => {
            const g = globalThis as unknown as Record<symbol, unknown>;
            const had = Object.getOwnPropertyDescriptor(globalThis, KEYS_MADE);
            try {
                const keys = await withSources(grv, uuid, long, rnd, () => {
                    const out: string[] = [];
                    let valid = typeof g[KEYS_MADE] === 'number' ? (g[KEYS_MADE] as number) : 0;
                    for (const p of presets) {
                        if (p === 'garbage') g[KEYS_MADE] = 'x';
                        else if (p === 'fraction') g[KEYS_MADE] = 1.5;
                        else if (p === 'nan') g[KEYS_MADE] = Number.NaN;
                        else if (p === 'safe-2') g[KEYS_MADE] = Math.max(valid, Number.MAX_SAFE_INTEGER - 2);
                        // a count is only ever written forward (another copy of the module counting on); one written back is
                        // two copies that gave the same keys, which no count can tell apart (10 LIM-104)
                        else if (p === 'safe-1') g[KEYS_MADE] = Math.max(valid, Number.MAX_SAFE_INTEGER - 1);
                        else if (p === 'negative') g[KEYS_MADE] = -1;
                        else if (p === 'restore') g[KEYS_MADE] = valid;
                        out.push(defaultKey(Session));
                        const now = g[KEYS_MADE];
                        if (typeof now === 'number' && Number.isSafeInteger(now) && now > valid) valid = now;
                    }
                    return out;
                });
                for (const k of keys) holds(isId(k), 'REQ-C70,REQ-C66', () => `the default key ${show(k)} is no id (${grv}, ${uuid} ${long}, ${rnd})`);
                holds(new Set(keys).size === keys.length, 'REQ-C70,REQ-C77', () => `default keys repeat: ${show(keys)} (${grv}, ${uuid} ${long}, ${rnd}, ${show(presets)})`);
                if (grv === 'zeros') for (const k of keys) holds(!k.startsWith('0'.repeat(48)), 'REQ-C66', () => `the key ${k} came from a getRandomValues that filled nothing`);
            } finally {
                if (had) Object.defineProperty(globalThis, KEYS_MADE, had);
                else delete g[KEYS_MADE];
            }
        }));
    }, 120_000);

    it('K2: two copies of the session module in one process never give one key twice', async () => {
        await checkAsync(SEED + 1, 40, fc.asyncProperty(sourcesArb, fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }), async ({ grv, uuid, long, rnd }, which) => {
            vi.resetModules();
            const one = (await import('../../src/session')).Session;
            vi.resetModules();
            const two = (await import('../../src/session')).Session;
            const keys = await withSources(grv, uuid, long, rnd, () => which.map((w) => defaultKey(w ? one : two)));
            holds(new Set(keys).size === keys.length, 'REQ-C70', () => `two module copies gave one key twice: ${show(keys)} (${grv}, ${uuid}, ${rnd})`);
        }));
    }, 120_000);

    it('K3: two sessions sharing a key keep every account of A, and A comes back in step under a key of its own', async () => {
        const weights: Weights = { edit: 6, up: 4, down: 5, tasks: 3, peer: 5, cut: 2, fire: 1, advance: 1, protocol: 1 };
        await checkAsync(SEED + 2, 2500, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 30 }, hooks: { max: 0 }, extras: false }), fc.constantFrom(0, 50, 1000), fc.constantFrom(0, 100), async (plan, a, b) => {
            const p = await play({ ...plan, peer: true }, { peerKey: 'A', firstSeqs: [a, b], backoff: { minMs: 250, maxMs: 1_000 } });
            const bad = p.w.resyncReasons.filter((r) => r === 'conflict' || r === 'apply-failed');
            holds(bad.length === 0, 'REQ-C18,INV-13', () => `resynced for ${show(bad)} (all ${show(p.w.resyncReasons)})`);
            verdict(p, { accounts: 'INV-10,REQ-C18,REQ-C21', step: 'REQ-C18,INV-1' });
        }));
    }, 120_000);

    it('K5: a session whose key another one uses for a while (and leaves) keeps every account, and comes back in step under a key of its own', async () => {
        // B shares A's key; it starts before step `from` (its hello pushes A's connection out: REPLACED), edits and commits
        // under its own numbering, and closes after `stay` steps (or never): A's changesets in flight then become orphans,
        // or A comes back after B has gone and the server's last seq for the key is B's (above or below A's own)
        const weights: Weights = { edit: 6, up: 4, down: 5, tasks: 3, peer: 5, cut: 2, fire: 2, advance: 1 };
        await checkAsync(SEED + 4, 2000, fc.asyncProperty(stepsArb(weights, { min: 4, max: 28 }), fc.integer({ min: 0, max: 10 }), fc.option(fc.integer({ min: 1, max: 12 }), { nil: null }), fc.constantFrom(0, 50, 1000), fc.constantFrom(0, 100), fc.constantFrom<'deferred' | 'sync'>('deferred', 'sync'), async (steps, from, stay, a, b, schedule) => {
            const w = new World({ peer: true, peerKey: 'A', firstSeqs: [a, b], schedule, backoff: { minMs: 250, maxMs: 1_000 } });
            // white-box: the world's second session, held back (its `peer` field emptied) until the property starts it
            const B = w.peer!;
            w.peer = null;
            await w.begin();
            for (const [i, s] of steps.entries()) {
                if (i === from) {
                    w.peer = B;
                    B.session.start();
                    await w.settleAll();
                }
                if (stay !== null && i === from + stay && w.peer) {
                    B.session.close();
                    w.peer = null;
                    await w.settleAll();
                }
                await doStep(w, s);
            }
            const healed = await w.heal(40, true, true, 1_000);
            const open = w.session.phase !== 'closed';
            const step = healed && open ? await w.inStep() : null;
            await w.finish();
            B.session.close();
            const bad = w.resyncReasons.filter((r) => r === 'conflict' || r === 'apply-failed');
            holds(bad.length === 0, 'REQ-C18,REQ-C16,INV-13', () => `resynced for ${show(bad)} (all ${show(w.resyncReasons)})`);
            verdict({ w, healed, open, step, presence: null }, { accounts: 'INV-10,REQ-C18,REQ-C21,REQ-C16', step: 'REQ-C18,INV-1' });
        }));
    }, 120_000);

    it('K4: acknowledgements with another hash never end the session', async () => {
        await checkAsync(SEED + 3, 300, fc.asyncProperty(fc.integer({ min: 3, max: 8 }), fc.boolean(), async (times, peer) => {
            const w = new World({ peer, backoff: { minMs: 250, maxMs: 1_000 } });
            await w.begin();
            let tampered = 0;
            for (let i = 0; i < times * 3 && tampered < times; i++) {
                w.edit();
                w.runTasks();
                await w.up(4);
                const had = w.linkA()?.down.some((d) => d.kind === 'frame' && d.raw.startsWith('{"type":"ack"'));
                w.tamperAck();
                if (had) tampered++;
                await w.heal(12, false, true, 1_000);
            }
            const phase = w.session.phase;
            const stopped = w.views[1].stopped.length;
            const reasons = [...w.resyncReasons];
            await w.finish();
            holds(phase !== 'closed' && stopped === 0, 'REQ-C54', () => `${tampered} acks with another hash ended the session (${phase}, resyncs ${show(reasons)})`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
        }));
    }, 120_000);
});
