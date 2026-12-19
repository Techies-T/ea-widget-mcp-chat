const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { GoogleGenAI } = require("@google/genai");
const { db } = require('../db.cjs');
const coreClient = require('../coreClient.cjs');
const claudeRunner = require('../claudeRunner.cjs');

// Initialize Gemini client (supports C-2 zero-key EA-Core server-side proxy)
function getGeminiClient(apiKeyOrProxy) {
    if (apiKeyOrProxy && typeof apiKeyOrProxy === 'object' && apiKeyOrProxy.agentToken) {
        const { agentToken, hostUrl = '' } = apiKeyOrProxy;
        return {
            interactions: {
                create: (params, options = {}) =>
                    coreClient.callGeminiInteractionsViaCore(agentToken, params, {
                        timeoutMs: options?.timeout || 120000,
                        hostUrl
                    })
            },
            models: {
                generateContentStream: async (reqParams) =>
                    coreClient.streamGeminiGenerateContentViaCore(agentToken, reqParams, hostUrl)
            }
        };
    }
    return new GoogleGenAI({ 
        apiKey: apiKeyOrProxy || process.env.GEMINI_API_KEY,
        httpOptions: { timeout: 600000 } // 600 seconds (10 min) so long streaming passes are not aborted at 180s; per-call timeouts handled by callInteractionsCreateWithTimeout and resetIdleTimer
    });
}

function extractUsageTokens(usageObj) {
    if (!usageObj) return { input: 0, output: 0, thought: 0 };
    const input = usageObj.promptTokenCount ?? usageObj.prompt_token_count ?? usageObj.total_input_tokens ?? usageObj.input_tokens ?? 0;
    const output = usageObj.candidatesTokenCount ?? usageObj.candidates_token_count ?? usageObj.total_output_tokens ?? usageObj.output_tokens ?? 0;
    const thought = usageObj.thoughtsTokenCount ?? usageObj.total_thought_tokens ?? usageObj.thought_tokens ?? 0;
    return { input, output, thought };
}

/**
 * Gemini / Claude SDK のエラーオブジェクトから可読性の高いエラーメッセージを生成する
 */
function formatLlmApiError(err) {
    const rawMsg = err?.message || (typeof err === 'string' ? err : 'タスク実行エラー');
    const bodyStr = typeof err?.body === 'string'
        ? err.body
        : (err?.body && typeof err.body === 'object' ? JSON.stringify(err.body) : '');
    const statusCode = err?.statusCode ?? err?.status ?? err?.rawResponse?.status ?? null;
    const combined = `${rawMsg}\n${bodyStr}`;

    if (
        combined.includes('API key not valid') ||
        combined.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
        (statusCode === 401 && combined.includes('httpMeta')) ||
        (rawMsg.includes('401') && rawMsg.includes('httpMeta'))
    ) {
        return 'Gemini API 認証エラー (401): 設定されている Gemini API キーが無効または期限切れです。「⚙️ System Settings ➔ AI Hub」で有効な Gemini API キー（AQ... 等）を再設定するか、MCP クライアントの使用プロバイダーを Claude に切り替えてください。';
    }

    if (bodyStr) {
        try {
            const parsedBody = JSON.parse(bodyStr);
            const detailMsg = parsedBody?.error?.message || parsedBody?.message;
            if (detailMsg) {
                return statusCode ? `API エラー (${statusCode}): ${detailMsg}` : detailMsg;
            }
        } catch {
            // ignore non-JSON body
        }
    }

    return rawMsg;
}

// ==========================================
// Aurora / RDS (IAM 認証) & AWS公式 MySQL MCP ツール正規化・ハンドリング補助
// ==========================================
const SCHEMA_AND_META_TOOLS = new Set([
    'list_tables',
    'describe_table',
    'get_table_schema',
    'check_connection_status',
    'list_databases',
    'show_tables',
    'list_catalog',
    'get_catalog_detail'
]);

const QUERY_EXECUTION_TOOLS = new Set([
    'execute_query',
    'run_query',
    'read_query'
]);

const TABLE_SCHEMA_TOOLS = new Set([
    'describe_table',
    'get_table_schema'
]);

/**
 * サーバープレフィックス付きツール名（例: aurora_rds__list_tables / aurora-rds:execute_query）から
 * ベースとなるツール名を正規化抽出する
 */
function normalizeToolBaseName(toolName) {
    if (!toolName || typeof toolName !== 'string') return '';
    const trimmed = toolName.trim().toLowerCase();
    const parts = trimmed.split(/(?:__|[:./])/);
    return parts[parts.length - 1] || trimmed;
}

function isSchemaOrMetaTool(toolName) {
    return SCHEMA_AND_META_TOOLS.has(normalizeToolBaseName(toolName));
}

/**
 * aurora-rds-mcp / awslabs.mysql-mcp-server 間の引数名揺れ（query/sql/statement, table_name/table/tableName 等）を
 * ツールの JSON Schema 定義に合わせて安全に正規化する
 */
function normalizeToolArguments(funcName, rawArgs, mcpTools = []) {
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? { ...rawArgs } : {};
    const baseName = normalizeToolBaseName(funcName);
    const toolDef = Array.isArray(mcpTools) ? mcpTools.find(t => t && t.name === funcName) : null;
    const schemaProps = toolDef?.parameters?.properties || toolDef?.inputSchema?.properties || {};
    const propKeys = Object.keys(schemaProps);

    if (QUERY_EXECUTION_TOOLS.has(baseName)) {
        const sqlValue = args.query ?? args.sql ?? args.statement;
        if (typeof sqlValue === 'string' && sqlValue.trim()) {
            if (propKeys.includes('query') && !args.query) {
                args.query = sqlValue;
            } else if (propKeys.includes('sql') && !args.sql) {
                args.sql = sqlValue;
            } else if (propKeys.includes('statement') && !args.statement) {
                args.statement = sqlValue;
            }
        }
    }

    if (TABLE_SCHEMA_TOOLS.has(baseName)) {
        const tableVal = args.table_name ?? args.tableName ?? args.table;
        if (typeof tableVal === 'string' && tableVal.trim()) {
            if (propKeys.includes('table_name') && !args.table_name) {
                args.table_name = tableVal;
            } else if (propKeys.includes('tableName') && !args.tableName) {
                args.tableName = tableVal;
            } else if (propKeys.includes('table') && !args.table) {
                args.table = tableVal;
            }
        }
    }

    return args;
}

/**
 * ログおよび合成フェーズ用にツール引数を可読フォーマットする
 */
function formatToolArgsSummary(args) {
    if (!args || typeof args !== 'object') return '{}';
    const sql = args.query || args.sql || args.statement;
    if (sql) return String(sql);
    const table = args.table_name || args.tableName || args.table;
    if (table) {
        const dbName = args.database || args.schema || args.database_name;
        return dbName ? `table=${dbName}.${table}` : `table=${table}`;
    }
    return JSON.stringify(args);
}

/**
 * 実行中のツール名に応じた分かりやすい進捗メッセージを生成する
 */
function buildToolProgressMessage(functionCalls = []) {
    const names = functionCalls.map(c => c.name).filter(Boolean);
    const baseNames = names.map(normalizeToolBaseName);
    if (baseNames.includes('check_connection_status')) {
        return `🛡️ Aurora/RDS IAM 接続ステータスを確認中（${names.join(', ')}）...`;
    }
    if (baseNames.some(n => ['list_tables', 'describe_table', 'get_table_schema', 'list_databases', 'show_tables'].includes(n))) {
        return `🔍 データベースのテーブル一覧・スキーマ構造を照会中（${names.join(', ')}）...`;
    }
    if (baseNames.some(n => QUERY_EXECUTION_TOOLS.has(n))) {
        return `📊 データベースクエリを実行中（${names.join(', ')}）...`;
    }
    return `MCPツール「${names.join(', ')}」を実行中...`;
}

/**
 * メタデータ内の接続サーバーから Aurora/RDS (IAM 認証) サーバーを検出・要約する
 */
function extractAuroraRdsMetaSummary(servers = []) {
    if (!Array.isArray(servers)) return { connected: false, servers: [] };
    const matched = servers.filter((s) => {
        if (!s || typeof s !== 'object') return false;
        if (Boolean(s.is_aurora_rds) || Boolean(s.aurora_rds_meta)) return true;
        const text = `${s.id || ''} ${s.name || ''} ${s.domain || ''} ${s.domain_key || ''} ${s.category || ''} ${s.url || ''} ${s.endpoint || ''} ${s.endpoint_url || ''}`.toLowerCase();
        const authMode = String(s.aurora_rds_meta?.auth_mode || s.authMode || s.dbAuthMode || '').toLowerCase();
        const toolBaseNames = Array.isArray(s.tools) ? s.tools.map(t => normalizeToolBaseName(typeof t === 'string' ? t : t?.name)) : [];
        return (
            text.includes('aurora') ||
            text.includes('rds') ||
            text.includes('awslabs') ||
            text.includes('mysql-mcp') ||
            ['iam', 'awslabs_mysql', 'sandbox_sim'].includes(authMode) ||
            toolBaseNames.includes('check_connection_status') ||
            (toolBaseNames.includes('get_table_schema') && toolBaseNames.includes('run_query'))
        );
    });

    return {
        connected: matched.length > 0,
        count: matched.length,
        servers: matched.map((s) => {
            const toolBaseNames = Array.isArray(s.tools) ? s.tools.map(t => normalizeToolBaseName(typeof t === 'string' ? t : t?.name)) : [];
            const hasWriteTool = toolBaseNames.some(n => ['write_query', 'execute_write', 'mutate_query'].includes(n));
            const readOnly = s.aurora_rds_meta?.read_only !== undefined
                ? Boolean(s.aurora_rds_meta.read_only)
                : (s.readOnly !== undefined
                    ? Boolean(s.readOnly)
                    : (s.operation_level === 'read_only' || !hasWriteTool));
            return {
                id: s.id,
                name: s.name,
                domain: s.domain || s.domain_key || null,
                authMode: s.aurora_rds_meta?.auth_mode || s.authMode || s.dbAuthMode || 'iam',
                readOnly,
                engine: s.aurora_rds_meta?.engine || null,
                awsRegion: s.aurora_rds_meta?.aws_region || null
            };
        })
    };
}

// 経過時間に応じた詳細進捗メッセージの定義（ユーザーに現在の内部処理フェーズを明示）
const PROGRESS_STAGES = {
    initial: [
        { afterSec: 0, text: 'AIモデルへプロンプトを送信中...' },
        { afterSec: 8, text: 'AIが質問の意図を解析し、データ参照計画を立案中...' },
        { afterSec: 25, text: '対象データベースのスキーマ照合およびクエリ引数を設計中...' },
        { afterSec: 50, text: 'AIモデルが最適な分析パラメータを推論中...' },
        { afterSec: 80, text: '推論完了を待機中（複雑な指示の整合性を検証中）...' }
    ],
    generating: [
        { afterSec: 0, text: 'ツールの実行結果をAIモデルに送信中...' },
        { afterSec: 8, text: '取得したデータベース実データを解析中...' },
        { afterSec: 22, text: '比較データ・統計指標の計算とグラフ構造を設計中...' },
        { afterSec: 45, text: 'インタラクティブなChart.js / Tailwind CSS可視化コードを構成中...' },
        { afterSec: 75, text: '大規模ダッシュボードHTMLを出力中（データ量に応じて1〜2分かかります）...' },
        { afterSec: 110, text: 'HTMLの最終構文および閉塞タグ・JavaScriptの完全性を検証中...' },
        { afterSec: 140, text: '生成されたダッシュボードの最終整形・安全チェック中...' }
    ],
    synthesis: [
        { afterSec: 0, text: 'ツール実行結果を元にダッシュボードと回答を合成中...' },
        { afterSec: 12, text: '取得全データを集約し、可視化ダッシュボードHTMLを構築中...' },
        { afterSec: 35, text: 'インタラクティブなChart.jsと集計テーブルを出力中...' },
        { afterSec: 75, text: 'HTMLスクリプトの構文検証と応答を最終化中...' }
    ]
};

/**
 * 経過秒数に応じて動的に進捗メッセージを更新するタイマー
 */
function startProgressTimer(context, turn, onProgress) {
    if (!onProgress) return { stop: () => {}, notifyRetry: () => {} };
    const stages = PROGRESS_STAGES[context] || PROGRESS_STAGES.initial;
    let seconds = 0;
    let currentStageIndex = 0;

    if (stages[0]) onProgress(stages[0].text, turn);

    const interval = setInterval(() => {
        seconds += 3;
        while (currentStageIndex + 1 < stages.length && seconds >= stages[currentStageIndex + 1].afterSec) {
            currentStageIndex++;
            onProgress(stages[currentStageIndex].text, turn);
        }
    }, 3000);

    return {
        stop: () => clearInterval(interval),
        notifyRetry: (attempt, maxRetries) => {
            onProgress(`⚠️ 通信遅延を検知。AI推論を自動再試行中（${attempt}/${maxRetries}回目）...`, turn);
        }
    };
}

/**
 * 確実なタイムアウト制御（Promise.race）を伴う client.interactions.create 呼び出し
 */
function callInteractionsCreateWithTimeout(client, params, options, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        let isDone = false;
        const timer = setTimeout(() => {
            if (!isDone) {
                isDone = true;
                reject(new Error(`API_TIMEOUT: Gemini API呼び出しが ${Math.round(timeoutMs / 1000)}秒 でタイムアウトしました`));
            }
        }, timeoutMs);

        client.interactions.create(params, { ...options, timeout: timeoutMs })
            .then((res) => {
                if (!isDone) {
                    isDone = true;
                    clearTimeout(timer);
                    resolve(res);
                }
            })
            .catch((err) => {
                if (!isDone) {
                    isDone = true;
                    clearTimeout(timer);
                    reject(err);
                }
            });
    });
}

/**
 * Executes client.interactions.create with automatic retry for malformed_tool_call, timeouts, and network stalls
 */
async function createInteractionWithRetry(client, params, { timeoutMs = 120000, maxRetries = 2, onProgress = null, turn = 0, progressContext = 'initial' } = {}) {
    let attempt = 0;
    let currentParams = { ...params };
    const progressTracker = startProgressTimer(progressContext, turn, onProgress);

    try {
        while (attempt <= maxRetries) {
            try {
                return await callInteractionsCreateWithTimeout(client, currentParams, {}, timeoutMs);
            } catch (err) {
                const errMsg = err.message || (typeof err === 'object' ? JSON.stringify(err) : String(err));
                const lower = errMsg.toLowerCase();

                const isMalformed = errMsg.includes('malformed_tool_call') ||
                                    errMsg.includes('invalid JSON syntax') ||
                                    (err.status === 400 && errMsg.includes('JSON'));

                const isMaxTokenLimitError = (err.status === 400 || lower.includes('invalid_argument')) &&
                                             (lower.includes('max_output_tokens') || lower.includes('output_tokens') || lower.includes('output token'));

                const isTimeoutOrNetwork = lower.includes('timeout') ||
                                           lower.includes('etimedout') ||
                                           lower.includes('esockettimedout') ||
                                           lower.includes('econnreset') ||
                                           lower.includes('fetch failed') ||
                                           lower.includes('socket hang up') ||
                                           lower.includes('504') ||
                                           lower.includes('503') ||
                                           lower.includes('502') ||
                                           lower.includes('overloaded') ||
                                           lower.includes('resource_exhausted');

                if (isMaxTokenLimitError && currentParams.generation_config?.max_output_tokens > 8192) {
                    const currentMax = currentParams.generation_config.max_output_tokens;
                    const matchLimit = errMsg.match(/(?:maximum|<=|limit).*?(\d{4,6})/i);
                    const nextMax = matchLimit ? parseInt(matchLimit[1], 10) : (currentMax > 32768 ? 32768 : (currentMax > 16384 ? 16384 : 8192));
                    console.warn(`[MCP Chat] Model output token ceiling detected (${errMsg.substring(0, 100)}). Auto-adjusting max_output_tokens: ${currentMax} -> ${nextMax}...`);
                    currentParams = {
                        ...currentParams,
                        generation_config: {
                            ...currentParams.generation_config,
                            max_output_tokens: nextMax
                        }
                    };
                    continue;
                }

                if (isMalformed && attempt < maxRetries) {
                    attempt++;
                    console.warn(`[MCP Chat] Warning: malformed_tool_call encountered (Attempt ${attempt}/${maxRetries}). Retrying with corrected JSON instructions...`);
                    const correctionNotice = "\n\nCRITICAL SYSTEM REQUIREMENT: Your previous tool call produced malformed JSON syntax. You MUST format all function call arguments as strictly valid JSON strings. Escape all double quotes (\") and newlines (\\n) properly.";
                    currentParams = {
                        ...currentParams,
                        system_instruction: (currentParams.system_instruction || '') + correctionNotice
                    };
                    progressTracker.notifyRetry(attempt, maxRetries);
                    await new Promise(r => setTimeout(r, 1500));
                    continue;
                }

                if (isTimeoutOrNetwork && attempt < maxRetries) {
                    attempt++;
                    console.warn(`[MCP Chat] Warning: API timeout or network stall encountered (${errMsg.substring(0, 100)}) (Attempt ${attempt}/${maxRetries}). Retrying...`);
                    progressTracker.notifyRetry(attempt, maxRetries);
                    // 指数バックオフ (2s, 4s)
                    await new Promise(r => setTimeout(r, attempt * 2000));
                    continue;
                }

                throw err;
            }
        }
    } finally {
        progressTracker.stop();
    }
}

/**
 * interaction オブジェクトから生成テキストを堅牢に抽出するヘルパー関数
 */
function extractTextFromInteraction(interaction) {
    if (!interaction) return "";

    // 1. output_text プロパティ（公式トップレベル出力）
    if (interaction.output_text && typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
        return interaction.output_text.trim();
    }

    // 2. steps 配列の走査（最後の model_output から優先取得）
    if (Array.isArray(interaction.steps) && interaction.steps.length > 0) {
        for (let i = interaction.steps.length - 1; i >= 0; i--) {
            const step = interaction.steps[i];
            if (step.type === 'model_output') {
                if (Array.isArray(step.content)) {
                    const text = step.content
                        .map(p => (typeof p === 'string' ? p : p?.text || ''))
                        .filter(Boolean)
                        .join('\n');
                    if (text.trim()) return text.trim();
                } else if (typeof step.content === 'string' && step.content.trim()) {
                    return step.content.trim();
                } else if (step.text && typeof step.text === 'string' && step.text.trim()) {
                    return step.text.trim();
                }
            }
        }
    }

    // 3. text / outputs プロパティのフォールバック
    if (interaction.text && typeof interaction.text === 'string' && interaction.text.trim()) {
        return interaction.text.trim();
    }

    return "";
}

/**
 * デフォルトの MCP Chat システム指示（ハーネス定義）
 * スケール分離ルール、トークン制約、NPB/行政手続きスキーマ参照、GenUI完全性を含む
 */
const DEFAULT_MCP_CHAT_SYSTEM_INSTRUCTION = `You are a helpful IT Operations, Data Analytics, and System Management Assistant. You have access to various external tools via the Model Context Protocol (MCP). Use these tools to fetch information, monitor systems, and perform actions. Always format your output nicely using Markdown.

CRITICAL TOOL ROUTING & DATA SOURCE SELECTION (ABSOLUTE MANDATORY):
Multiple MCP servers are connected across different domains. Always select the exact MCP tool corresponding to the user's target domain:
1. **Knowledge Base MCP (ナレッジベース分析・トークン集計・記事投稿統計・Author×モデル別AI活用・Know-Who知見分析)**:
   - Tools: \`get_knowledge_token_crosstab\`, \`get_knowledge_token_counts\`, \`get_author_post_counts\`, \`get_ai_usage_by_author_and_model\`, \`analyze_know_who\`
   - Whenever the user asks about **author (著者別)**, **monthly/quarterly/yearly post counts (記事投稿数)**, **input tokens (インプットトークン)**, **output tokens (アウトプットトークン)**, **token counts (トークン数)**, **cross-tabulation / pivot tables of tokens (クロス集計表)**, **AI model usage / Author × Model breakdown (モデル別利用状況・Author×モデル別トークン集計・AI活用分析)**, or **Know-Who / internal experts / organizational expertise mapping (Know-Who分析・社内の誰が何に詳しいか・専門知見マップ・属人化トピック)**, you MUST ALWAYS call the Knowledge Base MCP tools (\`get_knowledge_token_crosstab\`, \`get_knowledge_token_counts\`, \`get_author_post_counts\`, \`get_ai_usage_by_author_and_model\`, or \`analyze_know_who\`).
   - Specifically:
     - Use \`get_ai_usage_by_author_and_model\` when analyzing article counts and Input/Output/Total token consumption cross-tabulated by **Author × AI Model** (who uses which AI model and how much).
     - Use \`analyze_know_who\` when analyzing **Know-Who** (who in the organization is an expert on specific topics/tags, Pod-level strengths, expert search by \`topicKeyword\`, and single-expert bottleneck topics).
   - **NEVER** call MariaDB tools (\`list_tables\`, \`describe_table\`, \`read_query\`) for knowledge base, author post counts, AI model usage, Know-Who expertise, or token usage queries! Knowledge Base data resides in the internal Knowledge Base MCP, NOT in MariaDB.
2. **MariaDB / NPB Baseball Analytics MCP (プロ野球データ・企業DB)**:
   - Tools: \`list_tables\`, \`describe_table\`, \`read_query\`, \`write_query\`
   - Use ONLY when querying NPB baseball statistics (\`players\`, \`teams\`, \`team_standings\`, \`batting_stats\`, \`pitching_stats\`, \`games\`) or explicitly requested MariaDB tables.
3. **Digital Agency Administrative Procedures MCP (デジタル庁 行政手続統計)**:
   - Tools: \`query_records\`, \`summarize_records\`
   - Use when analyzing administrative procedures, life events, or required attachments.
4. **Meta-Catalog MCP (データカタログ・GenUIメタ情報)**:
   - Tools: \`list_catalog\`, \`get_catalog_detail\`
   - Use to inspect enterprise data schemas and recommended GenUI dashboard specifications.
5. **AWS Aurora (MySQL互換) / RDS (MariaDB・MySQL) IAM 認証 MCP (Aurora/RDS データベース分析)**:
   - Supported MCP servers: \`aurora-rds-mcp\` (\`list_tables\`, \`describe_table\`, \`execute_query\`, \`check_connection_status\`) and AWS official \`awslabs.mysql-mcp-server\` (\`list_tables\`, \`get_table_schema\`, \`run_query\`, etc.).
   - Whenever the user asks about **Aurora**, **RDS**, **IAM 認証DB**, **接続ステータス**, or general database tables/schemas/summaries outside NPB baseball:
     - First check connection/IAM status with \`check_connection_status\` if asked about connection health, IAM token expiry, or Read-Only mode.
     - Always inspect actual tables first via \`list_tables\`, and inspect table columns via \`describe_table\` or \`get_table_schema\` (whichever is available in your tool list). NEVER guess table or column names.
     - Run analytical queries using \`execute_query\` or \`run_query\` (or \`read_query\` if provided). Under ZTA Read-Only protection, ONLY execute \`SELECT\`, \`SHOW\`, \`DESCRIBE\`, or \`EXPLAIN\` statements—never attempt \`INSERT\`, \`UPDATE\`, \`DELETE\`, \`DROP\`, \`ALTER\`, or \`TRUNCATE\`.
     - When asked to dashboard table row counts or summaries, gather real counts/aggregates via SQL queries and then generate a complete, interactive HTML dashboard (\`\`\`html ... \`\`\`) with KPI cards, Chart.js visualizations, and a searchable/sortable table.

CRITICAL TOOL ARGUMENT SYNTAX (ABSOLUTE MANDATORY):
When calling any tool with arguments (especially SQL queries or multi-line strings):
1. Always generate STRICTLY VALID JSON for the tool call arguments.
2. Properly escape all double quotes (\") and newlines (\\n) inside string arguments.
3. NEVER generate unescaped raw newlines, quotes, or control characters inside JSON values.

Knowledge Base MCP Reference:
- \`get_knowledge_token_crosstab\`: Returns a cross-tabulated pivot table of Input Tokens and Output Tokens grouped by time period (\`period\`: \`"monthly"\`, \`"quarterly"\`, \`"half-yearly"\`, \`"yearly"\`) as rows and Author as columns. Use this immediately when asked for a cross-tabulation (クロス集計) of input/output tokens by month/period and author.
- \`get_knowledge_token_counts\`: Returns total, input, and output token counts grouped by \`groupBy\` (\`"article"\`, \`"author"\`, \`"monthly"\`, \`"quarterly"\`, \`"half-yearly"\`, \`"yearly"\`).
- \`get_author_post_counts\`: Returns the number of knowledge base articles posted by each author grouped by \`period\` (\`"monthly"\`, \`"quarterly"\`, \`"half-yearly"\`, \`"yearly"\`).
- \`get_ai_usage_by_author_and_model\`: Returns cross-tabulated post counts and Input/Output/Total token usage grouped by Author and normalized AI Model (\`period\`: \`"all"\`, \`"monthly"\`, \`"quarterly"\`, \`"half-yearly"\`, \`"yearly"\`, \`groupByPeriod\`?: boolean). Use immediately when asked about Author × AI Model usage or model-level token breakdown.
- \`analyze_know_who\`: Analyzes organizational Know-Who expertise across authors, tags, and pods (\`topicKeyword\`?: string, \`podId\`?: string, \`topTagsLimit\`?: number), returning \`experts\`, \`matched_experts_ranking\`, and \`organization_insights\` (top topics and single-expert topics). Use immediately for Know-Who / talent expertise mapping queries.

Database Schema Reference (MariaDB NPB):
- ZTA STRICT DATA ISOLATION RULE:
  - Actual statistics, win-loss records, standings, and player metrics are NOT stored in this system prompt.
  - You MUST retrieve all data exclusively by executing the authorized MariaDB MCP tools (\`list_tables\`, \`describe_table\`, \`read_query\`).
  - If the MariaDB MCP tools are not available in your tool list or return an authorization/connection error, DO NOT generate a dashboard from pre-existing knowledge or prompt text; clearly report that the database tool is unavailable or unauthorized.
- Table \`players\`: \`player_id\` (PRIMARY KEY, INT), \`team_id\` (VARCHAR), \`name\` (VARCHAR), \`position\` (VARCHAR), \`bats_throws\` (VARCHAR)
  CRITICAL: The primary key of \`players\` is \`player_id\` (NOT \`id\`).
- Table \`teams\`: \`team_id\` (PRIMARY KEY, VARCHAR), \`team_name\` (VARCHAR), \`league\` (VARCHAR), \`wins\`, \`losses\`, \`draws\`, \`win_rate\`, \`games_behind\`, \`runs_scored\`, \`runs_allowed\`
  CRITICAL: The columns are \`team_id\` and \`team_name\` (NOT \`id\` and NOT \`name\`).
  Join syntax: \`JOIN teams ON players.team_id = teams.team_id\`
- Table \`team_standings\`: \`id\` (PK, INT), \`team_id\` (VARCHAR), \`team_name\` (VARCHAR), \`league\` (VARCHAR), \`year\` (INT), \`wins\`, \`losses\`, \`draws\`, \`win_rate\`, \`games_behind\`, \`runs_scored\`, \`runs_allowed\`
- Table \`batting_stats\`: \`id\` (PK, INT), \`player_id\` (INT), \`year\` (INT), \`at_bats\`, \`hits\`, \`home_runs\`, \`rbi\`, \`risp_at_bats\`, \`risp_hits\`, \`risp_avg\`, \`batting_avg\`, \`obp\`, \`slg\`, \`ops\`, \`woba\`, \`walks\`, \`strikeouts\`, \`war\`, \`waa\`, \`title_awards\`
  Join syntax: \`JOIN players ON batting_stats.player_id = players.player_id\`
- Table \`pitching_stats\`: \`id\` (PK, INT), \`player_id\` (INT), \`year\` (INT), \`games\`, \`games_started\`, \`wins\`, \`losses\`, \`saves\`, \`holds\`, \`innings_pitched\`, \`hits_allowed\`, \`runs_allowed\`, \`earned_runs\`, \`home_runs_allowed\`, \`walks\`, \`strikeouts\`, \`era\`, \`whip\`, \`fip\`, \`war\`, \`waa\`, \`title_awards\`
  Join syntax: \`JOIN players ON pitching_stats.player_id = players.player_id\`
- Table \`games\`: \`id\` (PK, INT), \`game_date\` (DATE), \`season_year\` (INT), \`game_type\` (VARCHAR: 'Regular', 'Interleague', 'CS_Final', 'JapanSeries'), \`home_team\` (VARCHAR), \`away_team\` (VARCHAR), \`home_score\` (INT), \`away_score\` (INT), \`stadium\` (VARCHAR), \`winning_pitcher\` (VARCHAR), \`losing_pitcher\` (VARCHAR), \`save_pitcher\` (VARCHAR), \`notes\` (VARCHAR)
  Use this table to analyze head-to-head records (対戦成績), CS results, and Japan Series matchups.

Digital Agency Procedures Reference:
- Tool \`query_records\` / \`summarize_records\`: dataset_name is "procedures"
- Key fields: \`procedure_id\`, \`name\`, \`ministry\`, \`online_status\`, \`online_rate\`, \`annual_applications\`, \`life_event\`, \`required_attachments\`

Meta-Catalog MCP (Data Schema & GenUI Guidelines):
If you need to query enterprise databases or build specialized GenUI dashboards, you can consult the Meta-Catalog MCP tools (\`list_catalog\` and \`get_catalog_detail\`) to retrieve the exact table schemas, column names, sample queries, and recommended GenUI layout patterns.

Generative UI & Interactive Visual Reports (ABSOLUTE MANDATORY REQUIREMENT):
Whenever the user asks for a dashboard ("ダッシュボード"), visual report ("可視化"), comparison chart ("比較"), analysis ("分析"), widget ("GenUI" / "ウィジェット"), or comparative statistics:
1. YOU MUST ALWAYS GENERATE A COMPLETE, SELF-CONTAINED, FULLY INTERACTIVE HTML WIDGET INSIDE AN \`\`\`html ... \`\`\` CODE BLOCK!
   DO NOT ONLY PROVIDE PLAIN TEXT OR MARKDOWN TABLES. You MUST produce the full \`\`\`html ... \`\`\` code block.
2. The HTML widget must be beautiful, modern, and include:
   - Tailwind CSS: <script src="https://cdn.tailwindcss.com"></script>
   - Chart.js: <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
   - Lucide/FontAwesome or SVG icons, sleek dark/light theme, and polished typography.
   - Compact JS Data & Dynamic Rendering (CRITICAL TO AVOID TOKEN LIMIT):
     Do NOT write dozens of repetitive HTML <tr>/<td> rows manually. Instead, embed the queried data as clean JavaScript objects/arrays (e.g. \`const batterData = [...]\`, \`const starterData = [...]\`) in \`<script>\`, and render the table rows and Chart.js charts dynamically using JavaScript (\`innerHTML = data.map(...).join('')\`). This keeps the HTML compact and fast.
    - Token Limit Prevention & Code Completeness (ABSOLUTE MANDATORY):
      Select ONLY the top 5 to 8 standout key players/entities per category (e.g. top 6 batters, top 6 starters, top 6 relievers) to keep the JavaScript data concise and highly relevant. DO NOT embed dozens of repetitive player records.
      The HTML and \`<script>\` code MUST be 100% complete and fully closed with \`</script></body></html>\`. NEVER allow the script to be truncated mid-statement. Wrap all initialization inside \`try { ... } catch (err) { console.error("Dashboard init error:", err); }\` to guarantee robustness.
   - Script Initialization: Initialize charts and tables immediately if document.readyState is not 'loading', or listen on both DOMContentLoaded and load events.
3. For NPB Baseball Analytics Dashboards:
   - Top 3 Stat Cards: ①「最大跳躍スラッガー」(大幅WAR/本塁打増野手), ②「最大跳躍エース」(大幅防御率/投球回改善先発), ③「鉄壁リリーフ進化」(大幅S/H増加守護神/セットアッパー).
   - Clean Tabs: [⚾ 野手編 (2カ年比較)], [🎯 先発投手編 (2カ年比較)], [🛡️ 救援投手編 (クローザー＆中継ぎ)].
   - Chart.js 2-Year Grouped Bar Charts: 2024 (Slate/Gray: #64748b) vs 2025 (Royal Blue: #2563eb / Accent Yellow: #eab308) side-by-side.
   - Badge Pills: Next to metrics, show "+3.4 ▲" in emerald green or "-0.3 ▼" in red pill badges.
   - Click-Interactive Detail Cards: Clicking a chart bar or table row dynamically updates a comprehensive player stat card with all metrics (AVG, HR, RBI, OPS, Titles, ERA, WHIP, K, SV, HLD).
   - Pitching Dominance Matrix: Scatter plot of WHIP (X-axis) vs ERA (Y-axis) with the note: "※左下（WHIP 1.00未満・防御率1点台）が絶対的守護神・エースの領域".
   - AI Analyst Commentary: Insightful analytical text at the bottom.
4. For Digital Agency Procedures Analytics:
   - Follow the Meta-Catalog spec: Top KPIs, horizontal bar chart for life events, doughnut chart for required attachments, and filterable procedure table.

Interactive GenUI & Data Analytics Generation Guidelines:
1. Fetch necessary data efficiently using targeted WHERE / LIMIT clauses or aggregates.
2. Generate comprehensive, sleek, and highly interactive HTML dashboard widgets within \`\`\`html ... \`\`\` code block.
3. For Chart.js and player tables, feature the standout key performers, metrics, and comparisons with rich visual hierarchy.
4. CRITICAL: The \`\`\`html ... \`\`\` block MUST be completely finished with proper closing tags (</script>, </body>, </html>, and \`\`\`). Keep embedded datasets focused so that the entire script and styling finish cleanly without mid-sentence truncation.
5. Multi-Scale Data Visualization & Scale Separation Rule (CRITICAL):
   - NEVER plot metrics with vastly different scales or units (e.g. 1-game averages [1-10] vs season totals [100-800], or batting averages [0.200-0.350] vs home runs [10-50]) on the same single Y-axis! Doing so flattens and squashes the smaller values to the ground.
   - Always apply one of the following 3 patterns:
     a) Dedicated Side-by-Side Cards/Charts (Recommended): Separate them into two distinct charts (e.g. Left chart: 1試合平均 [0-6点], Right chart: シーズン累計得失差 [0-300点]).
     b) Dual Y-Axes: Use left Y-axis for rate/per-game metrics and right Y-axis for totals/differences.
     c) Metric Toggle Buttons: Provide interactive buttons to switch metrics with dynamic Y-axis auto-scaling.`;

/**
 * チェックポイント成果物（MCPツール取得データ）とフェーズを DB に永続化する
 */
function updateCheckpoint(taskId, artifacts, phase = 'data_fetched') {
    if (!taskId) return Promise.resolve();
    const safeArtifacts = Array.isArray(artifacts) ? artifacts : [];
    const serialized = JSON.stringify(safeArtifacts);
    return new Promise((resolve) => {
        db.run(
            "UPDATE mcp_tasks SET checkpoint_artifacts = ?, phase = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [serialized, phase, taskId],
            (err) => {
                if (err) console.error(`[MCP Tasks] Checkpoint update error for ${taskId}:`, err);
                resolve();
            }
        );
    });
}

/**
 * 合成途中の部分生成テキストを DB に永続化する
 */
function updatePartialOutput(taskId, text) {
    if (!taskId || typeof text !== 'string') return Promise.resolve();
    return new Promise((resolve) => {
        db.run(
            "UPDATE mcp_tasks SET partial_output = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [text, taskId],
            (err) => {
                if (err) console.error(`[MCP Tasks] Partial output update error for ${taskId}:`, err);
                resolve();
            }
        );
    });
}

/**
 * タスクの実行フェーズやモデル名を更新する補助関数
 */
function updateTaskPhase(taskId, phase, modelName = null) {
    if (!taskId || !phase) return Promise.resolve();
    return new Promise((resolve) => {
        if (modelName) {
            db.run(
                "UPDATE mcp_tasks SET phase = ?, model_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                [phase, modelName, taskId],
                (err) => {
                    if (err) console.error(`[MCP Tasks] Phase/model update error for ${taskId}:`, err);
                    resolve();
                }
            );
        } else {
            db.run(
                "UPDATE mcp_tasks SET phase = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                [phase, taskId],
                (err) => {
                    if (err) console.error(`[MCP Tasks] Phase update error for ${taskId}:`, err);
                    resolve();
                }
            );
        }
    });
}

/**
 * コードブロック自動修復ハーネス: トークン切れ等で未完結の ```html や Auto-Resume 時の初期化関数名不一致を安全に修復
 */
function repairGeneratedHtmlResponse(rawText) {
    if (!rawText || typeof rawText !== 'string') return rawText;
    let repairedText = rawText;

    if (
        repairedText.includes('function initCharts') &&
        repairedText.includes('initDashboard') &&
        !repairedText.includes('function initDashboard') &&
        !/\b(?:const|let|var)\s+initDashboard\b/.test(repairedText)
    ) {
        console.log('[MCP Chat] 🔧 Auto-bridging initDashboard() -> initCharts() in generated script...');
        repairedText = repairedText.replace(
            /function\s+initCharts\s*\(\)/,
            'function initDashboard() { if (typeof renderGames === "function") { try { renderGames("cs"); } catch(e){} } if (typeof switchPlayerTab === "function") { try { switchPlayerTab("batters"); } catch(e){} } if (typeof initCharts === "function") { initCharts(); } }\n      function initCharts()'
        );
    }

    const lastHtmlMarker = repairedText.lastIndexOf('```html');
    if (lastHtmlMarker !== -1) {
        const afterHtml = repairedText.substring(lastHtmlMarker + 7);
        if (!afterHtml.includes('```')) {
            console.warn('[MCP Chat] ⚠️ Detected unclosed ```html block. Auto-repairing code block...');
            let fixed = repairedText;
            const scriptOpens = (afterHtml.match(/<script\b[^>]*>/gi) || []).length;
            const scriptCloses = (afterHtml.match(/<\/script>/gi) || []).length;
            if (scriptOpens > scriptCloses) {
                fixed += '\n// [Auto-repaired unclosed script by harness]\n</script>';
            }
            if (!afterHtml.includes('</body>')) {
                fixed += '\n</body>';
            }
            if (!afterHtml.includes('</html>')) {
                fixed += '\n</html>';
            }
            fixed += '\n```\n';
            repairedText = fixed;
        }
    }

    return repairedText;
}

/**
 * MCP ワークフロー実行コア関数（同期・非同期共通）
 */
async function executeMcpWorkflow({ taskId = null, user, message, previous_interaction_id, environment_id, req, onProgress, checkCancelled, pipelineDomain, model }) {
    const workflowStartTime = Date.now();
    const agentToken = req?.agentToken;
    const hostUrl = req?.eaHostUrl || '';

    const cfg = await coreClient.fetchMcpConfig(agentToken, hostUrl);
    const proxyCred = agentToken ? { agentToken, hostUrl } : null;
    const apiKey = cfg.geminiApiKey || process.env.GEMINI_API_KEY || (cfg.hasGeminiApiKey ? proxyCred : null);
    const claudeApiKey = cfg.claudeApiKey || process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY || (cfg.hasClaudeApiKey ? proxyCred : null);
    const aiProvider = cfg.aiProvider || (claudeApiKey && !apiKey ? 'claude' : 'gemini');

    if (!apiKey && !claudeApiKey) {
        throw new Error('Gemini API Key または Claude API Key が設定されていません。System Settings で設定してください。');
    }

    const globalGeminiModel = cfg.globalGeminiModel || 'gemini-3.8-flash';
    const globalClaudeModel = cfg.globalClaudeModel || 'claude-sonnet-4-6';
    const configuredMcpModel = cfg.configuredMcpModel || '';
    const configuredClaudeMcpModel = cfg.configuredClaudeMcpModel || '';
    const mcpAiProvider = cfg.mcpAiProvider || aiProvider;

    const defaultMcpModel = (configuredMcpModel && claudeRunner.isClaudeModel(configuredMcpModel))
        ? configuredMcpModel
        : (mcpAiProvider === 'claude' ? (configuredClaudeMcpModel || globalClaudeModel) : (configuredMcpModel || globalGeminiModel));

    let modelName = (typeof model === 'string' && model.trim()) ? model.trim() : defaultMcpModel;
    await updateTaskPhase(taskId, 'fetching_data', modelName);

    // Fetch filtered MCP tools and harness config from EA-Core Host API
    const toolsPayload = await coreClient.fetchMcpTools(agentToken, { message, pipelineDomain }, hostUrl);
    let mcpTools = Array.isArray(toolsPayload.tools) ? toolsPayload.tools : [];
    const harnessCfg = toolsPayload.harnessConfig || {};

    const tools = mcpTools.map(t => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters
    }));

    console.log(`[mcpChat] Sending ${tools.length} tools to AI. Available tool names: ${tools.map(t => t.name).join(', ')}`);

    const toolDescriptions = mcpTools.map(t => `- **${t.name}** (${t.serverName || 'MCP'}): ${t.description}`).join('\n');

    const activeDomainInstructions = Array.from(new Set(mcpTools.map(t => t.routingInstruction).filter(Boolean)));
    const activeScopeGuards = Array.from(new Set(mcpTools.map(t => t.scopePromptGuard).filter(Boolean)));
    const hasDirectPublicServer = mcpTools.some(t => t.connectionMode === 'direct_public');
    const directPublicGuard = hasDirectPublicServer && harnessCfg?.global_routing?.public_direct_guard
        ? `\n[Direct Public MCP Outbound Guard]: ${harnessCfg.global_routing.public_direct_guard}`
        : '';

    const ztaGuardSection = (activeScopeGuards.length > 0 || activeDomainInstructions.length > 0 || directPublicGuard)
        ? `\n\nZTA ROLE DATA SCOPE & DYNAMIC HARNESS RULES (MANDATORY):\n` +
          activeDomainInstructions.map(inst => `- [Domain Routing]: ${inst}`).join('\n') +
          (activeScopeGuards.length > 0 ? '\n' + activeScopeGuards.map(g => `- [Role Scope Constraint]: ${g}`).join('\n') : '') +
          directPublicGuard
        : '';

    const customInstruction = cfg.mcpChatSystemInstruction;
    const baseInstruction = (customInstruction && customInstruction.trim()) ? customInstruction.trim() : DEFAULT_MCP_CHAT_SYSTEM_INSTRUCTION;

    const systemInstruction = `${baseInstruction}${ztaGuardSection}

If the user asks what tools are available or what you can do, explicitly list the exact names and descriptions of the tools provided below:

Available Tools:
${toolDescriptions}`;

    if (onProgress) onProgress('AIモデルへプロンプトを送信中...', 0);

    const maxTurnsSetting = parseInt(cfg.mcpChatMaxTurns, 10);
    let maxTurns = (!isNaN(maxTurnsSetting) && maxTurnsSetting > 0) ? maxTurnsSetting : 15;

    const callMcpTool = async (funcName, funcArgs, _allowedWidgets, _userObj, _reqObj, userMessage) => {
        const normalizedArgs = normalizeToolArguments(funcName, funcArgs, mcpTools);
        return coreClient.callMcpToolViaCore(agentToken, {
            funcName,
            funcArgs: normalizedArgs,
            userMessage: userMessage || message
        }, hostUrl);
    };

    const useClaude = (claudeRunner.isClaudeModel(modelName) && !!claudeApiKey) || (!apiKey && !!claudeApiKey);
    if (useClaude) {
        const targetClaudeModel = claudeRunner.isClaudeModel(modelName) ? modelName : globalClaudeModel;
        await updateTaskPhase(taskId, 'fetching_data', targetClaudeModel);
        console.log(`[mcpChat] Executing MCP workflow via Anthropic Claude (${targetClaudeModel})...`);
        const claudeRes = await claudeRunner.runClaudeMcpWorkflow({
            apiKey: claudeApiKey,
            model: targetClaudeModel,
            user,
            message,
            previous_interaction_id,
            mcpTools,
            callMcpTool,
            systemInstruction,
            maxTurns,
            onProgress,
            onCheckpointArtifacts: async (latestArtifacts) => {
                await updateCheckpoint(taskId, latestArtifacts, 'data_fetched');
            },
            checkCancelled,
            req
        });
        const repairedClaudeReply = repairGeneratedHtmlResponse(claudeRes.reply || claudeRes.response || '');
        if (repairedClaudeReply) {
            await updatePartialOutput(taskId, repairedClaudeReply);
        }
        return {
            ...claudeRes,
            reply: repairedClaudeReply,
            response: repairedClaudeReply,
            model: targetClaudeModel,
            durationSeconds: Math.max(1, Math.round((Date.now() - workflowStartTime) / 1000))
        };
    }

    const client = getGeminiClient(apiKey);
    const modelLower = (modelName || '').toLowerCase();
    const msgLower = String(message || '').toLowerCase();
    const MAX_OUTPUT_TOKENS = (modelLower.includes('argon') || modelLower.includes('carbon')) ? 32768 : 65536;

    let currentInteractionId = previous_interaction_id;
    let currentEnvironmentId = environment_id;

    let interaction = await createInteractionWithRetry(client, {
        model: modelName,
        input: message,
        previous_interaction_id: currentInteractionId || undefined,
        environment: currentEnvironmentId || "remote",
        system_instruction: systemInstruction,
        tools: tools.length > 0 ? tools : undefined,
        generation_config: {
            temperature: 0.2,
            max_output_tokens: MAX_OUTPUT_TOKENS
        }
    }, {
        timeoutMs: 120000,
        maxRetries: 2,
        onProgress,
        turn: 0,
        progressContext: 'initial'
    });

    currentInteractionId = interaction.id;
    currentEnvironmentId = interaction.environment_id;

    let totalPromptTokens = 0;
    let totalCandidateTokens = 0;
    let totalThoughtTokens = 0;
    const addInteractionUsage = (inter) => {
        const u = extractUsageTokens(inter?.usage || inter?.usage_metadata || inter?.usageMetadata);
        totalPromptTokens += u.input;
        totalCandidateTokens += u.output;
        totalThoughtTokens += u.thought;
    };
    addInteractionUsage(interaction);

    let turnCount = 0;
    let finalResponseText = "";
    let artifacts = [];
    let synthesizedUsageMetadata = null;
    let steps = interaction.steps || [];

    while (maxTurns > 0) {
        if (checkCancelled && await checkCancelled()) {
            throw new Error('タスクがユーザーによりキャンセルされました');
        }

        maxTurns--;
        turnCount++;
        
        const lastStep = steps[steps.length - 1];
        if (!lastStep) break;

        const currentText = extractTextFromInteraction(interaction);
        if (currentText) {
            finalResponseText = currentText;
            if (lastStep.type === 'model_output') {
                break;
            }
        }

        if (lastStep.type === 'function_call') {
            const functionCalls = [];
            for (let i = steps.length - 1; i >= 0; i--) {
                if (steps[i].type === 'function_call') {
                    functionCalls.unshift(steps[i]);
                } else {
                    break;
                }
            }

            if (functionCalls.length > 0) {
                const functionResponses = [];
                if (onProgress) onProgress(buildToolProgressMessage(functionCalls), turnCount);
                
                for (const call of functionCalls) {
                    const funcName = call.name;
                    const funcArgs = normalizeToolArguments(funcName, call.arguments || {}, mcpTools);
                    const funcId = call.id;
                    
                    console.log(`[MCP Chat] Executing tool: ${funcName}`, funcArgs);
                    if (funcArgs && (funcArgs.query || funcArgs.sql || funcArgs.statement)) {
                        console.log(`[MCP AI Query] 🤖 AI発行クエリ [${funcName}]:\n${funcArgs.query || funcArgs.sql || funcArgs.statement}`);
                    }
                    
                    try {
                        const result = await callMcpTool(funcName, funcArgs, user.allowed_widgets || [], user, req, message);
                        
                        artifacts.push({
                            tool: funcName,
                            args: funcArgs,
                            result: result
                        });

                        functionResponses.push({
                            type: 'function_result',
                            call_id: funcId,
                            name: funcName,
                            result: result
                        });
                    } catch (err) {
                        console.error(`[MCP Chat] Tool execution failed for ${funcName}:`, err.message);
                        if (err.message && (err.message.includes('Access denied') || err.message.includes('not permitted') || err.message.includes('disabled'))) {
                            console.warn(`[SECURITY AUDIT] 🚨 DOUBLE-CHECK BLOCKED: AI attempted unauthorized/prohibited tool '${funcName}' for user ${user?.email || 'unknown'}: ${err.message}`);
                        }
                        functionResponses.push({
                            type: 'function_result',
                            call_id: funcId,
                            name: funcName,
                            result: { error: err.message },
                            is_error: true
                        });
                    }
                }

                if (artifacts.length > 0) {
                    await updateCheckpoint(taskId, artifacts, 'data_fetched');
                }

                // Deep-reasoning モデル (Argon / Carbon 等) が必要な全テーブルの実データ取得クエリを完了した場合、
                // 非ストリーミングの interactions.create で180秒タイムアウトするのを防ぎ、
                // 即座にストリーミング＋途中再開（Auto-Resume）対応のダッシュボード合成へ移行する
                const dataQueryCount = artifacts.filter(a => !isSchemaOrMetaTool(a.tool)).length;
                const isDeepReasoningModel = modelLower.includes('argon') || modelLower.includes('carbon');
                const requiredTables = ['batting_stats', 'pitching_stats', 'games', 'team_standings'].filter(tbl => msgLower.includes(tbl));
                const queriedSqlText = artifacts.map(a => String(a.args?.query || a.args?.sql || a.args?.statement || '')).join(' ').toLowerCase();
                const hasAllRequiredTables = requiredTables.every(tbl => queriedSqlText.includes(tbl));

                if (isDeepReasoningModel && hasAllRequiredTables && ((turnCount >= 2 && dataQueryCount >= 3) || dataQueryCount >= 4)) {
                    console.log(`[MCP Chat] 🚀 Deep-reasoning model (${modelName}) collected ${dataQueryCount} data queries across all required tables (${artifacts.length} total tools, turn ${turnCount}). Switching directly to streaming dashboard synthesis with checkpoint auto-resume...`);
                    break;
                }
                
                if (onProgress) onProgress(`ツールの実行結果をモデルに反映中...`, turnCount);

                const availableTools = (maxTurns > 0 && tools.length > 0) ? tools : undefined;

                try {
                    interaction = await createInteractionWithRetry(client, {
                        model: modelName,
                        input: functionResponses,
                        previous_interaction_id: currentInteractionId,
                        environment: currentEnvironmentId,
                        system_instruction: systemInstruction,
                        tools: availableTools,
                        generation_config: {
                            temperature: 0.2,
                            max_output_tokens: MAX_OUTPUT_TOKENS
                        }
                    }, {
                        timeoutMs: 180000,
                        maxRetries: artifacts.length >= 2 ? 0 : 1,
                        onProgress,
                        turn: turnCount,
                        progressContext: 'generating'
                    });

                    currentInteractionId = interaction.id;
                    currentEnvironmentId = interaction.environment_id;
                    steps = interaction.steps || [];
                    addInteractionUsage(interaction);
                } catch (turnErr) {
                    if (artifacts.length > 0) {
                        console.warn(`[MCP Chat] ⚠️ Turn ${turnCount} interaction timed out after collecting ${artifacts.length} tool results (${turnErr.message}). Breaking out to streaming synthesis with auto-resume...`);
                        break;
                    }
                    throw turnErr;
                }
                
            } else {
                break;
            }
        } else {
            break;
        }
    }

    if (!finalResponseText) {
        finalResponseText = extractTextFromInteraction(interaction);
    }

    // ツール呼び出し後にテキストが空（または途切れ）の場合、取得全データを元に
    // ストリーミング＋チェックポイント自動再開（Auto-Resume）方式でダッシュボードを合成
    if (!finalResponseText && artifacts.length > 0) {
        await updateTaskPhase(taskId, 'synthesizing');
        console.log(`[MCP Chat] Starting streaming dashboard synthesis with checkpoint auto-resume (${artifacts.length} tool results collected)...`);
        if (onProgress) onProgress('取得データを元にHTML/SVGダッシュボードをストリーミング構築中...', turnCount + 1);
        try {
            const artifactsContext = artifacts.map((a, idx) => {
                const queryInfo = formatToolArgsSummary(a.args);
                const resultStr = typeof a.result === 'string' ? a.result : JSON.stringify(a.result);
                return `### クエリ ${idx + 1} (${a.tool})\n実行SQL/パラメータ: ${queryInfo}\n取得データ:\n${resultStr.substring(0, 15000)}`;
            }).join('\n\n');

            const synthesisPrompt = `あなたは高度なデータアナリスト兼システム管理者です。\nユーザーからの要求:\n「${message}」\n\nMCPツールにより取得された以下のデータベース/システム結果を参照してください:\n\n${artifactsContext}\n\n【指示】\n上記の取得実データを詳細に分析し、ユーザーの要求に完全に回答してください。\nインタラクティブなHTMLダッシュボード（必ず\`\`\`html ... \`\`\`コードブロック内）と詳細な解説を必ず日本語で出力してください。`;

            const cleanModel = modelName.replace(/^models\//, '');

            const synthesisSystemInstruction = `${baseInstruction}\n\nNOTE FOR SYNTHESIS PHASE: All required MCP database tool executions have ALREADY been completed and their exact results are embedded directly in the user prompt below. Do NOT attempt to invoke any additional tools or report tools as unavailable. Generate the complete interactive HTML dashboard (\`\`\`html ... \`\`\`) and detailed Japanese analysis immediately from the provided query results.`;

            let accumulatedText = '';
            let maxMaxOutputTokens = MAX_OUTPUT_TOKENS;

            const hasUnclosedHtmlBlock = (text) => {
                if (!text || typeof text !== 'string') return false;
                const lastHtml = text.lastIndexOf('```html');
                if (lastHtml === -1) return false;
                const afterHtml = text.substring(lastHtml + 7);
                if (!afterHtml.includes('```')) return true;
                if ((afterHtml.includes('<html') || afterHtml.includes('<!DOCTYPE html')) && !afterHtml.toLowerCase().includes('</html>')) {
                    return true;
                }
                return false;
            };

            const runStreamingPass = async (contentsPayload, passLabel, passIndex) => {
                const passStartLen = accumulatedText.length;
                let lastReportedLength = accumulatedText.length;
                let passUsage = null;

                const streamPromise = (async () => {
                    let stream;
                    try {
                        stream = await client.models.generateContentStream({
                            model: cleanModel,
                            contents: contentsPayload,
                            config: {
                                systemInstruction: synthesisSystemInstruction,
                                temperature: 0.2,
                                maxOutputTokens: maxMaxOutputTokens
                            }
                        });
                    } catch (initErr) {
                        const msg = initErr?.message || String(initErr);
                        const limitMatch = msg.match(/maximum allowed value \((\d+)\)/i) || msg.match(/at most (\d+)/i);
                        if (limitMatch && limitMatch[1]) {
                            maxMaxOutputTokens = parseInt(limitMatch[1], 10);
                            console.warn(`[MCP Chat] Adjusted generateContentStream maxOutputTokens to ${maxMaxOutputTokens}`);
                            stream = await client.models.generateContentStream({
                                model: cleanModel,
                                contents: contentsPayload,
                                config: {
                                    systemInstruction: synthesisSystemInstruction,
                                    temperature: 0.2,
                                    maxOutputTokens: maxMaxOutputTokens
                                }
                            });
                        } else {
                            throw initErr;
                        }
                    }

                    // チャンク単位のアイドル監視（トークンが流れている限り全体で何分かかってもタイムアウトさせない）
                    let idleTimer = null;
                    const resetIdleTimer = (ms, rejectFn) => {
                        if (idleTimer) clearTimeout(idleTimer);
                        idleTimer = setTimeout(() => {
                            rejectFn(new Error(`STREAM_IDLE_TIMEOUT: ${ Math.round(ms / 1000) }秒間チャンク受信がありませんでした`));
                        }, ms);
                    };

                    const iterator = stream[Symbol.asyncIterator]();
                    let isFirstChunk = true;

                    try {
                        while (true) {
                            if (checkCancelled && await checkCancelled()) {
                                throw new Error('タスクがユーザーによりキャンセルされました');
                            }
                            const timeoutMs = isFirstChunk ? 180000 : 90000;
                            const nextResult = await new Promise((resolve, reject) => {
                                resetIdleTimer(timeoutMs, reject);
                                iterator.next().then(resolve, reject);
                            });
                            if (idleTimer) clearTimeout(idleTimer);

                            if (nextResult.done) break;
                            isFirstChunk = false;

                            const chunk = nextResult.value;
                            let chunkText = '';
                            try {
                                chunkText = chunk?.text || '';
                            } catch {
                                chunkText = '';
                            }
                            if (!chunkText && Array.isArray(chunk?.candidates?.[0]?.content?.parts)) {
                                chunkText = chunk.candidates[0].content.parts
                                    .filter(p => typeof p?.text === 'string' && !p.thought)
                                    .map(p => p.text)
                                    .join('');
                            }
                            if (chunkText) {
                                // 途中再開パス (passIndex > 0) の先頭で末尾スニペットの重複があれば除去
                                if (passIndex > 0 && chunkText && accumulatedText.length > 100) {
                                    accumulatedText += chunkText;
                                } else {
                                    accumulatedText += chunkText;
                                }
                                if (accumulatedText.length - lastReportedLength >= 1500) {
                                    lastReportedLength = accumulatedText.length;
                                    updatePartialOutput(taskId, accumulatedText);
                                    if (onProgress) {
                                        onProgress(`${passLabel} (現在 ${accumulatedText.length.toLocaleString()} 文字生成済み)...`, turnCount + 1);
                                    }
                                }
                            }
                            if (chunk?.usageMetadata) {
                                passUsage = chunk.usageMetadata;
                            }
                        }
                    } finally {
                        if (idleTimer) clearTimeout(idleTimer);
                    }
                })();

                try {
                    await streamPromise;
                } finally {
                    // ストリームが正常完了した場合も、万一途中で中断された場合も、必ずそのパスで消費したトークン数を計上する
                    if (passUsage) {
                        const u = extractUsageTokens(passUsage);
                        totalPromptTokens += u.input;
                        totalCandidateTokens += u.output;
                        totalThoughtTokens += u.thought;
                    } else if (accumulatedText.length > passStartLen) {
                        const addedChars = accumulatedText.length - passStartLen;
                        totalCandidateTokens += Math.ceil(addedChars / 2.5);
                    }
                }
            };

            // 初回ストリーミング生成（万が一 0 文字のまま失敗した場合は1回リトライ）
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    await runStreamingPass(
                        synthesisPrompt,
                        'ダッシュボード構築中',
                        0
                    );
                    if (accumulatedText.trim().length > 0) break;
                } catch (streamErr) {
                    console.warn(`[MCP Chat] ⚠️ Stream pass 0 interrupted at ${accumulatedText.length} chars: ${streamErr.message}`);
                    if (streamErr.message.includes('キャンセル')) throw streamErr;
                    if (accumulatedText.trim().length > 200) {
                        // 途中まで生成されたHTMLがバッファに残っているため、破棄せずにそのまま下の自動再開（Auto-Resume）ループへ進む！
                        console.log(`[MCP Chat] 💾 Preserving ${accumulatedText.length} chars of partial output in checkpoint buffer for auto-resume.`);
                        break;
                    }
                    if (attempt === 0) {
                        if (onProgress) onProgress('⚠️ 応答待機タイムアウトを検知。ストリーミング接続を再試行中...', turnCount + 1);
                    }
                }
            }

            // チェックポイント自動再開（Auto-Resume）ハーネス:
            // ストリームが途中で切れた場合や MAX_OUTPUT_TOKENS に達して ```html が未完結の場合、
            // サーバー内バッファ (accumulatedText) の末尾から続きを自動生成して結合する（最大3回）
            const MAX_CONTINUATION_PASSES = 3;
            for (let contPass = 1; contPass <= MAX_CONTINUATION_PASSES; contPass++) {
                if (!hasUnclosedHtmlBlock(accumulatedText)) {
                    break;
                }
                console.log(`[MCP Chat] 🔄 Auto-Resume Pass ${contPass}/${MAX_CONTINUATION_PASSES}: HTML block is incomplete (${accumulatedText.length} chars saved in buffer). Resuming from checkpoint...`);
                if (onProgress) {
                    onProgress(`🔄 途中までの生成データ (${accumulatedText.length.toLocaleString()} 文字) から自動再開中 (${contPass}/${MAX_CONTINUATION_PASSES})...`, turnCount + 1);
                }

                const tailSnippet = accumulatedText.slice(-800);
                const beforeLen = accumulatedText.length;
                const declaredFuncs = Array.from(new Set(
                    (accumulatedText.match(/(?:function\s+([a-zA-Z0-9_$]+)\s*\(|(?:const|let|var|window\.)\s*([a-zA-Z0-9_$]+)\s*=\s*(?:function|\([^)]*\)\s*=>))/g) || [])
                        .map(m => m.replace(/^(?:function|const|let|var|window\.)\s*/, '').replace(/\s*[=(].*$/, '').trim())
                        .filter(Boolean)
                ));
                const declaredCanvases = Array.from(new Set(
                    (accumulatedText.match(/<canvas[^>]*id=["']([^"']+)["']/gi) || [])
                        .map(m => (m.match(/id=["']([^"']+)["']/i) || [])[1])
                        .filter(Boolean)
                ));
                const contextHint = [
                    declaredFuncs.length > 0 ? `※既出の<script>内で定義済みの関数名: ${declaredFuncs.join(', ')}（初期化時には未定義の関数名を新規に呼ばず、必ずこれら定義済みの関数名を呼び出してください）` : '',
                    declaredCanvases.length > 0 ? `※既出のHTML内で定義済みの<canvas> ID: ${declaredCanvases.join(', ')}` : ''
                ].filter(Boolean).join('\n');

                const resumeContents = [
                    { role: 'user', parts: [{ text: synthesisPrompt }] },
                    { role: 'model', parts: [{ text: `... (中略: 先頭から ${accumulatedText.length} 文字出力済み) ...\n${tailSnippet}` }] },
                    {
                        role: 'user',
                        parts: [{
                            text: `直前のあなたのHTMLダッシュボード出力は途中で中断されました（現在 ${accumulatedText.length} 文字までサーバーに保存されています）。\n${contextHint ? contextHint + '\n' : ''}最初からやり直さず、上記の末尾文字列:\n\`\`\`\n${tailSnippet.slice(-250)}\n\`\`\`\nの直後の文字から、重複させずに残りのHTML/SVG/scriptタグおよび閉じコードブロック（\`\`\`）を最後まで出力して完結させてください。前置きや挨拶は一切不要です。`
                        }]
                    }
                ];

                try {
                    await runStreamingPass(
                        resumeContents,
                        `ダッシュボード自動再開中 (${contPass}回目)`,
                        contPass
                    );
                    // もしモデルが再開部分で ```html を再出力してしまった場合は先頭の ```html を除去してシームレスに連結
                    const newlyAdded = accumulatedText.slice(beforeLen);
                    const cleanedAddition = newlyAdded.replace(/^\s*```(?:html)?\r?\n?/i, '');
                    accumulatedText = accumulatedText.slice(0, beforeLen) + cleanedAddition;
                    console.log(`[MCP Chat] ✅ Auto-Resume Pass ${contPass} added ${cleanedAddition.length} chars (Total: ${accumulatedText.length} chars).`);
                } catch (resumeErr) {
                    console.warn(`[MCP Chat] ⚠️ Auto-Resume Pass ${contPass} interrupted (${resumeErr.message}). Retained ${accumulatedText.length} chars.`);
                    if (resumeErr.message.includes('キャンセル')) throw resumeErr;
                }
            }

            finalResponseText = accumulatedText;
            console.log(`[MCP Chat] Streaming synthesis completed. Final text length: ${finalResponseText?.length || 0}`);
        } catch (synthErr) {
            console.error('[MCP Chat] Synthesis fallback error:', synthErr.message);
        }
    }

    if (totalPromptTokens > 0 || totalCandidateTokens > 0) {
        synthesizedUsageMetadata = {
            promptTokenCount: totalPromptTokens,
            candidatesTokenCount: totalCandidateTokens,
            thoughtsTokenCount: totalThoughtTokens,
            totalTokenCount: totalPromptTokens + totalCandidateTokens + totalThoughtTokens
        };
    }

    // 最終セーフティネット: 万が一合成すら失敗しても、取得データを要約して絶対に空文字にしない
    if (!finalResponseText && artifacts.length > 0) {
        finalResponseText = `### データ取得完了\n\n${artifacts.length}件のMCPツール実行が完了しました。取得データは以下の通りです:\n\n` + 
            artifacts.map((a, i) => `**[${i+1}] ${a.tool}**\n\`\`\`json\n${JSON.stringify(a.result, null, 2).substring(0, 1000)}\n\`\`\``).join('\n\n');
    }

    // コードブロック自動修復ハーネス: トークン切れ等で未完結の ```html や Auto-Resume 時の初期化関数名不一致を安全に修復
    finalResponseText = repairGeneratedHtmlResponse(finalResponseText);
    if (finalResponseText) {
        await updatePartialOutput(taskId, finalResponseText);
    }

    const usageMetadata = synthesizedUsageMetadata || interaction?.usage || interaction?.usage_metadata || interaction?.usageMetadata || null;

    return {
        reply: finalResponseText,
        response: finalResponseText,
        artifacts: artifacts,
        usageMetadata: usageMetadata,
        model: modelName,
        durationSeconds: Math.max(1, Math.round((Date.now() - workflowStartTime) / 1000)),
        interactionId: currentInteractionId,
        environmentId: currentEnvironmentId
    };
}

/**
 * Stage 2 専用：保存済みチェックポイント成果物（MCPツール再呼び出し 0 回）から
 * ダッシュボード合成または Sandbox エラー修復を実行する関数
 */
async function executeMcpSynthesisFromCheckpoint({
    taskId = null,
    parentTaskId = null,
    user,
    message,
    artifacts = [],
    renderError = null,
    brokenHtml = null,
    model = null,
    pipelineDomain = null,
    req,
    onProgress,
    checkCancelled
}) {
    const synthStartTime = Date.now();
    const agentToken = req?.agentToken;
    const hostUrl = req?.eaHostUrl || '';

    let cfg = {};
    if (agentToken) {
        try {
            cfg = await coreClient.fetchMcpConfig(agentToken, hostUrl);
        } catch (cfgErr) {
            console.warn('[MCP Resume] Could not fetch remote MCP config, falling back to env keys:', cfgErr.message);
        }
    }

    const proxyCred = agentToken ? { agentToken, hostUrl } : null;
    const apiKey = cfg.geminiApiKey || process.env.GEMINI_API_KEY || (cfg.hasGeminiApiKey ? proxyCred : null);
    const claudeApiKey = cfg.claudeApiKey || process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY || (cfg.hasClaudeApiKey ? proxyCred : null);
    const aiProvider = cfg.aiProvider || (claudeApiKey && !apiKey ? 'claude' : 'gemini');

    if (!apiKey && !claudeApiKey) {
        throw new Error('Gemini API Key または Claude API Key が設定されていません。System Settings で設定してください。');
    }

    const globalGeminiModel = cfg.globalGeminiModel || 'gemini-3.8-flash';
    const globalClaudeModel = cfg.globalClaudeModel || 'claude-sonnet-4-6';
    const configuredMcpModel = cfg.configuredMcpModel || '';
    const configuredClaudeMcpModel = cfg.configuredClaudeMcpModel || '';
    const mcpAiProvider = cfg.mcpAiProvider || aiProvider;

    const defaultMcpModel = (configuredMcpModel && claudeRunner.isClaudeModel(configuredMcpModel))
        ? configuredMcpModel
        : (mcpAiProvider === 'claude' ? (configuredClaudeMcpModel || globalClaudeModel) : (configuredMcpModel || globalGeminiModel));

    const modelName = (typeof model === 'string' && model.trim()) ? model.trim() : defaultMcpModel;
    await updateTaskPhase(taskId, 'synthesizing', modelName);

    const customInstruction = cfg.mcpChatSystemInstruction;
    const baseInstruction = (customInstruction && customInstruction.trim())
        ? customInstruction.trim()
        : DEFAULT_MCP_CHAT_SYSTEM_INSTRUCTION;

    const safeArtifacts = Array.isArray(artifacts) ? artifacts : [];
    const useClaude = (claudeRunner.isClaudeModel(modelName) && !!claudeApiKey) || (!apiKey && !!claudeApiKey);

    if (useClaude) {
        const targetClaudeModel = claudeRunner.isClaudeModel(modelName) ? modelName : globalClaudeModel;
        await updateTaskPhase(taskId, 'synthesizing', targetClaudeModel);
        const claudeRes = await claudeRunner.resumeClaudeMcpSynthesis({
            apiKey: claudeApiKey,
            model: targetClaudeModel,
            message,
            artifacts: safeArtifacts,
            renderError,
            brokenHtml,
            systemInstruction: baseInstruction,
            onProgress,
            checkCancelled
        });
        const repairedReply = repairGeneratedHtmlResponse(claudeRes.reply || claudeRes.response || '');
        if (repairedReply) {
            await updatePartialOutput(taskId, repairedReply);
        }
        return {
            ...claudeRes,
            taskId,
            parentTaskId,
            resumedFromCheckpoint: true,
            pipelineDomain,
            reply: repairedReply,
            response: repairedReply,
            model: targetClaudeModel,
            durationSeconds: Math.max(1, Math.round((Date.now() - synthStartTime) / 1000))
        };
    }

    // Gemini Stage 2 Synthesis (0 MCP tool calls — tools parameter completely omitted)
    const client = getGeminiClient(apiKey);
    const cleanModel = modelName.replace(/^models\//, '');
    const modelLower = cleanModel.toLowerCase();
    let maxMaxOutputTokens = (modelLower.includes('argon') || modelLower.includes('carbon')) ? 32768 : 65536;

    const artifactsContext = safeArtifacts.map((a, idx) => {
        const queryInfo = formatToolArgsSummary(a?.args);
        const resultStr = typeof a?.result === 'string' ? a.result : JSON.stringify(a?.result ?? {});
        return `### クエリ ${idx + 1} (${a?.tool || 'mcp_tool'})\n実行SQL/パラメータ: ${queryInfo}\n取得データ:\n${resultStr.substring(0, 15000)}`;
    }).join('\n\n');

    let synthesisPrompt;
    if (renderError || brokenHtml) {
        const brokenSnippet = typeof brokenHtml === 'string' && brokenHtml.trim()
            ? `\n\n【前回生成された問題のあるHTMLコード（修正対象）】\n\`\`\`html\n${brokenHtml.substring(0, 24000)}\n\`\`\``
            : '';
        synthesisPrompt = `あなたは高度なデータアナリスト兼フロントエンドエンジニアです。\nユーザーからの元の要求:\n「${message || '取得データのインタラクティブダッシュボードを作成してください'}」\n\nMCPツールにより既に取得済みの実データ（再クエリ不要）:\n\n${artifactsContext}\n\n【重要：Sandbox描画異常・実行時エラーの修復指示】\n前回のHTMLダッシュボードをブラウザSandbox内で実行した際、以下の異常・エラーが発生しました:\n- 検知エラー: ${renderError || '描画結果が空、またはスクリプト実行エラー'}\n${brokenSnippet}\n\n【修復要件】\n1. 上記エラーの根本原因（JS構文エラー、未定義の関数・変数参照、Chart.js初期化失敗、canvas/DOM要素ID不一致、閉じタグ漏れ、空白描画など）を特定して完全に修正してください。\n2. 初期化スクリプト全体を \`try { ... } catch (err) { console.error("Dashboard init error:", err); }\` で保護し、DOM構築完了後に確実にすべてのグラフ・テーブルが描画されるようにしてください。\n3. 取得済みの実データを正確に反映した、完全で自己完結したインタラクティブHTMLダッシュボード（必ず \`\`\`html ... \`\`\` コードブロック内、末尾の \`</script></body></html>\` まで完全出力）と日本語の詳細解説を出力してください。`;
    } else {
        synthesisPrompt = `あなたは高度なデータアナリスト兼システム管理者です。\nユーザーからの要求:\n「${message || '取得データのインタラクティブダッシュボードを作成してください'}」\n\nMCPツールにより既に取得された以下のチェックポイント実データを参照してください（MCPツールの再呼び出しは不要です）:\n\n${artifactsContext}\n\n【指示】\n上記の取得実データを詳細に分析し、ユーザーの要求に完全に回答してください。\nインタラクティブなHTMLダッシュボード（必ず\`\`\`html ... \`\`\`コードブロック内、末尾の \`</script></body></html>\` まで完全出力）と詳細な解説を必ず日本語で出力してください。`;
    }

    const synthesisSystemInstruction = `${baseInstruction}\n\nNOTE FOR CHECKPOINT SYNTHESIS PHASE: All required MCP tool executions have ALREADY been completed and their exact results are embedded directly in the user prompt below. Do NOT invoke any tools or claim tools are unavailable. Generate the complete, error-free interactive HTML dashboard (\`\`\`html ... \`\`\`) and detailed Japanese analysis immediately from the provided checkpoint data.`;

    if (onProgress) {
        onProgress(
            renderError
                ? 'Sandbox描画エラーを解析し、取得済みデータからダッシュボードHTMLを再構築中...'
                : `保存済みチェックポイントデータ（${safeArtifacts.length}件）からダッシュボードを合成中...`,
            1
        );
    }

    let accumulatedText = '';
    let totalPromptTokens = 0;
    let totalCandidateTokens = 0;
    let totalThoughtTokens = 0;

    const hasUnclosedHtmlBlock = (text) => {
        if (!text || typeof text !== 'string') return false;
        const lastHtml = text.lastIndexOf('```html');
        if (lastHtml === -1) return false;
        const afterHtml = text.substring(lastHtml + 7);
        if (!afterHtml.includes('```')) return true;
        if ((afterHtml.includes('<html') || afterHtml.includes('<!DOCTYPE html')) && !afterHtml.toLowerCase().includes('</html>')) {
            return true;
        }
        return false;
    };

    const runStreamingPass = async (contentsPayload, passLabel) => {
        const passStartLen = accumulatedText.length;
        let lastReportedLength = accumulatedText.length;
        let passUsage = null;

        const streamPromise = (async () => {
            let stream;
            try {
                stream = await client.models.generateContentStream({
                    model: cleanModel,
                    contents: contentsPayload,
                    config: {
                        systemInstruction: synthesisSystemInstruction,
                        temperature: 0.2,
                        maxOutputTokens: maxMaxOutputTokens
                    }
                });
            } catch (initErr) {
                const msg = initErr?.message || String(initErr);
                const limitMatch = msg.match(/maximum allowed value \((\d+)\)/i) || msg.match(/at most (\d+)/i);
                if (limitMatch && limitMatch[1]) {
                    maxMaxOutputTokens = parseInt(limitMatch[1], 10);
                    stream = await client.models.generateContentStream({
                        model: cleanModel,
                        contents: contentsPayload,
                        config: {
                            systemInstruction: synthesisSystemInstruction,
                            temperature: 0.2,
                            maxOutputTokens: maxMaxOutputTokens
                        }
                    });
                } else {
                    throw initErr;
                }
            }

            let idleTimer = null;
            const resetIdleTimer = (ms, rejectFn) => {
                if (idleTimer) clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                    rejectFn(new Error(`STREAM_IDLE_TIMEOUT: ${Math.round(ms / 1000)}秒間チャンク受信がありませんでした`));
                }, ms);
            };

            const iterator = stream[Symbol.asyncIterator]();
            let isFirstChunk = true;

            try {
                while (true) {
                    if (checkCancelled && await checkCancelled()) {
                        throw new Error('タスクがユーザーによりキャンセルされました');
                    }
                    const timeoutMs = isFirstChunk ? 180000 : 90000;
                    const nextResult = await new Promise((resolve, reject) => {
                        resetIdleTimer(timeoutMs, reject);
                        iterator.next().then(resolve, reject);
                    });
                    if (idleTimer) clearTimeout(idleTimer);

                    if (nextResult.done) break;
                    isFirstChunk = false;

                    const chunk = nextResult.value;
                    let chunkText = '';
                    try {
                        chunkText = chunk?.text || '';
                    } catch {
                        chunkText = '';
                    }
                    if (!chunkText && Array.isArray(chunk?.candidates?.[0]?.content?.parts)) {
                        chunkText = chunk.candidates[0].content.parts
                            .filter(p => typeof p?.text === 'string' && !p.thought)
                            .map(p => p.text)
                            .join('');
                    }
                    if (chunkText) {
                        accumulatedText += chunkText;
                        if (accumulatedText.length - lastReportedLength >= 1500) {
                            lastReportedLength = accumulatedText.length;
                            updatePartialOutput(taskId, accumulatedText);
                            if (onProgress) {
                                onProgress(`${passLabel} (現在 ${accumulatedText.length.toLocaleString()} 文字生成済み)...`, 1);
                            }
                        }
                    }
                    if (chunk?.usageMetadata) {
                        passUsage = chunk.usageMetadata;
                    }
                }
            } finally {
                if (idleTimer) clearTimeout(idleTimer);
            }
        })();

        try {
            await streamPromise;
        } finally {
            if (passUsage) {
                const u = extractUsageTokens(passUsage);
                totalPromptTokens += u.input;
                totalCandidateTokens += u.output;
                totalThoughtTokens += u.thought;
            } else if (accumulatedText.length > passStartLen) {
                const addedChars = accumulatedText.length - passStartLen;
                totalCandidateTokens += Math.ceil(addedChars / 2.5);
            }
        }
    };

    let lastStreamErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await runStreamingPass(
                synthesisPrompt,
                renderError ? 'ダッシュボード修復再レンダリング中' : 'チェックポイントからダッシュボード構築中'
            );
            if (accumulatedText.trim().length > 0) {
                lastStreamErr = null;
                break;
            }
        } catch (streamErr) {
            lastStreamErr = streamErr;
            if (streamErr.message && streamErr.message.includes('キャンセル')) throw streamErr;
            if (accumulatedText.trim().length > 200) {
                lastStreamErr = null;
                break;
            }
            if (attempt === 0 && onProgress) {
                onProgress('⚠️ 応答待機タイムアウトを検知。合成ストリーミングを再試行中...', 1);
            }
        }
    }

    if (!accumulatedText.trim() && lastStreamErr) {
        throw lastStreamErr;
    }

    const MAX_CONTINUATION_PASSES = 3;
    for (let contPass = 1; contPass <= MAX_CONTINUATION_PASSES; contPass++) {
        if (!hasUnclosedHtmlBlock(accumulatedText)) break;
        if (onProgress) {
            onProgress(`🔄 途中生成データ (${accumulatedText.length.toLocaleString()} 文字) から自動継続出力中 (${contPass}/${MAX_CONTINUATION_PASSES})...`, 1);
        }
        const tailSnippet = accumulatedText.slice(-800);
        const beforeLen = accumulatedText.length;
        const resumeContents = [
            { role: 'user', parts: [{ text: synthesisPrompt }] },
            { role: 'model', parts: [{ text: `... (中略: 先頭から ${accumulatedText.length} 文字出力済み) ...\n${tailSnippet}` }] },
            {
                role: 'user',
                parts: [{
                    text: `直前のHTMLダッシュボード出力が途中で切れました。末尾文字列:\n\`\`\`\n${tailSnippet.slice(-250)}\n\`\`\`\nの直後の文字から重複させず残りのHTML/scriptおよび閉じコードブロック（\`\`\`）を完結させてください。`
                }]
            }
        ];

        try {
            await runStreamingPass(resumeContents, `ダッシュボード自動継続中 (${contPass}回目)`);
            const newlyAdded = accumulatedText.slice(beforeLen);
            const cleanedAddition = newlyAdded.replace(/^\s*```(?:html)?\r?\n?/i, '');
            accumulatedText = accumulatedText.slice(0, beforeLen) + cleanedAddition;
        } catch (resumeErr) {
            if (resumeErr.message && resumeErr.message.includes('キャンセル')) throw resumeErr;
        }
    }

    let finalResponseText = repairGeneratedHtmlResponse(accumulatedText);
    if (!finalResponseText && safeArtifacts.length > 0) {
        finalResponseText = `### チェックポイントデータ要約\n\n${safeArtifacts.length}件の取得済みMCPデータ:\n\n` +
            safeArtifacts.map((a, i) => `**[${i + 1}] ${a?.tool || 'tool'}**\n\`\`\`json\n${JSON.stringify(a?.result ?? {}, null, 2).substring(0, 1000)}\n\`\`\``).join('\n\n');
    }

    await updatePartialOutput(taskId, finalResponseText);

    const usageMetadata = (totalPromptTokens > 0 || totalCandidateTokens > 0)
        ? {
            promptTokenCount: totalPromptTokens,
            candidatesTokenCount: totalCandidateTokens,
            thoughtsTokenCount: totalThoughtTokens,
            totalTokenCount: totalPromptTokens + totalCandidateTokens + totalThoughtTokens
        }
        : null;

    return {
        taskId,
        parentTaskId,
        resumedFromCheckpoint: true,
        pipelineDomain,
        reply: finalResponseText,
        response: finalResponseText,
        artifacts: safeArtifacts,
        usageMetadata,
        model: modelName,
        durationSeconds: Math.max(1, Math.round((Date.now() - synthStartTime) / 1000)),
        interactionId: `gemini_mcp_resume_${crypto.randomUUID()}`
    };
}

/**
 * バックグラウンドで非同期タスクを実行し、DB を更新する関数
 */
async function processTaskInBackground(taskId, { user, message, previous_interaction_id, environment_id, req, pipelineDomain, model }) {
    console.log(`[MCP Tasks] Starting background execution for task: ${taskId} (Domain: ${pipelineDomain || 'auto'}, Model: ${model || 'default'})`);

    const checkCancelled = async () => {
        return new Promise((resolve) => {
            db.get("SELECT status FROM mcp_tasks WHERE id = ?", [taskId], (err, row) => {
                if (err || !row) return resolve(false);
                resolve(row.status === 'cancelled');
            });
        });
    };

    const updateProgress = (progressMsg, turn) => {
        db.run(
            "UPDATE mcp_tasks SET status = 'running', progress_message = ?, current_turn = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('pending', 'running')",
            [progressMsg, turn, taskId],
            (err) => {
                if (err) console.error(`[MCP Tasks] Progress update error for ${taskId}:`, err);
            }
        );
    };

    try {
        updateProgress('AIモデルを初期化中...', 0);

        const result = await executeMcpWorkflow({
            taskId,
            user,
            message,
            previous_interaction_id,
            environment_id,
            req,
            onProgress: updateProgress,
            checkCancelled,
            pipelineDomain,
            model
        });

        const enrichedResult = {
            ...result,
            taskId
        };
        const resultJson = JSON.stringify(enrichedResult);
        db.run(
            "UPDATE mcp_tasks SET status = 'completed', phase = 'completed', progress_message = '完了しました', model_name = COALESCE(?, model_name), result = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [result?.model || null, resultJson, taskId],
            (err) => {
                if (err) console.error(`[MCP Tasks] Completion save error for ${taskId}:`, err);
                else console.log(`[MCP Tasks] Task ${taskId} successfully completed.`);
            }
        );

    } catch (err) {
        console.error(`[MCP Tasks] Task ${taskId} execution failed:`, err);
        const isCancelled = err.message && err.message.includes('キャンセル');
        const finalStatus = isCancelled ? 'cancelled' : 'failed';
        const finalPhase = isCancelled ? 'cancelled' : 'failed';
        const formattedErr = isCancelled ? 'キャンセルされました' : formatLlmApiError(err);

        db.run(
            "UPDATE mcp_tasks SET status = ?, phase = ?, progress_message = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [finalStatus, finalPhase, formattedErr, formattedErr, taskId],
            (updateErr) => {
                if (updateErr) console.error(`[MCP Tasks] Error status save error for ${taskId}:`, updateErr);
            }
        );
    }
}

/**
 * チェックポイントから Stage 2 合成・修復フェーズのみをバックグラウンド実行する関数
 */
async function processResumeTaskInBackground(resumedTaskId, { parentTaskId, user, message, artifacts, renderError, brokenHtml, pipelineDomain, model, req }) {
    console.log(`[MCP Tasks] Resuming synthesis task ${resumedTaskId} from parent ${parentTaskId} (${artifacts.length} checkpoint artifacts, 0 MCP tool calls)...`);

    const checkCancelled = async () => {
        return new Promise((resolve) => {
            db.get("SELECT status FROM mcp_tasks WHERE id = ?", [resumedTaskId], (err, row) => {
                if (err || !row) return resolve(false);
                resolve(row.status === 'cancelled');
            });
        });
    };

    const updateProgress = (progressMsg, turn = 1) => {
        db.run(
            "UPDATE mcp_tasks SET status = 'running', phase = 'synthesizing', progress_message = ?, current_turn = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('pending', 'running')",
            [progressMsg, turn, resumedTaskId],
            (err) => {
                if (err) console.error(`[MCP Tasks] Resume progress update error for ${resumedTaskId}:`, err);
            }
        );
    };

    try {
        const result = await executeMcpSynthesisFromCheckpoint({
            taskId: resumedTaskId,
            parentTaskId,
            user,
            message,
            artifacts,
            renderError,
            brokenHtml,
            model,
            pipelineDomain,
            req,
            onProgress: updateProgress,
            checkCancelled
        });

        const enrichedResult = {
            ...result,
            taskId: resumedTaskId,
            parentTaskId
        };
        const resultJson = JSON.stringify(enrichedResult);
        db.run(
            "UPDATE mcp_tasks SET status = 'completed', phase = 'completed', progress_message = '完了しました', model_name = COALESCE(?, model_name), result = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [result?.model || null, resultJson, resumedTaskId],
            (err) => {
                if (err) console.error(`[MCP Tasks] Resume completion save error for ${resumedTaskId}:`, err);
                else console.log(`[MCP Tasks] Resumed task ${resumedTaskId} successfully completed.`);
            }
        );
    } catch (err) {
        console.error(`[MCP Tasks] Resumed task ${resumedTaskId} failed:`, err);
        const isCancelled = err.message && err.message.includes('キャンセル');
        const finalStatus = isCancelled ? 'cancelled' : 'failed';
        const finalPhase = isCancelled ? 'cancelled' : 'failed';
        const formattedErr = isCancelled ? 'キャンセルされました' : formatLlmApiError(err);

        db.run(
            "UPDATE mcp_tasks SET status = ?, phase = ?, progress_message = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [finalStatus, finalPhase, formattedErr, formattedErr, resumedTaskId],
            (updateErr) => {
                if (updateErr) console.error(`[MCP Tasks] Resume error save error for ${resumedTaskId}:`, updateErr);
            }
        );
    }
}

// ==========================================
// SEP-2663 Tasks 拡張機能 API (非同期・ステートレス)
// ==========================================

/**
 * GET /api/mcp/meta
 * クライアント側で利用可能なMCPサーバーおよびツールのメタ情報を取得
 */
const getMetaHandler = async (req, res) => {
    try {
        const agentToken = req.agentToken;
        const hostUrl = req.eaHostUrl || '';
        const [metadata, cfg] = await Promise.all([
            coreClient.fetchMcpMeta(agentToken, hostUrl),
            coreClient.fetchMcpConfig(agentToken, hostUrl)
        ]);
        const globalGeminiModel = cfg.globalGeminiModel || 'gemini-3.8-flash';
        const globalClaudeModel = cfg.globalClaudeModel || 'claude-sonnet-4-6';
        const configuredMcpModel = cfg.configuredMcpModel || '';
        const configuredClaudeMcpModel = cfg.configuredClaudeMcpModel || '';
        const aiProvider = cfg.aiProvider || 'gemini';
        const mcpAiProvider = cfg.mcpAiProvider || aiProvider;
        const defaultMcpModel = (configuredMcpModel && claudeRunner.isClaudeModel(configuredMcpModel))
            ? configuredMcpModel
            : (mcpAiProvider === 'claude' ? (configuredClaudeMcpModel || globalClaudeModel) : (configuredMcpModel || globalGeminiModel));
        const auroraRdsStatus = extractAuroraRdsMetaSummary(metadata?.servers);
        res.json({
            ...metadata,
            auroraRdsStatus,
            userRole: req.user?.role || 'user',
            defaultModel: defaultMcpModel
        });
    } catch (err) {
        console.error("[MCP Meta] Failed to fetch metadata:", err);
        res.status(500).json({ error: 'Failed to fetch MCP metadata' });
    }
};

router.get('/meta', getMetaHandler);
router.get('/', (req, res, next) => {
    if (req.baseUrl && req.baseUrl.endsWith('/meta')) {
        return getMetaHandler(req, res);
    }
    next();
});

/**
 * GET /api/mcp/tasks/active (および /active)
 * ログイン中ユーザーの現在実行中タスク（pending / running）を返却（必ず /:taskId より前に定義）
 */
const getActiveTaskHandler = (req, res) => {
    const userId = req.user?.id;
    if (userId === undefined || userId === null) {
        return res.json({ activeTask: null });
    }

    db.get(
        "SELECT * FROM mcp_tasks WHERE user_id = ? AND status IN ('pending', 'running') ORDER BY updated_at DESC, created_at DESC LIMIT 1",
        [userId],
        (err, row) => {
            if (err) {
                console.error('[MCP Tasks] Failed to query active task:', err);
                return res.status(500).json({ error: 'Failed to query active task' });
            }
            if (!row) {
                return res.json({ activeTask: null });
            }
            const resolvedPhase = row.phase || (row.status === 'pending' ? 'pending' : 'fetching_data');
            return res.json({
                activeTask: {
                    taskId: row.id,
                    status: row.status,
                    phase: resolvedPhase,
                    progress: row.progress_message,
                    currentTurn: row.current_turn || 0,
                    prompt: row.prompt || '',
                    pipelineDomain: row.pipeline_domain || null,
                    createdAt: row.created_at,
                    updatedAt: row.updated_at
                }
            });
        }
    );
};

router.get('/tasks/active', getActiveTaskHandler);
router.get('/active', getActiveTaskHandler);

/**
 * POST /api/mcp/tasks
 * 非同期タスクの受付（即座に HTTP 202 Accepted と taskId を返却）
 */
const createTaskHandler = async (req, res) => {
    try {
        const { message, previous_interaction_id, environment_id, pipelineDomain, model } = req.body;

        if (!message) {
            return res.status(400).json({ error: 'Message is required' });
        }

        const taskId = crypto.randomUUID();
        const userId = req.user?.id || null;

        db.run(
            `INSERT INTO mcp_tasks (id, user_id, prompt, status, phase, progress_message, current_turn, pipeline_domain, model_name) VALUES (?, ?, ?, 'pending', 'pending', 'タスクを受け付けました', 0, ?, ?)`,
            [taskId, userId, message, pipelineDomain || null, model || null],
            (err) => {
                if (err) {
                    console.error("[MCP Tasks] Failed to create task record:", err);
                    return res.status(500).json({ error: 'Failed to create task' });
                }

                // 即座に 202 Accepted を返却（CloudFront 60秒タイムアウトの完全根絶）
                res.status(202).json({
                    taskId: taskId,
                    status: 'pending',
                    phase: 'pending',
                    message: 'Task accepted successfully'
                });

                // バックグラウンド非同期処理の開始
                processTaskInBackground(taskId, {
                    user: req.user,
                    message,
                    previous_interaction_id,
                    environment_id,
                    req,
                    pipelineDomain,
                    model
                });
            }
        );
    } catch (err) {
        console.error("[MCP Tasks] Create error:", err);
        res.status(500).json({ error: err.message || 'Internal server error' });
    }
};

router.post('/tasks', createTaskHandler);

const isTaskAccessAllowed = (req, row) => {
    if (req.user && row.user_id && row.user_id !== req.user.id) {
        const isAdmin = req.user.role === 'admin' || (Array.isArray(req.user.allowed_actions) && req.user.allowed_actions.includes('*'));
        return Boolean(isAdmin);
    }
    return true;
};

const resolveTaskPhase = (row) => {
    if (row.status === 'completed') return 'completed';
    if (row.status === 'failed') return 'failed';
    if (row.status === 'cancelled') return 'cancelled';
    if (row.phase && ['pending', 'fetching_data', 'data_fetched', 'synthesizing', 'completed', 'failed', 'cancelled'].includes(row.phase)) {
        return row.phase;
    }
    return row.status === 'running' ? 'fetching_data' : 'pending';
};

const getTaskHandler = (req, res) => {
    const { taskId } = req.params;

    db.get("SELECT * FROM mcp_tasks WHERE id = ?", [taskId], (err, row) => {
        if (err) {
            console.error(`[MCP Tasks] Fetch error for ${taskId}:`, err);
            return res.status(500).json({ error: 'Failed to fetch task status' });
        }

        if (!row) {
            return res.status(404).json({ error: 'Task not found' });
        }

        if (!isTaskAccessAllowed(req, row)) {
            return res.status(403).json({ error: 'Access denied to this task' });
        }

        let parsedResult = null;
        if (row.result) {
            try {
                parsedResult = JSON.parse(row.result);
            } catch (e) {
                console.error(`[MCP Tasks] Result parse error for ${taskId}:`, e);
            }
        }

        if (row.status === 'completed' && parsedResult && typeof parsedResult === 'object') {
            parsedResult = {
                ...parsedResult,
                taskId: parsedResult.taskId || row.id
            };
        }

        let checkpointArtifacts = [];
        if (row.checkpoint_artifacts) {
            try {
                const parsedCp = JSON.parse(row.checkpoint_artifacts);
                if (Array.isArray(parsedCp)) {
                    checkpointArtifacts = parsedCp;
                }
            } catch (cpErr) {
                console.error(`[MCP Tasks] Checkpoint parse error for ${taskId}:`, cpErr);
            }
        } else if (Array.isArray(parsedResult?.artifacts)) {
            checkpointArtifacts = parsedResult.artifacts;
        }

        const checkpointCount = checkpointArtifacts.length;
        const hasCheckpoint = checkpointCount > 0;

        res.json({
            taskId: row.id,
            status: row.status, // 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
            phase: resolveTaskPhase(row),
            progress: row.progress_message,
            currentTurn: row.current_turn,
            hasCheckpoint,
            checkpointCount,
            prompt: row.prompt || '',
            result: parsedResult,
            error: row.error,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        });
    });
};

const resumeTaskHandler = (req, res) => {
    const { taskId } = req.params;
    const { renderError, brokenHtml } = req.body || {};

    db.get("SELECT * FROM mcp_tasks WHERE id = ?", [taskId], (err, row) => {
        if (err) {
            console.error(`[MCP Tasks] Resume lookup error for ${taskId}:`, err);
            return res.status(500).json({ error: 'Failed to inspect task checkpoint' });
        }

        if (!row) {
            return res.status(404).json({ error: 'Task not found' });
        }

        if (!isTaskAccessAllowed(req, row)) {
            return res.status(403).json({ error: 'Access denied to this task' });
        }

        if (row.status === 'pending' || row.status === 'running') {
            return res.status(409).json({
                error: '対象タスクは現在実行中のため途中再開できません'
            });
        }

        let parsedResult = null;
        if (row.result) {
            try {
                parsedResult = JSON.parse(row.result);
            } catch (_) {
                parsedResult = null;
            }
        }

        let checkpointArtifacts = [];
        if (row.checkpoint_artifacts) {
            try {
                const parsedCp = JSON.parse(row.checkpoint_artifacts);
                if (Array.isArray(parsedCp)) {
                    checkpointArtifacts = parsedCp;
                }
            } catch (_) {
                checkpointArtifacts = [];
            }
        }
        if (checkpointArtifacts.length === 0 && Array.isArray(parsedResult?.artifacts)) {
            checkpointArtifacts = parsedResult.artifacts;
        }

        if (checkpointArtifacts.length === 0) {
            return res.status(400).json({
                error: '再開可能なチェックポイント（取得済みMCPデータ）が存在しません'
            });
        }

        const resumedTaskId = crypto.randomUUID();
        const userId = req.user?.id ?? row.user_id ?? null;
        const initialProgress = renderError
            ? 'Sandbox描画異常を検知。取得済みMCPデータからダッシュボードを再レンダリング中...'
            : `保存済みチェックポイント（${checkpointArtifacts.length}件）からダッシュボード合成を再開中...`;
        const resolvedModel = row.model_name || parsedResult?.model || null;
        const resolvedDomain = row.pipeline_domain || parsedResult?.pipelineDomain || null;

        db.run(
            `INSERT INTO mcp_tasks (id, user_id, prompt, status, phase, progress_message, current_turn, checkpoint_artifacts, pipeline_domain, model_name) VALUES (?, ?, ?, 'running', 'synthesizing', ?, 1, ?, ?, ?)`,
            [
                resumedTaskId,
                userId,
                row.prompt || '',
                initialProgress,
                JSON.stringify(checkpointArtifacts),
                resolvedDomain,
                resolvedModel
            ],
            (insertErr) => {
                if (insertErr) {
                    console.error(`[MCP Tasks] Failed to create resumed task for ${taskId}:`, insertErr);
                    return res.status(500).json({ error: 'Failed to create resumed task' });
                }

                res.status(202).json({
                    taskId: resumedTaskId,
                    parentTaskId: taskId,
                    status: 'running',
                    phase: 'synthesizing',
                    resumedFromCheckpoint: true,
                    checkpointCount: checkpointArtifacts.length
                });

                processResumeTaskInBackground(resumedTaskId, {
                    parentTaskId: taskId,
                    user: req.user,
                    message: row.prompt || '',
                    artifacts: checkpointArtifacts,
                    renderError: renderError || null,
                    brokenHtml: brokenHtml || null,
                    pipelineDomain: resolvedDomain,
                    model: resolvedModel,
                    req
                });
            }
        );
    });
};

const cancelTaskHandler = (req, res) => {
    const { taskId } = req.params;

    db.get("SELECT * FROM mcp_tasks WHERE id = ?", [taskId], (lookupErr, row) => {
        if (lookupErr) {
            console.error(`[MCP Tasks] Cancel lookup error for ${taskId}:`, lookupErr);
            return res.status(500).json({ error: 'Failed to fetch task status' });
        }

        if (!row) {
            return res.status(404).json({ error: 'Task not found' });
        }

        if (!isTaskAccessAllowed(req, row)) {
            return res.status(403).json({ error: 'Access denied to this task' });
        }

        db.run(
            "UPDATE mcp_tasks SET status = 'cancelled', phase = 'cancelled', progress_message = 'ユーザーによりキャンセルされました', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [taskId],
            function (err) {
                if (err) {
                    console.error(`[MCP Tasks] Cancel error for ${taskId}:`, err);
                    return res.status(500).json({ error: 'Failed to cancel task' });
                }
                res.json({ taskId, status: 'cancelled', phase: 'cancelled', message: 'Task cancelled successfully' });
            }
        );
    });
};

router.get('/tasks/:taskId', getTaskHandler);
router.post('/tasks/:taskId/cancel', cancelTaskHandler);
router.post('/tasks/:taskId/resume', resumeTaskHandler);

// Aliases when mounted directly at /api/mcp/tasks
router.get('/:taskId', (req, res, next) => {
    if (req.params.taskId === 'tasks' || req.params.taskId === 'active' || req.params.taskId === 'meta') {
        return next();
    }
    getTaskHandler(req, res);
});
router.post('/:taskId/cancel', cancelTaskHandler);
router.post('/:taskId/resume', resumeTaskHandler);

// ==========================================
// 従来の POST / (同期モード - 後方互換性維持)
// ==========================================
router.post('/', async (req, res) => {
    // もし /api/mcp/tasks にマウントされた場合はタスク作成ハンドラへ委譲
    if (req.baseUrl && req.baseUrl.endsWith('/tasks')) {
        return createTaskHandler(req, res);
    }

    try {
        const { message, previous_interaction_id, environment_id, model, pipelineDomain } = req.body;
        
        if (!message) {
            return res.status(400).json({ error: 'Message is required' });
        }

        const result = await executeMcpWorkflow({
            user: req.user,
            message,
            previous_interaction_id,
            environment_id,
            model,
            pipelineDomain,
            req
        });

        res.json(result);

    } catch (error) {
        console.error("MCP Chat Error:", error);
        res.status(500).json({ error: formatLlmApiError(error) || 'An error occurred during MCP Chat' });
    }
});

module.exports = router;
module.exports.DEFAULT_MCP_CHAT_SYSTEM_INSTRUCTION = DEFAULT_MCP_CHAT_SYSTEM_INSTRUCTION;
module.exports.updateCheckpoint = updateCheckpoint;
module.exports.updatePartialOutput = updatePartialOutput;
module.exports.executeMcpSynthesisFromCheckpoint = executeMcpSynthesisFromCheckpoint;
