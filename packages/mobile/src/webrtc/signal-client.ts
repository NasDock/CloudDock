import type { WebRTCSignalMessage } from '@cloud-dock/shared';

type SignalHandler = (msg: WebRTCSignalMessage) => void | Promise<void>;

export interface SignalClientOptions {
  serverUrl: string; // base ws url, e.g. wss://host/ws/device
  deviceId: string;
  token: string;
}

export class SignalClient {
  private ws: WebSocket | null = null;
  private handlers: Set<SignalHandler> = new Set();
  private readonly signalUrl: string;
  private readonly deviceId: string;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private readonly maxReconnectDelayMs = 30000;
  private isManualClose = false;

  constructor(options: SignalClientOptions) {
    this.deviceId = options.deviceId;
    const url = new URL(options.serverUrl);
    if (url.protocol === 'https:') {
      url.protocol = 'wss:';
    } else if (url.protocol === 'http:') {
      url.protocol = 'ws:';
    }
    url.pathname = '/ws/signal';
    url.searchParams.set('deviceId', options.deviceId);
    url.searchParams.set('token', options.token);
    url.searchParams.set('role', 'mobile');
    this.signalUrl = url.toString();
  }

  connect(): void {
    this.isManualClose = false;
    this.doConnect();
  }

  private doConnect(): void {
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }

    const ws = new WebSocket(this.signalUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      console.info('[signal] connected', { deviceId: this.deviceIdFromUrl() });
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as WebRTCSignalMessage;
        this.handlers.forEach((handler) => {
          Promise.resolve(handler(msg)).catch((err) => {
            console.warn('[signal] message handler failed', { type: msg.type, err });
          });
        });
      } catch (err) {
        console.warn('[signal] parse error', err);
      }
    };

    ws.onerror = () => {
      console.warn('[signal] error', { deviceId: this.deviceIdFromUrl() });
    };

    ws.onclose = (event) => {
      console.info('[signal] closed', { code: event.code, reason: event.reason });
      if (this.ws === ws) {
        this.ws = null;
        if (!this.isManualClose) this.scheduleReconnect();
      }
    };
  }

  private deviceIdFromUrl(): string {
    return this.deviceId || 'unknown';
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempt), this.maxReconnectDelayMs);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isManualClose) this.doConnect();
    }, delay);
  }

  onMessage(handler: SignalHandler): void {
    this.handlers.add(handler);
  }

  send(message: WebRTCSignalMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  close(): void {
    this.isManualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.handlers.clear();
  }
}
