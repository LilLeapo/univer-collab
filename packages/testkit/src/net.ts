/**
 * An in-memory network between sessions and a hub, for scenario tests and simulations (spec 09 L5).
 * Nothing moves by itself: the test decides which frame is delivered when, which connection breaks, and
 * which timer fires.
 */
import type { Clock, Connect, WireHandlers } from '../../client/src/session';
import type { Hub, Peer } from '../../server/src/hub';
import { parseServerMessage } from '../../protocol/src/index';

export class FakeClock implements Clock {
    t = 0;
    private next = 1;
    readonly timers = new Map<number, { at: number; fn: () => void }>();

    now(): number {
        return this.t;
    }

    setTimeout(fn: () => void, ms: number): unknown {
        const id = this.next++;
        this.timers.set(id, { at: this.t + ms, fn });
        return id;
    }

    clearTimeout(handle: unknown): void {
        this.timers.delete(handle as number);
    }

    /** Fire the earliest timer (moving time forward to it). Returns false when there is none. */
    fireNext(filter?: (dueIn: number) => boolean): boolean {
        let best: number | undefined;
        for (const [id, t] of this.timers) {
            if (filter && !filter(t.at - this.t)) continue;
            if (best === undefined || t.at < this.timers.get(best)!.at) best = id;
        }
        if (best === undefined) return false;
        const t = this.timers.get(best)!;
        this.timers.delete(best);
        this.t = Math.max(this.t, t.at);
        t.fn();
        return true;
    }

    /** Move time forward, firing what falls due, in order. */
    advance(ms: number): void {
        const until = this.t + ms;
        for (;;) {
            let best: number | undefined;
            for (const [id, t] of this.timers) if (t.at <= until && (best === undefined || t.at < this.timers.get(best)!.at)) best = id;
            if (best === undefined) break;
            const t = this.timers.get(best)!;
            this.timers.delete(best);
            this.t = Math.max(this.t, t.at);
            t.fn();
        }
        this.t = until;
    }
}

type Down = { kind: 'open' } | { kind: 'frame'; raw: string } | { kind: 'close' };

export class Link {
    readonly up: string[] = [];
    readonly down: Down[] = [];
    /** the client still uses the link (and the server has not been told it is gone) */
    alive = true;
    /**
     * The client let go of the link, but the server has not heard yet (only where `Net.lagCloses` says so): what
     * the client wrote before the close still reaches the server, then the close itself. Nothing reaches the
     * client any more (review r3-protocol §5.4, R3P-4).
     */
    closing = false;
    /** the server closed its side */
    serverClosed = false;
    peer!: Peer;
    /** frames delivered in each direction (tests) */
    readonly seen = { up: [] as string[], down: [] as string[] };

    constructor(readonly name: string, readonly handlers: WireHandlers) {}
}

export class Net {
    readonly links: Link[] = [];
    private pending: Promise<void>[] = [];
    /** observers of every frame, as it is delivered */
    onUp?: (link: Link, raw: string) => void;
    onDown?: (link: Link, raw: string) => void;
    /**
     * Whether a close by the client lags behind what the client wrote before it, like a stalled stream (TCP
     * delivers the data written before the FIN). Such a link stays `closing` until `stepUp` has delivered its
     * frames and then the close. Default: never; the server hears of a client's close at once.
     */
    lagCloses?: (link: Link) => boolean;
    /**
     * 05 REQ-P30: every frame the server sends passes the client's parser. Each one is parsed as it leaves the hub;
     * what the parser refuses is kept here (link, the parser's reason, the start of the frame), and the simulation
     * fails on it (R6P-A1, R6P-A4, R6P-B6).
     */
    readonly refused: { link: string; error: string; frame: string }[] = [];

    constructor(public hub: Hub) {}

    /** The `connect` function for a session. Every call makes a new link. */
    connector(name: string): Connect {
        return (handlers) => {
            const link = new Link(name, handlers);
            const hub = this.hub;
            link.peer = hub.accept({
                send: (raw) => {
                    const parsed = parseServerMessage(raw);
                    if (!parsed.ok) this.refused.push({ link: name, error: parsed.error, frame: raw.slice(0, 300) });
                    if (link.alive) link.down.push({ kind: 'frame', raw });
                },
                close: () => {
                    if (link.closing) {
                        // the client had let go already: the server's close ends what was still on its way
                        link.closing = false;
                        link.up.length = 0;
                        this.pending.push(link.peer.closed());
                        return;
                    }
                    if (!link.alive) return;
                    // frames sent before the close still arrive, then the close
                    link.serverClosed = true;
                    link.down.push({ kind: 'close' });
                    link.up.length = 0;
                    this.pending.push(link.peer.closed());
                },
            });
            link.down.push({ kind: 'open' });
            this.links.push(link);
            return {
                send: (raw) => {
                    if (link.alive) link.up.push(raw);
                },
                close: () => this.clientClose(link),
            };
        };
    }

    private clientClose(link: Link): void {
        if (!link.alive) return;
        if (!link.serverClosed && this.lagCloses?.(link)) {
            link.alive = false;
            link.closing = true;
            link.down.length = 0;
            return;
        }
        this.kill(link);
    }

    private kill(link: Link): void {
        if (link.closing) {
            link.closing = false;
            link.up.length = 0;
            this.pending.push(link.peer.closed());
            return;
        }
        if (!link.alive) return;
        link.alive = false;
        link.up.length = 0;
        link.down.length = 0;
        this.pending.push(link.peer.closed());
    }

    live(name?: string): Link[] {
        return this.links.filter((l) => l.alive && (name === undefined || l.name === name));
    }

    /** Links the client has let go of whose frames, or whose close, have not reached the server yet. */
    lagging(name?: string): Link[] {
        return this.links.filter((l) => l.closing && (name === undefined || l.name === name));
    }

    /** Wait for the server to finish what it was given. */
    async drain(): Promise<void> {
        while (this.pending.length) await this.pending.shift();
        await this.hub.idle();
    }

    /** Deliver the oldest client->server frame of a link; of a lagging link with nothing left, its close. */
    async stepUp(link: Link): Promise<boolean> {
        if (link.closing && link.up.length === 0) {
            this.kill(link);
            await this.drain();
            return true;
        }
        if (!(link.alive || link.closing) || link.up.length === 0) return false;
        const raw = link.up.shift()!;
        link.seen.up.push(raw);
        this.onUp?.(link, raw);
        await link.peer.message(raw);
        await this.drain();
        return true;
    }

    /** Deliver the oldest server->client event of a link. */
    async stepDown(link: Link): Promise<boolean> {
        if (!link.alive || link.down.length === 0) return false;
        const ev = link.down.shift()!;
        if (ev.kind === 'open') link.handlers.open();
        else if (ev.kind === 'frame') {
            link.seen.down.push(ev.raw);
            this.onDown?.(link, ev.raw);
            link.handlers.message(ev.raw);
        } else {
            link.alive = false;
            link.up.length = 0;
            link.down.length = 0;
            link.handlers.close();
        }
        await this.drain();
        return true;
    }

    /** The network breaks a connection: what was on its way is lost, both ends find out. */
    async cut(link: Link): Promise<void> {
        if (link.closing) {
            this.kill(link);
            await this.drain();
            return;
        }
        if (!link.alive) return;
        this.kill(link);
        link.handlers.close();
        await this.drain();
    }

    /** Deliver everything, in order, until nothing is on its way. */
    async settle(max = 100_000): Promise<void> {
        await this.drain();
        for (let i = 0; i < max; i++) {
            let moved = false;
            for (const link of [...this.links]) {
                while (await this.stepUp(link)) moved = true;
                while (await this.stepDown(link)) moved = true;
            }
            if (!moved) return;
        }
        throw new Error('the network does not come to rest');
    }

    /** Replace the server (a restart). Every connection breaks. */
    async restart(hub: Hub): Promise<void> {
        for (const link of [...this.live(), ...this.lagging()]) await this.cut(link);
        await this.drain();
        this.hub = hub;
    }
}
