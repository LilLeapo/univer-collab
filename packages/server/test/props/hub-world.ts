/**
 * Raw connections to a hub (06 §2.2: the transport's `Sink` and the hub's `Peer`), on a clock and a storage of the test.
 * Each sink records the frames the hub sends (parsed), whether and how often the hub closed it, and answers `send` and
 * `close` as the test says (nothing, true, false, a throw, a promise that fulfils with true or false, or rejects; a
 * thenable).
 */
import type { Op } from '@univer-collab/ot';
import type { ServerMessage } from '@univer-collab/protocol';
import type { HubOptions, Peer } from '../../src/index';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { Hub } from '../../src/index';

export type SinkAnswer = 'none' | 'true' | 'false' | 'throw' | 'later-true' | 'later-false' | 'later-reject' | 'thenable-true' | 'thenable-reject';
export const HANDED: ReadonlySet<SinkAnswer> = new Set(['none', 'true', 'later-true', 'thenable-true']);
export const FAULTY: ReadonlySet<SinkAnswer> = new Set(['throw', 'later-reject', 'thenable-reject']);

export interface Wire {
    readonly name: string;
    readonly peer: Peer;
    readonly frames: ServerMessage[];
    /** what `send` answered, frame by frame */
    readonly answers: SinkAnswer[];
    closes: number;
    /** what `send` answers for the next frame, given it */
    answer: (msg: ServerMessage) => SinkAnswer;
    /** what `close` does */
    closeAnswer: 'none' | 'throw' | 'reject';
    /** promises `send` handed out, settled by `settle` */
    readonly later: (() => void)[];
    /** the frames as text (REQ-S151: the hub writes each message's text once) */
    readonly raws: string[];
}

export function wire(hub: Hub, name: string): Wire {
    const w: Wire = {
        name,
        frames: [],
        answers: [],
        raws: [],
        closes: 0,
        answer: () => 'none',
        closeAnswer: 'none',
        later: [],
        peer: undefined as unknown as Peer,
    };
    (w as { peer: Peer }).peer = hub.accept({
        send: (raw: string) => {
            w.raws.push(raw);
            const msg = JSON.parse(raw) as ServerMessage;
            w.frames.push(msg);
            const a = w.answer(msg);
            w.answers.push(a);
            switch (a) {
                case 'none':
                    return undefined as unknown as void;
                case 'true':
                    return true as unknown as void;
                case 'false':
                    return false as unknown as void;
                case 'throw':
                    throw new Error(`the transport of ${name} cannot send`);
                case 'thenable-true':
                case 'thenable-reject': {
                    let cb: (() => void) | null = null;
                    const t = { then: (ok: (v: unknown) => void, no: (e: unknown) => void) => void (cb = () => (a === 'thenable-true' ? ok(true) : no(new Error('thenable rejected')))) };
                    w.later.push(() => cb?.());
                    return t as unknown as void;
                }
                default:
                    return new Promise((resolve, reject) => {
                        w.later.push(() => (a === 'later-true' ? resolve(true) : a === 'later-false' ? resolve(false) : reject(new Error(`the transport of ${name} lost it`))));
                    }) as unknown as void;
            }
        },
        close: () => {
            w.closes++;
            if (w.closeAnswer === 'throw') throw new Error(`the transport of ${name} cannot close`);
            if (w.closeAnswer === 'reject') return Promise.reject(new Error(`the transport of ${name} failed to close`)) as unknown as void;
            return undefined;
        },
    });
    return w;
}

export function settle(wires: readonly Wire[]): void {
    for (const w of wires) for (const s of w.later.splice(0)) s();
}

export const helloFrame = (key: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, ...extra });
export const submitFrame = (seq: number, base: number, ops: Op[]): string => JSON.stringify({ type: 'submit', seq, base, ops });

/** a hub whose `authenticate` makes the token the user (a writer, or a reader when the token starts with `r:`) */
export function hubOf(opts: Partial<HubOptions> & Pick<HubOptions, 'storage'>): Hub {
    return new Hub({
        authenticate: (token: string | undefined) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' } : { user: token, role: 'writer' }),
        ...opts,
    });
}

export async function flushAll(n = 6): Promise<void> {
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < 30; j++) await Promise.resolve();
        await new Promise((r) => setImmediate(r));
    }
}
