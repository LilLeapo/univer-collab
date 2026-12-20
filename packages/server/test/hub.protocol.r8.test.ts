/**
 * Round 8 of the protocol review, the hub's side: reviewer B's killers for the hub's and the identity's mutants the
 * project's tests did not kill (R8P-B7: H04, H09, I04; record docs/reviews/2026-12-09-r8-triage-protocol.md). Each
 * passes on the code and fails under its mutant.
 */
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS, MAX_HELLO_CHARS, MAX_TOKEN_CHARS, unshrinkable } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

function rig(o: { maxFrameChars?: number; room?: object; authenticate?: () => unknown } = {}) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true,
        storage: new MemoryStorage(),
        create: () => genBook(seeded(1)),
        now: () => clock.t,
        ...(o.maxFrameChars !== undefined ? { maxFrameChars: o.maxFrameChars } : {}),
        ...(o.room ? { room: o.room } : {}),
        ...(o.authenticate ? { authenticate: o.authenticate as never } : {}),
    });
    const net = new Net(hub);
    const errors: string[] = [];
    const mk = (extra: object = {}) => {
        const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('x'), clock, newKey: () => 'K', firstSeq: () => 0, ...extra });
        session.on('error', (e) => errors.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
        return session;
    };
    return { clock, hub, net, mk, errors };
}

describe('R8P-B7: reviewer B\'s killers for the hub\'s surviving mutants', () => {
    /** the largest hello an honest session writes: every id and family at its longest, every character one JSON escapes */
    async function largest(maxFrameChars?: number) {
        const ctl = (n: number, c = '\u0001') => c.repeat(n);
        const families = Array.from({ length: LIMITS.MAX_FAMILIES }, (_, i) => ctl(LIMITS.MAX_ID_LENGTH - 2) + String(10 + i));
        const { net, errors, mk } = rig({ room: { families }, ...(maxFrameChars !== undefined ? { maxFrameChars } : {}) });
        const s = mk({ unit: ctl(LIMITS.MAX_ID_LENGTH), newKey: () => ctl(LIMITS.MAX_ID_LENGTH, '\u001F'), token: ctl(MAX_TOKEN_CHARS), families });
        s.start();
        await net.settle();
        const hello = net.links.flatMap((l) => l.seen.up).find((f) => f.startsWith('{"type":"hello"'))!;
        const refusals = net.links.flatMap((l) => l.seen.down).filter((f) => f.startsWith('{"type":"error"'));
        const out = { hello, phase: s.phase, errors: [...errors], links: net.links.length, fatal: refusals.map((f) => (JSON.parse(f) as { fatal: boolean }).fatal) };
        s.close();
        return out;
    }

    it('REQ-S84 (H04): a hub whose maxFrameChars is the length of the largest honest hello serves it; one a character shorter stops the session with a fatal VERSION, on its first connection', async () => {
        const probe = await largest();
        expect(probe.hello.length).toBeLessThanOrEqual(MAX_HELLO_CHARS);
        expect(unshrinkable(probe.hello)).toBe('hello');
        expect((await largest(probe.hello.length)).phase).toBe('live');
        const below = await largest(probe.hello.length - 1);
        expect(below.errors).toEqual(['VERSION fatal']);
        expect(below.phase).toBe('closed');
        expect(below.links).toBe(1);
        expect(below.fatal).toEqual([true]);
    });

    it('REQ-S15 (H09): a hello after close() gets UNAVAILABLE, and authenticate is not asked on behalf of it', async () => {
        let calls = 0;
        const { hub, net, mk, errors } = rig({ authenticate: () => (calls++, { user: 'u', role: 'writer' }) });
        await hub.close();
        const s = mk();
        s.start();
        await net.settle();
        expect(errors.some((e) => e.startsWith('UNAVAILABLE'))).toBe(true);
        expect(calls).toBe(0);
        s.close();
    });

    it('REQ-S74 (I04): an array that carries user and role is no identity: INTERNAL (not fatal), the session never goes live', async () => {
        const id = Object.assign([], { user: 'u', role: 'writer' });
        const { clock, net, mk, errors } = rig({ authenticate: () => id });
        const s = mk();
        s.start();
        for (let i = 0; i < 3; i++) {
            await net.settle();
            clock.advance(2000);
        }
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.every((e) => e === 'INTERNAL')).toBe(true);
        expect(s.phase).not.toBe('live');
        s.close();
    });
});
