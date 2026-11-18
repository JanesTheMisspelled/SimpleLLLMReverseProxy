(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PALETTE = ['#60a5fa', '#34d399', '#f472b6', '#fbbf24', '#a78bfa', '#22d3ee', '#fb923c', '#f87171', '#4ade80', '#e879f9'];
  const RECENT_WINDOW_MS = 30000;
  const MAX_GRAPH_USERS = 15;

  const state = {
    refreshMs: 2000,
    timer: null,
    showRecent: false,
    activeTab: 'active',
    expandedEndpoints: new Set(),
    expandedUsers: new Set(),
    data: null
  };

  const $ = (sel) => document.querySelector(sel);

  // ---------- formatting helpers ----------

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function formatDuration(ms) {
    if (ms == null || isNaN(ms)) return '–';
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function formatMs(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    return h + 'h' + (m % 60 ? ` ${m % 60}m` : '');
  }

  function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function timeAgo(iso) {
    const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (seconds < 10) return 'just now';
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ${minutes % 60}m ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }

  function clockTime(iso) {
    return new Date(iso).toLocaleTimeString([], { hour12: false });
  }

  function truncate(text, max) {
    const s = String(text ?? '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function colorForModel(model) {
    const key = String(model ?? '');
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
      hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    }
    return PALETTE[hash % PALETTE.length];
  }

  const STATUS_META = {
    completed: { label: 'completed', cls: 'ok' },
    aborted: { label: 'aborted', cls: 'warn' },
    error: { label: 'error', cls: 'err' },
    'model-not-found': { label: 'model not found', cls: 'err' },
    'no-healthy-endpoints': { label: 'no healthy endpoint', cls: 'err' },
    'invalid-json': { label: 'invalid JSON', cls: 'warn' },
    'missing-model': { label: 'missing model', cls: 'warn' }
  };

  // ---------- svg helpers ----------

  function svgEl(name, attrs = {}, parent = null) {
    const node = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, value);
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function bezier(x1, y1, x2, y2) {
    const dx = (x2 - x1) * 0.45;
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }

  function bezierMid(x1, y1, x2, y2) {
    const dx = (x2 - x1) * 0.45;
    const c1x = x1 + dx;
    const c2x = x2 - dx;
    return {
      x: (x1 + 3 * c1x + 3 * c2x + x2) / 8,
      y: (y1 + 3 * y1 + 3 * y2 + y2) / 8
    };
  }

  // ---------- data ----------

  async function fetchDashboard() {
    const response = await fetch('/api/dashboard', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function refresh() {
    try {
      state.data = await fetchDashboard();
      $('#conn-lost').classList.remove('visible');
      render(state.data);
    } catch (err) {
      $('#conn-lost').classList.add('visible');
    }
  }

  // ---------- render ----------

  function render(d) {
    renderHeader(d);
    renderGraph(d);
    renderEndpoints(d);
    renderUsers(d);
    renderRequests(d);
    renderFooter(d);
  }

  function renderHeader(d) {
    const badge = $('#mode-badge');
    badge.textContent = d.mode + (d.mode === 'single-model' && d.singleModelName ? ` · ${d.singleModelName}` : '');
    badge.title = `mode: ${d.mode}`;

    const healthy = d.endpoints.filter(e => e.healthy).length;
    const online = d.tracker.users.filter(u => u.online).length;
    const active = d.tracker.activeConnections.length;

    const pills = [
      { cls: healthy > 0 ? 'ok' : 'err', label: healthy > 0 ? 'proxy healthy' : 'proxy unhealthy' },
      { label: `<strong>${healthy}/${d.endpoints.length}</strong> endpoints healthy` },
      { label: `<strong>${d.modelCount}</strong> models` },
      { label: `<strong>${online}</strong> user${online === 1 ? '' : 's'} online` },
      { label: `<strong>${active}</strong> active request${active === 1 ? '' : 's'}` },
      { label: `up <strong>${formatUptime(d.uptimeSeconds)}</strong>` }
    ];

    $('#header-stats').innerHTML = pills.map(p =>
      `<span class="pill ${p.cls || ''}">${p.label}</span>`).join('');
  }

  function renderGraph(d) {
    const svg = $('#graph');
    const users = d.tracker.users.slice(0, MAX_GRAPH_USERS);
    const extraUsers = d.tracker.users.length - users.length;
    const endpoints = d.endpoints;

    const W = 1000;
    const rowH = 86;
    const nodeW = 215;
    const nodeH = 62;
    const padY = 28;
    const rows = Math.max(users.length, endpoints.length, 2);
    const H = Math.max(300, rows * rowH + padY * 2);

    svg.innerHTML = '';
    svg.setAttribute('width', W);
    svg.setAttribute('height', H);

    const uX = 10;
    const eX = W - nodeW - 10;
    const x1 = uX + nodeW + 8;
    const x2 = eX - 8;

    const cyFor = (count, index) => {
      const contentHeight = count * rowH;
      const top = Math.max(padY, (H - contentHeight) / 2);
      return top + index * rowH + rowH / 2;
    };

    const userCy = new Map(users.map((u, i) => [u.ip, cyFor(users.length, i)]));
    const epCy = new Map(endpoints.map((e, i) => [e.name, cyFor(endpoints.length, i)]));

    // Column captions
    let caption = svgEl('text', { x: uX + 4, y: 16, class: 'col-caption' }, svg);
    caption.textContent = `USERS (${d.tracker.users.length})`;
    caption = svgEl('text', { x: W - 14, y: 16, class: 'col-caption', 'text-anchor': 'end' }, svg);
    caption.textContent = `ENDPOINTS (${endpoints.length})`;

    const edgesLayer = svgEl('g', {}, svg);

    // Recent (ghost) edges for finished requests
    if (state.showRecent) {
      const now = Date.now();
      d.tracker.history.forEach(h => {
        if (now - h.endedAtMs > RECENT_WINDOW_MS) return;
        const y1 = userCy.get(h.userIp);
        if (y1 == null) return;

        if (!h.endpoint) {
          svgEl('path', {
            class: 'edge edge-recent edge-rejected',
            d: `M ${x1} ${y1} L ${W * 0.42} ${y1}`
          }, edgesLayer);
          const label = svgEl('text', { x: W * 0.42 + 10, y: y1 + 4, class: 'edge-label rejected' }, edgesLayer);
          label.textContent = `✕ ${h.model || 'rejected'}`;
          return;
        }

        const y2 = epCy.get(h.endpoint);
        if (y2 == null) return;
        svgEl('path', {
          class: 'edge edge-recent',
          d: bezier(x1, y1, x2, y2),
          'data-user': h.userIp,
          'data-endpoint': h.endpoint
        }, edgesLayer);
      });
    }

    // Active edges, grouped so parallel requests get a slight offset
    const groups = new Map();
    d.tracker.activeConnections.forEach(c => {
      const y1 = userCy.get(c.userIp);
      const y2 = c.endpoint != null ? epCy.get(c.endpoint) : null;
      if (y1 == null || y2 == null) return;
      const key = `${c.userIp}→${c.endpoint}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ c, y1, y2 });
    });

    for (const list of groups.values()) {
      list.forEach(({ c, y1, y2 }, i) => {
        const n = list.length;
        const off = n > 1 ? (i - (n - 1) / 2) * 18 : 0;
        const yy1 = y1 + off;
        const yy2 = y2 + off;
        const color = colorForModel(c.model || c.endpoint);
        const label = c.model || c.endpoint || 'request';

        const path = svgEl('path', {
          class: 'edge edge-active' + (c.streaming ? ' streaming' : ''),
          stroke: color,
          d: bezier(x1, yy1, x2, yy2),
          'data-user': c.userIp,
          'data-endpoint': c.endpoint
        }, edgesLayer);
        svgEl('title', {}, path).textContent =
          `${c.userIp} → ${c.endpoint} · ${label}${c.streaming ? ' · streaming' : ''}`;

        const mid = bezierMid(x1, yy1, x2, yy2);
        const text = svgEl('text', {
          x: mid.x,
          y: mid.y + 4,
          class: 'edge-label',
          fill: color,
          'text-anchor': 'middle',
          'data-user': c.userIp,
          'data-endpoint': c.endpoint
        }, edgesLayer);
        text.textContent = truncate(label, 30);
      });
    }

    // Nodes
    if (users.length === 0) {
      const empty = svgEl('text', { x: uX + nodeW / 2, y: H / 2, class: 'empty-text', 'text-anchor': 'middle' }, svg);
      empty.textContent = 'no users yet';
    }

    users.forEach((u, i) => drawUserNode(svg, u, cyFor(users.length, i), uX, nodeW, nodeH));
    endpoints.forEach((e, i) => drawEndpointNode(svg, e, cyFor(endpoints.length, i), eX, nodeW, nodeH));

    if (extraUsers > 0) {
      const more = svgEl('text', { x: uX + 4, y: H - 6, class: 'col-caption' }, svg);
      more.textContent = `+ ${extraUsers} more users…`;
    }

    attachGraphHover(svg);
  }

  function drawUserNode(svg, u, cy, x, nodeW, nodeH) {
    const g = svgEl('g', { class: 'node user-node' + (u.online ? '' : ' offline'), 'data-user': u.ip }, svg);
    svgEl('title', {}, g).textContent =
      `${u.ip}\nlast seen ${timeAgo(u.lastSeen)}\n${u.totalRequests} requests · ${u.openSockets} open sockets`;

    svgEl('rect', { x, y: cy - nodeH / 2, width: nodeW, height: nodeH, rx: 10 }, g);
    svgEl('circle', { cx: x + 16, cy: cy - nodeH / 2 + 15, r: 5, class: 'dot' + (u.online ? ' online' : '') }, g);

    const name = svgEl('text', { x: x + 30, y: cy - nodeH / 2 + 19, class: 'n-title' }, g);
    name.textContent = u.ip;

    const meta = svgEl('text', { x: x + 14, y: cy + 3, class: 'n-sub' }, g);
    meta.textContent = `${u.activeRequests} active · ${u.totalRequests} total`;

    const meta2 = svgEl('text', { x: x + 14, y: cy + 19, class: 'n-dim' }, g);
    meta2.textContent = u.openSockets > 0
      ? `${u.openSockets} socket${u.openSockets === 1 ? '' : 's'} open · seen ${timeAgo(u.lastSeen)}`
      : `seen ${timeAgo(u.lastSeen)}`;
  }

  function drawEndpointNode(svg, e, cy, x, nodeW, nodeH) {
    const g = svgEl('g', { class: 'node endpoint-node' + (e.healthy ? '' : ' unhealthy'), 'data-endpoint': e.name }, svg);
    svgEl('title', {}, g).textContent =
      `${e.name} — ${e.address}:${e.port}\n${e.healthy ? 'healthy' : 'unhealthy'}\n` +
      `${e.models.length} model${e.models.length === 1 ? '' : 's'} · ${e.activeConnections} active connection${e.activeConnections === 1 ? '' : 's'}\n` +
      (e.models.length ? e.models.join(', ') : 'no models discovered');

    svgEl('rect', { x, y: cy - nodeH / 2, width: nodeW, height: nodeH, rx: 10 }, g);
    svgEl('circle', { cx: x + 16, cy: cy - nodeH / 2 + 15, r: 5, class: 'dot ' + (e.healthy ? 'online' : 'error') }, g);

    const name = svgEl('text', { x: x + 30, y: cy - nodeH / 2 + 19, class: 'n-title' }, g);
    name.textContent = truncate(e.name, 24);

    const addr = svgEl('text', { x: x + 14, y: cy + 3, class: 'n-sub' }, g);
    addr.textContent = `${e.address}:${e.port}`;

    const meta = svgEl('text', { x: x + 14, y: cy + 19, class: 'n-dim' }, g);
    meta.textContent = `${e.models.length} model${e.models.length === 1 ? '' : 's'} · ${e.activeConnections} active`;
  }

  function attachGraphHover(svg) {
    svg.querySelectorAll('.node').forEach(node => {
      const user = node.getAttribute('data-user');
      const endpoint = node.getAttribute('data-endpoint');

      node.addEventListener('mouseenter', () => {
        svg.querySelectorAll('.edge, .edge-label').forEach(el => {
          const match = (user && el.getAttribute('data-user') === user) ||
                        (endpoint && el.getAttribute('data-endpoint') === endpoint);
          el.classList.toggle('hl', match && el.classList.contains('edge'));
          el.classList.toggle('dim', !match);
        });
      });

      node.addEventListener('mouseleave', () => {
        svg.querySelectorAll('.edge, .edge-label').forEach(el => el.classList.remove('hl', 'dim'));
      });
    });
  }

  // ---------- endpoint & user tiles ----------

  function renderEndpoints(d) {
    const container = $('#endpoints');
    if (d.endpoints.length === 0) {
      container.innerHTML = '<div class="empty-note">No endpoints configured.</div>';
      return;
    }

    container.innerHTML = d.endpoints.map(e => {
      const expanded = state.expandedEndpoints.has(e.name);
      const models = e.models || [];
      const shown = expanded ? models : models.slice(0, 6);
      const chips = shown.map(m =>
        `<span class="chip" style="--chip-color:${colorForModel(m)}">${esc(m)}</span>`).join('');
      const more = models.length > shown.length
        ? `<button class="chip chip-more" data-expand="${esc(e.name)}">+${models.length - shown.length} more</button>`
        : (expanded && models.length > 6
          ? `<button class="chip chip-more" data-expand="${esc(e.name)}">show less</button>`
          : '');

      const modelsHtml = models.length > 0
        ? `<div class="chips">${chips}${more}</div>`
        : `<div class="chips"><span class="muted-note">${e.healthy ? 'no models discovered yet' : 'unhealthy — models unavailable'}</span></div>`;

      return `
        <div class="tile endpoint-tile ${e.healthy ? '' : 'tile-unhealthy'}">
          <div class="tile-head">
            <span class="status-dot ${e.healthy ? 'ok' : 'err'}" title="${e.healthy ? 'healthy' : 'unhealthy'}"></span>
            <span class="tile-title" title="${esc(e.name)}">${esc(e.name)}</span>
            <a class="tile-sub" href="${esc(e.url)}" target="_blank" rel="noreferrer">${esc(e.address)}:${e.port}</a>
          </div>
          <div class="tile-meta">
            <strong>${e.activeConnections}</strong> active ·
            checked ${e.lastCheck ? timeAgo(e.lastCheck) : 'never'} ·
            ${e.errorCount} error${e.errorCount === 1 ? '' : 's'}
          </div>
          ${modelsHtml}
        </div>`;
    }).join('');

    container.querySelectorAll('[data-expand]').forEach(btn => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-expand');
        if (state.expandedEndpoints.has(name)) {
          state.expandedEndpoints.delete(name);
        } else {
          state.expandedEndpoints.add(name);
        }
        renderEndpoints(state.data);
      });
    });
  }

  function renderUsers(d) {
    const container = $('#users');
    const users = d.tracker.users;

    if (users.length === 0) {
      container.innerHTML = '<div class="empty-note">No clients have connected yet.</div>';
      return;
    }

    container.innerHTML = users.map(u => {
      const expanded = state.expandedUsers.has(u.ip);
      const models = u.modelsUsed || [];
      const shown = expanded ? models : models.slice(0, 4);
      const chips = shown.map(m =>
        `<span class="chip" style="--chip-color:${colorForModel(m)}">${esc(m)}</span>`).join('');
      const more = models.length > shown.length
        ? `<button class="chip chip-more" data-expand-user="${esc(u.ip)}">+${models.length - shown.length}</button>`
        : (expanded && models.length > 4
          ? `<button class="chip chip-more" data-expand-user="${esc(u.ip)}">show less</button>`
          : '');

      return `
        <div class="tile user-tile ${u.online ? '' : 'tile-offline'}">
          <div class="tile-head">
            <span class="status-dot ${u.online ? 'ok' : ''}" title="${u.online ? 'online (recent activity)' : 'idle'}"></span>
            <span class="tile-title">${esc(u.ip)}</span>
          </div>
          <div class="tile-meta">
            <strong>${u.activeRequests}</strong> active ·
            <strong>${u.totalRequests}</strong> requests ·
            ${u.openSockets > 0 ? `<strong>${u.openSockets}</strong> socket${u.openSockets === 1 ? '' : 's'} · ` : ''}
            seen ${timeAgo(u.lastSeen)}
          </div>
          ${models.length ? `<div class="chips">${chips}${more}</div>` : ''}
        </div>`;
    }).join('');

    container.querySelectorAll('[data-expand-user]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ip = btn.getAttribute('data-expand-user');
        if (state.expandedUsers.has(ip)) {
          state.expandedUsers.delete(ip);
        } else {
          state.expandedUsers.add(ip);
        }
        renderUsers(state.data);
      });
    });
  }

  // ---------- request tables ----------

  function renderRequests(d) {
    const active = d.tracker.activeConnections;
    $('#active-tbody').innerHTML = active.length === 0
      ? '<tr><td colspan="6" class="empty-cell">No active requests</td></tr>'
      : active.map(c => `
        <tr>
          <td>${esc(c.userIp)}</td>
          <td><span class="model-chip" style="--chip-color:${colorForModel(c.model)}">${esc(c.model || '–')}</span></td>
          <td>${esc(c.endpoint || '–')}</td>
          <td>${c.streaming ? '<span class="status ok">stream</span>' : '<span class="status">buffered</span>'}</td>
          <td class="mono">${clockTime(c.startedAt)}</td>
          <td class="dur mono" data-start="${c.startedAtMs}">${formatDuration(c.durationMs)}</td>
        </tr>`).join('');

    const history = d.tracker.history.slice(0, 50);
    $('#history-tbody').innerHTML = history.length === 0
      ? '<tr><td colspan="6" class="empty-cell">No requests yet</td></tr>'
      : history.map(h => {
        const meta = STATUS_META[h.status] || { label: h.status, cls: 'warn' };
        return `
        <tr>
          <td class="mono">${clockTime(h.endedAt)}</td>
          <td>${esc(h.userIp)}</td>
          <td><span class="model-chip" style="--chip-color:${colorForModel(h.model)}">${esc(h.model || '–')}</span></td>
          <td>${esc(h.endpoint || '–')}</td>
          <td><span class="status ${meta.cls}">${meta.label}</span></td>
          <td class="mono">${formatDuration(h.durationMs)}</td>
        </tr>`;
      }).join('');
  }

  function tickDurations() {
    const now = Date.now();
    document.querySelectorAll('td.dur[data-start]').forEach(td => {
      td.textContent = formatDuration(now - Number(td.getAttribute('data-start')));
    });
  }

  function renderFooter(d) {
    $('#footer-info').textContent =
      `mode ${d.mode}` +
      (d.singleModelName ? ` (${d.singleModelName})` : '') +
      ` · proxy port ${d.serverPort} · cache TTL ${formatMs(d.cacheTTL)}` +
      ` · health check every ${formatMs(d.healthCheckInterval)}` +
      ` · updated ${clockTime(d.generatedAt)}`;
  }

  // ---------- actions ----------

  function showToast(message, kind) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.className = 'toast visible ' + (kind || '');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => toast.classList.remove('visible'), 4000);
  }

  function init() {
    $('#refresh-interval').addEventListener('change', (e) => {
      const ms = Number(e.target.value);
      if (state.timer) clearInterval(state.timer);
      state.timer = null;
      if (ms > 0) {
        state.timer = setInterval(refresh, ms);
      }
    });

    $('#show-recent').addEventListener('change', (e) => {
      state.showRecent = e.target.checked;
      if (state.data) renderGraph(state.data);
    });

    document.querySelectorAll('.tab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        state.activeTab = tab.dataset.tab;
        $('#table-active').classList.toggle('hidden', state.activeTab !== 'active');
        $('#table-history').classList.toggle('hidden', state.activeTab !== 'history');
      });
    });

    $('#btn-force-check').addEventListener('click', async () => {
      try {
        const res = await fetch('/health/force-check', { method: 'POST' });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || res.statusText);
        showToast(`Health check done: ${body.healthy_endpoints}/${body.total_endpoints} healthy`, 'ok');
        await refresh();
      } catch (err) {
        showToast(`Health check failed: ${err.message}`, 'err');
      }
    });

    $('#btn-reload-config').addEventListener('click', async () => {
      try {
        const res = await fetch('/config/reload', { method: 'POST' });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || res.statusText);
        showToast(body.message || 'Configuration reloaded', 'ok');
        await refresh();
      } catch (err) {
        showToast(`Config reload failed: ${err.message}`, 'err');
      }
    });

    setInterval(tickDurations, 1000);
    refresh();
    state.timer = setInterval(refresh, state.refreshMs);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
