import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import './index.css';

// Rewrite /api/* calls and attach ZTA Agent JWT when running behind EA-Core /plugin-proxy/mcp-chat/
const proxyMatch = window.location.pathname.match(/^(\/plugin-proxy\/[^/]+)/);
const proxyPrefix = proxyMatch ? proxyMatch[1] : '';

let currentZtaToken = null;
let resolveTokenReady = null;
const tokenReadyPromise = new Promise((resolve) => {
  resolveTokenReady = resolve;
});

let silentRefreshTimer = null;
let inflightRefreshPromise = null;
const pendingRefreshResolvers = [];

function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

function requestFreshZtaToken(timeoutMs = 4000) {
  if (!window.parent || window.parent === window) {
    return Promise.resolve(null);
  }
  if (inflightRefreshPromise) {
    return inflightRefreshPromise;
  }

  inflightRefreshPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (newToken) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      inflightRefreshPromise = null;
      resolve(newToken || null);
    };

    const timer = setTimeout(() => {
      const idx = pendingRefreshResolvers.indexOf(finish);
      if (idx !== -1) pendingRefreshResolvers.splice(idx, 1);
      finish(null);
    }, timeoutMs);

    pendingRefreshResolvers.push(finish);

    try {
      window.parent.postMessage(
        { type: 'REQUEST_A2A_TOKEN', widgetId: 'mcp-chat' },
        window.location.origin
      );
    } catch {
      const idx = pendingRefreshResolvers.indexOf(finish);
      if (idx !== -1) pendingRefreshResolvers.splice(idx, 1);
      finish(null);
    }
  });

  return inflightRefreshPromise;
}

function scheduleSilentTokenRefresh(token) {
  if (silentRefreshTimer) {
    clearTimeout(silentRefreshTimer);
    silentRefreshTimer = null;
  }
  if (!window.parent || window.parent === window) return;

  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') return;

  const nowMs = Date.now();
  const expMs = payload.exp * 1000;
  const remainingMs = expMs - nowMs;

  // 期限5分前、または有効期間が短い場合は残り20%時点（最小30秒間隔）でサイレントリフレッシュ要求
  const fiveMinBeforeDelay = remainingMs - 5 * 60 * 1000;
  const twentyPercentRemainingDelay = Math.floor(remainingMs * 0.8);
  const rawDelayMs = fiveMinBeforeDelay >= 30 * 1000 ? fiveMinBeforeDelay : twentyPercentRemainingDelay;
  const delayMs = Math.max(30 * 1000, rawDelayMs);

  silentRefreshTimer = setTimeout(() => {
    requestFreshZtaToken();
  }, delayMs);
}

window.__EA_HOST_CONTEXT__ = {
  user: null,
  capabilities: ['capability:knowledge-store'],
  widgetLevel: 'execute'
};

window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return;
  if (window.parent && window.parent !== window && event.source !== window.parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ZTA_AUTH_TOKEN' && msg.payload?.token) {
    currentZtaToken = msg.payload.token;
    scheduleSilentTokenRefresh(currentZtaToken);
    window.__EA_HOST_CONTEXT__ = {
      user: msg.payload.user || null,
      capabilities: Array.isArray(msg.payload.capabilities)
        ? msg.payload.capabilities
        : ['capability:knowledge-store'],
      widgetLevel: msg.payload.widgetLevel || 'execute'
    };
    if (resolveTokenReady) {
      resolveTokenReady(currentZtaToken);
      resolveTokenReady = null;
    }
    while (pendingRefreshResolvers.length > 0) {
      const resolver = pendingRefreshResolvers.shift();
      try {
        resolver(currentZtaToken);
      } catch {
        // ignore resolver error
      }
    }
    window.dispatchEvent(new CustomEvent('ea-zta-ready', { detail: window.__EA_HOST_CONTEXT__ }));
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentZtaToken && window.parent && window.parent !== window) {
    const payload = decodeJwtPayload(currentZtaToken);
    if (payload?.exp && payload.exp * 1000 - Date.now() <= 5 * 60 * 1000) {
      requestFreshZtaToken();
    }
  }
});

if (window.parent && window.parent !== window) {
  window.parent.postMessage({ type: 'EA_PLUGIN_READY', widgetId: 'mcp-chat' }, window.location.origin);
}

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  if (typeof input === 'string' && input.startsWith('/api/')) {
    // Wait briefly for ZTA token from PluginHostFrame when embedded
    if (!currentZtaToken && window.parent && window.parent !== window) {
      await Promise.race([
        tokenReadyPromise,
        new Promise((r) => setTimeout(r, 3000))
      ]);
    }

    let rewritten = input;
    if (rewritten === '/api/config') {
      rewritten = '/api/mcp/config';
    } else if (rewritten === '/api/pods') {
      rewritten = '/api/mcp/pods';
    } else if (rewritten.startsWith('/api/knowledge')) {
      rewritten = rewritten.replace(/^\/api\/knowledge/, '/api/mcp/knowledge');
    }

    const headers = new Headers(init?.headers || {});
    if (currentZtaToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${currentZtaToken}`);
    }

    const targetUrl = `${proxyPrefix}${rewritten}`;
    const response = await originalFetch(targetUrl, { ...init, headers });

    // 401 受信時は親ホストへサイレントリフレッシュを要求し、最新トークンで1回のみ自動リトライ
    if (response.status === 401 && window.parent && window.parent !== window) {
      const freshToken = await requestFreshZtaToken(4000);
      if (freshToken) {
        const retryHeaders = new Headers(init?.headers || {});
        retryHeaders.set('Authorization', `Bearer ${freshToken}`);
        return originalFetch(targetUrl, { ...init, headers: retryHeaders });
      }
    }

    return response;
  }
  return originalFetch(input, init);
};

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
