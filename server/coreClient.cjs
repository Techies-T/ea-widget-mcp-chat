const DEFAULT_EA_CORE_URL = (process.env.EA_CORE_INTERNAL_URL || 'http://localhost:8080').replace(/\/$/, '');

async function callCoreHostApi(endpointPath, agentToken, { method = 'GET', body = undefined, hostUrl = '' } = {}) {
    const baseUrl = (hostUrl || DEFAULT_EA_CORE_URL).replace(/\/$/, '');
    const headers = {
        Authorization: `Bearer ${agentToken}`
    };
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${baseUrl}/api/core/host${endpointPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });

    if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}));
        const err = new Error(errPayload.error || `Core Host API ${endpointPath} returned HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }

    return res.json();
}

async function fetchMcpMeta(agentToken, hostUrl) {
    return callCoreHostApi('/mcp/meta', agentToken, { hostUrl });
}

async function fetchMcpTools(agentToken, { message = '', serverIds = null, pipelineDomain = '' } = {}, hostUrl) {
    return callCoreHostApi('/mcp/tools', agentToken, {
        method: 'POST',
        body: { message, serverIds, pipelineDomain },
        hostUrl
    });
}

async function callMcpToolViaCore(agentToken, { funcName, funcArgs, userMessage = '' }, hostUrl) {
    const data = await callCoreHostApi('/mcp/call', agentToken, {
        method: 'POST',
        body: { funcName, funcArgs, userMessage },
        hostUrl
    });
    return data.result;
}

async function fetchMcpConfig(agentToken, hostUrl) {
    return callCoreHostApi('/mcp/config', agentToken, { hostUrl });
}

async function fetchPodsViaCore(agentToken, hostUrl) {
    return callCoreHostApi('/pods', agentToken, { hostUrl });
}

async function publishKnowledgeReportViaCore(agentToken, payload, hostUrl) {
    return callCoreHostApi('/knowledge/publish', agentToken, {
        method: 'POST',
        body: payload,
        hostUrl
    });
}

async function saveKnowledgeArticleViaCore(agentToken, payload, hostUrl) {
    return callCoreHostApi('/knowledge', agentToken, {
        method: 'POST',
        body: payload,
        hostUrl
    });
}

// =========================================================================
// C-2: Server-Side AI Execution Proxy Clients (Zero API Key Exposure)
// =========================================================================

async function callGeminiInteractionsViaCore(agentToken, params, { timeoutMs = 120000, hostUrl = '' } = {}) {
    return callCoreHostApi('/ai/gemini/interactions', agentToken, {
        method: 'POST',
        body: { params, timeoutMs },
        hostUrl
    });
}

async function* streamGeminiGenerateContentViaCore(agentToken, { model, contents, config }, hostUrl = '') {
    const baseUrl = (hostUrl || DEFAULT_EA_CORE_URL).replace(/\/$/, '');
    const res = await fetch(`${baseUrl}/api/core/host/ai/gemini/generate-content-stream`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${agentToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model, contents, config })
    });

    if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}));
        const err = new Error(errPayload.error || `Core Host API /ai/gemini/generate-content-stream returned HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx;
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nlIdx).trim();
            buffer = buffer.slice(nlIdx + 1);
            if (!line) continue;
            const parsed = JSON.parse(line);
            if (parsed.error) {
                throw new Error(parsed.error);
            }
            yield parsed;
        }
    }
    const trailing = buffer.trim();
    if (trailing) {
        const parsed = JSON.parse(trailing);
        if (parsed.error) {
            throw new Error(parsed.error);
        }
        yield parsed;
    }
}

async function callClaudeMessagesRawViaCore(agentToken, payload, hostUrl = '') {
    const baseUrl = (hostUrl || DEFAULT_EA_CORE_URL).replace(/\/$/, '');
    const res = await fetch(`${baseUrl}/api/core/host/ai/claude/messages`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${agentToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
}

module.exports = {
    DEFAULT_EA_CORE_URL,
    fetchMcpMeta,
    fetchMcpTools,
    callMcpToolViaCore,
    fetchMcpConfig,
    fetchPodsViaCore,
    publishKnowledgeReportViaCore,
    saveKnowledgeArticleViaCore,
    callGeminiInteractionsViaCore,
    streamGeminiGenerateContentViaCore,
    callClaudeMessagesRawViaCore
};
