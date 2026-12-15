/**
 * Socket.IO hub.
 *   user:{id}     – every signed-in user (notifications)
 *   partner:{id}  – a technician's devices (offers, job updates, wallet)
 *   job:{id}      – customer tracking page for one job (public, via tracking token)
 *   ops           – control-tower dashboards (live map, dispatch feed)
 * All emit helpers are no-ops until initRealtime() runs, which keeps services testable.
 */
import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { db } from '../db/index.js';
import { verifyAccessToken, type AuthUser } from '../lib/auth.js';
import { log } from '../lib/logger.js';

let io: Server | null = null;

export const rooms = {
  user: (id: string) => `user:${id}`,
  partner: (id: string) => `partner:${id}`,
  job: (id: string) => `job:${id}`,
  ops: 'ops',
};

export type FeedKind = 'dispatch' | 'job' | 'partner' | 'payment' | 'alert' | 'system';
export type FeedLevel = 'info' | 'success' | 'warning' | 'danger';

export interface FeedEvent {
  id: number;
  kind: FeedKind;
  level: FeedLevel;
  message: string;
  at: string;
  meta?: Record<string, unknown>;
}

const feed: FeedEvent[] = [];
let feedSeq = 0;

type LocationHandler = (partnerId: string, payload: unknown) => void;
type PresenceHandler = (partnerId: string, connected: boolean) => void;
let locationHandler: LocationHandler | null = null;
let presenceHandler: PresenceHandler | null = null;

export function onPartnerLocation(handler: LocationHandler) {
  locationHandler = handler;
}
export function onPartnerPresence(handler: PresenceHandler) {
  presenceHandler = handler;
}

export function initRealtime(server: HttpServer, corsOrigin: string[] | true) {
  io = new Server(server, {
    cors: { origin: corsOrigin, credentials: true },
    pingInterval: 15_000,
    pingTimeout: 20_000,
  });

  io.use(async (socket, next) => {
    const auth = (socket.handshake.auth ?? {}) as { token?: string; trackToken?: string };
    try {
      if (auth.token) {
        socket.data.user = await verifyAccessToken(auth.token);
        return next();
      }
      if (auth.trackToken) {
        const job = await db.one<{ id: string }>(`SELECT id FROM jobs WHERE tracking_token = $1`, [auth.trackToken]);
        if (!job) return next(new Error('not_found'));
        socket.data.trackJobId = job.id;
        return next();
      }
    } catch {
      return next(new Error('unauthorized'));
    }
    next(new Error('unauthorized'));
  });

  io.on('connection', (socket) => {
    const user = socket.data.user as AuthUser | undefined;
    if (user) {
      socket.join(rooms.user(user.id));
      if (user.role === 'partner') {
        socket.join(rooms.partner(user.id));
        presenceHandler?.(user.id, true);
        socket.on('location:update', (payload: unknown) => locationHandler?.(user.id, payload));
        socket.on('disconnect', () => {
          const still = io?.sockets.adapter.rooms.get(rooms.partner(user.id))?.size ?? 0;
          if (!still) presenceHandler?.(user.id, false);
        });
      }
      if (user.role === 'admin') {
        socket.join(rooms.ops);
        socket.emit('ops:feed:init', recentFeed());
      }
    } else if (socket.data.trackJobId) {
      socket.join(rooms.job(socket.data.trackJobId as string));
    }
  });

  log.ok('Realtime (Socket.IO) ready');
  return io;
}

export function emit(room: string | string[], event: string, payload: unknown) {
  io?.to(room).emit(event, payload);
}

export function isPartnerConnected(partnerId: string): boolean {
  return (io?.sockets.adapter.rooms.get(rooms.partner(partnerId))?.size ?? 0) > 0;
}

export function opsFeed(kind: FeedKind, level: FeedLevel, message: string, meta?: Record<string, unknown>) {
  const ev: FeedEvent = { id: ++feedSeq, kind, level, message, at: new Date().toISOString(), meta };
  feed.push(ev);
  if (feed.length > 300) feed.splice(0, feed.length - 300);
  emit(rooms.ops, 'ops:feed', ev);
}

export function recentFeed(limit = 80): FeedEvent[] {
  return feed.slice(-limit).reverse();
}

export async function closeRealtime() {
  if (!io) return;
  await new Promise<void>((resolve) => io!.close(() => resolve()));
  io = null;
}
