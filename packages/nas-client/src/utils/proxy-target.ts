/**
 * NAS virtual IP. In proxy mode the NAS does not create a TUN interface, so
 * traffic addressed to the mesh virtual IP of this NAS is meant for services
 * running on the NAS itself (e.g. the Web UI on port 3000).
 */
export const NAS_VIRTUAL_IP = '100.64.0.1';

/**
 * Resolve the destination host for an incoming proxy_connect.
 *
 * Only the exact NAS virtual IP is redirected to loopback. All other hosts
 * (LAN IPs, other devices, hostnames) are passed through unchanged.
 */
export function resolveProxyTargetHost(host: string): string {
  return host === NAS_VIRTUAL_IP ? '127.0.0.1' : host;
}
