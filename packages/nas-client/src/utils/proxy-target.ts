import { existsSync, readdirSync, readFileSync } from 'node:fs';

/**
 * NAS virtual IP. Mobile clients address the NAS by this mesh IP; the NAS
 * client maps it to the real targets where NAS services listen.
 */
export const NAS_VIRTUAL_IP = '100.64.0.1';

// Environment variables that may override the NAS host address(es) used for
// the virtual IP. Comma-separated values are supported.
const HOST_ENV_KEYS = ['CLOUD_DOCK_NAS_HOST', 'NAS_HOST'] as const;

function normalizeHost(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Detect whether we are running inside a container (Docker / containerd).
 *
 * Inside a bridge-network container the default gateway is the NAS host's
 * bridge address, which is a valid candidate for host services. On a
 * bare-metal install the default gateway is the router, not the NAS, so it
 * must NOT be used there.
 */
export function isRunningInContainer(): boolean {
  if (existsSync('/.dockerenv')) return true;
  try {
    const cgroup = readFileSync('/proc/1/cgroup', 'utf8');
    return /docker|kubepods|containerd|lxc/i.test(cgroup);
  } catch {
    return false;
  }
}

/**
 * /proc/net/route stores IPv4 addresses as little-endian hex strings:
 * "010012AC" → bytes 01 00 12 AC → reversed → 172.18.0.1.
 */
function hexToIPv4LE(hex: string): string | undefined {
  if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return undefined;
  const b = [0, 2, 4, 6].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const ip = `${b[3]}.${b[2]}.${b[1]}.${b[0]}`;
  return ip === '0.0.0.0' ? undefined : ip;
}

/**
 * Parse a /proc/net/route table and return the IPv4 default gateway.
 * Exported for tests.
 */
export function parseDefaultGatewayFromProcNetRoute(content: string): string | undefined {
  const lines = content.split('\n').slice(1);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const [, destination, gateway, flags] = cols;
    if (destination !== '00000000') continue;
    if (!gateway || gateway === '00000000') continue;
    // Must be RTF_GATEWAY (0x2)
    const flagBits = parseInt(flags ?? '', 16);
    if (Number.isNaN(flagBits) || !(flagBits & 0x2)) continue;
    const ip = hexToIPv4LE(gateway);
    if (ip) return ip;
  }
  return undefined;
}

/** Read the IPv4 default gateway of the current network namespace (Linux only). */
export function detectDefaultGateway(): string | undefined {
  try {
    return parseDefaultGatewayFromProcNetRoute(readFileSync('/proc/net/route', 'utf8'));
  } catch {
    // Not Linux or /proc unavailable (macOS / Windows)
    return undefined;
  }
}

/**
 * Detect whether the process runs in the host network namespace
 * (`network_mode: host`). In that mode 127.0.0.1 already IS the NAS host and
 * the default gateway is the router — it must not be used as a candidate.
 *
 * On Linux, a bridge-network container's NIC is a veth pair whose peer lives
 * on the host (`iflink !== ifindex`); in host-network mode `iflink` equals
 * `ifindex` for every interface.
 */
export function isHostNetworkNamespace(): boolean {
  try {
    const entries = readdirSync('/sys/class/net');
    let sawInterface = false;
    for (const name of entries) {
      if (!/^(eth|enp|ens|eno|docker|br)/.test(name)) continue;
      const ifIndex = readFileSync(`/sys/class/net/${name}/ifindex`, 'utf8').trim();
      const ifLink = readFileSync(`/sys/class/net/${name}/iflink`, 'utf8').trim();
      if (!ifIndex || !ifLink) continue;
      sawInterface = true;
      if (ifIndex !== ifLink) return false; // veth pair → container bridge network
    }
    return sawInterface;
  } catch {
    return false;
  }
}

export interface ProxyTargetOptions {
  env?: Record<string, string | undefined>;
  inContainer?: boolean;
  hostNetwork?: boolean;
  defaultGateway?: string;
}

/**
 * Resolve the destination host list for an incoming proxy_connect.
 *
 * Real hosts (LAN IPs, other devices, hostnames) are passed through unchanged.
 *
 * The NAS virtual IP is expanded to a candidate list, tried in order until a
 * TCP connection succeeds:
 *   1. 127.0.0.1 — services inside the edge container itself (Web UI :3000,
 *      local API :5700), or the NAS host when running with host networking.
 *      Loopback fails instantly when nothing listens, so this never blocks.
 *   2. CLOUD_DOCK_NAS_HOST / NAS_HOST (comma-separated) — explicit override,
 *      e.g. the NAS LAN IP (needed when a host service only listens on the
 *      LAN interface).
 *   3. When running in a bridge container: the Docker default gateway (the
 *      NAS host on Linux Docker) and host.docker.internal (Docker Desktop /
 *      compose with extra_hosts).
 *
 * Background: in bridge-network containers 127.0.0.1 points at the container
 * itself, so mapping the virtual IP to loopback alone only reaches services
 * inside the edge image (e.g. nginx :3000), not other services on the NAS.
 */
export function resolveProxyTargets(host: string, options: ProxyTargetOptions = {}): string[] {
  if (host !== NAS_VIRTUAL_IP) return [host];

  const env = options.env ?? process.env;
  const inContainer = options.inContainer ?? isRunningInContainer();
  const hostNetwork = options.hostNetwork ?? isHostNetworkNamespace();
  const targets: string[] = [];
  const add = (value: string | undefined) => {
    const normalized = normalizeHost(value);
    if (normalized && !targets.includes(normalized)) targets.push(normalized);
  };

  // Loopback first: fast path for services baked into the edge container
  // (and for every service when the container uses host networking).
  add('127.0.0.1');

  // Explicit NAS host override, e.g. the NAS LAN IP or host.docker.internal.
  for (const key of HOST_ENV_KEYS) {
    for (const part of (env[key] || '').split(',')) add(part);
  }

  // Bridge-network container: the Docker gateway is the NAS host on Linux;
  // host.docker.internal covers Docker Desktop / compose extra_hosts.
  if (inContainer && !hostNetwork) {
    add(options.defaultGateway ?? detectDefaultGateway());
    add('host.docker.internal');
  }

  return targets;
}
