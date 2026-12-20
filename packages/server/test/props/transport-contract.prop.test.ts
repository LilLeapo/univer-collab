/**
 * Family transport-contract (R19SB-3): an upgrade that arrives in the same write as requests before it, on a caller's
 * server, while the answers to those requests may still be in the socket's write buffer (TLS keeps them there).
 *
 * - REQ-S117, REQ-S112 (point 1): plain HTTP, HTTPS and HTTP/2 allowing HTTP/1.1; a keep-alive connection that asked
 *   zero to two requests before (each in its own write, its answer read), then a request and the upgrade in one write;
 *   the caller answers every request at once, with bodies of 0 to 48 KiB: every request gets its answer, the upgrade gets
 *   101, and no transport is told that it was taken by somebody else. An answer still waiting to be written when the
 *   upgrade comes was there when the socket was at rest: it is no sign of somebody taking the socket.
 *   (Only the last request shares the upgrade's write: with several requests pipelined ahead of an upgrade, Node itself
 *   holds the later answers until the first is finished and emits the upgrade first, with or without a transport.)
 *
 * Generated: the kind of server, the requests before and the size of each answer, the path of the transport.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { serveWebSocket } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { connectTo, listening, serverOf, type Kind } from './tls-pair';
import { stubHub } from './ws-wire';

const SEED = propsSeed(20270120);

const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

describe('transport-contract: an answer still in the write buffer is no sign of a taken socket', () => {
    it('REQ-S117 / REQ-S112: requests and an upgrade in one write, the requests answered at once: every answer, then 101, and nobody told it was taken', async () => {
        const IDS = 'REQ-S117 / REQ-S112';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            60,
            fc.asyncProperty(
                fc.constantFrom<Kind>('http', 'https', 'h2', 'https', 'h2'),
                fc.array(fc.oneof({ weight: 1, arbitrary: fc.integer({ min: 0, max: 16 }) }, { weight: 2, arbitrary: fc.integer({ min: 1000, max: 48 * 1024 }) }), { minLength: 1, maxLength: 3 }),
                fc.constantFrom('/ws', '/socket/x'),
                async (kind, sizes, path) => {
                    const s = serverOf(kind);
                    let n = 0;
                    s.on('request', (q: IncomingMessage, r: ServerResponse) => {
                        q.resume();
                        const size = sizes[n++] ?? 0;
                        r.end('A'.repeat(size));
                    });
                    const { port, shut } = await listening(s, kind);
                    const told: string[] = [];
                    const { hub } = stubHub(100, () => ({ how: 'resolved' }));
                    const t = await serveWebSocket(hub, { server: s, path, idleTimeoutMs: 1000, onError: (_u, m) => void told.push(m) });
                    try {
                        const got = await new Promise<string>((resolve) => {
                            const { sock, ready } = connectTo(kind, port);
                            let buf = '';
                            const done = () => {
                                clearTimeout(timer);
                                sock.destroy();
                                resolve(buf);
                            };
                            const timer = setTimeout(done, 1500);
                            /** the end of the answer to the `i`-th request (its body is `sizes[i]` bytes, Content-Length) */
                            const answered = (i: number) => {
                                const heads = [...buf.matchAll(/HTTP\/1\.1 200[^]*?\r\n\r\n/g)];
                                const h = heads[i];
                                return h !== undefined && buf.length >= h.index + h[0].length + sizes[i]!;
                            };
                            let next = 0;
                            const ask = () => {
                                // the earlier requests one by one, each once the one before is answered; the last with the upgrade
                                if (next < sizes.length - 1) sock.write(`GET /a${next} HTTP/1.1\r\nHost: x\r\n\r\n`);
                                else sock.write(`GET /a${next} HTTP/1.1\r\nHost: x\r\n\r\n` + upgradeText(path));
                                next++;
                            };
                            sock.on('data', (d: Buffer) => {
                                buf += d.toString('latin1');
                                if (/HTTP\/1\.1 101[^\r]*\r\n/.test(buf)) done();
                                else if (next < sizes.length && answered(next - 1)) ask();
                            });
                            sock.on('error', () => {});
                            sock.on('close', done);
                            sock.once(ready, ask);
                        });
                        const answers = [...got.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1]);
                        const expected = [...sizes.map(() => '200'), '101'];
                        tally.set(kind, (tally.get(kind) ?? 0) + 1);
                        const where = (): string => `${kind}, ${sizes.length} request(s) answered with ${show(sizes)} bytes, the last in one write with an upgrade for ${path}: the answers ${show(answers)}; told ${show(told, 600)}`;
                        holds(show(answers) === show(expected), IDS, () => `${where()}; the spec: ${show(expected)}`);
                        holds(!told.some((m) => m.includes('was taken by somebody else')), IDS, () => `${where()}; the spec: nobody is told the upgrade was taken by somebody else`);
                    } finally {
                        await t.close();
                        await shut();
                    }
                },
            ),
        );
        coverage((tally.get('https') ?? 0) > 10 && (tally.get('h2') ?? 0) > 10, 'generator', () => show([...tally]));
    });
});
