/**
 * The wire of the transport's property files (transport-frames, transport-close): WebSocket frames written by hand on a
 * plain TCP socket, so that a property decides which messages arrive in one read and which in the next, and a hub stub
 * that records what it was handed, how many of a connection's frames it held at once, and settles each frame when the
 * property says.
 */
import type { Hub } from '../../src/index';
import { connect, type Socket } from 'node:net';

/** Waits until `cond()` holds, or `ms` milliseconds passed: whether it holds. */
export async function until(cond: () => boolean, ms = 2000): Promise<boolean> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) return false;
        await new Promise((r) => setTimeout(r, 2));
    }
    return true;
}

/** A client frame (FIN set): `opcode` 1 text, 2 binary, 8 close; masked with a zero key, which RFC 6455 allows. */
export function frame(opcode: number, payload: Buffer): Buffer {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255]);
    if (n >= 65_536) throw new Error('ws-wire: frames of 64 KiB or more are not made here');
    return Buffer.concat([head, Buffer.alloc(4), payload]);
}

/** A client on a plain socket that took the upgrade: what it writes, the close code the server sent, whether it is closed. */
export interface Raw {
    write(data: Buffer): void;
    /** the code of the server's close frame (0: none yet) */
    closeCode(): number;
    /** the socket was closed (by either side) */
    ended(): boolean;
    end(): void;
}

/** Opens a TCP connection to `port`, asks for an upgrade to `path`, and resolves once 101 came (rejects otherwise). */
export function rawUpgrade(port: number, path = '/'): Promise<Raw> {
    return new Promise((resolve, reject) => {
        const sock: Socket = connect(port, '127.0.0.1');
        let head = '';
        let open = false;
        let rest = Buffer.alloc(0);
        let code = 0;
        let ended = false;
        const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error(`ws-wire: no answer to the upgrade: ${JSON.stringify(head.slice(0, 80))}`));
        }, 3000);
        const frames = () => {
            // the server's frames are not masked
            while (rest.length >= 2) {
                const opcode = rest[0]! & 0x0f;
                let n = rest[1]! & 0x7f;
                let at = 2;
                if (n === 126) {
                    if (rest.length < 4) return;
                    n = rest.readUInt16BE(2);
                    at = 4;
                } else if (n === 127) {
                    if (rest.length < 10) return;
                    n = Number(rest.readBigUInt64BE(2));
                    at = 10;
                }
                if (rest.length < at + n) return;
                const payload = rest.subarray(at, at + n);
                rest = rest.subarray(at + n);
                if (opcode === 8 && code === 0) code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            }
        };
        sock.on('data', (d: Buffer) => {
            if (open) {
                rest = Buffer.concat([rest, d]);
                frames();
                return;
            }
            head += d.toString('latin1');
            const end = head.indexOf('\r\n\r\n');
            if (end < 0) return;
            clearTimeout(timer);
            if (!head.startsWith('HTTP/1.1 101')) {
                sock.destroy();
                reject(new Error(`ws-wire: the upgrade was answered ${JSON.stringify(head.split('\r\n')[0])}`));
                return;
            }
            open = true;
            rest = Buffer.from(head.slice(end + 4), 'latin1');
            frames();
            resolve({
                write: (data) => {
                    if (!sock.destroyed) sock.write(data);
                },
                closeCode: () => code,
                ended: () => ended,
                end: () => void sock.destroy(),
            });
        });
        sock.on('error', () => {});
        sock.on('close', () => {
            ended = true;
            clearTimeout(timer);
            if (!open) reject(new Error(`ws-wire: closed before the upgrade was answered: ${JSON.stringify(head.slice(0, 80))}`));
        });
        sock.once('connect', () => void sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    });
}

/** How the hub settles a frame it was handed. */
export type Settle = 'resolved' | 'micro' | 'immediate' | 'timer' | 'reject';

/** What the stub records. */
export interface Ledger {
    /** the texts handed to the hub, in the order they were handed */
    handed: string[];
    /** frames handed and not settled yet */
    inFlight: number;
    /** the most frames of the connection the hub held at once */
    maxInFlight: number;
    /** `closed()` was called */
    closedCalls: number;
}

/**
 * A hub that takes frames of `chars` characters. `settle(text, i)` says how the `i`-th frame handed is settled, and
 * whether the hub closes the connection (`conn.close()`) while it deals with it.
 */
export function stubHub(chars: number, settle: (text: string, i: number) => { how: Settle; close?: boolean }): { hub: Hub; ledger: Ledger } {
    const ledger: Ledger = { handed: [], inFlight: 0, maxInFlight: 0, closedCalls: 0 };
    const hub = {
        maxFrameChars: chars,
        accept(conn: { send(raw: string): void; close(): void }) {
            return {
                message(raw: unknown): Promise<void> {
                    const text = String(raw);
                    const i = ledger.handed.length;
                    ledger.handed.push(text);
                    ledger.inFlight++;
                    ledger.maxInFlight = Math.max(ledger.maxInFlight, ledger.inFlight);
                    const { how, close } = settle(text, i);
                    if (close) conn.close();
                    const done = () => void ledger.inFlight--;
                    if (how === 'resolved') {
                        done();
                        return Promise.resolve();
                    }
                    if (how === 'reject') {
                        done();
                        return Promise.reject(new Error('the hub could not deal with it'));
                    }
                    if (how === 'micro') return Promise.resolve().then(() => Promise.resolve()).then(done);
                    if (how === 'immediate') return new Promise<void>((r) => setImmediate(() => (done(), r())));
                    return new Promise<void>((r) => setTimeout(() => (done(), r()), 1));
                },
                closed(): Promise<void> {
                    ledger.closedCalls++;
                    return Promise.resolve();
                },
            };
        },
    };
    return { hub: hub as unknown as Hub, ledger };
}

/** The bytes of `text` in UTF-8. */
export const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');
