import net from 'node:net';
import { lookup } from 'node:dns/promises';
import { isPublicIp } from './net.js';

/**
 * Tiny local HTTP proxy used only by yt-dlp (and its ffmpeg children).
 * It resolves the destination itself, refuses private / reserved addresses
 * (LAN, loopback, link-local, metadata, CGNAT/Tailscale) and connects to the
 * checked IP directly, so redirects, DNS rebinding and URL tricks cannot make
 * the extractor reach internal services. The single exception is the YouTube
 * PO-token sidecar (`YTDLP_POT_URL`), which yt-dlp has to reach by name.
 */

const POT_TARGET = (() => {
  const raw = process.env.YTDLP_POT_URL ?? '';
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return { host: u.hostname.toLowerCase(), port: Number(u.port || 80) };
  } catch {
    return null;
  }
})();

const CONNECT_TIMEOUT_MS = 15_000;
const MAX_HEAD_BYTES = 16 * 1024;

let proxyUrl = null;
let starting = null;

function allowedInternal(host, port) {
  return Boolean(POT_TARGET && host.toLowerCase() === POT_TARGET.host && port === POT_TARGET.port);
}

async function connectPublic(host, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad port');
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  let addresses;
  const literal = net.isIP(bare);
  if (literal) {
    if (!isPublicIp(bare) && !allowedInternal(bare, port)) throw new Error('blocked address');
    addresses = [{ address: bare, family: literal }];
  } else {
    if (
      bare === 'localhost' ||
      bare.endsWith('.localhost') ||
      bare.endsWith('.local') ||
      bare.endsWith('.internal')
    ) {
      if (!allowedInternal(bare, port)) throw new Error('blocked host');
    }
    addresses = await lookup(bare, { all: true, verbatim: true });
  }
  if (!addresses.length) throw new Error('no address');
  for (const a of addresses) {
    if (!isPublicIp(a.address) && !allowedInternal(bare, port)) throw new Error('blocked address');
  }
  let lastErr;
  for (const a of addresses) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.connect({ host: a.address, port });
        const timer = setTimeout(() => socket.destroy(new Error('timeout')), CONNECT_TIMEOUT_MS);
        socket.once('connect', () => {
          clearTimeout(timer);
          resolve(socket);
        });
        socket.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('connect failed');
}

function splitHostPort(authority, defaultPort) {
  let host;
  let port;
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority);
  if (m) {
    host = m[1];
    port = Number(m[2] ?? defaultPort);
  } else {
    const i = authority.lastIndexOf(':');
    if (i > 0) {
      host = authority.slice(0, i);
      port = Number(authority.slice(i + 1));
    } else {
      host = authority;
      port = defaultPort;
    }
  }
  return { host: host.replace(/^\[|\]$/g, ''), port: port || defaultPort };
}

function reject(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  } catch {
    /* already closed */
  }
}

function tunnel(a, b) {
  const kill = () => {
    a.destroy();
    b.destroy();
  };
  a.on('error', kill);
  b.on('error', kill);
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b);
  b.pipe(a);
}

function handleClient(client) {
  let buf = Buffer.alloc(0);
  let done = false;

  const onData = (chunk) => {
    if (done) return;
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) {
      if (buf.length > MAX_HEAD_BYTES) {
        done = true;
        client.destroy();
      }
      return;
    }
    done = true;
    client.off('data', onData);
    const head = buf.subarray(0, end).toString('latin1');
    const rest = buf.subarray(end + 4);
    const lines = head.split('\r\n');
    const [method, target] = (lines[0] ?? '').split(' ');
    if (!method || !target) return reject(client, 400, 'Bad Request');
    const headers = [];
    for (const line of lines.slice(1)) {
      const i = line.indexOf(':');
      if (i > 0) headers.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
    }

    if (method.toUpperCase() === 'CONNECT') {
      const { host, port } = splitHostPort(target, 443);
      connectPublic(host, port)
        .then((upstream) => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) upstream.write(rest);
          if (buf.length > end + 4 + rest.length) {
            /* nothing buffered after rest */
          }
          tunnel(client, upstream);
        })
        .catch(() => reject(client, 403, 'Forbidden'));
      return;
    }

    let url;
    try {
      url = new URL(target);
    } catch {
      return reject(client, 400, 'Bad Request');
    }
    if (url.protocol !== 'http:') return reject(client, 400, 'Bad Request');
    const port = Number(url.port || 80);
    connectPublic(url.hostname.replace(/^\[|\]$/g, ''), port)
      .then((upstream) => {
        const out = [`${method} ${url.pathname}${url.search} HTTP/1.1`];
        let hasHost = false;
        for (const [k, v] of headers) {
          if (k === 'proxy-connection' || k === 'proxy-authorization') continue;
          if (k === 'host') {
            hasHost = true;
            out.push(`Host: ${url.host}`);
            continue;
          }
          out.push(`${k}: ${v}`);
        }
        if (!hasHost) out.push(`Host: ${url.host}`);
        out.push('Connection: close');
        upstream.write(`${out.join('\r\n')}\r\n\r\n`);
        if (rest.length) upstream.write(rest);
        tunnel(client, upstream);
      })
      .catch(() => reject(client, 403, 'Forbidden'));
  };

  client.on('data', onData);
  client.on('error', () => {});
}

/** Start the proxy once on 127.0.0.1 and return its URL. */
export function ensureProxyUrl() {
  if (proxyUrl) return Promise.resolve(proxyUrl);
  if (starting) return starting;
  starting = new Promise((resolve, reject) => {
    const server = net.createServer(handleClient);
    server.on('error', reject);
    server.unref();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      proxyUrl = `http://127.0.0.1:${port}`;
      resolve(proxyUrl);
    });
  });
  return starting;
}
