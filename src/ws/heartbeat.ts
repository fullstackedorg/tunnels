import type { WebSocket } from "ws";
import type { Reason } from "../constants.ts";
import { logger } from "../utils/logger.ts";
import {
    CLOSE_CODES,
    DEFAULT_HEARTBEAT_INTERVAL,
    DEFAULT_HEARTBEAT_TIMEOUT,
} from "../constants.ts";

/** Grace period for a dead peer's close handshake before the socket is destroyed. */
const TERMINATE_GRACE_MS = 1000;

const localCloseReasons = new WeakMap<WebSocket, Reason>();

/**
 * Closes a WebSocket with a taxonomy reason and remembers that reason locally, so close
 * handlers report it even when the peer never answers the close handshake.
 */
export function closeWithReason(ws: WebSocket, reason: Reason): void {
    if (!localCloseReasons.has(ws)) localCloseReasons.set(ws, reason);
    if (ws.readyState !== ws.OPEN) return;
    try {
        ws.close(CLOSE_CODES[reason], reason);
    } catch {
        ws.terminate();
    }
}

/** The reason this process closed the WebSocket with, if it initiated the close. */
export function getLocalCloseReason(ws: WebSocket): Reason | undefined {
    return localCloseReasons.get(ws);
}

interface HeartbeatRecord {
    ws: WebSocket;
    lastReceived: number;
    onSweep?: () => void;
    onTimeout?: () => void;
}

/** Round trip of a WebSocket's pings, in ms: the network both ways plus the peer's read loop. */
export interface RttStats {
    samples: number;
    minMs: number;
    meanMs: number;
    maxMs: number;
    lastMs: number;
}

interface RttRecord {
    /** The ping awaiting its pong: a late pong of an earlier ping is not a sample. */
    pending?: { seq: number; at: number };
    samples: number;
    min: number;
    max: number;
    sum: number;
    last: number;
}

const connections = new Map<WebSocket, HeartbeatRecord>();
// Kept past the close, so close handlers can still report the session's round trip.
const rtts = new WeakMap<WebSocket, RttRecord>();
let pingSeq = 0;
let sweepIntervalMs = DEFAULT_HEARTBEAT_INTERVAL * 1000;
let timeoutLimitMs = DEFAULT_HEARTBEAT_TIMEOUT * 1000;
let sweepTimer: NodeJS.Timeout | null = null;

function ensureSweepTimer(): void {
    if (!sweepTimer) {
        sweepTimer = setInterval(runSweep, sweepIntervalMs);
        sweepTimer.unref();
    }
}

function runSweep(): void {
    const now = Date.now();
    for (const [ws, record] of connections) {
        if (ws.readyState !== ws.OPEN) {
            connections.delete(ws);
            continue;
        }

        if (now - record.lastReceived >= timeoutLimitMs) {
            connections.delete(ws);
            if (record.onTimeout) {
                record.onTimeout();
            }
            closeWithReason(ws, "heartbeat_timeout");
            setTimeout(() => {
                if (ws.readyState !== ws.CLOSED) ws.terminate();
            }, TERMINATE_GRACE_MS).unref();
            continue;
        }

        if (record.onSweep) {
            try {
                record.onSweep();
            } catch {
                // ignore sweep errors
            }
        }

        sendPing(ws);
    }

    if (connections.size === 0 && sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
    }
}

export function setHeartbeatConfig(intervalSeconds: number, timeoutSeconds: number): void {
    sweepIntervalMs = intervalSeconds * 1000;
    timeoutLimitMs = timeoutSeconds * 1000;
    if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
        ensureSweepTimer();
    }
}

/** Pings with a 4-byte sequence the peer echoes in its pong (RFC 6455 5.5.3). */
function sendPing(ws: WebSocket): void {
    const rtt = rtts.get(ws);
    pingSeq = (pingSeq + 1) >>> 0;
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(pingSeq);
    try {
        ws.ping(payload);
        if (rtt) rtt.pending = { seq: pingSeq, at: performance.now() };
    } catch {
        // ignore ping errors
    }
}

function samplePong(ws: WebSocket, data: Buffer): void {
    const rtt = rtts.get(ws);
    const pending = rtt?.pending;
    if (!rtt || !pending || data.length !== 4 || data.readUInt32BE(0) !== pending.seq) return;
    const ms = performance.now() - pending.at;
    rtt.pending = undefined;
    rtt.samples++;
    rtt.min = Math.min(rtt.min, ms);
    rtt.max = Math.max(rtt.max, ms);
    rtt.sum += ms;
    rtt.last = ms;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** The round trip of this side's pings on `ws` so far, also after it closed; undefined before a pong. */
export function getRtt(ws: WebSocket): RttStats | undefined {
    const rtt = rtts.get(ws);
    if (!rtt || rtt.samples === 0) return undefined;
    return {
        samples: rtt.samples,
        minMs: round(rtt.min),
        meanMs: round(rtt.sum / rtt.samples),
        maxMs: round(rtt.max),
        lastMs: round(rtt.last),
    };
}

function onError(err: Error): void {
    logger.debug("WebSocket", `Protocol error: ${err.message}`);
}

export function registerHeartbeat(
    ws: WebSocket,
    options?: { onSweep?: () => void; onTimeout?: () => void }
): () => void {
    const record: HeartbeatRecord = {
        ws,
        lastReceived: Date.now(),
        onSweep: options?.onSweep,
        onTimeout: options?.onTimeout,
    };

    const onFrame = () => {
        record.lastReceived = Date.now();
    };
    const onPong = (data: Buffer) => {
        record.lastReceived = Date.now();
        samplePong(ws, data);
    };

    ws.on("pong", onPong);
    ws.on("ping", onFrame);
    ws.on("message", onFrame);
    // ws closes the WebSocket after a protocol error (1009 for a message over maxPayload, 1002,
    // 1007) and the close handlers report it; unheard, the "error" event would end the process.
    ws.on("error", onError);

    connections.set(ws, record);
    rtts.set(ws, { samples: 0, min: Infinity, max: 0, sum: 0, last: 0 });
    ensureSweepTimer();
    // A first round trip right away: most sessions close before the first sweep.
    if (ws.readyState === ws.OPEN) sendPing(ws);

    const cleanup = () => {
        ws.off("pong", onPong);
        ws.off("ping", onFrame);
        ws.off("message", onFrame);
        connections.delete(ws);
        if (connections.size === 0 && sweepTimer) {
            clearInterval(sweepTimer);
            sweepTimer = null;
        }
    };

    ws.once("close", cleanup);
    return cleanup;
}

export function unregisterHeartbeat(ws: WebSocket): void {
    connections.delete(ws);
    if (connections.size === 0 && sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
    }
}

export function stopHeartbeat(): void {
    if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
    }
    connections.clear();
}
