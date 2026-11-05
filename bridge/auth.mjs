import fs from 'node:fs';
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';

export function readSecret(env, name) {
  const file = env[`${name}_FILE`];
  if (!file) return env[name] || '';
  const stat = fs.statSync(file);
  if (process.platform !== 'win32' && (stat.mode & 0o077)) {
    throw new Error(`${name}_FILE must be readable only by its owner (mode 0600)`);
  }
  return fs.readFileSync(file, 'utf8').trim();
}

export function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function securityConfig(env, hosts) {
  const controllerToken = readSecret(env, 'CCB_TOKEN');
  const browserToken = readSecret(env, 'CCB_BROWSER_TOKEN');
  const remote = hosts.some((h) => !['127.0.0.1', '::1', 'localhost'].includes(h));
  const tls = env.CCB_TLS_CERT && env.CCB_TLS_KEY ? {
    cert: fs.readFileSync(env.CCB_TLS_CERT), key: fs.readFileSync(env.CCB_TLS_KEY),
    minVersion: 'TLSv1.2',
  } : null;
  if (Boolean(env.CCB_TLS_CERT) !== Boolean(env.CCB_TLS_KEY)) {
    throw new Error('Set both CCB_TLS_CERT and CCB_TLS_KEY');
  }
  for (const [name, token] of [['CCB_TOKEN', controllerToken], ['CCB_BROWSER_TOKEN', browserToken]]) {
    if (token && token.length < 32) throw new Error(`${name} needs at least 32 characters`);
  }
  if (controllerToken && equalSecret(browserToken, controllerToken)) {
    throw new Error('Controller and browser keys must differ');
  }
  if (Boolean(controllerToken) !== Boolean(browserToken)) {
    throw new Error('Configure both CCB_TOKEN_FILE and CCB_BROWSER_TOKEN_FILE');
  }
  const needsAuth = remote || (env.CCB_PROFILE && env.CCB_PROFILE !== 'local');
  if (needsAuth && (!controllerToken || !browserToken)) {
    throw new Error('Non-loopback listeners require separate controller and browser keys');
  }
  if (remote && !tls && env.CCB_INSECURE_LAN !== '1') {
    throw new Error('Non-loopback listeners require TLS; CCB_INSECURE_LAN=1 explicitly opts into unencrypted LAN traffic');
  }
  return { controllerToken, browserToken, tls, remote };
}

export function safeOrigin(req) {
  const origin = req.headers.origin;
  return !origin || /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/.test(origin);
}

export function httpRole(req, config) {
  if (!safeOrigin(req)) return null;
  if (!config.controllerToken) {
    const host = (req.headers.host || '').toLowerCase();
    return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host) ? 'controller' : null;
  }
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (equalSecret(token, config.controllerToken)) return 'controller';
  if (equalSecret(token, config.browserToken)) return 'browser';
  return null;
}

export function makeServer(config, handler) {
  return config.tls ? https.createServer(config.tls, handler) : http.createServer(handler);
}
