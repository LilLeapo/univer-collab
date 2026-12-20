/**
 * WebSocket transport for a session. Works with the browser's `WebSocket` and with any constructor of the
 * same shape (the `ws` package in Node).
 */
import type { Connect } from './session';
import { handled } from '@univer-collab/protocol';

interface SocketLike {
    readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    onopen: ((ev: unknown) => void) | null;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onclose: ((ev: unknown) => void) | null;
    onerror: ((ev: unknown) => void) | null;
}

export type SocketConstructor = new (url: string) => SocketLike;

/** `connect` for `Session`: one WebSocket per connection attempt. */
export function webSocketConnect(url: string | (() => string), WebSocketImpl?: SocketConstructor): Connect {
    return (handlers) => {
        const Ctor = WebSocketImpl ?? (globalThis as unknown as { WebSocket?: SocketConstructor }).WebSocket;
        if (!Ctor) throw new Error('no WebSocket implementation available; pass one');
        let closed = false;
        const finish = () => {
            if (closed) return;
            closed = true;
            handlers.close();
        };
        let socket: SocketLike;
        try {
            socket = new Ctor(typeof url === 'function' ? url() : url);
        } catch (e) {
            // 05 REQ-P62 (round 14): what the constructor or the url function throws may be a rejected promise
            handled(e);
            // report asynchronously, as a failed connection would be
            queueMicrotask(finish);
            return { send: () => {}, close: () => {} };
        }
        socket.onopen = () => {
            if (!closed) handlers.open();
        };
        socket.onmessage = (ev) => {
            if (closed) return;
            handlers.message(typeof ev.data === 'string' ? ev.data : String(ev.data));
        };
        socket.onclose = finish;
        socket.onerror = () => {
            try {
                socket.close();
            } catch (e) {
                // nothing to close
                handled(e);
            }
            finish();
        };
        return {
            send: (raw) => {
                if (socket.readyState !== 1) throw new Error('socket is not open');
                socket.send(raw);
            },
            close: () => {
                closed = true;
                try {
                    socket.close();
                } catch (e) {
                    // already closed
                    handled(e);
                }
            },
        };
    };
}
