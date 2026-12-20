/**
 * Family frame-limit (R2Q-05#2, R2Q-07#2, R4A-B9, R6P-B4): the session never writes what its limits do not let through,
 * and never gives up an edit that fits once split.
 *
 * - F1, 07 REQ-C23 / REQ-C30 / REQ-C36 / REQ-C45, INV-13 (R2Q-05#2, R4A-B9, R6P-B4): with edits of every size (cell
 *   writes of 1 to 40 cells, a single cell larger than a frame, row and column property writes over hundreds of rows, runs
 *   of up to 30 row removals that fill a changeset), remote row and column inserts that lengthen the changeset in flight
 *   (a removal split around an insert), and cuts that make the session send it again after a catch-up: every frame the
 *   session writes is at most MAX_FRAME_CHARS; every changeset's operations are at most MAX_CHANGESET_CHARS unless it is
 *   one operation the session cannot split (a single cell, a single line, any other kind); an edit is given up
 *   (TOO_LARGE) only when a piece of it that cannot be split (one cell, one line) is too large for a frame; every account
 *   holds and the session ends in step.
 * - F2, 07 REQ-C27 point 1 (R2Q-07#2): setPresence refuses exactly the states whose text, or the canonical text the server
 *   measures, is longer than MAX_PRESENCE_CHARS (a state the server would refuse, and refuse again after every
 *   reconnect), and those whose text the server's parser cannot read (05 REQ-P28); with strings of escaped characters and raw JSON values written longer than their canonical text, and
 *   limits anywhere or within a few characters of the text.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { FakeClock } from '../../../testkit/src/net';
import { ModelEditor, Session } from '../../src/index';
import { doStep, type Step } from './drive';
import { initialBook, SHEET, World } from './world';

const SEED = propsSeed(20271211);
const ROWS = 300;
const COLS = 30;

type Edit = { k: 'cells'; n: number; len: number; row: number } | { k: 'huge'; len: number } | { k: 'rows'; n: number; cols: boolean } | { k: 'remove'; at: number; n: number; times: number };
const editArb: fc.Arbitrary<Edit> = fc.oneof(
    { arbitrary: fc.record({ k: fc.constant<'cells'>('cells'), n: fc.integer({ min: 1, max: 40 }), len: fc.integer({ min: 1, max: 300 }), row: fc.integer({ min: 0, max: 40 }) }), weight: 4 },
    { arbitrary: fc.record({ k: fc.constant<'huge'>('huge'), len: fc.integer({ min: 100, max: 9_000 }) }), weight: 1 },
    { arbitrary: fc.record({ k: fc.constant<'rows'>('rows'), n: fc.integer({ min: 2, max: ROWS }), cols: fc.boolean() }), weight: 2 },
    // row removals that fill a changeset: a remote insert inside one splits it into two (the changeset in flight lengthens)
    { arbitrary: fc.record({ k: fc.constant<'remove'>('remove'), at: fc.integer({ min: 0, max: 12 }), n: fc.integer({ min: 2, max: 4 }), times: fc.integer({ min: 1, max: 30 }) }), weight: 2 },
);
/** the operation of an edit: the mark in one cell only, so that each part of a split changeset holds it at most once */
const opOf = (e: Edit, mark: string): Op => {
    if (e.k === 'remove') return { t: 'rows.remove', sheet: SHEET, at: e.at, n: e.n } as Op;
    if (e.k === 'huge') return { t: 'cells.set', sheet: SHEET, cells: { 0: { 0: { c: { v: `${mark}:${'h'.repeat(e.len)}`, t: 1 } } } } } as unknown as Op;
    if (e.k === 'rows') {
        const n = e.cols ? Math.min(e.n, COLS) : e.n;
        const patch = Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), e.cols ? { w: 30 + (i % 50) } : { h: 10 + (i % 30) }]));
        return (e.cols ? { t: 'cols.set', sheet: SHEET, cols: patch } : { t: 'rows.set', sheet: SHEET, rows: patch }) as unknown as Op;
    }
    const cells: Record<number, Record<number, unknown>> = {};
    for (let i = 0; i < e.n; i++) {
        const r = e.row + Math.floor(i / 6);
        (cells[r] ??= {})[i % 6] = { c: { v: i === 0 ? `${mark}:${'p'.repeat(e.len)}` : 'p'.repeat(e.len), t: 1 } };
    }
    return { t: 'cells.set', sheet: SHEET, cells } as unknown as Op;
};

/**
 * The pieces 07 REQ-C30 lets the session split an operation into, down to those it cannot split (takeBatch): a cell
 * write into its cells, a row or column write into its lines; any other operation is one piece.
 */
const piecesOf = (op: Op): Op[] => {
    const o = op as unknown as { t: string; sheet: string; cells?: Record<string, Record<string, unknown>>; rows?: Record<string, unknown>; cols?: Record<string, unknown> };
    if (o.t === 'cells.set') return Object.entries(o.cells!).flatMap(([r, row]) => Object.entries(row).map(([c, cell]) => ({ t: o.t, sheet: o.sheet, cells: { [r]: { [c]: cell } } }) as unknown as Op));
    if (o.t === 'rows.set' || o.t === 'cols.set') {
        const patch = (o.t === 'rows.set' ? o.rows : o.cols)!;
        return Object.entries(patch).map(([k, v]) => ({ t: o.t, sheet: o.sheet, [o.t === 'rows.set' ? 'rows' : 'cols']: { [k]: v } }) as unknown as Op);
    }
    return [op];
};
/** the length of the largest piece of `op` the session cannot split */
const largestPiece = (op: Op): number => Math.max(...piecesOf(op).map((p) => JSON.stringify(p).length));

describe('session frame limits', () => {
    it('F1: frames and changesets stay within the limits, and only an indivisible piece too large for a frame is given up', async () => {
        const net: fc.Arbitrary<Step> = fc.oneof(
            fc.constant<Step>({ k: 'tasks' }), fc.integer({ min: 1, max: 4 }).map<Step>((n) => ({ k: 'up', n })), fc.integer({ min: 1, max: 4 }).map<Step>((n) => ({ k: 'down', n })),
            fc.integer({ min: 0, max: 1 }).map<Step>((kind) => ({ k: 'peer', kind })), fc.constant<Step>({ k: 'cut' }), fc.constant<Step>({ k: 'fire' }),
        );
        const stepArb = fc.oneof({ arbitrary: editArb.map((e) => ({ edit: e })), weight: 2 }, { arbitrary: net.map((s) => ({ step: s })), weight: 3 });
        await checkAsync(SEED, 1200, fc.asyncProperty(fc.array(stepArb, { minLength: 2, maxLength: 20 }), fc.constantFrom(1536, 2048, 4096), fc.constantFrom(300, 700, 1500), async (steps, frame, changeset) => {
            // 05 REQ-P21: a deployment keeps MAX_CHANGESET_CHARS with its envelope and its MAX_OPS_PER_CHANGESET − 1 commas
            // under MAX_FRAME_CHARS; the envelope is the 1 024 characters 07 REQ-C22 keeps for it
            const limits = { MAX_FRAME_CHARS: frame, MAX_OPS_PER_CHANGESET: 64, MAX_CHANGESET_CHARS: Math.min(changeset, frame - 1024 - 64) };
            const w = new World({ peer: true, size: [ROWS, COLS], limits, backoff: { minMs: 250, maxMs: 1_000 } });
            await w.begin();
            const huge: { mark: string; size: number }[] = [];
            for (const s of steps) {
                if ('edit' in s && (s.edit.k === 'rows' || s.edit.k === 'remove')) {
                    // a row or column patch, a row removal: no mark; they shape the frames and are accounted by no mark (the editor's)
                    const e = s.edit;
                    for (let i = 0; i < (e.k === 'remove' ? e.times : 1); i++) {
                        if (w.session.phase === 'closed') break;
                        w.entry('user.edit', () => void w.editor.local(opOf(e, '')));
                    }
                    if (e.k === 'rows') huge.push({ mark: `(${e.cols ? 'cols' : 'rows'} ${e.n})`, size: largestPiece(opOf(e, '')) });
                } else if ('edit' in s) {
                    const m = w.editWith((mark) => opOf(s.edit, mark));
                    // a piece the session cannot split whose text cannot fit a frame (MAX_FRAME_CHARS − 1 024) may be given up
                    if (m) huge.push({ mark: m, size: largestPiece(opOf(s.edit, m)) });
                } else await doStep(w, s.step);
            }
            const healed = await w.heal(30, true, true, 1_000);
            const step = healed && w.session.phase !== 'closed' ? await w.inStep() : null;
            await w.finish();
            const sent = w.net.links.filter((l) => l.name === 'A').flatMap((l) => [...l.seen.up, ...l.up]);
            for (const raw of sent) holds(raw.length <= frame, 'REQ-C23,REQ-C30', () => `a frame of ${raw.length} characters (MAX_FRAME_CHARS ${frame}): ${raw.slice(0, 120)}`);
            for (const raw of sent) {
                const m = JSON.parse(raw) as { type: string; ops?: unknown };
                if (m.type === 'submit') {
                    // 05: the sum of the operations' JSON.stringify lengths (the brackets and commas are the envelope's)
                    const n = (m.ops as unknown[]).reduce<number>((a, op) => a + JSON.stringify(op).length, 0);
                    // longer only as a single operation the session cannot split (REQ-C30: "anything else ... goes alone")
                    const ops = m.ops as Op[];
                    holds(n <= limits.MAX_CHANGESET_CHARS || (ops.length === 1 && piecesOf(ops[0]!).length === 1), 'REQ-C30,REQ-C36', () => `a changeset of ${n} characters in ${ops.length} operation(s) (MAX_CHANGESET_CHARS ${limits.MAX_CHANGESET_CHARS}): ${raw.slice(0, 160)}`);
                }
            }
            // TOO_LARGE only for a piece the session cannot split (a cell, a line) that cannot fit a frame
            const tooLarge = w.resyncReasons.filter((r) => r === 'TOO_LARGE').length;
            const indivisible = huge.filter((h) => h.size > frame - 1024);
            holds(tooLarge <= indivisible.length, 'REQ-C36,INV-13', () => `${tooLarge} TOO_LARGE resync(s), ${indivisible.length} edit(s) with a piece too large for a frame (${show(indivisible)})`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
            holds(step === null, 'REQ-C36,INV-1', () => `${step}`);
        }));
    }, 120_000);

    it('F2: setPresence refuses exactly the states whose text is longer than MAX_PRESENCE_CHARS', () => {
        // values whose text is longer than what they count as: escaped characters, and raw JSON values written longer than
        // their canonical text (`1.000`, `-0`), so that the text, the canonical text and a count of its characters differ
        const rawJSON = (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON;
        const valueArb = fc.oneof(
            fc.string({ maxLength: 60 }), fc.string({ unit: fc.constantFrom('"', '\\', '\n', '\t', 'a', '\u0001'), maxLength: 30 }), fc.integer(), fc.boolean(),
            fc.constantFrom('1.0', '1.000', '-0', '1e0', '0.50', '2E+1', '10', '-1.50e-0').map((t) => rawJSON(t)),
        );
        const stateArb = fc.dictionary(fc.stringMatching(/^[a-z0-9_]{1,6}$/), valueArb, { maxKeys: 12 });
        // the limit anywhere, or within a few characters of the state's text
        const mostArb = fc.oneof(fc.integer({ min: 0, max: 400 }).map((n) => ({ n })), fc.integer({ min: -8, max: 8 }).map((d) => ({ d })));
        check(SEED + 1, 1500, fc.property(mostArb, stateArb, (at, state) => {
            const most = 'n' in at ? at.n : Math.max(0, Math.min(4096, JSON.stringify(state).length + at.d));
            const s = new Session({ unit: 'doc', editor: new ModelEditor(initialBook()), connect: () => ({ send: () => {}, close: () => {} }), clock: new FakeClock(), newKey: () => 'k', firstSeq: () => 0, limits: { MAX_PRESENCE_CHARS: most } });
            let refused = false;
            try {
                // cast: a raw JSON value is no JsonObject member to the type, and is what a host may hand over
                s.setPresence(state as Parameters<Session['setPresence']>[0]);
            } catch {
                refused = true;
            }
            s.close();
            // REQ-C27 point 1: the text and its canonical text (the server's) are both measured; and a text the server's parser
            // cannot read is refused whatever its length (05 REQ-P28: one with an escape that is not what JSON.stringify
            // writes of what it reads, here a raw value written longer than its canonical text next to an escape)
            const text = JSON.stringify(state);
            const canonical = JSON.stringify(JSON.parse(text));
            const len = Math.max(text.length, canonical.length);
            const unreadable = text.includes('\\') && canonical !== text;
            holds(refused === (len > most || unreadable), 'REQ-C27,REQ-P28', () => `a state of ${text.length} characters (canonical ${canonical.length}${unreadable ? ', unreadable' : ''}) under MAX_PRESENCE_CHARS ${most} was ${refused ? 'refused' : 'taken'}: ${text}`);
        }));
    });
});
