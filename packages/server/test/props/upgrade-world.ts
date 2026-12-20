/**
 * The world of the upgrade-dispatch properties: hubs that greet a connection with the name of their transport, a client
 * that writes requests on a plain or TLS connection and says what came back, and sockets emitted by hand.
 */
import type { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import type { Hub } from '../../src/index';
import { connectTo, type Kind } from './tls-pair';

/** A hub that sends `transport <k>` on every connection it accepts, and counts them. */
export function greeter(k: number): { hub: Hub; accepted: () => number } {
    let n = 0;
    const hub = {
        maxFrameChars: 1000,
        accept(conn: { send(raw: string): void }) {
            n++;
            conn.send(`transport ${k}`);
            return { message: async () => {}, closed: async () => {} };
        },
    };
    return { hub: hub as unknown as Hub, accepted: () => n };
}

/** An upgrade request for `target`, with `upgrade` as its Upgrade header. */
export const upgradeText = (target: string, upgrade = 'websocket', extra = '') =>
    `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: ${upgrade}\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`;

/**
 * What a client got: `T<k>` (101 and the greeting of transport k), `C<i>` (the caller's listener i answered
 * `418 C<i>`), `400` (the dispatcher's or ws's 400), `R` (the caller's request listener answered 200 `R`), `closed`
 * (closed with nothing written), `none` (nothing within the wait), or the first line of whatever else came.
 */
export function classify(text: string, closed: boolean): string {
    if (text === '') return closed ? 'closed' : 'none';
    const first = text.split('\r\n')[0]!;
    if (first.startsWith('HTTP/1.1 101')) {
        const m = /transport (\d+)/.exec(text);
        return m ? `T${m[1]}` : '101 without a greeting';
    }
    const c = /^HTTP\/1\.1 418 (C\d+)/.exec(first);
    if (c) return c[1]!;
    if (first.startsWith('HTTP/1.1 400')) return '400';
    if (first.startsWith('HTTP/1.1 200') && /\r\n\r\n(1\r\nR\r\n|R)/.test(text)) return 'R';
    return first;
}

/** Whether `text` is a whole answer that says what it is (a 101 waits for the greeting). */
function settled(text: string): boolean {
    if (!text.includes('\r\n\r\n')) return false;
    if (text.startsWith('HTTP/1.1 101')) return /transport \d+/.test(text);
    if (text.startsWith('HTTP/1.1 200')) return /\r\n\r\n(1\r\nR\r\n|R)/.test(text);
    return true;
}

/**
 * Opens a connection to a server of `kind` on `port`, writes each of `writes` (the next once `ready(i, text)` holds for
 * what came so far, the first at once), and resolves with what came, once it says what it is, the peer closed, or `wait`
 * milliseconds passed after the last write. The connection is destroyed then unless `keep`.
 */
export function ask(kind: Kind, port: number, writes: string[], opts: { wait?: number; ready?: (i: number, text: string) => boolean; keep?: boolean } = {}): Promise<{ text: string; closed: boolean; outcome: string; sock: Duplex }> {
    const wait = opts.wait ?? 400;
    return new Promise((resolve) => {
        const { sock, ready } = connectTo(kind, port);
        let text = '';
        let closed = false;
        let next = 0;
        let timer: NodeJS.Timeout | undefined;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (!opts.keep) sock.destroy();
            // the answers to the earlier writes are not the last one's
            resolve({ text, closed, outcome: classify(lastAnswer(text, writes.length), closed), sock });
        };
        const write = () => {
            sock.write(writes[next++]!);
            clearTimeout(timer);
            timer = setTimeout(finish, wait);
        };
        sock.on('data', (d: Buffer) => {
            text += d.toString('latin1');
            if (next < writes.length) {
                if ((opts.ready ?? (() => true))(next, text)) write();
                return;
            }
            if (settled(lastAnswer(text, writes.length))) finish();
        });
        sock.on('error', () => {});
        sock.on('close', () => {
            closed = true;
            finish();
        });
        sock.once(ready, write);
    });
}

/** The answer to the last of `n` requests: what follows the answers to the first n - 1 (each a 200 with its body). */
function lastAnswer(text: string, n: number): string {
    let at = 0;
    for (let i = 0; i < n - 1; i++) {
        const m = /HTTP\/1\.1 200[^]*?\r\n\r\n/.exec(text.slice(at));
        if (!m) return '';
        const head = m[0];
        const len = /content-length: (\d+)/i.exec(head);
        let end = at + m.index + head.length;
        if (len) end += Number(len[1]);
        else {
            const z = text.indexOf('0\r\n\r\n', end);
            if (z < 0) return '';
            end = z + 5;
        }
        at = end;
    }
    return text.slice(at);
}

/** A socket emitted by hand: an EventEmitter with the methods of a stream, recording what is done to it. */
export interface Fake extends EventEmitter {
    written: string[];
    destroyed: boolean;
    writableEnded: boolean;
    end(x?: unknown): void;
    destroy(): void;
    write(x: unknown): boolean;
}

export function fakeSocket(): Fake {
    const s = new EventEmitter() as Fake;
    s.written = [];
    s.destroyed = false;
    s.writableEnded = false;
    s.write = (x: unknown) => (s.written.push(String(x)), true);
    s.end = (x?: unknown) => {
        if (x !== undefined) s.written.push(String(x));
        s.writableEnded = true;
    };
    s.destroy = () => {
        s.destroyed = true;
    };
    return s;
}

/** The first line of what was written to a fake socket, or '' */
export const firstWritten = (s: Fake): string => (s.written.join('').split('\r\n')[0] ?? '');

/** A connection kept open across steps: what came so far, and waiting for more. */
export interface Talk {
    write(text: string): void;
    text(): string;
    closed(): boolean;
    /** waits until `cond(text)` holds or `ms` passed; whether it holds */
    until(cond: (text: string) => boolean, ms?: number): Promise<boolean>;
    end(): void;
}

/** Opens a connection to a server of `kind` on `port`; resolves once it is open (TLS: once the handshake is done). */
export function talk(kind: Kind, port: number): Promise<Talk> {
    return new Promise((resolve) => {
        const { sock, ready } = connectTo(kind, port);
        let text = '';
        let closed = false;
        const waiting = new Set<() => void>();
        const poke = () => {
            for (const w of [...waiting]) w();
        };
        sock.on('data', (d: Buffer) => {
            text += d.toString('latin1');
            poke();
        });
        sock.on('error', () => {});
        sock.on('close', () => {
            closed = true;
            poke();
        });
        sock.once(ready, () =>
            resolve({
                write: (t) => void sock.write(t),
                text: () => text,
                closed: () => closed,
                until: (cond, ms = 1000) =>
                    new Promise<boolean>((r) => {
                        if (cond(text)) return r(true);
                        const check = () => {
                            if (cond(text)) {
                                clearTimeout(timer);
                                waiting.delete(check);
                                r(true);
                            } else if (closed) {
                                clearTimeout(timer);
                                waiting.delete(check);
                                r(cond(text));
                            }
                        };
                        const timer = setTimeout(() => {
                            waiting.delete(check);
                            r(cond(text));
                        }, ms);
                        waiting.add(check);
                    }),
                end: () => void sock.destroy(),
            }),
        );
    });
}

/** How many whole 200 answers with the body `R` are in `text`, and what follows the last of them. */
export function answersOf(text: string): { n: number; rest: string } {
    let n = 0;
    let at = 0;
    for (;;) {
        const m = /HTTP\/1\.1 200 OK\r\n[^]*?\r\n\r\nR/.exec(text.slice(at));
        if (!m || m.index !== 0) break;
        n++;
        at += m[0].length;
    }
    return { n, rest: text.slice(at) };
}
