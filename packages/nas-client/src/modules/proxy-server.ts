import { Socket } from 'net';
import { logger } from '../utils/logger.js';

export interface ProxyServerConfig {
  // Called when the local TCP connection to (host, port) has been established.
  onProxyConnect: (peerId: string, streamId: string, host: string, port: number) => void;
  // Called when the local TCP connection could not be established.
  onProxyError: (peerId: string, streamId: string, message: string) => void;
  // Called when data arrives from the local TCP socket for a stream.
  onProxyData: (peerId: string, streamId: string, data: Buffer) => void;
  // Called when a connected local TCP socket closed.
  onProxyClose: (peerId: string, streamId: string) => void;
  // Timeout for establishing the local TCP connection (default 10s).
  connectTimeoutMs?: number;
  // Maximum bytes buffered before the local TCP connection is established.
  maxPendingBytes?: number;
}

interface ProxyStream {
  streamId: string;
  peerId: string;
  socket: Socket;
  connected: boolean;
  connectTimer?: ReturnType<typeof setTimeout>;
  pendingData: Buffer[];
  pendingBytes: number;
  notifiedConnect: boolean;
  notifiedError: boolean;
  notifiedClose: boolean;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_PENDING_BYTES = 1024 * 1024;

/**
 * ProxyServer runs on the NAS side.
 * It receives proxy commands from peers over WebRTC DataChannel,
 * opens local TCP connections, and forwards data bidirectionally.
 *
 * Lifecycle per stream:
 *   proxy_connect received
 *     -> stream registered immediately in "connecting" state (early data is buffered)
 *     -> local TCP connect succeeds
 *     -> onProxyConnect() (NAS sends proxy_connected to the peer)
 *     -> buffered data is flushed to the local socket
 *     -> bidirectional data forwarding
 *   local TCP connect fails / times out
 *     -> onProxyError() (NAS sends proxy_error to the peer)
 */
export class ProxyServer {
  private streams = new Map<string, ProxyStream>();
  private readonly connectTimeoutMs: number;
  private readonly maxPendingBytes: number;

  constructor(private config: ProxyServerConfig) {
    this.connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxPendingBytes = config.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
  }

  /**
   * Handle proxy_connect from a peer.
   * Opens a TCP connection to the target host:port and registers the stream
   * immediately so data arriving during the handshake is not lost.
   */
  async handleConnect(peerId: string, streamId: string, host: string, port: number): Promise<void> {
    const existing = this.streams.get(streamId);
    if (existing) {
      logger.warn('Proxy stream already exists', { streamId, peerId });
      return;
    }

    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      logger.warn('Proxy connect rejected: invalid port', { streamId, host, port });
      this.config.onProxyError(peerId, streamId, `Invalid target port: ${port}`);
      return;
    }

    if (!host) {
      logger.warn('Proxy connect rejected: missing host', { streamId, port });
      this.config.onProxyError(peerId, streamId, 'Missing target host');
      return;
    }

    const socket = new Socket();
    const stream: ProxyStream = {
      streamId,
      peerId,
      socket,
      connected: false,
      pendingData: [],
      pendingBytes: 0,
      notifiedConnect: false,
      notifiedError: false,
      notifiedClose: false,
    };

    // Register BEFORE connect() so proxy_data arriving while the TCP handshake
    // is in flight is buffered instead of being dropped as "stream not found".
    this.streams.set(streamId, stream);

    stream.connectTimer = setTimeout(() => {
      if (!stream.connected) {
        logger.warn('Proxy TCP connect timeout', { streamId, host, port });
        this.failStream(stream, `TCP connect timeout after ${this.connectTimeoutMs}ms`);
      }
    }, this.connectTimeoutMs);

    socket.on('connect', () => {
      this.clearConnectTimer(stream);
      if (this.streams.get(streamId) !== stream) {
        // Stream was closed while connecting.
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        return;
      }
      stream.connected = true;
      logger.info('Proxy TCP connected', { streamId, host, port });
      stream.notifiedConnect = true;
      this.config.onProxyConnect(peerId, streamId, host, port);
      this.flushPendingData(stream);
    });

    socket.on('data', (data: Buffer) => {
      if (this.streams.get(streamId) !== stream) return;
      this.config.onProxyData(peerId, streamId, data);
    });

    socket.on('close', () => {
      this.clearConnectTimer(stream);
      logger.debug('Proxy TCP closed', { streamId });
      if (this.streams.get(streamId) === stream) {
        this.streams.delete(streamId);
      }
      if (stream.connected && !stream.notifiedClose && !stream.notifiedError) {
        stream.notifiedClose = true;
        this.config.onProxyClose(peerId, streamId);
      }
    });

    socket.on('error', (err) => {
      this.clearConnectTimer(stream);
      logger.warn('Proxy TCP error', { streamId, error: err.message });
      if (!stream.connected) {
        this.failStream(stream, err?.message || 'TCP connection failed');
      } else {
        // A connected socket error is followed by 'close', which notifies the peer.
        this.removeStream(stream);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
    });

    try {
      socket.connect({ port, host });
    } catch (err: any) {
      this.clearConnectTimer(stream);
      this.failStream(stream, err?.message || 'TCP connect initiation failed');
    }
  }

  /**
   * Handle proxy_data from a peer.
   * Writes data to the local TCP socket, or buffers it while the local TCP
   * connection is still being established.
   */
  handleData(peerId: string, streamId: string, data: Buffer): void {
    const stream = this.streams.get(streamId);
    if (!stream || stream.peerId !== peerId) {
      logger.warn('Proxy stream not found for data', { streamId, peerId });
      return;
    }

    if (!stream.connected) {
      if (stream.pendingBytes + data.length > this.maxPendingBytes) {
        logger.warn('Proxy pending buffer overflow', { streamId, pendingBytes: stream.pendingBytes });
        this.failStream(stream, 'Pending buffer overflow before TCP connect completed');
        return;
      }
      // Copy: the caller may reuse the underlying buffer for later frames.
      stream.pendingData.push(Buffer.from(data));
      stream.pendingBytes += data.length;
      return;
    }

    this.writeToSocket(stream, data);
  }

  /**
   * Handle proxy_close from a peer.
   * Closes the local TCP socket without echoing proxy_close back.
   */
  handleClose(peerId: string, streamId: string): void {
    const stream = this.streams.get(streamId);
    if (!stream || stream.peerId !== peerId) return;
    this.closeStream(streamId, false);
  }

  /**
   * Close a stream by streamId.
   */
  closeStream(streamId: string, notifyPeer = false): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.clearConnectTimer(stream);
    this.streams.delete(streamId);
    stream.pendingData = [];
    stream.pendingBytes = 0;

    if (stream.connected && notifyPeer && !stream.notifiedClose && !stream.notifiedError) {
      stream.notifiedClose = true;
      this.config.onProxyClose(stream.peerId, streamId);
    } else {
      stream.notifiedClose = true;
    }

    try {
      stream.socket.destroy();
    } catch {
      // ignore
    }
  }

  /**
   * Close and destroy all streams belonging to a peer (e.g. the mobile's
   * WebRTC DataChannel closed). The peer is gone, so no notification is sent.
   */
  closePeerStreams(peerId: string): void {
    for (const [streamId, stream] of this.streams) {
      if (stream.peerId !== peerId) continue;
      this.clearConnectTimer(stream);
      this.streams.delete(streamId);
      stream.notifiedClose = true;
      stream.pendingData = [];
      stream.pendingBytes = 0;
      try {
        stream.socket.destroy();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Close all streams.
   */
  closeAll(): void {
    for (const stream of this.streams.values()) {
      this.clearConnectTimer(stream);
      stream.notifiedClose = true;
      stream.pendingData = [];
      stream.pendingBytes = 0;
      try {
        stream.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.streams.clear();
  }

  getStreamCount(): number {
    return this.streams.size;
  }

  private writeToSocket(stream: ProxyStream, data: Buffer): void {
    try {
      stream.socket.write(data, (err) => {
        if (err) {
          logger.warn('Proxy TCP write failed', { streamId: stream.streamId, error: err.message });
          this.closeStream(stream.streamId, true);
        }
      });
    } catch (err: any) {
      logger.warn('Proxy TCP write threw', { streamId: stream.streamId, error: err?.message || String(err) });
      this.closeStream(stream.streamId, true);
    }
  }

  private flushPendingData(stream: ProxyStream): void {
    if (stream.pendingData.length === 0) return;
    const chunks = stream.pendingData;
    stream.pendingData = [];
    stream.pendingBytes = 0;
    for (const chunk of chunks) {
      if (this.streams.get(stream.streamId) !== stream || !stream.connected) break;
      this.writeToSocket(stream, chunk);
    }
  }

  private failStream(stream: ProxyStream, message: string): void {
    if (stream.notifiedError || stream.notifiedClose) return;
    stream.notifiedError = true;
    this.clearConnectTimer(stream);
    if (this.streams.get(stream.streamId) === stream) {
      this.streams.delete(stream.streamId);
    }
    stream.pendingData = [];
    stream.pendingBytes = 0;
    try {
      stream.socket.destroy();
    } catch {
      // ignore
    }
    this.config.onProxyError(stream.peerId, stream.streamId, message);
  }

  private removeStream(stream: ProxyStream): void {
    if (this.streams.get(stream.streamId) === stream) {
      this.streams.delete(stream.streamId);
    }
    stream.pendingData = [];
    stream.pendingBytes = 0;
  }

  private clearConnectTimer(stream: ProxyStream): void {
    if (stream.connectTimer) {
      clearTimeout(stream.connectTimer);
      stream.connectTimer = undefined;
    }
  }
}
