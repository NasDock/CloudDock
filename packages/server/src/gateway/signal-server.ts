import { WebSocketServer, WebSocket } from 'ws';
import { Server } from 'http';
import { FastifyInstance } from 'fastify';
import { prisma } from '../plugins/database.plugin.js';
import { buildTurnServersFromEnv, type TurnServerConfig } from '../utils/turn-credentials.js';

const SIGNAL_WS_PATH = '/ws/signal';

type Role = 'nas' | 'mobile' | 'desktop';

type SignalConnection = {
  nas?: WebSocket | undefined;
  mobile?: WebSocket | undefined;
  desktop?: WebSocket | undefined;
  userId: string;
  deviceId: string;
};

const connections = new Map<string, SignalConnection>(); // deviceId -> conn

function getRoleFromParams(roleParam: string | null, clientKey: string | null, token: string | null): Role | null {
  if (roleParam === 'nas' || roleParam === 'mobile' || roleParam === 'desktop') return roleParam;
  if (clientKey) return 'nas';
  if (token) return 'mobile';
  return null;
}

export class SignalServer {
  private fastify: FastifyInstance;

  constructor(fastify: FastifyInstance) {
    this.fastify = fastify;
  }

  async start(httpServer: Server): Promise<void> {
    const wss = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', (request, socket, head) => {
      const pathname = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`).pathname;
      if (pathname === SIGNAL_WS_PATH) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      }
    });

    wss.on('connection', (ws: WebSocket, request) => {
      this.handleConnection(ws, request);
    });

    this.fastify.log.info(`Signal WebSocket started on path ${SIGNAL_WS_PATH}`);
  }

  private async handleConnection(ws: WebSocket, request: any): Promise<void> {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const deviceId = url.searchParams.get('deviceId')?.trim();
    const roleParam = url.searchParams.get('role');
    const clientKey = url.searchParams.get('clientKey');
    const token = url.searchParams.get('token');

    if (!deviceId) {
      this.fastify.log.warn({ roleParam }, 'Rejecting signal connection: deviceId required');
      ws.close(1008, 'deviceId required');
      return;
    }

    const role = getRoleFromParams(roleParam, clientKey, token);
    if (!role) {
      this.fastify.log.warn({ deviceId, roleParam }, 'Rejecting signal connection: role required');
      ws.close(1008, 'role required');
      return;
    }

    try {
      let userId: string | null = null;

      if (role === 'nas') {
        if (!clientKey) {
          this.fastify.log.warn({ deviceId, role }, 'Rejecting signal connection: clientKey required for nas');
          ws.close(1008, 'clientKey required for nas');
          return;
        }
        const client = await prisma.client.findUnique({
          where: { clientId: deviceId },
          select: { clientId: true, clientKey: true, userId: true, enabled: true },
        });
        if (!client || client.clientKey !== clientKey) {
          this.fastify.log.warn({ deviceId, role }, 'Rejecting signal connection: invalid clientKey');
          ws.close(4001, 'Invalid clientKey');
          return;
        }
        if (!client.enabled) {
          this.fastify.log.warn({ deviceId, role, userId: client.userId }, 'Rejecting signal connection: client disabled');
          ws.close(4003, 'Client disabled');
          return;
        }
        userId = client.userId;
      } else {
        // mobile and desktop both use JWT token auth
        if (!token) {
          this.fastify.log.warn({ deviceId, role }, 'Rejecting signal connection: token required');
          ws.close(1008, `token required for ${role}`);
          return;
        }
        const decoded = this.fastify.jwt.verify(token) as { userId?: string; sub?: string };
        userId = decoded.userId || decoded.sub || null;
        if (!userId) {
          this.fastify.log.warn({ deviceId, role }, 'Rejecting signal connection: invalid token');
          ws.close(4001, 'Invalid token');
          return;
        }
        const client = await prisma.client.findUnique({
          where: { clientId: deviceId },
          select: { clientId: true, userId: true, enabled: true },
        });
        if (!client || client.userId !== userId) {
          this.fastify.log.warn({ deviceId, role, userId }, 'Rejecting signal connection: device not owned by user');
          ws.close(4003, 'Device not owned by user');
          return;
        }
        if (!client.enabled) {
          this.fastify.log.warn({ deviceId, role, userId }, 'Rejecting signal connection: client disabled');
          ws.close(4003, 'Client disabled');
          return;
        }
      }

      if (!userId) {
        this.fastify.log.warn({ deviceId, role }, 'Rejecting signal connection: missing authenticated user');
        ws.close(4001, 'Invalid user');
        return;
      }

      const conn: SignalConnection = connections.get(deviceId) || { userId, deviceId };
      if (role === 'nas') {
        conn.nas = ws;
      } else if (role === 'mobile') {
        conn.mobile = ws;
      } else {
        conn.desktop = ws;
      }
      connections.set(deviceId, conn);

      (ws as any).deviceId = deviceId;
      (ws as any).role = role;

      this.fastify.log.info({ deviceId, role, userId }, 'Signal client connected');

      // Generate temporary TURN credentials (short-lived, no long-term secret exposed to clients)
      const turnServers: TurnServerConfig[] = buildTurnServersFromEnv();
      if (turnServers.length > 0) {
        this.fastify.log.info({ deviceId, role, turnCount: turnServers.length }, 'Generated temporary TURN credentials');
      }

      this.sendSignalReady(ws, conn, role, turnServers);

      // A mobile caller must not send an offer until the NAS signal socket is
      // present. If the NAS joins after the mobile, explicitly notify the
      // caller; otherwise the initial offer is dropped and never retried.
      if (role === 'nas') {
        this.notifyMobileOfNasAvailability(conn);
      }

      ws.on('message', (data: Buffer) => {
        try {
          const message = JSON.parse(data.toString());
          this.forwardMessage(deviceId, role, message);
        } catch (err) {
          this.fastify.log.error({ err }, 'Failed to parse signal message');
        }
      });

      ws.on('close', (code, reason) => {
        this.fastify.log.info({
          deviceId,
          role,
          code,
          reason: reason.toString(),
        }, 'Signal client disconnected');

        const existing = connections.get(deviceId);
        if (!existing) return;
        let nasPresenceChanged = false;
        if (role === 'nas' && existing.nas === ws) {
          existing.nas = undefined;
          nasPresenceChanged = true;
        }
        if (role === 'mobile' && existing.mobile === ws) existing.mobile = undefined;
        if (role === 'desktop' && existing.desktop === ws) existing.desktop = undefined;
        // Only notify the mobile when the NAS socket actually went away. A
        // stale close event from a replaced NAS socket must not trigger a
        // needless mobile renegotiation.
        if (nasPresenceChanged && existing.mobile) {
          this.notifyMobileOfNasAvailability(existing);
        }
        if (!existing.nas && !existing.mobile && !existing.desktop) {
          connections.delete(deviceId);
        }
      });
    } catch (err) {
      this.fastify.log.error({ err }, 'Signal auth error');
      ws.close(4001, 'Auth error');
    }
  }

  private sendSignalReady(
    ws: WebSocket,
    conn: SignalConnection,
    role: Role,
    turnServers: TurnServerConfig[],
  ): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({
      type: 'signal_ready',
      id: `sig_${Date.now()}`,
      deviceId: conn.deviceId,
      data: {
        deviceId: conn.deviceId,
        role,
        nasOnline: conn.nas?.readyState === WebSocket.OPEN,
        turnServers,
      },
    }));
  }

  private notifyMobileOfNasAvailability(conn: SignalConnection): void {
    if (!conn.mobile || conn.mobile.readyState !== WebSocket.OPEN) return;
    this.sendSignalReady(conn.mobile, conn, 'mobile', buildTurnServersFromEnv());
  }

  private forwardMessage(deviceId: string, from: Role, message: any): void {
    const conn = connections.get(deviceId);
    if (!conn) {
      this.fastify.log.warn({
        deviceId,
        from,
        type: message?.type,
        messageId: message?.id,
      }, 'Signal message dropped because no connection exists for device');
      return;
    }

    const targets: { role: Role; ws: WebSocket }[] = [];
    if (conn.nas && conn.nas.readyState === WebSocket.OPEN && from !== 'nas') {
      targets.push({ role: 'nas', ws: conn.nas });
    }
    if (conn.mobile && conn.mobile.readyState === WebSocket.OPEN && from !== 'mobile') {
      targets.push({ role: 'mobile', ws: conn.mobile });
    }
    if (conn.desktop && conn.desktop.readyState === WebSocket.OPEN && from !== 'desktop') {
      targets.push({ role: 'desktop', ws: conn.desktop });
    }

    this.fastify.log.info({
      deviceId,
      from,
      type: message?.type,
      messageId: message?.id,
      targetRoles: targets.map((target) => target.role),
      targetCount: targets.length,
    }, targets.length > 0 ? 'Forwarding signal message' : 'Signal message has no open peer targets');

    const payload = JSON.stringify({ ...message, from });
    for (const target of targets) {
      target.ws.send(payload);
    }
  }
}

