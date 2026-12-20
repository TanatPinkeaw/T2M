import net from 'node:net';
import { lookup } from 'node:dns/promises';

function ipv4Parts(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function isPrivateV4(ip) {
  const p = ipv4Parts(ip);
  if (!p) return true;
  const [a, b, c] = p;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT, includes Tailscale
    (a === 169 && b === 254) || // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 || // multicast, reserved, broadcast
    (a === 255 && b === 255 && c === 255)
  );
}

function isPrivateV6(ip) {
  const h = ip.toLowerCase().replace(/%.*$/, '');
  if (h === '::' || h === '::1') return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (mapped) return isPrivateV4(mapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return isPrivateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // unique local
  if (/^fe[89ab]/.test(h)) return true; // link-local
  if (h.startsWith('ff')) return true; // multicast
  if (h.startsWith('2001:db8:')) return true; // documentation
  if (h.startsWith('64:ff9b:')) return true; // NAT64
  return false;
}

/** True only for globally routable unicast addresses. */
export function isPublicIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return !isPrivateV4(ip);
  if (family === 6) return !isPrivateV6(ip);
  return false;
}

/** Resolve a host and require every returned address to be public. */
export async function resolvePublicHost(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('private host');
  }
  const literal = net.isIP(host);
  if (literal) {
    if (!isPublicIp(host)) throw new Error('private address');
    return [host];
  }
  const addrs = await lookup(host, { all: true, verbatim: true });
  if (addrs.length === 0) throw new Error('no addresses');
  const ips = addrs.map((a) => a.address);
  for (const ip of ips) {
    if (!isPublicIp(ip)) throw new Error('private address');
  }
  return ips;
}
