const crypto = require('crypto');
const coreClient = require('./coreClient.cjs');

// Claude conversation cache for multi-turn continuity
const claudeConversations = new Map();

function isClaudeModel(modelName) {
    return typeof modelName === 'string' && modelName.toLowerCase().includes('claude');
}

function cleanModelId(modelName, fallback = 'claude-sonnet-4-6') {
    if (!modelName) return fallback;
    return String(modelName).replace(/^models\//, '').trim() || fallback;
}

function isTemperatureDeprecatedModel(modelId) {
    const id = String(modelId || '').toLowerCase();
    return id.includes('claude-opus-4-7') || id.includes('claude-opus-4.7');
}

async function callAnthropicMessages(apiKeyOrProxy, payload) {
    const isProxy = Boolean(apiKeyOrProxy && typeof apiKeyOrProxy === 'object' && apiKeyOrProxy.agentToken);
    const headers = isProxy ? null : {
        'x-api-key': apiKeyOrProxy,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
    };

    const finalPayload = { ...payload };
    if (isTemperatureDeprecatedModel(finalPayload.model)) {
        delete finalPayload.temperature;
    }

    const doFetch = async (bodyObj) => {
        const MAX_ATTEMPTS = 4;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                if (isProxy) {
                    const proxyRes = await coreClient.callClaudeMessagesRawViaCore(
                        apiKeyOrProxy.agentToken,
                        bodyObj,
                        apiKeyOrProxy.hostUrl || ''
                    );
                    return {
                        ok: proxyRes.ok,
                        status: proxyRes.status,
                        json: async () => proxyRes.data
                    };
                }
                return await fetch('https://api.anthropic.com/v1/messages', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(bodyObj)
                });
            } catch (netErr) {
                if (attempt < MAX_ATTEMPTS) {
                    console.warn(`[Anthropic API] Network transient error (${netErr.message}), retrying (${attempt + 1}/${MAX_ATTEMPTS})...`);
                    await new Promise(r => setTimeout(r, attempt * 1200));
                } else {
                    throw netErr;
                }
            }
        }
    };

    let res = await doFetch(finalPayload);
    let data = await res.json().catch(() => ({}));

    if (!res.ok && data?.error?.message && data.error.message.includes('temperature') && 'temperature' in finalPayload) {
        delete finalPayload.temperature;
        res = await doFetch(finalPayload);
        data = await res.json().catch(() => ({}));
    }

    if (!res.ok && data?.error?.message && data.error.message.includes('max_tokens') && finalPayload.max_tokens > 4096) {
        const matchLimit = data.error.message.match(/maximum.*?(?:is|:)\s*(\d+)/i) || data.error.message.match(/<=\s*(\d+)/);
        const fallbackMax = matchLimit ? parseInt(matchLimit[1], 10) : (finalPayload.max_tokens > 8192 ? 8192 : 4096);
        finalPayload.max_tokens = fallbackMax;
        res = await doFetch(finalPayload);
        data = await res.json().catch(() => ({}));
    }

    if (!res.ok) {
        const errMsg = data?.error?.message || `Anthropic API Error (${res.status})`;
        throw new Error(errMsg);
    }
    return data;
}

function normalizeClaudeUsage(usage) {
    if (!usage) return null;
    const inputTokens = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    const outputTokens = usage.output_tokens || 0;
    return {
        promptTokenCount: inputTokens,
        candidatesTokenCount: outputTokens,
        totalTokenCount: inputTokens + outputTokens,
        input_tokens: inputTokens,
        output_tokens: outputTokens
    };
}

function extractTextFromClaudeContent(contentBlocks) {
    if (!Array.isArray(contentBlocks)) return '';
    return contentBlocks
        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('\n')
        .trim();
}

function convertMcpToolsToClaudeFormat(mcpTools = []) {
    const claudeTools = [];
    for (const t of mcpTools) {
        if (!t || !t.name) continue;
        const rawSchema = t.parameters || t.inputSchema || { type: 'object', properties: {} };
        claudeTools.push({
            name: t.name,
            description: t.description || `Execute MCP tool ${t.name}`,
            input_schema: {
                type: 'object',
                properties: rawSchema.properties || {},
                required: Array.isArray(rawSchema.required) ? rawSchema.required : []
            }
        });
    }
    return claudeTools;
}

async function runClaudeMcpWorkflow({
    apiKey,
    model,
    user,
    message,
    previous_interaction_id,
    mcpTools = [],
    callMcpTool,
    systemInstruction = '',
    maxTurns = 15,
    onProgress,
    onCheckpointArtifacts,
    checkCancelled,
    req
}) {
    const targetModel = cleanModelId(model, 'claude-sonnet-4-6');
    const claudeTools = convertMcpToolsToClaudeFormat(mcpTools);

    let sessionMessages = [];
    if (previous_interaction_id && claudeConversations.has(previous_interaction_id)) {
        sessionMessages = [...claudeConversations.get(previous_interaction_id)];
    }

    sessionMessages.push({
        role: 'user',
        content: message
    });

    const artifacts = [];
    let turnCount = 0;
    let remainingTurns = maxTurns;
    let finalResponseText = '';
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    if (onProgress) {
        onProgress(`Claude (${targetModel}) にリクエストを送信し、実行計画を策定中...`, 0);
    }

    while (remainingTurns > 0) {
        if (checkCancelled && await checkCancelled()) {
            throw new Error('タスクがユーザーによりキャンセルされました');
        }

        remainingTurns--;
        turnCount++;

        const payload = {
            model: targetModel,
            max_tokens: 16384,
            temperature: 0.2,
            system: systemInstruction,
            messages: sessionMessages
        };

        if (claudeTools.length > 0 && remainingTurns > 0) {
            payload.tools = claudeTools;
        }

        const response = await callAnthropicMessages(apiKey, payload);
        if (response.usage) {
            const u = normalizeClaudeUsage(response.usage);
            totalInputTokens += u.promptTokenCount;
            totalOutputTokens += u.candidatesTokenCount;
        }

        const contentBlocks = Array.isArray(response.content) ? response.content : [];
        const currentText = extractTextFromClaudeContent(contentBlocks);
        if (currentText) {
            finalResponseText = currentText;
        }

        sessionMessages.push({
            role: 'assistant',
            content: contentBlocks
        });

        const toolUseBlocks = contentBlocks.filter(b => b && b.type === 'tool_use');
        if (response.stop_reason !== 'tool_use' || toolUseBlocks.length === 0) {
            break;
        }

        const toolNames = toolUseBlocks.map(b => b.name).join(', ');
        if (onProgress) {
            onProgress(`MCPツール「${toolNames}」を実行中...`, turnCount);
        }

        const toolResultsContent = [];
        let addedAnyArtifact = false;
        for (const call of toolUseBlocks) {
            const funcName = call.name;
            const funcArgs = call.input || {};
            const toolUseId = call.id;

            try {
                const result = await callMcpTool(funcName, funcArgs, user?.allowed_widgets || [], user, req, message);
                artifacts.push({ tool: funcName, args: funcArgs, result });
                addedAnyArtifact = true;
                const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
                toolResultsContent.push({
                    type: 'tool_result',
                    tool_use_id: toolUseId,
                    content: resultStr.substring(0, 50000)
                });
            } catch (err) {
                toolResultsContent.push({
                    type: 'tool_result',
                    tool_use_id: toolUseId,
                    is_error: true,
                    content: JSON.stringify({ error: err.message })
                });
            }
        }

        if (addedAnyArtifact && typeof onCheckpointArtifacts === 'function') {
            try {
                await onCheckpointArtifacts([...artifacts]);
            } catch (cpErr) {
                console.warn('[Claude Runner] Failed to persist checkpoint artifacts:', cpErr.message);
            }
        }

        sessionMessages.push({
            role: 'user',
            content: toolResultsContent
        });

        if (onProgress) {
            onProgress(`ツールの実行結果を Claude (${targetModel}) に反映中...`, turnCount);
        }
    }

    if (!finalResponseText && artifacts.length > 0) {
        if (onProgress) onProgress('ツール実行結果を元にダッシュボードと回答を合成中...', turnCount + 1);
        const artifactsContext = artifacts.map((a, idx) => {
            const queryInfo = a.args?.query || a.args?.sql || a.args?.statement || a.args?.table_name || a.args?.tableName || a.args?.table || JSON.stringify(a.args);
            const resultStr = typeof a.result === 'string' ? a.result : JSON.stringify(a.result);
            return `### クエリ ${idx + 1} (${a.tool})\n実行パラメータ: ${queryInfo}\n取得データ:\n${resultStr.substring(0, 15000)}`;
        }).join('\n\n');

        const synthRes = await callAnthropicMessages(apiKey, {
            model: targetModel,
            max_tokens: 16384,
            temperature: 0.2,
            system: systemInstruction,
            messages: [{
                role: 'user',
                content: `ユーザーからの要求:\n「${message}」\n\nMCPツールにより取得された以下の結果を参照してください:\n\n${artifactsContext}\n\n上記の取得実データを詳細に分析し、インタラクティブなHTMLダッシュボード（\`\`\`html ... \`\`\`コードブロック内）と詳細な解説を必ず日本語で出力してください。`
            }]
        });
        finalResponseText = extractTextFromClaudeContent(synthRes.content || []);
        if (synthRes.usage) {
            const u = normalizeClaudeUsage(synthRes.usage);
            totalInputTokens += u.promptTokenCount;
            totalOutputTokens += u.candidatesTokenCount;
        }
    }

    const interactionId = `claude_mcp_${crypto.randomUUID()}`;
    claudeConversations.set(interactionId, sessionMessages);
    if (claudeConversations.size > 100) {
        const firstKey = claudeConversations.keys().next().value;
        claudeConversations.delete(firstKey);
    }

    return {
        reply: finalResponseText,
        response: finalResponseText,
        interactionId,
        interaction_id: interactionId,
        artifacts,
        usageMetadata: {
            promptTokenCount: totalInputTokens,
            candidatesTokenCount: totalOutputTokens,
            totalTokenCount: totalInputTokens + totalOutputTokens
        }
    };
}

async function resumeClaudeMcpSynthesis({
    apiKey,
    model,
    message,
    artifacts = [],
    renderError = null,
    brokenHtml = null,
    systemInstruction = '',
    onProgress,
    checkCancelled
}) {
    if (checkCancelled && await checkCancelled()) {
        throw new Error('タスクがユーザーによりキャンセルされました');
    }

    const targetModel = cleanModelId(model, 'claude-sonnet-4-6');
    const safeArtifacts = Array.isArray(artifacts) ? artifacts : [];

    if (onProgress) {
        onProgress(
            renderError
                ? `Claude (${targetModel}) が描画エラーを解析し、取得済みデータからHTMLダッシュボードを修復中...`
                : `Claude (${targetModel}) がチェックポイントデータ（${safeArtifacts.length}件）からダッシュボードを合成中...`,
            1
        );
    }

    const artifactsContext = safeArtifacts.map((a, idx) => {
        const queryInfo = a?.args?.query || a?.args?.sql || a?.args?.statement || a?.args?.table_name || a?.args?.tableName || a?.args?.table || JSON.stringify(a?.args || {});
        const resultStr = typeof a?.result === 'string' ? a.result : JSON.stringify(a?.result ?? {});
        return `### クエリ ${idx + 1} (${a?.tool || 'mcp_tool'})\n実行パラメータ: ${queryInfo}\n取得データ:\n${resultStr.substring(0, 15000)}`;
    }).join('\n\n');

    let userContent;
    if (renderError || brokenHtml) {
        const brokenSnippet = typeof brokenHtml === 'string' && brokenHtml.trim()
            ? `\n\n【前回生成された問題のあるHTMLコード（参考・修正対象）】\n\`\`\`html\n${brokenHtml.substring(0, 24000)}\n\`\`\``
            : '';
        userContent = `ユーザーからの元の要求:\n「${message || '取得データの可視化ダッシュボードを作成してください'}」\n\nMCPツールにより既に取得済みの実データ（再クエリ不要）:\n\n${artifactsContext}\n\n【重要：Sandbox実行時エラー・描画異常の修復指示】\n前回のHTMLダッシュボードをブラウザSandbox内で描画した際、以下のエラーまたは描画異常が検知されました:\n- エラー内容: ${renderError || '描画結果が空、またはスクリプト実行エラー'}\n${brokenSnippet}\n\n【修復要件】\n1. 上記エラーの原因（JavaScript構文エラー、未定義関数・変数の参照、Chart.js初期化失敗、DOM要素IDの不一致、閉じタグ欠落など）を完全に解消してください。\n2. すべての初期化処理を \`try { ... } catch (err) { console.error(err); }\` で安全に保護し、DOM読み込み完了後に確実にグラフおよびテーブルが描画されるようにしてください。\n3. 取得済みの実データを正確に反映した、完全で自己完結したインタラクティブHTMLダッシュボード（必ず \`\`\`html ... \`\`\` コードブロック内に記述し、末尾の \`</script></body></html>\` まで省略せず完全に出力）と日本語の分析解説を出力してください。`;
    } else {
        userContent = `ユーザーからの要求:\n「${message || '取得データの可視化ダッシュボードを作成してください'}」\n\nMCPツールにより既に取得された以下のチェックポイント実データを参照してください（MCPツールの再呼び出しは不要です）:\n\n${artifactsContext}\n\n上記の取得実データを詳細に分析し、インタラクティブなHTMLダッシュボード（\`\`\`html ... \`\`\`コードブロック内、末尾の \`</script></body></html>\` まで完全に出力）と詳細な解説を必ず日本語で出力してください。`;
    }

    const synthSystem = `${systemInstruction}\n\nNOTE FOR CHECKPOINT SYNTHESIS PHASE: All required MCP tool executions have ALREADY been completed and their exact results are provided in the prompt. Do NOT attempt to call any tools. Output the complete, error-free interactive HTML dashboard (\`\`\`html ... \`\`\`) and Japanese explanation directly.`;

    // Tools parameter is intentionally omitted so 0 MCP tool calls can ever be made during resume
    const synthRes = await callAnthropicMessages(apiKey, {
        model: targetModel,
        max_tokens: 16384,
        temperature: 0.2,
        system: synthSystem,
        messages: [{
            role: 'user',
            content: userContent
        }]
    });

    if (checkCancelled && await checkCancelled()) {
        throw new Error('タスクがユーザーによりキャンセルされました');
    }

    const finalResponseText = extractTextFromClaudeContent(synthRes.content || []);
    const usage = normalizeClaudeUsage(synthRes.usage) || {
        promptTokenCount: 0,
        candidatesTokenCount: 0,
        totalTokenCount: 0
    };

    const interactionId = `claude_mcp_resume_${crypto.randomUUID()}`;
    claudeConversations.set(interactionId, [
        { role: 'user', content: userContent },
        { role: 'assistant', content: Array.isArray(synthRes.content) ? synthRes.content : [{ type: 'text', text: finalResponseText }] }
    ]);
    if (claudeConversations.size > 100) {
        const firstKey = claudeConversations.keys().next().value;
        claudeConversations.delete(firstKey);
    }

    return {
        reply: finalResponseText,
        response: finalResponseText,
        interactionId,
        interaction_id: interactionId,
        artifacts: safeArtifacts,
        model: targetModel,
        usageMetadata: {
            promptTokenCount: usage.promptTokenCount,
            candidatesTokenCount: usage.candidatesTokenCount,
            totalTokenCount: usage.totalTokenCount
        }
    };
}

module.exports = {
    isClaudeModel,
    runClaudeMcpWorkflow,
    resumeClaudeMcpSynthesis
};
