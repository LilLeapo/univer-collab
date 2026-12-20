// Confirm a custody-check finding on uninstrumented code (no probes): the host replaces a built-in after the session module
// loaded, and the replacement throws the stack's RangeError once, at the session's call named by the mode. This is how a FAIL of
// the check is told from a modeling error (see .claude/skills/verify-session-custody/SKILL.md). Run from the repository root:
//   node verification/custody/run.mjs --confirm <mode>
//   push-handed     Array.prototype.push on session.handed             (flushEditor: `this.handed.push(r)`; FV1)
//   push-buffer     Array.prototype.push on session.buffer             (appendAll, called by flushEditor after a copy; FV2)
//   stringify-pump  JSON.stringify called by pumpNow itself (not takeBatch) (pumpNow: `JSON.stringify(ops[0])`, after takeBatch; FV3)
//   unshift-handed  Array.prototype.unshift on session.handed after a put-back (copyHanded; R29P-B3, reviewer B's e7)
//   none            control: no replacement (must exit 0)
// Exit 1 with the testkit's sentence when an edit is in no account; 0 when every edit has exactly one account.
import { Hub, MemoryStorage } from '../../packages/server/src/index.ts';
import { ModelEditor } from '../../packages/client/src/editor.ts';
import { Session } from '../../packages/client/src/session.ts';
import { checkAccounting } from '../../packages/testkit/src/check.ts';
import { FakeClock, Net } from '../../packages/testkit/src/net.ts';
import { genBook } from '../../packages/testkit/src/gen.ts';
import { seeded } from '../../packages/testkit/src/rng.ts';

const mode = process.env.CONFIRM ?? 'none';
const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, r: number) => ({ t: 'cells.set', sheet, cells: { [r]: { 0: { c: { v: m, t: 1 } } } } }) as never;
const overflow = () => new RangeError('Maximum call stack size exceeded');
const clock = new FakeClock();
const log: { ops: unknown[] }[] = [];
class Store extends MemoryStorage {
    override async append(unit: string, entry: never): Promise<void> {
        await super.append(unit, entry);
        log.push(JSON.parse(JSON.stringify(entry)));
    }
}
class Ed extends ModelEditor {
    putBack = false;
    override flush(final?: boolean) {
        const ops = super.flush(final);
        if (!this.putBack || final || ops.length === 0) return ops;
        this.putBack = false;
        let once = true;
        return ops.map((op) => ({ ...(op as object), toJSON: () => { if (once) { once = false; throw overflow(); } return op; } })) as never;
    }
}
const hub = new Hub({ storage: new Store(), create: () => initial, now: () => clock.t, anonymousWriters: true } as never);
const net = new Net(hub);
const ed = new Ed(initial);
const s = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
const reports: { discarded: unknown[]; uncertain: unknown[] }[] = [];
s.on('stopped', (i) => reports.push(i as never));
s.on('resync', (i) => reports.push(i as never));
s.start();
for (let i = 0; i < 4; i++) {
    await net.settle();
    clock.advance(1000);
    await net.settle();
}
const inner = s as unknown as { handed: unknown[]; buffer: unknown[] };
ed.local(cell('m1_c0', 1));
const marks = new Map([['m1_c0', 'A']]);
let fired = 0;
const push = Array.prototype.push;
const unshift = Array.prototype.unshift;
const stringify = JSON.stringify;
if (mode === 'push-handed' || mode === 'push-buffer') {
    const target = mode === 'push-handed' ? inner.handed : inner.buffer;
    Array.prototype.push = function (this: unknown[], ...a: unknown[]) {
        if (this === target && fired === 0) {
            fired++;
            throw overflow();
        }
        return push.apply(this, a);
    };
}
if (mode === 'stringify-pump')
    JSON.stringify = function (this: unknown, ...a: Parameters<typeof JSON.stringify>) {
        if (fired === 0 && ((new Error().stack ?? '').split('\n')[2] ?? '').includes('pumpNow')) {
            fired++;
            throw overflow();
        }
        return stringify.apply(JSON, a);
    } as typeof JSON.stringify;
if (mode === 'unshift-handed') {
    ed.putBack = true;
    Array.prototype.unshift = function (this: unknown[], ...a: unknown[]) {
        if (this === inner.handed && fired === 0) {
            fired++;
            throw overflow();
        }
        return unshift.apply(this, a);
    };
}
let threw: string | null = null;
try {
    s.pump();
} catch (e) {
    threw = String(e);
}
Array.prototype.push = push;
Array.prototype.unshift = unshift;
JSON.stringify = stringify;
for (let i = 0; i < 6; i++) {
    await net.settle();
    clock.advance(16000);
    await net.settle();
}
for (let k = 0; k < 4; k++) {
    try {
        reports.push(s.close() as never);
        break;
    } catch {
        /* again */
    }
}
await net.settle();
await hub.close();
const v = checkAccounting(marks, log, reports);
console.log(`${mode}: replacement fired ${fired}; pump() threw ${threw}; ${v ?? 'every edit has one account'}`);
process.exitCode = v === null ? 0 : 1;
