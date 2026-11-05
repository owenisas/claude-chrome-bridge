// JSON-RPC 2.0 over a text transport, shaped for the Hermes gateway (see CONTRACT.md "Wire notes").
// Client requests carry integer ids; the server's own requests carry string ids ("srq-<hex>");
// heartbeat pings use strings too. Nothing here knows about Hermes methods.

export class RpcError extends Error {
  constructor(message, { code, data } = {}) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

/**
 * @param {object} options
 * @param {(frame: object) => void} options.send  serialises and writes one frame (throws if the socket is gone)
 * @param {{setTimeout: Function, clearTimeout: Function}} options.timers
 * @param {number} [options.requestTimeoutMs]
 * @param {(params: object) => void} options.onEvent  `event` notifications (gateway.ready included)
 * @param {(id: string, method: string, params: object) => void} options.onServerRequest
 */
export function createRpc({ send, timers, requestTimeoutMs = 120000, onEvent, onServerRequest }) {
  let nextId = 0;
  const pending = new Map();

  function request(method, params = {}, timeoutMs = requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const entry = { resolve, reject, method };
      if (timeoutMs > 0) {
        entry.timer = timers.setTimeout(() => {
          if (pending.delete(id)) reject(new RpcError(`request timed out: ${method}`, { code: 'timeout' }));
        }, timeoutMs);
      }
      pending.set(id, entry);
      try {
        send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        pending.delete(id);
        timers.clearTimeout(entry.timer);
        reject(error);
      }
    });
  }

  const respond = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  /** Route one inbound text frame. Returns the decoded frame, or null when it was not a JSON object. */
  function handleText(text) {
    let frame;
    try { frame = JSON.parse(text); } catch { return null; }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return null;
    const hasMethod = typeof frame.method === 'string';
    if (hasMethod && frame.method !== 'event' && typeof frame.id === 'string') {
      onServerRequest(frame.id, frame.method, frame.params && typeof frame.params === 'object' ? frame.params : {});
      return frame;
    }
    if (!hasMethod && frame.id !== undefined && frame.id !== null) {
      const entry = pending.get(frame.id);
      if (!entry) return frame;
      pending.delete(frame.id);
      timers.clearTimeout(entry.timer);
      if (frame.error) {
        const e = frame.error && typeof frame.error === 'object' ? frame.error : {};
        entry.reject(new RpcError(typeof e.message === 'string' && e.message ? e.message : 'request failed', { code: e.code, data: e.data }));
      } else {
        entry.resolve(frame.result);
      }
      return frame;
    }
    if (frame.method === 'event' && frame.params && typeof frame.params.type === 'string') onEvent(frame.params);
    return frame;
  }

  /** The connection is gone: fail everything still waiting. */
  function rejectAll(error) {
    for (const [id, entry] of pending) {
      pending.delete(id);
      timers.clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  return { request, respond, fail, handleText, rejectAll, get pendingCount() { return pending.size; } };
}
