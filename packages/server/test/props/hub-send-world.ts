/**
 * What the hub makes of what the transport's `send` and `close` answer (06 REQ-S32, REQ-S155, REQ-S154 point 1, 10
 * LIM-139), on a real hub, room and ledger: a writer whose changeset the ledger refuses (its record shaped through the
 * guard), another writer whose commits are broadcast to it, and transports that answer each frame in every way.
 *
 * - S1 (REQ-S154 point 1, REQ-S155, R14P-A2, R15P-A2, R16P-A5): the refusal is told to the ledger exactly when its
 *   frame was handed over: the sink was called for it (the connection was not dismissed before) and answered nothing,
 *   true, or a promise or thenable that fulfils with something other than false;
 * - S2 (REQ-S155, REQ-S32): a connection is dismissed (its sink closed) exactly once, at the first answer that says the
 *   frame was not handed over (false, a throw, a promise that fulfils with false or rejects); the operator is told of
 *   the first such answer only when it is a failure (a throw, a rejection), not of a plain `false`; nothing is sent to
 *   it afterwards; nothing of it reaches the room: the other writer is never disconnected;
 * - S3 (REQ-S32, REQ-S155): a `close` that throws or rejects is told to the operator, and changes nothing else; no
 *   rejection is left unhandled.
 */
import type { Rng } from '../../../testkit/src/rng';
import type { SinkAnswer, Wire } from './hub-world';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage } from '../../src/index';
import { FAULTY, flushAll, HANDED, helloFrame, hubOf, settle, submitFrame, wire } from './hub-world';
import { inside } from './ledger-world';

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const ANSWERS: readonly SinkAnswer[] = ['none', 'true', 'false', 'throw', 'later-true', 'later-false', 'later-reject', 'thenable-true', 'thenable-reject'];

interface LedgerInside {
    toldKeys: Set<string>;
}

export async function hubSendWorld(r: Rng, unhandled: unknown[]): Promise<{ bad: string | null; tally: Record<string, number> }> {
    const tally: Record<string, number> = {};
    const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
    const bad: string[] = [];
    let t = 1_000_000;
    const reports: { unit: string | undefined; message: string }[] = [];
    const hub = hubOf({
        storage: new MemoryStorage(),
        create: () => book(1, 8, 4),
        now: () => t,
        onError: (unit, message) => void reports.push({ unit, message }),
        room: { clientId: (k: string) => k, limits: { MAX_APPEND_FAILURES: 2 } },
    });
    const g = inside(hub).roomOptions('doc').appendGuard;
    // the changeset 1 of client `a` is refused by the ledger: it failed, something was stored, it failed again (REQ-S71)
    g.failed('a', 1, false, 'ua');
    g.snapshot('stored', true);
    t += 1000;
    g.failed('a', 1, false, 'ua');
    t += r.int(0, 3) * 1000;
    const A = wire(hub, 'A');
    const B = wire(hub, 'B');
    const wires: Wire[] = [A, B];
    const plan = new Map<string, SinkAnswer>();
    for (const type of ['welcome', 'op', 'presence', 'reject', 'ack', 'pong', 'check', 'error']) plan.set(type, r.int(0, 2) === 0 ? pick(r, ANSWERS) : 'none');
    plan.set('reject', pick(r, ANSWERS));
    A.answer = (msg) => plan.get(msg.type) ?? 'none';
    A.closeAnswer = pick(r, ['none', 'none', 'throw', 'reject'] as const);
    const order = r.int(0, 2);
    await B.peer.message(helloFrame('b', { token: 'ub' }));
    await A.peer.message(helloFrame('a', { token: 'ua' }));
    await flushAll(1);
    // B commits before A's changeset is handled (its op frame goes to A), or after, or not at all
    const bSubmit = () => B.peer.message(submitFrame(1, 0, [setCell(1, 1, { c: v('b') })]));
    const aSubmit = () => A.peer.message(submitFrame(1, 0, [setCell(2, 2, { c: v('a') })]));
    if (order === 0) {
        void bSubmit();
        void aSubmit();
    } else if (order === 1) {
        void aSubmit();
        void bSubmit();
    } else void aSubmit();
    if (r.int(0, 1) === 0) void A.peer.message(JSON.stringify({ type: 'presence', state: { x: 1 } }));
    await flushAll();
    await hub.idle();
    // what the transport answered later settles one answer at a time, in the order of the frames
    for (const s of A.later.splice(0)) {
        s();
        await flushAll(2);
    }
    settle(wires);
    await flushAll();
    await hub.idle();
    await flushAll();

    // ---- what should have happened ------------------------------------------------------------------------------------
    // the dismissal: the first answer at once that says not handed over, else the first later one (settled in order)
    let dismissed = false;
    let faultyDismissal = false;
    for (const a of A.answers) {
        if (dismissed) break;
        if (a === 'false' || a === 'throw') {
            dismissed = true;
            faultyDismissal = a === 'throw';
        }
    }
    if (!dismissed) {
        for (const a of A.answers) {
            if (a === 'later-false' || a === 'later-reject' || a === 'thenable-reject') {
                dismissed = true;
                faultyDismissal = FAULTY.has(a);
                break;
            }
        }
    }
    const rejIndex = A.frames.findIndex((f) => f.type === 'reject' && f.seq === 1);
    const handed = rejIndex >= 0 && HANDED.has(A.answers[rejIndex]!);
    const ledger = inside(hub).ledgers.get('doc') as unknown as LedgerInside | undefined;
    const told = ledger?.toldKeys.has('1 a') === true;
    count(`reject ${rejIndex >= 0 ? A.answers[rejIndex] : 'not sent'}`);
    count(`order ${order}`);
    if (rejIndex >= 0 && A.frames[rejIndex]!.type === 'reject' && (A.frames[rejIndex] as { code: string }).code !== 'UNSTORABLE') bad.push(`the ledger's refusal went out as ${JSON.stringify(A.frames[rejIndex])}`);
    if (told !== handed) bad.push(`S1 (REQ-S154 point 1, REQ-S155): the refusal was ${handed ? '' : 'not '}handed over (answers ${JSON.stringify(A.answers)}, reject at ${rejIndex}) and the ledger was ${told ? '' : 'not '}told`);
    if (A.closes !== (dismissed ? 1 : 0)) bad.push(`S2 (REQ-S155): A's sink was closed ${A.closes} times; its answers ${JSON.stringify(A.answers)} say ${dismissed ? 'once' : 'never'}`);
    const sendReports = reports.filter((x) => x.message.startsWith('the transport could not send'));
    if (sendReports.length !== (faultyDismissal ? 1 : 0)) bad.push(`S2 (REQ-S155): the operator was told ${sendReports.length} times that the transport could not send; answers ${JSON.stringify(A.answers)}`);
    const closeReports = reports.filter((x) => x.message.startsWith('the transport could not close'));
    if (closeReports.length !== (dismissed && A.closeAnswer !== 'none' ? 1 : 0)) bad.push(`S3 (REQ-S32): A's close ${A.closeAnswer}, closed ${A.closes} times, and the operator was told ${closeReports.length} times`);
    if (B.closes !== 0 || B.frames.some((f) => f.type === 'error')) bad.push(`S2 (REQ-S32): B was disconnected (${JSON.stringify(B.frames.filter((f) => f.type === 'error'))}) by what A's transport did`);
    const unexpected = reports.filter((x) => !x.message.startsWith('the transport could not'));
    if (unexpected.length > 0) bad.push(`S2 (REQ-S32): the operator was told ${JSON.stringify(unexpected)}`);
    if (unhandled.length > 0) bad.push(`S3 (REQ-S155, 05 REQ-P57): rejections nobody handled: ${unhandled.map(String).join('; ')}`);
    unhandled.length = 0;
    return { bad: bad.length ? `${bad.join('\n')}\nA's frames ${JSON.stringify(A.frames.map((f) => f.type))}, close ${A.closeAnswer}, order ${order}` : null, tally };
}
