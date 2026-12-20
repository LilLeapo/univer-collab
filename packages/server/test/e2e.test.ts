/**
 * L6: the real thing end to end. A WebSocket server on a local port with file storage; sessions connect with
 * the `ws` client; one of them drives a headless Univer. Then the server process "dies" and comes back.
 */
import type { Op } from '@univer-collab/ot';
import type { WsHandle } from '../src/index';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { emptyBook, extractSheet, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { ModelEditor, readBook, Session, type SocketConstructor, UniverEditor, webSocketConnect } from '../../client/src/index';
import { book, setCell, v } from '../../ot/test/helpers';
import { headless, type Headless } from '../../testkit/src/headless';
import { replicatedState } from '../../testkit/src/sim';
import { FileStorage, Hub, Room, serveWebSocket } from '../src/index';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 5));
    }
}

function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'univer-collab-e2e-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    let server: WsHandle | undefined;
    let storage: FileStorage | undefined;
    let hub: Hub | undefined;
    let port = 0;
    const start = async () => {
        storage = new FileStorage(dir, { fsync: false });
        hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4) });
        server = await serveWebSocket(hub, { port });
        port = server.port;
    };
    const stop = async (graceful: boolean) => {
        if (graceful) await hub?.close();
        await server?.close();
        storage?.close();
        server = undefined;
    };
    cleanup.push(() => stop(false));
    const sessions: Session[] = [];
    const join_ = (editor: ModelEditor | UniverEditor) => {
        const session = new Session({
            unit: 'doc',
            editor,
            connect: webSocketConnect(() => `ws://127.0.0.1:${port}`, WebSocket as unknown as SocketConstructor),
            backoff: { minMs: 10, maxMs: 1000 }, // maxMs: at least 1 000 (07 REQ-C61)
        });
        const resyncs: string[] = [];
        session.on('resync', (r) => resyncs.push(`${r.reason}:${r.discarded.length}`));
        session.start();
        sessions.push(session);
        cleanup.push(() => void session.close());
        return { session, resyncs };
    };
    return { dir, start, stop, join: join_, hub: () => hub!, sessions };
}

describe('end to end over WebSocket with file storage', () => {
    it('two model clients and a Univer client edit, the server restarts, everybody converges', async () => {
        const w = setup();
        await w.start();
        const ea = new ModelEditor(emptyBook());
        const eb = new ModelEditor(emptyBook());
        const a = w.join(ea);
        const b = w.join(eb);
        const placeholder = emptyBook();
        placeholder.sheets.set('p', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
        placeholder.order.push('p');
        const h: Headless = headless(placeholder);
        cleanup.push(() => h.dispose());
        const eu = new UniverEditor(h);
        const u = w.join(eu);
        await until(() => w.sessions.every((s) => s.phase === 'live'), 'all live');
        expect(replicatedState(readBook(h))).toBe(replicatedState(ea.book));

        // concurrent edits from all three
        expect(ea.local({ t: 'rows.insert', sheet: 's1', at: 0, n: 1 })).toBe(null);
        expect(eb.local(setCell(3, 0, { c: v('from b') }))).toBe(null);
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 5, endRow: 5, startColumn: 2, endColumn: 2 }, value: { v: 'from univer' } });
        await until(() => w.sessions.every((s) => s.settled && s.revision === 3), 'three revisions everywhere');
        const room = (await w.hub().peek('doc'))!;
        expect(ea.digest()).toBe(room.digest());
        expect(eb.digest()).toBe(room.digest());
        expect(replicatedState(readBook(h))).toBe(replicatedState(room.state()));
        expect(ea.book.sheets.get('s1')!.cells.get(4)?.get(0)?.c?.v).toBe('from b');
        expect(ea.book.sheets.get('s1')!.cells.get(6)?.get(2)?.c?.v).toBe('from univer');

        // the server dies without a goodbye; clients keep editing; it comes back on the same storage
        await w.stop(false);
        await until(() => w.sessions.every((s) => s.phase === 'offline'), 'all offline');
        expect(eb.local(setCell(0, 3, { c: v('while down') }))).toBe(null);
        await w.start();
        await until(() => w.sessions.every((s) => s.settled && s.revision === 4), 'back and settled');
        expect(ea.book.sheets.get('s1')!.cells.get(0)?.get(3)?.c?.v).toBe('while down');
        expect(replicatedState(readBook(h))).toBe(replicatedState(eb.book));
        expect([...a.resyncs, ...b.resyncs, ...u.resyncs]).toEqual([]);

        // what is on disk replays to the same state (REQ-S3), also after a snapshot
        await w.stop(true);
        const again = new FileStorage(w.dir, { fsync: false });
        const reopened = (await Room.open('doc', again))!;
        expect(reopened.head).toBe(4);
        expect(replicatedState(reopened.state())).toBe(replicatedState(eb.book));
        again.close();
    });

    it('a frame beyond the limit closes the connection; the session gives the changeset up and says so (R1P-10, REQ-C24)', async () => {
        const w = setup();
        await w.start();
        // a server that accepts only small frames
        await w.stop(false);
        const storage = new FileStorage(w.dir, { fsync: false });
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4) });
        const server = await serveWebSocket(hub, { port: 0, maxPayload: 2000 });
        cleanup.push(async () => {
            await server.close();
            storage.close();
        });
        const editor = new ModelEditor(emptyBook());
        const session = new Session({
            unit: 'doc',
            editor,
            connect: webSocketConnect(`ws://127.0.0.1:${server.port}`, WebSocket as unknown as SocketConstructor),
            backoff: { minMs: 5, maxMs: 1000 }, // maxMs: at least 1 000 (07 REQ-C61)
        });
        cleanup.push(() => void session.close());
        const resyncs: { reason: string; discarded: Op[] }[] = [];
        session.on('resync', (r) => resyncs.push(r));
        session.start();
        await until(() => session.phase === 'live', 'live');
        const big: Op = setCell(0, 0, { c: v('x'.repeat(5000)) });
        expect(editor.local(big)).toBe(null);
        await until(() => resyncs.length === 1, 'the changeset to be given up', 8000);
        expect(resyncs[0]!.reason).toBe('undeliverable');
        expect(resyncs[0]!.discarded).toEqual([big]);
        expect(editor.book.sheets.get('s1')?.cells.get(0)?.get(0)).toBeUndefined();
        await until(() => session.settled, 'settled again');
    });
});

describe('file storage', () => {
    it('drops a line that a crash cut short, and continues after it (R1P-28)', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'univer-collab-fs-'));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const storage = new FileStorage(dir, { fsync: false });
        const room = await Room.create('doc', storage, book(1, 4, 4));
        const sent: unknown[] = [];
        const conn = { send: (m: unknown) => sent.push(m), close: () => {} };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A' }, { user: 'a', role: 'writer' });
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v(1) })] });
        await room.receive(conn, { type: 'submit', seq: 2, base: 1, ops: [setCell(0, 1, { c: v(2) })] });
        storage.close();
        const logFile = join(dir, 'doc', 'log.jsonl');
        const whole = readFileSync(logFile, 'utf8');
        appendFileSync(logFile, '{"rev":3,"client":"A","seq":3,"ops":[{"t":"cells.s'); // the process died here
        const storage2 = new FileStorage(dir, { fsync: false });
        const reopened = (await Room.open('doc', storage2))!;
        expect(reopened.head).toBe(2);
        expect(reopened.digest()).toBe(room.digest());
        expect(readFileSync(logFile, 'utf8')).toBe(whole);
        // and the next changeset lands on a clean line
        const conn2 = { send: (m: unknown) => sent.push(m), close: () => {} };
        await reopened.join(conn2, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A' }, { user: 'a', role: 'writer' });
        await reopened.receive(conn2, { type: 'submit', seq: 3, base: 2, ops: [setCell(0, 2, { c: v(3) })] });
        storage2.close();
        const storage3 = new FileStorage(dir, { fsync: false });
        expect((await Room.open('doc', storage3))!.head).toBe(3);
        storage3.close();
    });
});
