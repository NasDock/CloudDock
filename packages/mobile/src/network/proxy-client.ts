import { fromByteArray, toByteArray } from 'base64-js';

export interface ProxyClientBridge {
  sendProxyPacket: (streamId: string, dataBase64: string) => Promise<{ success: boolean }>;
  closeProxyStream: (streamId: string) => Promise<{ success: boolean }>;
  confirmProxyStream: (streamId: string) => Promise<{ success: boolean }>;
  resetProxyStream: (streamId: string) => Promise<{ success: boolean }>;
}

export interface ProxyClientConfig {
  onProxyConnect: (streamId: string, host: string, port: number) => void;
  onProxyData: (streamId: string, data: ArrayBuffer) => void;
  onProxyClose: (streamId: string) => void;
  /** Optional native bridge override (used by tests). */
  bridge?: ProxyClientBridge;
}

interface ProxyStream {
  streamId: string;
  host: string;
  port: number;
  connected: boolean;
}

type ProxyClientListener = (streamId: string, data?: ArrayBuffer) => void;

async function loadNativeBridge(): Promise<ProxyClientBridge> {
  // Imported lazily to avoid a circular dependency (and to keep unit tests
  // independent from react-native modules).
  const vpn = await import('../native/vpn');
  return {
    sendProxyPacket: vpn.sendProxyPacket,
    closeProxyStream: vpn.closeProxyStream,
    confirmProxyStream: vpn.confirmProxyStream,
    resetProxyStream: vpn.resetProxyStream,
  };
}

/**
 * ProxyClient for Mobile.
 *
 * In proxy mode the OS VPN API captures every TCP connection attempt as an
 * IP/TCP SYN packet. The native VpnService parses those packets and emits
 * per-stream events (`vpnProxyConnect`, `vpnProxyData`, `vpnProxyClose`).
 * This class wires those native events to the WebRTC proxy stream API:
 *   - "remote (NAS) → local (app)": onProxyData from WebRTC →
 *     sendProxyPacket to native → native frames the data into IP+TCP and
 *     writes to the TUN, completing the local TCP stream.
 *   - "local (app) → remote (NAS)": native emits a proxy data event →
 *     onProxyData to WebRTC → forwarded to the NAS.
 *
 * Handshake gating: the native stack does NOT send SYN+ACK until the NAS
 * confirms the remote TCP connection with `proxy_connected`. `handleRemoteConnect`
 * releases that confirmation; `handleRemoteError` resets the local stream with
 * RST so the app fails fast instead of hanging.
 *
 * Note: Avoids Node's `events` module so Metro doesn't need polyfills.
 */
export class ProxyClient {
  private streams = new Map<string, ProxyStream>();
  private listeners = new Map<string, Set<ProxyClientListener>>();
  private bridgePromise: Promise<ProxyClientBridge> | null = null;

  constructor(private config: ProxyClientConfig) {}

  private getBridge(): Promise<ProxyClientBridge> {
    if (!this.bridgePromise) {
      this.bridgePromise = this.config.bridge
        ? Promise.resolve(this.config.bridge)
        : loadNativeBridge();
    }
    return this.bridgePromise;
  }

  /**
   * Called by the native VpnService when a new TCP connection is initiated
   * (SYN seen). The local 4-tuple is collapsed to a single streamId by the
   * native stack; we only see the destination (host:port) here.
   */
  handleNativeConnect(streamId: string, host: string, port: number): void {
    if (this.streams.has(streamId)) {
      console.warn('[proxy-client] stream already exists', streamId);
      return;
    }
    this.streams.set(streamId, { streamId, host, port, connected: false });
    this.config.onProxyConnect(streamId, host, port);
  }

  /**
   * Called by the native VpnService with a TCP payload from the local app.
   * The data is base64-encoded by the native side.
   */
  handleNativeData(streamId: string, dataBase64: string): void {
    if (!this.streams.has(streamId)) {
      console.warn('[proxy-client] stream not found for native data', streamId);
      return;
    }
    const bytes = toByteArray(dataBase64);
    this.config.onProxyData(
      streamId,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    );
  }

  /**
   * Called by the native VpnService when the local app closes the TCP
   * stream (FIN/RST). The remote stream should be torn down.
   */
  handleNativeClose(streamId: string): void {
    if (!this.streams.delete(streamId)) return;
    this.config.onProxyClose(streamId);
  }

  /**
   * Handle the NAS confirming that its local TCP connection to (host, port)
   * succeeded. Only now may the native stack complete the local handshake.
   */
  handleRemoteConnect(streamId: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) {
      console.warn('[proxy-client] stream not found for remote connect', streamId);
      return;
    }
    if (stream.connected) return;
    stream.connected = true;

    this.getBridge().then((bridge) => {
      bridge.confirmProxyStream(streamId).catch((err) => {
        console.warn('[proxy-client] confirmProxyStream failed', err);
      });
    });

    this.emit('connect', streamId);
  }

  /**
   * Handle data arriving from remote (NAS) for a stream. The remote payload
   * is forwarded to the native VpnService, which frames it into a TCP
   * segment and writes it to the TUN.
   */
  handleRemoteData(streamId: string, data: ArrayBuffer): void {
    const stream = this.streams.get(streamId);
    if (!stream) {
      console.warn('[proxy-client] stream not found for remote data', streamId);
      return;
    }
    if (!stream.connected) {
      // NAS must send proxy_connected before proxy_data; guard anyway.
      console.warn('[proxy-client] remote data before confirm', streamId);
      return;
    }
    const base64 = fromByteArray(new Uint8Array(data));
    this.getBridge().then((bridge) => {
      bridge.sendProxyPacket(streamId, base64).catch((err) => {
        console.warn('[proxy-client] sendProxyPacket failed', err);
      });
    });
    this.emit('data', streamId, data);
  }

  /**
   * Handle remote close for a stream. The local TCP stream is half-closed
   * (FIN) so the app sees EOF.
   */
  handleRemoteClose(streamId: string): void {
    if (!this.streams.delete(streamId)) return;
    this.getBridge().then((bridge) => {
      bridge.closeProxyStream(streamId).catch(() => {});
    });
    this.emit('close', streamId);
  }

  /**
   * Handle the NAS failing to connect to the target. Abort the local stream
   * with RST so the local app gets connection refused instead of hanging.
   */
  handleRemoteError(streamId: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.streams.delete(streamId);
    if (!stream.connected) {
      // Target connection never succeeded: reject the pending handshake.
      this.getBridge().then((bridge) => {
        bridge.resetProxyStream(streamId).catch(() => {});
      });
    } else {
      this.getBridge().then((bridge) => {
        bridge.closeProxyStream(streamId).catch(() => {});
      });
    }
    this.emit('error', streamId);
  }

  on(event: string, listener: ProxyClientListener): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }

  off(event: string, listener: ProxyClientListener): void {
    this.listeners.get(event)?.delete(listener);
  }

  private emit(event: string, streamId: string, data?: ArrayBuffer): void {
    this.listeners.get(event)?.forEach((listener) => listener(streamId, data));
  }

  closeAll(): void {
    for (const streamId of this.streams.keys()) {
      this.config.onProxyClose(streamId);
    }
    this.streams.clear();
    this.listeners.clear();
  }
}
