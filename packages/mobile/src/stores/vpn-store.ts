import { create } from 'zustand';
import {
    addProxyCloseListener,
    addProxyConnectListener,
    addProxyDataListener,
    addVPNStatusListener,
    requestVPNPermission,
    startVPN,
    stopVPN
} from '../native/vpn';
import { ProxyClient } from '../network/proxy-client';
import {
    isWebRTCReady,
    sendProxyClose,
    sendProxyConnect,
    sendProxyData,
    setConnectionStateHandler,
    setProxyCloseHandler,
    setProxyConnectedHandler,
    setProxyDataHandler,
    setProxyErrorHandler,
    setVPNControlHandler,
} from '../webrtc';

export type VPNStatus = 'idle' | 'connecting' | 'connected' | 'failed';

interface VPNStats {
  bytesIn: number;
  bytesOut: number;
  packetsIn: number;
  packetsOut: number;
}

interface VPNState {
  status: VPNStatus;
  virtualIp: string;
  nasVirtualIp: string;
  stats: VPNStats;
  error: string | null;

  startVPN: () => Promise<void>;
  stopVPN: () => Promise<void>;
  toggleVPN: () => Promise<void>;
  resetError: () => void;
}

export const useVPNStore = create<VPNState>((set, get) => ({
  status: 'idle',
  virtualIp: '100.64.0.2',
  nasVirtualIp: '100.64.0.1',
  stats: { bytesIn: 0, bytesOut: 0, packetsIn: 0, packetsOut: 0 },
  error: null,

  startVPN: async () => {
    set({ status: 'connecting', error: null });
    try {
      const permissionGranted = await requestVPNPermission();
      if (!permissionGranted) {
        throw new Error('VPN permission not granted');
      }

      // The TUN still captures traffic at the OS level, but the native stack
      // turns each TCP connection into a per-stream event so it can be
      // forwarded over WebRTC. Routes are declared up-front because iOS
      // NEPacketTunnelProvider does not support dynamic route updates.
      await startVPN({
        tunnelAddress: get().virtualIp,
        subnetMask: '255.255.255.0',
        mtu: 1280,
        routes: [
          '100.64.0.0/24',   // VPN mesh subnet
          '192.168.0.0/16',  // Common home LAN
          '10.0.0.0/8',      // Common corporate LAN
          '172.16.0.0/12',   // Docker / other private
        ],
        // No dnsServers: the TCP-only user-space stack must not capture DNS.
      });

      // WebRTC proxy → NAS ProxyServer
      const proxyClient = new ProxyClient({
        onProxyConnect: (streamId, host, port) => {
          sendProxyConnect(streamId, host, port).then((sent) => {
            if (!sent) {
              console.warn('[vpn] sendProxyConnect failed, resetting stream', streamId);
              proxyClient.handleRemoteError(streamId);
            }
          });
        },
        onProxyData: (streamId, data) => {
          sendProxyData(streamId, data);
        },
        onProxyClose: (streamId) => {
          sendProxyClose(streamId);
        },
      });

      // Wire the native VpnService proxy events to ProxyClient.
      const unsubscribeConnect = addProxyConnectListener((evt) => {
        proxyClient.handleNativeConnect(evt.streamId, evt.host, evt.port);
      });
      const unsubscribeData = addProxyDataListener((evt) => {
        const state = get();
        set({
          stats: {
            ...state.stats,
            bytesOut: state.stats.bytesOut + Math.ceil(evt.data.length * 0.75),
            packetsOut: state.stats.packetsOut + 1,
          },
        });
        proxyClient.handleNativeData(evt.streamId, evt.data);
      });
      const unsubscribeClose = addProxyCloseListener((evt) => {
        proxyClient.handleNativeClose(evt.streamId);
      });

      // Wire remote (NAS) proxy events to ProxyClient; bytes returned by the
      // remote are forwarded to the native VpnService for TUN injection.
      setProxyConnectedHandler((msg) => {
        // NAS target TCP connection succeeded: the native side now completes
        // the local handshake (SYN+ACK).
        proxyClient.handleRemoteConnect(msg.streamId);
      });
      setProxyDataHandler((msg) => {
        const state = get();
        set({
          stats: {
            ...state.stats,
            bytesIn: state.stats.bytesIn + msg.data.byteLength,
            packetsIn: state.stats.packetsIn + 1,
          },
        });
        proxyClient.handleRemoteData(msg.streamId, msg.data);
      });
      setProxyCloseHandler((msg) => {
        proxyClient.handleRemoteClose(msg.streamId);
      });
      setProxyErrorHandler((msg) => {
        console.warn('[vpn] Proxy error from NAS', msg.streamId, msg.message);
        // NAS could not connect to the target: reset the local stream with RST.
        proxyClient.handleRemoteError(msg.streamId);
      });

      // Monitor P2P connection state
      setConnectionStateHandler((state) => {
        const current = get();
        if (state === 'connected') {
          // The WebRTC layer retries on its own; when it recovers, restore the
          // VPN state instead of leaving the UI stuck on "failed".
          if (current.status === 'failed') {
            set({ status: 'connected', error: null });
          } else if (current.error?.includes('P2P')) {
            set({ error: null });
          }
        } else if (state === 'failed' || state === 'disconnected' || state === 'closed') {
          set({ status: 'failed', error: 'P2P 连接已断开，组网不可用' });
        }
      });

      // Handle VPN control messages from NAS (e.g. route updates)
      setVPNControlHandler((msg: any) => {
        if (msg?.action === 'route_update' && msg?.payload?.routes) {
          const newRoutes = msg.payload.routes as string[];
          console.info('[vpn] Received route update from NAS', newRoutes);
          import('../native/vpn').then(({ addVPNRoutes }) => {
            addVPNRoutes(newRoutes).then((result) => {
              if (result.success) {
                console.info('[vpn] Routes added successfully', newRoutes);
              } else {
                console.warn('[vpn] Failed to add routes dynamically', newRoutes);
              }
            }).catch((err) => {
              console.warn('[vpn] Error adding routes', err);
            });
          });
        }
      });

      // Listen for VPN status changes (registered BEFORE waiting on WebRTC so
      // a stop/rebuild during startup is not missed).
      const unsubscribeStatus = addVPNStatusListener((vpnStatus) => {
        if (vpnStatus === 'disconnected') {
          unsubscribeConnect();
          unsubscribeData();
          unsubscribeClose();
          unsubscribeStatus();
          proxyClient.closeAll();
          set({ status: 'idle' });
        }
      });

      const cleanup = () => {
        unsubscribeConnect();
        unsubscribeData();
        unsubscribeClose();
        unsubscribeStatus();
      };

      // Wait for WebRTC to be ready before marking as connected
      const waitForWebRTC = async (): Promise<boolean> => {
        for (let i = 0; i < 150; i++) {
          if (isWebRTCReady()) return true;
          await new Promise((r) => setTimeout(r, 200));
        }
        return false;
      };

      const webRTCReady = await waitForWebRTC();
      if (!webRTCReady) {
        // Do not leave the TUN running with nobody forwarding its streams.
        cleanup();
        proxyClient.closeAll();
        await stopVPN().catch(() => {});
        throw new Error('P2P 连接超时，无法建立组网');
      }

      set({ status: 'connected' });
    } catch (err: any) {
      set({ status: 'failed', error: err?.message || 'VPN start failed' });
    }
  },

  stopVPN: async () => {
    try {
      await stopVPN();
      set({ status: 'idle' });
    } catch (err: any) {
      set({ status: 'failed', error: err?.message || 'VPN stop failed' });
    }
  },

  toggleVPN: async () => {
    const { status } = get();
    if (status === 'connected' || status === 'connecting') {
      await get().stopVPN();
    } else {
      await get().startVPN();
    }
  },

  resetError: () => {
    set({ error: null });
  },
}));
