import { EventEmitter } from 'events';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { URL } from 'url';
import { WebSocket } from 'ws';
import { HealthCheck } from './modules/health-check.js';
import { TunnelManager } from './modules/tunnel-manager.js';
import type { VPNGateway } from './modules/vpn-gateway.js';
import type { ProxyServer } from './modules/proxy-server.js';
import { loadConfig, saveConfig, type NASConfig } from './utils/config-store.js';
import { resolveLocalSubnets } from './utils/local-subnets.js';
import { resolveProxyTargets } from './utils/proxy-target.js';
import { logger } from './utils/logger.js';
import type { WebRTCManager } from './webrtc/webrtc-manager.js';

export interface ClientStatus {
  connected: boolean;
  reconnecting: boolean;
  reconnectAttempts: number;
  latencyMs?: number;
}

export interface TunnelInfo {
  tunnelId: string;
  name: string;
  protocol: 'http' | 'tcp' | 'udp';
  localAddress: string;
  localHostname?: string;
  status: string;
  publicPath?: string;
  enabled?: boolean;
}

export class NASClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private config: NASConfig;
  private status: ClientStatus = {
    connected: false,
    reconnecting: false,
    reconnectAttempts: 0,
  };
  private reconnectTimer?: NodeJS.Timeout;
  private serverUrl: string;
  private sessionId?: string;
  private clientKey?: string;
  private deviceId?: string;
  private webrtcManager?: WebRTCManager;
  private vpnGateway?: VPNGateway;
  private proxyServer?: ProxyServer;
  private localSubnets: string[] = resolveLocalSubnets();
  private pendingPairingResolve?: (key: string) => void;
  private pendingPairingReject?: (err: Error) => void;

  public readonly healthCheck: HealthCheck;
  public readonly tunnelManager: TunnelManager;

  constructor() {
    super();
    this.config = loadConfig();
    this.serverUrl = this.config.serverUrl;
    this.clientKey = this.config.clientKey || undefined;
    this.healthCheck = new HealthCheck(this.serverUrl);
    this.tunnelManager = new TunnelManager(this);
  }

  async connect(): Promise<void> {
    return new Promise(async (resolve, reject) => {
      const url = this.buildUrl();

      try {
        logger.info('Connecting to server', { serverUrl: url });
        this.ws = new WebSocket(url);

        this.ws.on('open', () => {
          logger.info('WebSocket connected');
        });

        this.ws.on('message', (data) => {
          this.handleMessage(data.toString());
        });

        this.ws.on('close', (code, reason) => {
          logger.info('WebSocket closed', { code, reason: reason.toString() });
          this.status.connected = false;
          this.emit('close', { code, reason });
          this.scheduleReconnect();
        });

        this.ws.on('error', (err) => {
          logger.error('WebSocket error', { error: err.message });
          if (this.listenerCount('error') > 0) {
            this.emit('error', err);
          }
          this.status.connected = false;
          this.scheduleReconnect();
        });

        // Resolve or reject based on auth
        this.once('auth_success', () => resolve());
        this.once('auth_failed', (err) => reject(err));

        // Timeout after 30s
        setTimeout(() => {
          if (!this.status.connected) {
            reject(new Error('Connection timeout'));
            this.ws?.close();
          }
        }, 30000);
      } catch (err) {
        reject(err);
      }
    });
  }

  private buildUrl(): string {
    const url = new URL(this.serverUrl);
    if (url.hostname === 'localhost') {
      url.hostname = '127.0.0.1';
    }
    if (this.clientKey) {
      url.searchParams.set('clientKey', this.clientKey);
    }
    return url.toString();
  }

  private handleMessage(data: string): void {
    try {
      const msg = JSON.parse(data);

      switch (msg.type) {
        case 'pairing_code':
          this.handlePairingCode(msg.data.pairingCode);
          break;

        case 'pairing_approved':
          this.handlePairingApproved(msg.data.clientKey, msg.data.clientId);
          break;

        case 'auth_success':
          this.handleAuthSuccess(msg.data);
          break;

        case 'auth_failed':
          this.emit('auth_failed', new Error(msg.reason || 'Auth failed'));
          this.ws?.close();
          break;

        case 'tunnels_sync':
          this.handleTunnelsSync(msg.data.tunnels);
          break;

        case 'tunnel_update':
          this.tunnelManager.handleTunnelUpdate(msg.data);
          if (msg.data?.enabled !== false) {
            this.openTunnel(msg.data?.tunnelId);
          }
          break;

        case 'tunnel_deleted':
          this.tunnelManager.handleTunnelDeleted(msg.data.tunnelId);
          break;

        case 'heartbeat':
          this.send({ type: 'pong', id: msg.id });
          break;

        case 'heartbeat_ack':
          if (msg.data?.ts) {
            this.status.latencyMs = Date.now() - msg.data.ts;
          }
          break;
        case 'tunnel_data':
          this.handleTunnelData(msg.data);
          break;

        case 'tunnel_binary':
          this.handleTunnelBinary(msg.data);
          break;

        default:
          logger.debug('Unknown message type', { type: msg.type });
      }
    } catch (err) {
      logger.error('Failed to parse message', { error: err });
    }
  }

  private handlePairingCode(code: string): void {
    logger.info('Pairing code received', { code });
    this.emit('pairing_code', code);
  }

  private async handlePairingApproved(clientKey: string, clientId: string): Promise<void> {
    logger.info('Pairing approved', { clientKey, clientId });

    // Save clientKey to config
    this.clientKey = clientKey;
    this.config.clientKey = clientKey;
    saveConfig(this.config);

    this.emit('pairing_approved', { clientKey, clientId });

    // Now reconnect with the clientKey
    this.ws?.close();
  }

  private handleAuthSuccess(data: {
    clientId: string;
    clientName: string;
    userId: string;
  }): void {
    logger.info('Auth success', data);
    this.status.connected = true;
    this.status.reconnectAttempts = 0;
    this.deviceId = data.clientId;
    void this.startNetworkServices();
    this.emit('auth_success', data);
  }

  private async startNetworkServices(): Promise<void> {
    // VPN Gateway (TUN mode) is disabled by default to avoid TCP over TCP issues.
    // Use WebRTC proxy mode instead. Uncomment to re-enable legacy TUN mode.
    // await this.startVPNGateway();
    await this.startWebRTCSignal();
  }

  private async startVPNGateway(): Promise<void> {
    if (this.vpnGateway?.isRunning()) return;
    const vpnModule = await import('./modules/vpn-gateway.js').catch((err: any) => {
      logger.warn('VPN gateway module unavailable; continuing with WebSocket tunnel forwarding only', {
        error: err?.message || String(err),
      });
      return undefined;
    });
    if (!vpnModule) return;

    try {
      this.vpnGateway = vpnModule.createVPNGateway({
        tunAddress: '100.64.0.1',
        subnetMask: '255.255.255.0',
        mtu: 1280,
        localSubnets: this.localSubnets,
      });
      await this.vpnGateway.start();
      logger.info('VPN gateway started');
    } catch (err: any) {
      logger.warn('VPN gateway unavailable; using noop fallback', {
        error: err?.message || String(err),
      });
      // Use noop gateway so packets are logged instead of silently dropped
      this.vpnGateway = vpnModule.createNoopVPNGateway({
        tunAddress: '100.64.0.1',
        subnetMask: '255.255.255.0',
        mtu: 1280,
        localSubnets: this.localSubnets,
      });
      await this.vpnGateway.start();
    }
  }

  private async startWebRTCSignal(): Promise<void> {
    if (!this.deviceId || !this.clientKey) return;
    if (this.webrtcManager) return;

    const webrtcModule = await import('./webrtc/webrtc-manager.js').catch((err: any) => {
      logger.warn('WebRTC manager unavailable, using WebSocket tunnel fallback', {
        error: err?.message || String(err),
      });
      return undefined;
    });
    if (!webrtcModule) return;

    this.webrtcManager = new webrtcModule.WebRTCManager({
      serverUrl: this.serverUrl,
      deviceId: this.deviceId,
      clientKey: this.clientKey,
      localSubnets: this.vpnGateway ? this.localSubnets : undefined,
    });

    // Wire VPN gateway ↔ WebRTC data channel (legacy TUN mode)
    this.webrtcManager.onIPPacketReceived = (packet) => {
      if (!this.vpnGateway) {
        logger.warn('Received IP packet from WebRTC but no VPN gateway available', {
          packetLength: packet.length,
        });
        return;
      }
      this.vpnGateway.sendPacket(packet);
    };

    // Wire Proxy Server ↔ WebRTC data channel (new proxy mode)
    const proxyModule = await import('./modules/proxy-server.js').catch(() => undefined);
    if (proxyModule) {
      this.proxyServer = new proxyModule.ProxyServer({
        onProxyConnect: (peerId, streamId) => {
          // Target TCP connection is ready; tell the peer to complete its local
          // handshake only after the NAS side is actually connected.
          this.webrtcManager?.sendProxyConnected(peerId, streamId).catch(() => {});
        },
        onProxyError: (peerId, streamId, message) => {
          // Target TCP connection failed; let the peer reject/reset its stream
          // instead of leaving a half-open local connection.
          this.webrtcManager?.sendProxyError(peerId, streamId, message).catch(() => {});
        },
        onProxyData: (peerId, streamId, data) => {
          // Data from local TCP socket → send to peer via WebRTC
          this.webrtcManager?.sendProxyData(peerId, streamId, data).catch(() => {});
        },
        onProxyClose: (peerId, streamId) => {
          // Local TCP socket closed → notify peer
          this.webrtcManager?.sendProxyClose(peerId, streamId).catch(() => {});
        },
      });

      this.webrtcManager.onPeerDisconnected = (peerId) => {
        // DataChannel closed: every TCP stream opened for this peer is dead.
        this.proxyServer?.closePeerStreams(peerId);
      };
      this.webrtcManager.onProxyConnectReceived = (peerId, msg) => {
        // NAS 虚拟 IP (100.64.0.1) 展开为候选地址依次尝试：容器内 127.0.0.1（web UI 3000 等）
        // → CLOUD_DOCK_NAS_HOST（显式指定的 NAS 主机地址）→ Docker 网关 / host.docker.internal
        // （edge 以 bridge 网络运行时，宿主机上的其他服务只能经网关访问，127.0.0.1 只是容器自身）。
        const targetHosts = resolveProxyTargets(msg.host);
        logger.info('Proxy connect received', {
          peerId,
          streamId: msg.streamId,
          host: msg.host,
          targetHosts,
          port: msg.port,
        });
        this.proxyServer?.handleConnect(peerId, msg.streamId, targetHosts, msg.port);
      };
      this.webrtcManager.onProxyDataReceived = (peerId, msg) => {
        this.proxyServer?.handleData(peerId, msg.streamId, msg.data);
      };
      this.webrtcManager.onProxyCloseReceived = (peerId, msg) => {
        this.proxyServer?.handleClose(peerId, msg.streamId);
      };
      this.webrtcManager.onProxyErrorReceived = (peerId, msg) => {
        logger.warn('Proxy error from peer', { peerId, streamId: msg.streamId, message: msg.message });
        this.proxyServer?.closeStream(msg.streamId);
      };
    }

    this.webrtcManager.start().catch((err) => {
      logger.warn('WebRTC manager failed to start, fallback to tunnel', { error: err?.message || err });
    });

    // Start forwarding packets from VPN gateway to WebRTC or WebSocket fallback
    if (this.vpnGateway) {
      this.vpnGateway.onPacketReceived = (packet) => {
        if (this.webrtcManager?.isReady()) {
          this.webrtcManager.sendIPPacket(packet).catch(() => {});
        } else {
          // Fallback: send via WebSocket tunnel binary
          this.send({
            type: 'tunnel_binary_response',
            id: `vpn_${Date.now()}`,
            data: {
              requestId: 'vpn_fallback',
              data: packet.toString('base64'),
            },
          });
        }
      };
    }
  }

  private handleTunnelsSync(tunnels: TunnelInfo[]): void {
    logger.info('Tunnels sync received', { count: tunnels.length });
    for (const tunnel of tunnels) {
      this.tunnelManager.updateTunnel(tunnel);
      if (tunnel.enabled !== false) {
        this.openTunnel(tunnel.tunnelId);
      }
    }
    this.emit('tunnels_sync', tunnels);
  }

  private openTunnel(tunnelId?: string): void {
    if (!tunnelId) return;
    this.send({
      type: 'tunnel_open',
      id: `open_${Date.now()}_${tunnelId}`,
      data: { tunnelId },
    });
  }

  private async handleTunnelBinary(data: {
    tunnelId: string;
    requestId: string;
    data: string;
    timestamp: number;
  }): Promise<void> {
    try {
      const packet = Buffer.from(data.data, 'base64');
      this.vpnGateway?.sendPacket(packet);
    } catch (err: any) {
      logger.warn('Failed to handle tunnel binary', { error: err.message });
    }
  }

  private async handleTunnelData(data: {
    tunnelId: string;
    requestId: string;
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<void> {
    const tunnel = this.tunnelManager.getTunnel(data.tunnelId);
    if (!tunnel) {
      this.send({
        type: 'tunnel_response',
        id: `resp_${data.requestId}`,
        data: {
          requestId: data.requestId,
          statusCode: 404,
          headers: { 'content-type': 'text/plain' },
          body: Buffer.from('Tunnel not found').toString('base64'),
        },
      });
      return;
    }

    if (tunnel.protocol !== 'http') {
      this.send({
        type: 'tunnel_response',
        id: `resp_${data.requestId}`,
        data: {
          requestId: data.requestId,
          statusCode: 502,
          headers: { 'content-type': 'text/plain' },
          body: Buffer.from('Unsupported protocol').toString('base64'),
        },
      });
      return;
    }

    try {
      const response = await this.forwardHttpToLocal(tunnel.localAddress, data);
      this.send({
        type: 'tunnel_response',
        id: `resp_${data.requestId}`,
        data: response,
      });
    } catch (err: any) {
      this.send({
        type: 'tunnel_response',
        id: `resp_${data.requestId}`,
        data: {
          requestId: data.requestId,
          statusCode: 502,
          headers: { 'content-type': 'text/plain' },
          body: Buffer.from(err?.message || 'Bad Gateway').toString('base64'),
        },
      });
    }
  }

  private forwardHttpToLocal(
    localAddress: string,
    data: {
      requestId: string;
      method?: string;
      path?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  ): Promise<{ requestId: string; statusCode: number; headers: Record<string, string>; body: string }> {
    return new Promise((resolve, reject) => {
      const url = new URL(data.path || '/', `http://${localAddress}`);
      const isHttps = url.protocol === 'https:';
      const bodyBuffer = data.body ? Buffer.from(data.body, 'base64') : Buffer.alloc(0);
      const headers: Record<string, string> = { ...(data.headers || {}) };
      // Strip hop-by-hop headers that must not be forwarded; keeping
      // 'connection: keep-alive' here prevents the agent from releasing
      // sockets and piles up CLOSE_WAIT entries against local services.
      for (const h of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']) {
        delete headers[h];
      }
      const host = localAddress.split(':')[0] || localAddress;
      headers['host'] = host;
      if (bodyBuffer.length > 0) {
        headers['content-length'] = String(bodyBuffer.length);
      } else {
        delete headers['content-length'];
      }
      const req = (isHttps ? httpsRequest : httpRequest)(
        {
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method: data.method || 'GET',
          headers,
          // Dedicated agent per request: never keep the socket alive.
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            resolve({
              requestId: data.requestId,
              statusCode: res.statusCode || 200,
              headers: res.headers as Record<string, string>,
              body: body.toString('base64'),
            });
          });
          res.on('error', (err) => {
            req.destroy();
            reject(err);
          });
        }
      );

      // Hard timeout: if the local service stalls, destroy the socket so it
      // cannot linger in CLOSE_WAIT and reject the pending request.
      req.setTimeout(30000, () => {
        req.destroy(new Error('Local service request timeout'));
      });

      req.on('error', (err) => {
        req.destroy();
        reject(err);
      });

      if (bodyBuffer.length > 0) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }

  send(message: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  // Large data path: prefer WebRTC, fallback to existing tunnel
  async sendLargeData(data: Buffer): Promise<boolean> {
    if (this.webrtcManager?.isReady()) {
      const ok = await this.webrtcManager.sendLargePayload(data);
      if (ok) return true;
    }
    logger.warn('WebRTC not ready, fallback to tunnel', { size: data.length });
    return false;
  }

  async sendLargeDataWithFallback(
    data: Buffer,
    fallback: () => Promise<boolean>
  ): Promise<boolean> {
    const ok = await this.sendLargeData(data);
    if (ok) return true;
    return fallback();
  }

  updateConnectionConfig(updates: Partial<NASConfig>): void {
    this.config = { ...this.config, ...updates };
    if (updates.serverUrl) {
      this.serverUrl = updates.serverUrl;
      this.healthCheck.setServerUrl(this.serverUrl);
    }
    if (updates.clientKey !== undefined) this.clientKey = updates.clientKey || undefined;
    saveConfig(this.config);
  }

  async reconnect(): Promise<void> {
    this.disconnect();
    await this.connect();
  }

  disconnect(): void {
    logger.info('Disconnecting');
    this.status.connected = false;
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close(1000, 'Client disconnect');
      this.ws = null;
    }
    this.vpnGateway?.stop();
    this.vpnGateway = undefined;
    this.webrtcManager?.close();
    this.webrtcManager = undefined;
    this.proxyServer?.closeAll();
    this.proxyServer = undefined;
  }

  getStatus(): ClientStatus {
    return { ...this.status };
  }

  isConnected(): boolean {
    return this.status.connected;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    this.status.reconnecting = true;
    this.status.reconnectAttempts++;

    const delay = Math.min(
      this.config.reconnectInterval * Math.pow(2, this.status.reconnectAttempts - 1),
      this.config.maxReconnectDelay
    );

    logger.info('Scheduling reconnect', {
      attempt: this.status.reconnectAttempts,
      delayMs: delay,
    });

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = undefined;
      try {
        await this.connect();
      } catch {
        // Will trigger reconnect loop
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  setConfig(newConfig: Partial<NASConfig>): void {
    this.config = { ...this.config, ...newConfig };
  }
}
