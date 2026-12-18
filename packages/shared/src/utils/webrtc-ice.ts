import type { WebRTCIcePayload } from '../types/webrtc-signal.js';

/**
 * Normalize an ICE candidate received over the signaling channel.
 *
 * Different WebRTC implementations have stricter requirements for the
 * candidate init object:
 *   - react-native-webrtc throws when sdpMid or sdpMLineIndex is null/undefined
 *   - wrtc (node) accepts missing fields but needs a numeric mLineIndex
 *
 * Returns `undefined` when the payload has no usable candidate string.
 */
export function normalizeIceCandidate(
  payload: WebRTCIcePayload | undefined | null
): WebRTCIcePayload | undefined {
  if (!payload || typeof payload.candidate !== 'string' || payload.candidate.length === 0) {
    return undefined;
  }

  const candidate: WebRTCIcePayload = { candidate: payload.candidate };

  candidate.sdpMid =
    typeof payload.sdpMid === 'string' && payload.sdpMid.length > 0 ? payload.sdpMid : '0';

  const rawMLineIndex = payload.sdpMLineIndex;
  const mLineIndex =
    rawMLineIndex === undefined || rawMLineIndex === null ? NaN : Number(rawMLineIndex);
  candidate.sdpMLineIndex =
    Number.isInteger(mLineIndex) && mLineIndex >= 0 && mLineIndex <= 2147483647
      ? mLineIndex
      : 0;

  return candidate;
}
