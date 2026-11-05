// Shared helpers for dashboard-tls tests: a throwaway CA and leaf made with openssl, small TLS clients.
// Only for tests and local checks. Every file goes under the scratch directory the caller passes in.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

export const HOST_NAME = 'owenisas-NucBox-EVO-X2.local';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, { timeout = 4000, step = 15 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

const spkiHash = (pem) => crypto.createHash('sha256')
  .update(new crypto.X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

/**
 * A CA constrained like the per-guest CAs on EVO (the EVO host name, 127.0.0.1 and the LAN address only) and a
 * server leaf signed by it. Returns file paths plus the SPKI pins Chrome's --ignore-certificate-errors-spki-list takes.
 */
export function makePki(dir, { names = [HOST_NAME], ips = ['127.0.0.1', '192.168.128.125'], leafOnly = false } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (name) => path.join(dir, name);
  const openssl = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const permitted = [...names.map((n) => `permitted;DNS:${n}`), ...ips.map((ip) => `permitted;IP:${ip}/255.255.255.255`)].join(',');
  fs.writeFileSync(file('ca.cnf'), `[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Test Dashboard CA
[ext]
basicConstraints = critical,CA:true,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical,${permitted}
`);
  fs.writeFileSync(file('leaf.cnf'), `basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = ${[...names.map((n) => `DNS:${n}`), ...ips.map((ip) => `IP:${ip}`)].join(',')}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
`);
  const curve = 'ec_paramgen_curve:prime256v1';
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', curve, '-nodes', '-days', '2', '-keyout', file('ca.key'), '-out', file('ca.pem'), '-config', file('ca.cnf'));
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', curve, '-nodes', '-subj', `/CN=${names[0]}`, '-keyout', file('key.pem'), '-out', file('leaf.csr'));
  openssl('x509', '-req', '-in', file('leaf.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'), '-CAcreateserial', '-days', '2', '-sha256',
    '-extfile', file('leaf.cnf'), '-out', file('cert.pem'));
  fs.chmodSync(file('key.pem'), 0o600);
  const cert = fs.readFileSync(file('cert.pem'), 'utf8');
  const ca = fs.readFileSync(file('ca.pem'), 'utf8');
  if (!leafOnly) fs.writeFileSync(file('fullchain.pem'), cert + ca);
  return {
    dir, ca, caFile: file('ca.pem'), certFile: leafOnly ? file('cert.pem') : file('fullchain.pem'), keyFile: file('key.pem'),
    caPin: spkiHash(ca), leafPin: spkiHash(cert),
  };
}

/** One HTTPS request through a TLS front that the test CA vouches for. Resolves {status, headers, rawHeaders, body, res}. */
export function request(port, { method = 'GET', path: target = '/', headers = {}, body, ca, agent = false, timeout = 8000, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const framed = { ...headers };
    const names = Object.keys(framed).map((n) => n.toLowerCase());
    // Node sends a DELETE/GET body with no framing at all unless told; tests mean to send well-formed requests here.
    if (body !== undefined && !names.includes('content-length') && !names.includes('transfer-encoding')) framed['content-length'] = String(Buffer.byteLength(body));
    const req = https.request({ host, port, method, path: target, headers: framed, ca, agent, timeout }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks), res, complete: res.complete }));
      res.on('error', reject);
      res.on('aborted', () => reject(Object.assign(new Error('response aborted'), { code: 'ABORTED' })));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(Object.assign(new Error('request timeout'), { code: 'ETIMEDOUT' })));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Send raw bytes over TLS and collect everything the front says until it closes the connection (or `wait` ms pass).
 * For requests Node's own client refuses to build: smuggling, folding, oversized headers.
 */
export function raw(port, bytes, { ca, wait = 1500, host = '127.0.0.1', after } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let closed = false;
    const socket = tls.connect({ host, port, ca, servername: undefined }, () => {
      socket.write(bytes);
      if (after) after(socket);
    });
    const done = (why) => { if (closed) return; closed = true; clearTimeout(timer); socket.destroy(); resolve({ text: Buffer.concat(chunks).toString('latin1'), why }); };
    const timer = setTimeout(() => done('timeout'), wait);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('close', () => done('closed'));
    socket.on('error', () => done('error'));
  });
}

/**
 * A stand-in for how the real dashboard is bound (0.0.0.0, so it accepts any Host header), for fronting the Hermes mock,
 * which only answers loopback Host headers. Rewrites Host to the mock's own address and relays HTTP and WebSocket
 * upgrades untouched otherwise. Test plumbing only; it is the thing that listens on the "plain port".
 *
 * With `hermesCookies` it also does what the real dashboard does with cookie names (dashboard_auth/cookies.py, read on the
 * EVO): over https (X-Forwarded-Proto: https from the front) the session cookies are set as `__Host-hermes_session_*` with
 * Secure and read back with `__Host-` first; over plain http they keep their bare names. The mock itself only knows bare names.
 */
export async function anyHostFront(targetPort, { hermesCookies = false } = {}) {
  const http = await import('node:http');
  const host = `127.0.0.1:${targetPort}`;
  const sockets = new Set();
  const NAMES = /^(hermes_session_(?:at|rt|provider|pkce))=/;
  const requestHeaders = (req) => {
    const out = { ...req.headers, host };
    if (hermesCookies && req.headers['x-forwarded-proto'] === 'https' && out.cookie) {
      const pairs = out.cookie.split(';').map((p) => p.trim()).filter(Boolean);
      const prefixed = new Set(pairs.filter((p) => p.startsWith('__Host-hermes_session_')).map((p) => p.slice(7).split('=')[0]));
      const kept = [];
      for (const pair of pairs) {
        if (pair.startsWith('__Host-hermes_session_')) kept.push(pair.slice(7));
        else if (!(NAMES.test(pair) && prefixed.has(pair.split('=')[0]))) kept.push(pair); // __Host- wins over the bare name
      }
      out.cookie = kept.join('; ');
    }
    return out;
  };
  const responseCookies = (req, lines) => {
    if (!hermesCookies || req.headers['x-forwarded-proto'] !== 'https' || !lines) return lines;
    return lines.map((line) => {
      if (!NAMES.test(line) || /;\s*Max-Age=0\b/i.test(line)) return line;
      let out = `__Host-${line}`;
      if (!/;\s*Secure\b/i.test(out)) out += '; Secure';
      if (/^__Host-hermes_session_pkce=/.test(out)) out = out.replace(/SameSite=\w+/i, 'SameSite=None');
      return out;
    });
  };
  const server = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers: requestHeaders(req), agent: false }, (r) => {
      const headers = { ...r.headers };
      if (headers['set-cookie']) headers['set-cookie'] = responseCookies(req, headers['set-cookie']);
      res.writeHead(r.statusCode, headers);
      r.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const up = http.request({ host: '127.0.0.1', port: targetPort, method: 'GET', path: req.url, headers: requestHeaders(req), agent: false });
    up.on('upgrade', (res, upSocket, upHead) => {
      upSocket.on('error', () => socket.destroy());
      let text = `HTTP/1.1 101 Switching Protocols\r\n`;
      for (let i = 0; i < res.rawHeaders.length; i += 2) text += `${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}\r\n`;
      socket.write(`${text}\r\n`);
      if (upHead.length) socket.write(upHead);
      socket.pipe(upSocket); upSocket.pipe(socket);
      socket.on('close', () => upSocket.destroy()); upSocket.on('close', () => socket.destroy());
    });
    up.on('response', (r) => { socket.end(`HTTP/1.1 ${r.statusCode} Refused\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`); r.resume(); });
    up.on('error', () => socket.destroy());
    up.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    async close() { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)); },
  };
}
