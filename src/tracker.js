const logger = require('./utils/logger');

const HISTORY_LIMIT = 100;
const ONLINE_WINDOW_MS = 60000;

/**
 * Tracks clients (by IP), active proxied requests and recent request history
 * for the dashboard. The proxy has no authentication, so a "user" is simply a
 * client address that talks to the proxy.
 */
class Tracker {
  constructor() {
    this.users = new Map();          // ip -> { ip, firstSeen, lastSeen, llmRequests, modelsUsed: Set }
    this.activeRequests = new Map(); // id -> { id, userIp, model, endpoint, streaming, startedAt }
    this.history = [];               // finished requests, newest first
    this.socketCounts = new Map();   // ip -> open TCP connections to the proxy
    this.nextId = 1;
  }

  normalizeIp(ip) {
    if (!ip) return 'unknown';
    if (ip.startsWith('::ffff:')) return ip.slice(7);
    return ip;
  }

  ensureUser(ip) {
    const key = this.normalizeIp(ip);
    const now = Date.now();
    let user = this.users.get(key);
    if (!user) {
      user = { ip: key, firstSeen: now, lastSeen: now, llmRequests: 0, modelsUsed: new Set() };
      this.users.set(key, user);
    }
    return user;
  }

  /** Called for every incoming HTTP request that is not dashboard traffic. */
  touchUser(ip) {
    const user = this.ensureUser(ip);
    user.lastSeen = Date.now();
  }

  /** A TCP socket was opened to the proxy (includes keep-alive sockets). */
  socketOpened(ip) {
    const key = this.normalizeIp(ip);
    this.socketCounts.set(key, (this.socketCounts.get(key) || 0) + 1);
    this.ensureUser(key);
  }

  socketClosed(ip) {
    const key = this.normalizeIp(ip);
    const count = this.socketCounts.get(key) || 0;
    if (count <= 1) {
      this.socketCounts.delete(key);
    } else {
      this.socketCounts.set(key, count - 1);
    }
  }

  /** A proxied chat completion started. Returns an id to pass to endRequest(). */
  startRequest({ ip, model, endpoint, streaming }) {
    const id = this.nextId++;
    const conn = {
      id,
      userIp: this.normalizeIp(ip),
      model: model || null,
      endpoint: endpoint || null,
      streaming: !!streaming,
      startedAt: Date.now()
    };
    this.activeRequests.set(id, conn);

    const user = this.ensureUser(conn.userIp);
    user.llmRequests += 1;
    if (conn.model) {
      user.modelsUsed.add(conn.model);
    }

    logger.debug('Tracked request started', {
      id: conn.id,
      user: conn.userIp,
      model: conn.model,
      endpoint: conn.endpoint
    });
    return id;
  }

  /** A tracked request finished (completed, aborted or failed). */
  endRequest(id, status) {
    const conn = this.activeRequests.get(id);
    if (!conn) return;

    this.activeRequests.delete(id);
    const endedAt = Date.now();
    this.pushHistory(this.toEntry(conn, status, endedAt));

    logger.debug('Tracked request ended', {
      id: conn.id,
      status,
      durationMs: endedAt - conn.startedAt
    });
  }

  /** A request that never reached an endpoint (bad body, unknown model, ...). */
  recordRejected({ ip, model, reason }) {
    const now = Date.now();
    const conn = {
      id: this.nextId++,
      userIp: this.normalizeIp(ip),
      model: model || null,
      endpoint: null,
      streaming: false,
      startedAt: now
    };
    this.pushHistory(this.toEntry(conn, reason, now));

    const user = this.ensureUser(conn.userIp);
    user.llmRequests += 1;
    if (conn.model) {
      user.modelsUsed.add(conn.model);
    }
  }

  toEntry(conn, status, endedAt) {
    return {
      id: conn.id,
      userIp: conn.userIp,
      model: conn.model,
      endpoint: conn.endpoint,
      streaming: conn.streaming,
      status,
      startedAt: new Date(conn.startedAt).toISOString(),
      startedAtMs: conn.startedAt,
      endedAt: new Date(endedAt).toISOString(),
      endedAtMs: endedAt,
      durationMs: endedAt - conn.startedAt
    };
  }

  pushHistory(entry) {
    this.history.unshift(entry);
    if (this.history.length > HISTORY_LIMIT) {
      this.history.length = HISTORY_LIMIT;
    }
  }

  getSnapshot() {
    const now = Date.now();

    const activeByIp = new Map();
    for (const conn of this.activeRequests.values()) {
      activeByIp.set(conn.userIp, (activeByIp.get(conn.userIp) || 0) + 1);
    }

    const users = Array.from(this.users.values())
      .map(u => ({
        ip: u.ip,
        firstSeen: new Date(u.firstSeen).toISOString(),
        lastSeen: new Date(u.lastSeen).toISOString(),
        lastSeenMsAgo: now - u.lastSeen,
        online: (now - u.lastSeen) < ONLINE_WINDOW_MS,
        openSockets: this.socketCounts.get(u.ip) || 0,
        totalRequests: u.llmRequests,
        activeRequests: activeByIp.get(u.ip) || 0,
        modelsUsed: Array.from(u.modelsUsed)
      }))
      .sort((a, b) =>
        (b.activeRequests - a.activeRequests) ||
        ((b.online ? 1 : 0) - (a.online ? 1 : 0)) ||
        (a.lastSeenMsAgo - b.lastSeenMsAgo)
      );

    const activeConnections = Array.from(this.activeRequests.values())
      .map(c => ({
        id: c.id,
        userIp: c.userIp,
        model: c.model,
        endpoint: c.endpoint,
        streaming: c.streaming,
        startedAt: new Date(c.startedAt).toISOString(),
        startedAtMs: c.startedAt,
        durationMs: now - c.startedAt
      }));

    return { users, activeConnections, history: this.history.slice(0, 100) };
  }
}

module.exports = new Tracker();
