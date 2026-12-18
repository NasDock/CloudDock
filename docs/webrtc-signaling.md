# WebRTC Signaling Protocol (DeviceId Routing)

## Overview
- Signaling path: `WS /ws/signal`
- Routing key: `deviceId` (same as `clientId` in DB)
- Auth:
  - NAS: `clientKey`
  - Mobile: JWT `token` (userId bound)
- No rooms; point-to-point only.

## Connect
### NAS
`wss://<server>/ws/signal?deviceId=<clientId>&clientKey=<clientKey>&role=nas`

### Mobile
`wss://<server>/ws/signal?deviceId=<clientId>&token=<JWT>&role=mobile`

## Message Envelope
```json
{
  "type": "offer|answer|ice|bye|signal_ready",
  "id": "sig_...",
  "deviceId": "clientId",
  "data": { }
}
```

Server forwards messages to the peer and adds:
```json
{ "from": "nas" | "mobile" }
```

## Payloads
### offer
```json
{ "type": "offer", "data": { "sdp": "..." } }
```

### answer
```json
{ "type": "answer", "data": { "sdp": "..." } }
```

### ice
```json
{ "type": "ice", "data": { "candidate": "...", "sdpMid": "0", "sdpMLineIndex": 0 } }
```

### bye
```json
{ "type": "bye" }
```

## Fallback Strategy
- WebRTC is used for large data (audio/video/file streams).
- Small requests continue through existing HTTP/WS.
- If WebRTC is not ready, clients automatically fall back to tunnel.

## DataChannel (Large Payload) Protocol
Messages are JSON text frames for portability.

### file_chunk
```json
{
  "type": "file_chunk",
  "meta": {
    "transferId": "file_123",
    "name": "video.mp4",
    "mime": "video/mp4",
    "size": 123456,
    "chunkSize": 32768,
    "chunkCount": 4
  },
  "index": 0,
  "data": "base64..."
}
```

### file_complete
```json
{
  "type": "file_complete",
  "meta": {
    "transferId": "file_123",
    "size": 123456,
    "chunkSize": 32768,
    "chunkCount": 4
  }
}
```

## Readiness & Renegotiation (v1.0.70+)

`signal_ready` includes the NAS signal-socket state so the mobile caller never
sends an offer into the void:

```json
{
  "type": "signal_ready",
  "data": {
    "deviceId": "<clientId>",
    "role": "mobile",
    "nasOnline": true,
    "turnServers": []
  }
}
```

- Mobile is always the caller. It creates the offer only when `nasOnline` is `true`.
- If the mobile connects first, the server sends `nasOnline: false`; when the NAS
  later connects, the server re-sends `signal_ready` to the mobile with `nasOnline: true`.
- When the NAS signal socket closes, the mobile receives `signal_ready` with `nasOnline: false`.
- Both sides queue ICE candidates that arrive before the offer/answer is applied
  and flush them once the remote description is set.
- The mobile side reconnects the signal WebSocket and retries a failed/timed-out
  PeerConnection with exponential backoff (2s..15s).
- A fresh `offer` replaces any previous NAS PeerConnection for that peer.

## Proxy Stream Protocol (TCP over DataChannel)

Control messages are JSON text frames; data frames are binary.

### proxy_connect (mobile -> NAS)

```json
{ "type": "proxy_connect", "streamId": "stream_xxx", "host": "100.64.0.1", "port": 3000 }
```

`host === "100.64.0.1"` (NAS virtual IP) is expanded to an ordered candidate
list on the NAS, tried sequentially until one TCP connect succeeds:

1. `127.0.0.1` — services inside the edge container itself (Web UI `:3000`,
   local API `:5700`), or the NAS host when running with host networking.
2. `CLOUD_DOCK_NAS_HOST` / `NAS_HOST` (comma-separated) — explicit override,
   e.g. the NAS LAN IP when a service only listens on the LAN interface.
3. In a Docker **bridge-network** container: the default gateway (the NAS host
   on Linux) and `host.docker.internal` (Docker Desktop / compose with
   `extra_hosts: ["host.docker.internal:host-gateway"]`).

Background: in bridge-network containers `127.0.0.1` points at the container
itself, so mapping the virtual IP to loopback alone only reaches services baked
into the edge image; host services require the gateway or the NAS LAN IP.
On bare metal / `network_mode: host` the default gateway is the router and is
never used as a candidate.

All other hosts (LAN IPs, hostnames) are used unchanged.

### proxy_connected (NAS -> mobile)

```json
{ "type": "proxy_connected", "streamId": "stream_xxx" }
```

Sent only after the NAS's local TCP connect to `host:port` succeeds. The Android
VpnService does NOT send SYN+ACK to the local app until this arrives, so a
connection is never reported as established while the target is unreachable.

### proxy_error (NAS -> mobile)

```json
{ "type": "proxy_error", "streamId": "stream_xxx", "message": "ECONNREFUSED ..." }
```

Sent when the target connection fails or times out (10s default). The Android
side answers with RST (or FIN if the stream was already connected).

### proxy_data (binary, both directions)

```text
byte  0      : 0x01 (frame type: proxy_data)
bytes 1..2   : streamId length (big-endian uint16)
bytes 3..    : streamId (UTF-8)
rest         : TCP payload bytes
```

On the NAS, data arriving before the local TCP connect completes is buffered
(up to 1 MiB) and flushed after `proxy_connected`. On the mobile, inbound bytes
are segmented to fit the TUN MTU before IP/TCP framing.

### proxy_close

```json
{ "type": "proxy_close", "streamId": "stream_xxx" }
```

Sent when either side closes the stream; the peer closes its local TCP socket.
