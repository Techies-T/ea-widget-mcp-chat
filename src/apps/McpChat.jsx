import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import SaveToKnowledgeModal from '../components/SaveToKnowledgeModal';
import HtmlPreviewCodeBlock from '../components/HtmlPreviewCodeBlock';
import { version as APP_VERSION } from '../../package.json';
import {
    buildMergedQuickPrompts,
    filterPromptsForDomain,
    inferPromptDomain,
    normalizePromptDomain
} from '../utils/promptClassifier';

const CHAT_STATE_STORAGE_PREFIX = 'ea_mcp_chat_state_v1';

const getChatStorageKey = (user) => (
    user?.id ? `${CHAT_STATE_STORAGE_PREFIX}_${user.id}` : CHAT_STATE_STORAGE_PREFIX
);

const readPersistedChatState = (storageKey) => {
    try {
        const raw = sessionStorage.getItem(storageKey) ||
            (storageKey !== CHAT_STATE_STORAGE_PREFIX ? sessionStorage.getItem(CHAT_STATE_STORAGE_PREFIX) : null);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
};

const writePersistedChatState = (storageKey, state) => {
    try {
        sessionStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
        try {
            const compactState = {
                ...state,
                allArtifacts: [],
                messages: Array.isArray(state.messages)
                    ? state.messages.map((m) => ({ ...m, artifacts: undefined }))
                    : []
            };
            sessionStorage.setItem(storageKey, JSON.stringify(compactState));
        } catch {
            // sessionStorage unavailable or full
        }
    }
};

const clearPersistedChatState = (storageKey) => {
    try {
        sessionStorage.removeItem(storageKey);
        sessionStorage.removeItem(CHAT_STATE_STORAGE_PREFIX);
    } catch {
        // ignore
    }
};

const isHtmlPreviewCode = (codeStr = '') => (
    codeStr.startsWith('<!DOCTYPE html') ||
    codeStr.includes('<html') ||
    codeStr.startsWith('<div class=') ||
    codeStr.startsWith('<div id=') ||
    codeStr.includes('cdn.tailwindcss.com')
);

const hasHtmlPreviewBlock = (text) => {
    if (!text || typeof text !== 'string') return false;
    const fenceRegex = /```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)(?:```|$)/g;
    let match;
    while ((match = fenceRegex.exec(text)) !== null) {
        const lang = (match[1] || '').toLowerCase();
        const body = (match[2] || '').replace(/\n$/, '');
        if (lang === 'html' || lang === 'htm' || isHtmlPreviewCode(body)) {
            return true;
        }
    }
    return false;
};

const DOMAIN_BADGE_LABELS = {
    knowledge_base: '📚 ナレッジ',
    aurora_rds: '🛡️ Aurora/RDS',
    npb_baseball: '⚾ NPB',
    digital_agency: '🏛️ 行政手続',
    local_ai: '🤖 ローカルAI',
    google_workspace: '📅 Workspace',
    sales_forecast: '📊 売上分析',
    hr_database: '👔 人事DB',
    general: '🔧 汎用'
};

const normalizeToolName = (name) => {
    if (!name || typeof name !== 'string') return '';
    const parts = name.trim().toLowerCase().split(/(?:__|[:./])/);
    return parts[parts.length - 1] || name.trim().toLowerCase();
};

const isAuroraRdsServer = (server) => {
    if (!server || typeof server !== 'object') return false;
    if (Boolean(server.is_aurora_rds) || Boolean(server.aurora_rds_meta)) return true;
    const text = `${server.id || ''} ${server.name || ''} ${server.domain || ''} ${server.domain_key || ''} ${server.category || ''} ${server.url || ''} ${server.endpoint || ''} ${server.endpoint_url || ''}`.toLowerCase();
    const authMode = String(server.aurora_rds_meta?.auth_mode || server.authMode || server.dbAuthMode || '').toLowerCase();
    const toolNames = Array.isArray(server.tools)
        ? server.tools.map((t) => normalizeToolName(typeof t === 'string' ? t : t?.name))
        : [];
    return (
        text.includes('aurora') ||
        text.includes('rds') ||
        text.includes('awslabs') ||
        text.includes('mysql-mcp') ||
        ['iam', 'awslabs_mysql', 'sandbox_sim'].includes(authMode) ||
        toolNames.includes('check_connection_status') ||
        (toolNames.includes('get_table_schema') && toolNames.includes('run_query'))
    );
};

const isServerReadOnly = (server) => {
    if (!server || typeof server !== 'object') return true;
    if (server.aurora_rds_meta?.read_only !== undefined) return Boolean(server.aurora_rds_meta.read_only);
    if (server.readOnly !== undefined) return Boolean(server.readOnly);
    if (server.operation_level === 'read_only') return true;
    if (server.operation_level && server.operation_level !== 'read_only') return false;
    const toolNames = Array.isArray(server.tools)
        ? server.tools.map((t) => normalizeToolName(typeof t === 'string' ? t : t?.name))
        : [];
    return !toolNames.some((n) => ['write_query', 'execute_write', 'mutate_query'].includes(n));
};

const renderContextUsage = (usage) => {
    if (!usage) return null;
    const promptTokens = usage.promptTokenCount ?? usage.prompt_token_count ?? usage.prompt_tokens ?? usage.input_tokens ?? usage.prompt_eval_count ?? 0;
    const responseTokens = usage.candidatesTokenCount ?? usage.candidates_token_count ?? usage.response_tokens ?? usage.candidates_tokens ?? usage.output_tokens ?? usage.eval_count ?? 0;
    const thoughtTokens = usage.thoughtsTokenCount ?? usage.total_thought_tokens ?? usage.thought_tokens ?? 0;
    const totalTokens = usage.totalTokenCount ?? usage.total_token_count ?? usage.total_tokens ?? (promptTokens + responseTokens + thoughtTokens);

    if (totalTokens === 0) return null;

    const limit = 1000000;
    const percentage = ((totalTokens / limit) * 100).toFixed(2);

    return (
        <div className="mt-2 pt-2 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2 text-xs font-sans text-gray-600">
            <span className="font-medium">
                📊 コンテキスト使用量: <span className="font-mono font-bold text-gray-900">{totalTokens.toLocaleString()}</span> / {limit.toLocaleString()} tokens ({percentage}%)
            </span>
            {(promptTokens > 0 || responseTokens > 0 || thoughtTokens > 0) && (
                <span className="text-[11px] font-mono text-gray-500">
                    [入力: {promptTokens.toLocaleString()} / 出力: {responseTokens.toLocaleString()}{thoughtTokens > 0 ? ` / 思考: ${thoughtTokens.toLocaleString()}` : ''}]
                </span>
            )}
        </div>
    );
};

// メモ化された個別チャットメッセージコンポーネント（親コンポーネントのタイマー更新等による再レンダリング・iframe再マウントを完全抑止）
const ChatMessageItem = React.memo(({
    msg,
    index,
    isCopied,
    onCopy,
    onReuse,
    onSaveToKnowledge,
    hasKnowledgeStoreCapability,
    capabilities,
    isRepairing,
    onRequestRepair,
    onResumeFromCheckpoint,
    isLoading,
    onOpen
}) => {
    const containsHtmlBlock = useMemo(() => hasHtmlPreviewBlock(msg.text), [msg.text]);

    // Markdown components の参照同一性を保持し、iframeのアンマウント・再マウントを抑止
    const markdownComponents = useMemo(() => ({
        code({ node, inline, className, children, ...props }) {
            const match = /language-(\w+)/.exec(className || '');
            const codeStr = String(children).replace(/\n$/, '');
            const isHtmlBlock = (!inline && match && (match[1] === 'html' || match[1] === 'htm')) ||
                                (!inline && isHtmlPreviewCode(codeStr));
            if (isHtmlBlock) {
                return (
                    <HtmlPreviewCodeBlock
                        code={codeStr}
                        capabilities={capabilities}
                        taskId={msg.taskId || null}
                        isRepairing={isRepairing}
                        onSaveToKnowledge={hasKnowledgeStoreCapability && onSaveToKnowledge ? (c) => onSaveToKnowledge(c, msg, index) : undefined}
                        onOpen={onOpen}
                        onRequestRepair={onRequestRepair ? ({ taskId, error, brokenHtml }) => onRequestRepair(taskId, { renderError: error, brokenHtml, targetMsgId: msg.id }) : undefined}
                    />
                );
            }
            return <code className={className} {...props}>{children}</code>;
        }
    }), [onSaveToKnowledge, hasKnowledgeStoreCapability, capabilities, isRepairing, onRequestRepair, onOpen, msg, index]);

    const trimmedText = (msg.text || '').trim();
    const canShowBottomKnowledgeButton = (
        msg.role === 'model' &&
        hasKnowledgeStoreCapability &&
        onSaveToKnowledge &&
        trimmedText &&
        !trimmedText.startsWith('❌') &&
        !trimmedText.startsWith('⚠️') &&
        !containsHtmlBlock
    );

    return (
        <div className={`flex gap-4 ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
            {/* Avatar */}
            <div className={`flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center ${msg.role === 'user' ? 'bg-indigo-600 text-white' : 'bg-white border border-gray-200 text-indigo-600 shadow-sm'}`}>
                {msg.role === 'user' ? (
                    <span className="text-xs font-semibold">Me</span>
                ) : (
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5" aria-hidden="true">
                        <path fillRule="evenodd" d="M12 2.25a.75.75 0 01.75.75v1.5a.75.75 0 01-1.5 0V3a.75.75 0 01.75-.75zM7.5 12a4.5 4.5 0 119 0 4.5 4.5 0 01-9 0zM18.894 6.166a.75.75 0 00-1.06-1.06l-1.06 1.06a.75.75 0 101.06 1.06l1.06-1.06zM5.466 19.08a.75.75 0 01-1.06-1.06l1.06-1.06a.75.75 0 011.06 1.06l-1.06 1.06zM20.25 12a.75.75 0 01-.75.75h-1.5a.75.75 0 010-1.5h1.5a.75.75 0 01.75.75zM6.75 12a.75.75 0 01-.75.75h-1.5a.75.75 0 010-1.5h1.5a.75.75 0 01.75.75zM18.894 17.834a.75.75 0 10-1.06 1.06l1.06 1.06a.75.75 0 101.06-1.06l-1.06-1.06zM5.466 4.92a.75.75 0 001.06-1.06l-1.06-1.06a.75.75 0 00-1.06 1.06l1.06 1.06z" clipRule="evenodd" />
                    </svg>
                )}
            </div>
            
            {/* Bubble */}
            <div className={`group relative ${msg.role === 'user' ? 'max-w-[85%] sm:max-w-[75%] bg-indigo-600 text-white rounded-2xl rounded-tr-none px-4 py-3' : 'w-full bg-white border border-gray-200 text-gray-800 rounded-2xl rounded-tl-none p-5 sm:p-6'} text-[15px] leading-relaxed shadow-sm overflow-x-auto`}>
                {msg.role === 'model' && (
                    <button
                        type="button"
                        onClick={() => onCopy(msg.text, `model-${index}`)}
                        className="absolute top-3 right-3 p-1.5 bg-gray-50 border border-gray-200 hover:bg-gray-100 text-gray-500 hover:text-indigo-600 rounded-lg opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity shadow-sm z-10 flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-indigo-400"
                        title="回答をコピー"
                        aria-label="回答をコピー"
                    >
                        {isCopied ? (
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4 text-emerald-500" aria-hidden="true">
                                <path fillRule="evenodd" d="M19.916 4.626a.75.75 0 01.208 1.04l-9 13.5a.75.75 0 01-1.154.114l-6-6a.75.75 0 011.06-1.06l5.353 5.353 8.493-12.739a.75.75 0 011.04-.208z" clipRule="evenodd" />
                            </svg>
                        ) : (
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" /></svg>
                        )}
                    </button>
                )}
                {msg.role === 'user' && (
                    <div className="absolute top-2 right-2 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity z-10">
                        <button
                            type="button"
                            onClick={() => onCopy(msg.text, `user-${index}`)}
                            className="p-1.5 bg-indigo-700/90 hover:bg-indigo-800 text-indigo-100 hover:text-white rounded-lg border border-indigo-500/40 shadow-sm transition-all flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-white/60"
                            title="プロンプトをクリップボードにコピー"
                            aria-label="プロンプトをクリップボードにコピー"
                        >
                            {isCopied ? (
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-3.5 h-3.5 text-emerald-300" aria-hidden="true">
                                    <path fillRule="evenodd" d="M19.916 4.626a.75.75 0 01.208 1.04l-9 13.5a.75.75 0 01-1.154.114l-6-6a.75.75 0 011.06-1.06l5.353 5.353 8.493-12.739a.75.75 0 011.04-.208z" clipRule="evenodd" />
                                </svg>
                            ) : (
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" />
                                </svg>
                            )}
                        </button>
                        <button
                            type="button"
                            onClick={() => onReuse(msg.text)}
                            className="p-1.5 bg-indigo-700/90 hover:bg-indigo-800 text-indigo-100 hover:text-white rounded-lg border border-indigo-500/40 shadow-sm transition-all flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-white/60"
                            title="入力欄に再セットして編集"
                            aria-label="入力欄に再セットして編集"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487zm0 0L19.5 7.125" />
                            </svg>
                        </button>
                    </div>
                )}
                {msg.role === 'user' ? (
                    <p className="whitespace-pre-wrap pr-16">{msg.text}</p>
                ) : (
                    <div className="prose prose-indigo max-w-none prose-p:leading-relaxed prose-pre:bg-gray-100 prose-pre:text-gray-800 prose-th:bg-gray-100 prose-th:px-4 prose-th:py-2.5 prose-th:whitespace-nowrap prose-td:border prose-td:border-gray-200 prose-td:px-4 prose-td:py-2.5 prose-table:w-full prose-table:border-collapse prose-table:border prose-table:border-gray-200">
                        <ReactMarkdown
                            remarkPlugins={[remarkGfm, remarkMath]}
                            rehypePlugins={[rehypeKatex]}
                            components={markdownComponents}
                        >
                            {msg.text}
                        </ReactMarkdown>
                    </div>
                )}
                {msg.role === 'model' && msg.hasCheckpoint && msg.taskId && (
                    <div className="mt-3 pt-2.5 border-t border-red-100 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-gray-500">
                            取得済みのMCPデータ（{msg.checkpointCount || 0}件）が保存されています
                        </span>
                        <button
                            type="button"
                            disabled={isLoading}
                            onClick={() => onResumeFromCheckpoint?.(msg.taskId, { targetMsgId: msg.id })}
                            className="px-3 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed text-amber-800 border border-amber-300 text-xs font-semibold transition-colors flex items-center gap-1.5 shadow-2xs focus:outline-none focus:ring-2 focus:ring-amber-400"
                            title="取得済みのMCPツール実行結果から、再クエリなしで回答・ダッシュボード生成を再開します"
                        >
                            <span aria-hidden="true">⚡</span>
                            <span>取得済みMCPデータ（{msg.checkpointCount || 0}件）から途中再開（再クエリ不要）</span>
                        </button>
                    </div>
                )}
                {msg.role === 'model' && renderContextUsage(msg.usage)}
                {canShowBottomKnowledgeButton && (
                    <div className="mt-3 pt-2.5 border-t border-gray-100 flex items-center justify-end">
                        <button
                            type="button"
                            onClick={() => onSaveToKnowledge(msg.text, msg, index)}
                            className="px-3 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-semibold transition-colors flex items-center gap-1.5 shadow-2xs focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            title="この分析結果をナレッジベースに保存して共有します"
                        >
                            <span aria-hidden="true">📚</span>
                            <span>ナレッジに保存</span>
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
});

// 独立したタスク進捗インジケーター（内部でポーリングおよびタイマーを自律管理し、親コンポーネントの再レンダリングを完全ゼロ化）
const TaskProgressIndicator = React.memo(({ taskId, onComplete, onError, onCancel }) => {
    const [elapsedTime, setElapsedTime] = useState(0);
    const [serverProgress, setServerProgress] = useState('');
    const [serverPhase, setServerPhase] = useState('pending');
    const isCancelledRef = useRef(false);

    useEffect(() => {
        isCancelledRef.current = false;
        const startTime = Date.now();
        const timer = setInterval(() => {
            setElapsedTime(Math.floor((Date.now() - startTime) / 1000));
        }, 1000);

        let pollTimer = null;
        const pollTask = async () => {
            if (isCancelledRef.current) return;
            try {
                const res = await fetch(`/api/mcp/tasks/${taskId}`);
                if (res.status === 404 || res.status === 403) {
                    clearInterval(timer);
                    if (pollTimer) clearInterval(pollTimer);
                    onError('タスクが見つからないか、アクセス権限がありません', { taskId });
                    return;
                }
                if (!res.ok) return;
                const taskData = await res.json();

                if (taskData.phase) {
                    setServerPhase(taskData.phase);
                }

                if (taskData.status === 'running' || taskData.status === 'pending') {
                    if (taskData.progress) {
                        setServerProgress(taskData.progress);
                    }
                } else if (taskData.status === 'completed') {
                    clearInterval(timer);
                    if (pollTimer) clearInterval(pollTimer);
                    const resultPayload = taskData.result || {};
                    onComplete({
                        ...resultPayload,
                        taskId: resultPayload.taskId || taskData.taskId || taskId
                    });
                } else if (taskData.status === 'failed') {
                    clearInterval(timer);
                    if (pollTimer) clearInterval(pollTimer);
                    onError(taskData.error || 'タスクの実行に失敗しました', {
                        taskId: taskData.taskId || taskId,
                        hasCheckpoint: Boolean(taskData.hasCheckpoint),
                        checkpointCount: Number(taskData.checkpointCount || 0)
                    });
                } else if (taskData.status === 'cancelled') {
                    clearInterval(timer);
                    if (pollTimer) clearInterval(pollTimer);
                    onCancel();
                }
            } catch (e) {
                console.error('[TaskProgressIndicator] Polling error:', e);
            }
        };

        pollTask();
        pollTimer = setInterval(pollTask, 1500);

        return () => {
            clearInterval(timer);
            if (pollTimer) clearInterval(pollTimer);
        };
    }, [taskId, onComplete, onError, onCancel]);

    const handleCancel = () => {
        isCancelledRef.current = true;
        onCancel();
    };

    // 経過秒数（elapsedTime）とサーバー報告（serverProgress / serverPhase）を組み合わせた動的フェーズ推定
    const isRetrying = serverProgress.includes('再試行') || serverProgress.includes('⚠️');

    // プログレスバーの自然な進捗計算（通常120〜180秒完走を見据えて滑らかに進行）
    let percent = 5;
    if (serverPhase === 'synthesizing') {
        percent = Math.min(96, 60 + Math.floor((elapsedTime / 60) * 30));
    } else if (serverPhase === 'data_fetched') {
        percent = 55;
    } else if (elapsedTime <= 20) {
        percent = 5 + Math.floor((elapsedTime / 20) * 20); // 5% -> 25%
    } else if (elapsedTime <= 60) {
        percent = 25 + Math.floor(((elapsedTime - 20) / 40) * 30); // 25% -> 55%
    } else if (elapsedTime <= 120) {
        percent = 55 + Math.floor(((elapsedTime - 60) / 60) * 25); // 55% -> 80%
    } else {
        percent = Math.min(96, 80 + Math.floor(((elapsedTime - 120) / 60) * 16)); // 80% -> 96%
    }

    // ステップと詳細メッセージの動的導出
    let currentStep = 1;
    let phaseIcon = '🧠';
    let phaseTitle = '分析計画立案';
    let fallbackMsg = 'AIモデルがリクエストを解析し、データ参照計画を立案中...';

    if (
        serverPhase === 'synthesizing' ||
        serverProgress.includes('解析') ||
        serverProgress.includes('Chart.js') ||
        serverProgress.includes('Tailwind') ||
        serverProgress.includes('ダッシュボード') ||
        serverProgress.includes('合成') ||
        serverProgress.includes('修復') ||
        serverProgress.includes('出力') ||
        serverProgress.includes('HTML') ||
        elapsedTime > 70
    ) {
        currentStep = 3;
        phaseIcon = '📊';
        phaseTitle = 'ダッシュボード構築';
        if (elapsedTime > 120 || serverProgress.includes('出力') || serverProgress.includes('HTML')) {
            fallbackMsg = '大規模なChart.js/Tailwind CSS可視化コードを出力・検証中...';
        } else {
            fallbackMsg = '取得した実データを分析し、比較チャート・テーブル構造を設計中...';
        }
    } else if (
        serverPhase === 'fetching_data' ||
        serverPhase === 'data_fetched' ||
        serverProgress.includes('ツール') ||
        serverProgress.includes('クエリ') ||
        serverProgress.includes('検索') ||
        serverProgress.includes('照会') ||
        (elapsedTime > 20 && elapsedTime <= 70)
    ) {
        currentStep = 2;
        phaseIcon = '🔍';
        phaseTitle = 'MCPデータ照会';
        fallbackMsg = '対象データベースへクエリを発行し、必要な実データを取得照会中...';
    }

    if (isRetrying) {
        phaseIcon = '🔄';
        phaseTitle = '通信自動再試行中';
    }

    const displayMsg = serverProgress || fallbackMsg;

    return (
        <div className="flex gap-4 flex-row">
            <div className={`flex-shrink-0 w-8 h-8 ${isRetrying ? 'bg-gradient-to-tr from-amber-500 to-orange-600' : 'bg-gradient-to-tr from-indigo-500 to-purple-600'} rounded-full flex items-center justify-center shadow-md text-white`}>
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4 animate-spin">
                    <path fillRule="evenodd" d="M4.755 10.059a7.5 7.5 0 0112.548-3.364l1.903 1.903h-3.183a.75.75 0 100 1.5h4.992a.75.75 0 00.75-.75V4.356a.75.75 0 00-1.5 0v3.18l-1.9-1.9A9 9 0 003.306 9.67a.75.75 0 101.45.388zm15.408 3.352a.75.75 0 00-.919.53 7.5 7.5 0 01-12.548 3.364l-1.902-1.903h3.183a.75.75 0 000-1.5H2.984a.75.75 0 00-.75.75v4.992a.75.75 0 001.5 0v-3.18l1.9 1.9a9 9 0 0015.059-4.035.75.75 0 00-.53-.918z" clipRule="evenodd" />
                </svg>
            </div>
            <div className={`w-full max-w-xl bg-white border ${isRetrying ? 'border-amber-300 shadow-amber-50' : 'border-indigo-100'} rounded-2xl rounded-tl-none p-4 shadow-sm backdrop-blur-md flex flex-col justify-between`}>
                <div>
                    <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                            <span className="relative flex h-2.5 w-2.5">
                                <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${isRetrying ? 'bg-amber-400' : 'bg-indigo-400'} opacity-75`}></span>
                                <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${isRetrying ? 'bg-amber-600' : 'bg-indigo-600'}`}></span>
                            </span>
                            <span className="text-xs font-semibold text-indigo-900 tracking-wide">
                                MCP Tasks 自律エージェント処理中
                            </span>
                            <span className="text-[10px] font-mono bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full border border-indigo-200">
                                ⏱️ {elapsedTime}秒 経過
                            </span>
                        </div>
                        <button
                            type="button"
                            onClick={handleCancel}
                            className="px-2 py-0.5 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 rounded border border-red-200 font-medium transition-colors"
                        >
                            中断 (Cancel)
                        </button>
                    </div>

                    {/* プログレスバー & 進捗率 */}
                    <div className="my-2">
                        <div className="flex items-center justify-between text-[11px] text-gray-500 mb-1">
                            <span className="font-medium text-indigo-950 flex items-center gap-1">
                                <span>{phaseIcon}</span> フェーズ: {phaseTitle}
                            </span>
                            <span className="font-mono font-bold text-indigo-600">{percent}%</span>
                        </div>
                        <div className="w-full bg-gray-100 rounded-full h-2 overflow-hidden shadow-inner">
                            <div 
                                className={`h-2 rounded-full transition-all duration-500 ease-out ${isRetrying ? 'bg-gradient-to-r from-amber-400 to-orange-500' : 'bg-gradient-to-r from-indigo-500 via-purple-500 to-indigo-600 animate-pulse'}`}
                                style={{ width: `${percent}%` }}
                            ></div>
                        </div>
                    </div>

                    {/* ステップ進捗インジケーター */}
                    <div className="flex items-center gap-1.5 text-[11px] my-2 bg-slate-50 p-1.5 rounded-lg border border-slate-100">
                        <span className={`px-2 py-0.5 rounded-md transition-all ${currentStep === 1 ? 'bg-indigo-600 text-white font-semibold shadow-xs' : currentStep > 1 ? 'bg-emerald-100 text-emerald-800 font-medium' : 'text-gray-400'}`}>
                            {currentStep > 1 ? '✓ 1. 分析計画' : '1. 分析計画'}
                        </span>
                        <span className="text-gray-300 font-light">›</span>
                        <span className={`px-2 py-0.5 rounded-md transition-all ${currentStep === 2 ? 'bg-indigo-600 text-white font-semibold shadow-xs' : currentStep > 2 ? 'bg-emerald-100 text-emerald-800 font-medium' : 'text-gray-400'}`}>
                            {currentStep > 2 ? '✓ 2. データ照会' : '2. データ照会'}
                        </span>
                        <span className="text-gray-300 font-light">›</span>
                        <span className={`px-2 py-0.5 rounded-md transition-all ${currentStep === 3 ? 'bg-indigo-600 text-white font-semibold shadow-xs' : 'text-gray-400'}`}>
                            3. ダッシュボード構築
                        </span>
                    </div>

                    {/* 現在の詳細処理メッセージ */}
                    <div className={`mt-2 flex items-center gap-2.5 text-sm p-2.5 rounded-xl ${isRetrying ? 'bg-amber-50 text-amber-900 border border-amber-200' : 'bg-indigo-50/70 text-indigo-950 border border-indigo-100'}`}>
                        <div className="text-base flex-shrink-0 animate-bounce">
                            {phaseIcon}
                        </div>
                        <span className="font-medium text-xs sm:text-sm leading-snug">
                            {displayMsg}
                        </span>
                    </div>
                </div>

                <div className="mt-2.5 pt-2 border-t border-gray-100 flex items-center justify-between text-[11px] text-gray-400">
                    <span>※ 大規模データの集計・HTMLコード生成には通常 1〜3分 程度を要します</span>
                    <span className="hidden sm:inline font-mono text-[10px] text-gray-400">SEP-2663</span>
                </div>
            </div>
        </div>
    );
});

const McpChat = ({ user = null, onOpen, capabilities = [], initialBriefingReport = null }) => {
    const storageKey = useMemo(() => getChatStorageKey(user), [user]);
    const initialPersistedRef = useRef(readPersistedChatState(getChatStorageKey(user)));

    const [messages, setMessages] = useState(() => (
        Array.isArray(initialPersistedRef.current?.messages) ? initialPersistedRef.current.messages : []
    ));
    const [activeBriefingReport, setActiveBriefingReport] = useState(initialBriefingReport || null);
    const hasKnowledgeStoreCapability = Array.isArray(capabilities) && capabilities.includes('capability:knowledge-store');

    useEffect(() => {
        if (initialBriefingReport) {
            setActiveBriefingReport(initialBriefingReport);
        }
    }, [initialBriefingReport]);

    const [previousInteractionId, setPreviousInteractionId] = useState(() => (
        initialPersistedRef.current?.previousInteractionId || null
    ));
    const [environmentId, setEnvironmentId] = useState(() => (
        initialPersistedRef.current?.environmentId || null
    ));
    const [input, setInput] = useState('');
    const [currentTaskId, setCurrentTaskId] = useState(() => (
        initialPersistedRef.current?.currentTaskId || null
    ));
    const [isLoading, setIsLoading] = useState(() => (
        Boolean(initialPersistedRef.current?.currentTaskId)
    ));
    const [repairingTaskId, setRepairingTaskId] = useState(null);
    const repairTargetMsgIdRef = useRef(null);
    const currentTaskIdRef = useRef(currentTaskId);
    const isLoadingRef = useRef(isLoading);
    useEffect(() => {
        currentTaskIdRef.current = currentTaskId;
    }, [currentTaskId]);
    useEffect(() => {
        isLoadingRef.current = isLoading;
    }, [isLoading]);
    
    // Artifact Viewer State
    const [activeArtifact, setActiveArtifact] = useState(null); // The artifact to display on the right pane
    const [allArtifacts, setAllArtifacts] = useState(() => (
        Array.isArray(initialPersistedRef.current?.allArtifacts) ? initialPersistedRef.current.allArtifacts : []
    ));
    const [quickPrompts, setQuickPrompts] = useState([]);
    const [copiedId, setCopiedId] = useState(null);

    // MCP Meta Information & Dynamic Pipeline State
    const [metaData, setMetaData] = useState(null); // { servers, totalServers, totalTools, userRole, auroraRdsStatus }
    const [selectedDomain, setSelectedDomain] = useState(() => (
        initialPersistedRef.current?.selectedDomain || 'auto'
    )); // 'auto' | domain id
    const [isLoadingMeta, setIsLoadingMeta] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isPromptPopoverOpen, setIsPromptPopoverOpen] = useState(false);
    const [popoverCategory, setPopoverCategory] = useState('all');
    const promptPopoverRef = useRef(null);

    // user?.id が後から届いた場合（未操作時のみ）ユーザー固有ストレージから再復元
    const lastHydratedKeyRef = useRef(storageKey);
    useEffect(() => {
        if (lastHydratedKeyRef.current !== storageKey) {
            lastHydratedKeyRef.current = storageKey;
            const persisted = readPersistedChatState(storageKey);
            if (persisted && messages.length === 0 && !currentTaskId) {
                if (Array.isArray(persisted.messages)) setMessages(persisted.messages);
                if (persisted.previousInteractionId) setPreviousInteractionId(persisted.previousInteractionId);
                if (persisted.environmentId) setEnvironmentId(persisted.environmentId);
                if (Array.isArray(persisted.allArtifacts)) setAllArtifacts(persisted.allArtifacts);
                if (persisted.selectedDomain) setSelectedDomain(persisted.selectedDomain);
                if (persisted.currentTaskId) {
                    setCurrentTaskId(persisted.currentTaskId);
                    setIsLoading(true);
                }
            }
        }
    }, [storageKey, messages.length, currentTaskId]);

    // sessionStorage への状態永続化
    useEffect(() => {
        writePersistedChatState(storageKey, {
            messages,
            currentTaskId,
            previousInteractionId,
            environmentId,
            allArtifacts,
            selectedDomain
        });
    }, [storageKey, messages, currentTaskId, previousInteractionId, environmentId, allArtifacts, selectedDomain]);

    // ポップオーバー外クリック・Escapeキー閉じ制御
    useEffect(() => {
        if (!isPromptPopoverOpen) return;
        const handleOutside = (e) => {
            if (promptPopoverRef.current && !promptPopoverRef.current.contains(e.target)) {
                setIsPromptPopoverOpen(false);
            }
        };
        const handleEsc = (e) => {
            if (e.key === 'Escape') {
                setIsPromptPopoverOpen(false);
            }
        };
        document.addEventListener('mousedown', handleOutside);
        document.addEventListener('keydown', handleEsc);
        return () => {
            document.removeEventListener('mousedown', handleOutside);
            document.removeEventListener('keydown', handleEsc);
        };
    }, [isPromptPopoverOpen]);

    // Aurora / RDS (IAM 認証) 接続状態の導出
    const auroraRdsInfo = useMemo(() => {
        const servers = Array.isArray(metaData?.servers) ? metaData.servers : [];
        const matchedServers = servers.filter(isAuroraRdsServer);
        const backendStatus = metaData?.auroraRdsStatus;
        const connected = matchedServers.length > 0 || Boolean(backendStatus?.connected);
        const effectiveList = matchedServers.length > 0
            ? matchedServers
            : (Array.isArray(backendStatus?.servers) ? backendStatus.servers : []);
        const allReadOnly = effectiveList.length > 0 ? effectiveList.every(isServerReadOnly) : true;
        const primaryDomain = matchedServers[0]?.domain || matchedServers[0]?.domain_key || backendStatus?.servers?.[0]?.domain || null;
        const rawAuthMode = String(
            effectiveList[0]?.aurora_rds_meta?.auth_mode ||
            effectiveList[0]?.authMode ||
            effectiveList[0]?.dbAuthMode ||
            'iam'
        ).toLowerCase();
        const authModeLabel = rawAuthMode === 'awslabs_mysql'
            ? 'AWS公式MCP (IAM)'
            : (rawAuthMode === 'sandbox_sim' ? 'IAM Simulation' : 'SigV4 IAM + TLS');
        const engine = effectiveList[0]?.aurora_rds_meta?.engine || effectiveList[0]?.engine || null;
        const awsRegion = effectiveList[0]?.aurora_rds_meta?.aws_region || effectiveList[0]?.awsRegion || null;
        const serverNames = effectiveList.map((s) => s.name || s.id).filter(Boolean);
        return {
            connected,
            servers: effectiveList,
            isReadOnly: allReadOnly,
            primaryDomain,
            authModeLabel,
            engine,
            awsRegion,
            serverNames
        };
    }, [metaData]);

    const pipelineOptions = useMemo(() => {
        const servers = Array.isArray(metaData?.servers) ? metaData.servers : [];
        const byDomain = new Map();
        for (const s of servers) {
            const rawDomain = s.domain || s.domain_key || s.id;
            if (!rawDomain) continue;
            const domain = normalizePromptDomain(rawDomain) || rawDomain;
            const isAurora = isAuroraRdsServer(s);
            const isRo = isServerReadOnly(s);
            if (!byDomain.has(domain)) {
                byDomain.set(domain, {
                    domain,
                    label: s.category || s.name || domain,
                    icon: s.icon || (isAurora ? '🛡️' : '🔌'),
                    toolCount: Number(s.toolCount || 0),
                    isAurora,
                    isRo
                });
            } else {
                const existing = byDomain.get(domain);
                existing.toolCount += Number(s.toolCount || 0);
                existing.isAurora = existing.isAurora || isAurora;
                existing.isRo = existing.isRo && isRo;
            }
        }
        return Array.from(byDomain.values());
    }, [metaData]);

    // System Settings の Quick Prompts と完全同期（勝手な組み込みプロンプトを混入させない）
    const mergedQuickPrompts = useMemo(() => (
        buildMergedQuickPrompts(quickPrompts)
    ), [quickPrompts]);

    // 選択中のパイプラインドメインに応じて連動絞り込み
    const filteredPrompts = useMemo(() => (
        filterPromptsForDomain(mergedQuickPrompts, selectedDomain)
    ), [mergedQuickPrompts, selectedDomain]);

    // ポップオーバー内のカテゴリー一覧（実在するドメインのみ・件数付き）
    const popoverCategories = useMemo(() => {
        const counts = new Map();
        for (const item of filteredPrompts) {
            const domain = item.domain || 'general';
            counts.set(domain, (counts.get(domain) || 0) + 1);
        }
        return Array.from(counts.entries()).map(([domain, count]) => ({
            domain,
            label: DOMAIN_BADGE_LABELS[domain] || domain,
            count
        }));
    }, [filteredPrompts]);

    // 有効なポップオーバーカテゴリー（絞り込み結果から消えたカテゴリー選択時は 'all' にフォールバック）
    const activePopoverCategory = (
        popoverCategory !== 'all' && popoverCategories.some((c) => c.domain === popoverCategory)
            ? popoverCategory
            : 'all'
    );

    const displayedPopoverPrompts = useMemo(() => (
        activePopoverCategory === 'all'
            ? filteredPrompts
            : filteredPrompts.filter((item) => (item.domain || 'general') === activePopoverCategory)
    ), [filteredPrompts, activePopoverCategory]);

    // Save to Knowledge Modal State
    const [saveKnowledgeModalOpen, setSaveKnowledgeModalOpen] = useState(false);
    const [codeToSave, setCodeToSave] = useState('');
    const [saveKnowledgeDefaultTitle, setSaveKnowledgeDefaultTitle] = useState('');
    const [saveKnowledgeContext, setSaveKnowledgeContext] = useState(null);
    const [toastMessage, setToastMessage] = useState('');

    const handleSaveToKnowledge = useCallback((codeOrText, msgObj = null, msgIndex = null) => {
        setMessages(prev => {
            const searchSlice = (typeof msgIndex === 'number' && msgIndex > 0)
                ? prev.slice(0, msgIndex)
                : prev;
            const lastUserMsg = [...searchSlice].reverse().find(m => m.role === 'user');
            const promptText = lastUserMsg ? lastUserMsg.text : '';
            const fullText = msgObj?.text || codeOrText || '';

            // Extract HTML code block if fullText contains ```html ... ``` or if codeOrText is already HTML
            let htmlCode = '';
            const trimmedInput = (codeOrText || '').trim();
            if (
                trimmedInput.startsWith('<!DOCTYPE html') ||
                trimmedInput.includes('<html') ||
                trimmedInput.startsWith('<div ') ||
                trimmedInput.includes('cdn.tailwindcss.com')
            ) {
                if (!trimmedInput.includes('```html')) {
                    htmlCode = trimmedInput;
                }
            }
            if (!htmlCode && fullText) {
                const htmlFenceMatch = fullText.match(/```(?:html|htm)\s*\n([\s\S]*?)(?:```|$)/i);
                if (htmlFenceMatch && htmlFenceMatch[1]) {
                    htmlCode = htmlFenceMatch[1].trim();
                }
            }

            setCodeToSave(htmlCode || fullText);
            setSaveKnowledgeDefaultTitle(promptText ? promptText.slice(0, 60) : '');
            setSaveKnowledgeContext({
                htmlCode,
                fullText,
                promptText,
                modelName: msgObj?.model || metaData?.defaultModel || 'AI Agent',
                usage: msgObj?.usage || null,
                durationSeconds: msgObj?.durationSeconds || null,
                artifacts: msgObj?.artifacts || []
            });
            return prev;
        });
        setSaveKnowledgeModalOpen(true);
    }, [metaData]);

    const handleSavedToKnowledge = (data) => {
        setToastMessage(`「${data.title || 'ダッシュボード'}」をナレッジベースに保存しました！`);
        setTimeout(() => setToastMessage(''), 4000);
    };

    const inputRef = useRef(null);

    const handleCopy = useCallback(async (text, id) => {
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
            } else {
                const textArea = document.createElement('textarea');
                textArea.value = text;
                textArea.style.position = 'fixed';
                textArea.style.opacity = '0';
                document.body.appendChild(textArea);
                textArea.focus();
                textArea.select();
                document.execCommand('copy');
                document.body.removeChild(textArea);
            }
            setCopiedId(id);
            setTimeout(() => setCopiedId(null), 2000);
        } catch (err) {
            console.error('Failed to copy text:', err);
        }
    }, []);

    const handleReusePrompt = useCallback((text) => {
        setInput(text);
        if (inputRef.current) {
            inputRef.current.focus();
        }
    }, []);

    const messagesContainerRef = useRef(null);
    const messagesEndRef = useRef(null);

    const scrollToBottom = useCallback((instant = true) => {
        if (messagesContainerRef.current) {
            const container = messagesContainerRef.current;
            // Safari/WebKit 対応: scrollIntoView は祖先コンテナまで巻き込んでスクロール位置を破壊・リセットするため、
            // コンテナ自身の scrollTop を直接セットする
            if (instant) {
                container.scrollTop = container.scrollHeight;
            } else {
                container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
            }
        }
    }, []);

    const triggerScrollToBottom = useCallback((instant = true) => {
        scrollToBottom(instant);
        requestAnimationFrame(() => {
            scrollToBottom(instant);
            setTimeout(() => scrollToBottom(instant), 60);
            setTimeout(() => scrollToBottom(instant), 250);
        });
    }, [scrollToBottom]);

    const fetchMcpMetadata = useCallback(async () => {
        setIsLoadingMeta(true);
        try {
            const res = await fetch('/api/mcp/meta', { cache: 'no-store' });
            if (res.ok) {
                const data = await res.json();
                setMetaData(data);
                console.log('[MCP Client] Metadata loaded successfully:', data);
            }
        } catch (e) {
            console.error('Failed to fetch MCP metadata:', e);
        } finally {
            setIsLoadingMeta(false);
        }
    }, []);

    const fetchQuickPrompts = useCallback(async () => {
        try {
            const res = await fetch('/api/config', { cache: 'no-store' });
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data.mcpQuickPrompts)) {
                    setQuickPrompts(data.mcpQuickPrompts);
                }
            }
        } catch (e) {
            console.error('Failed to fetch config for quick prompts:', e);
        }
    }, []);

    useEffect(() => {
        fetchMcpMetadata();
        fetchQuickPrompts();
    }, [fetchMcpMetadata, fetchQuickPrompts]);

    // ウィンドウ復帰時に System Settings 変更（Quick Prompts 削除・追加等）を自動同期
    useEffect(() => {
        const handleSync = () => {
            if (document.visibilityState === 'visible') {
                fetchQuickPrompts();
                fetchMcpMetadata();
            }
        };
        const handleFocus = () => {
            fetchQuickPrompts();
            fetchMcpMetadata();
        };
        window.addEventListener('focus', handleFocus);
        document.addEventListener('visibilitychange', handleSync);
        return () => {
            window.removeEventListener('focus', handleFocus);
            document.removeEventListener('visibilitychange', handleSync);
        };
    }, [fetchQuickPrompts, fetchMcpMetadata]);

    // 最新設定の再読み込み＆初期状態へのリセット
    const handleResetAndRefresh = useCallback(async () => {
        if (isRefreshing) return;
        setIsRefreshing(true);
        try {
            const activeId = currentTaskIdRef.current;
            if (activeId) {
                fetch(`/api/mcp/tasks/${activeId}/cancel`, { method: 'POST' }).catch(() => {});
            }
            setMessages([]);
            setAllArtifacts([]);
            setActiveArtifact(null);
            setPreviousInteractionId(null);
            setEnvironmentId(null);
            setCurrentTaskId(null);
            setIsLoading(false);
            setRepairingTaskId(null);
            repairTargetMsgIdRef.current = null;
            setInput('');
            setSelectedDomain('auto');
            setIsPromptPopoverOpen(false);
            setPopoverCategory('all');
            clearPersistedChatState(storageKey);

            await Promise.all([fetchMcpMetadata(), fetchQuickPrompts()]);
            setToastMessage('🔄 最新の設定を読み込み、初期状態に戻しました');
            setTimeout(() => setToastMessage(''), 3000);
        } finally {
            setIsRefreshing(false);
        }
    }, [isRefreshing, storageKey, fetchMcpMetadata, fetchQuickPrompts]);

    // マウント時に currentTaskId が無い場合でも実行中タスクを自動復帰
    useEffect(() => {
        if (currentTaskIdRef.current) return;
        let cancelled = false;
        const recoverActiveTask = async () => {
            try {
                const res = await fetch('/api/mcp/tasks/active');
                if (!res.ok || cancelled) return;
                const data = await res.json();
                const activeTask = data?.activeTask;
                if (!activeTask?.taskId || cancelled || currentTaskIdRef.current) return;

                if (activeTask.prompt) {
                    setMessages(prev => {
                        const lastUserMsg = [...prev].reverse().find(m => m.role === 'user');
                        if (lastUserMsg && lastUserMsg.text === activeTask.prompt) {
                            return prev;
                        }
                        return [...prev, {
                            id: `user-active-${activeTask.taskId}`,
                            role: 'user',
                            text: activeTask.prompt
                        }];
                    });
                }
                if (activeTask.pipelineDomain && selectedDomain === 'auto') {
                    setSelectedDomain(normalizePromptDomain(activeTask.pipelineDomain) || activeTask.pipelineDomain);
                }
                setCurrentTaskId(activeTask.taskId);
                setIsLoading(true);
            } catch (e) {
                console.warn('[MCP Client] Failed to check active tasks:', e);
            }
        };
        recoverActiveTask();
        return () => {
            cancelled = true;
        };
    }, [storageKey]);

    const prevMessageCountRef = useRef(0);
    useEffect(() => {
        if (messages.length > prevMessageCountRef.current) {
            triggerScrollToBottom(true);
        }
        prevMessageCountRef.current = messages.length;
    }, [messages.length, triggerScrollToBottom]);

    useEffect(() => {
        if (currentTaskId) {
            triggerScrollToBottom(true);
        }
    }, [currentTaskId, triggerScrollToBottom]);

    // タスク完了ハンドラ（子コンポーネントの自律ポーリング完了時にのみ1回だけ発火）
    const handleTaskComplete = useCallback((res) => {
        const completedTaskId = res?.taskId || currentTaskIdRef.current || null;
        const replaceTargetId = repairTargetMsgIdRef.current;
        repairTargetMsgIdRef.current = null;

        setIsLoading(false);
        setCurrentTaskId(null);
        setRepairingTaskId(null);

        if (res?.interactionId) setPreviousInteractionId(res.interactionId);
        if (res?.environmentId) setEnvironmentId(res.environmentId);

        const replyText = res?.reply?.trim() ||
            (res?.artifacts && res.artifacts.length > 0
                ? "データの取得は完了しましたが、回答テキストが空でした。アーティファクトパネルより取得データをご確認ください。"
                : "タスクの処理が完了しました。");

        const modelMessage = {
            id: replaceTargetId || `model-${Date.now()}`,
            role: 'model',
            text: replyText,
            taskId: completedTaskId,
            usage: res?.usageMetadata,
            model: res?.model,
            durationSeconds: res?.durationSeconds,
            artifacts: res?.artifacts
        };

        setMessages(prev => {
            if (replaceTargetId && prev.some(m => m.id === replaceTargetId)) {
                return prev.map(m => (m.id === replaceTargetId ? modelMessage : m));
            }
            return [...prev, modelMessage];
        });

        if (res?.artifacts && res.artifacts.length > 0) {
            const newArtifacts = res.artifacts.map((art, idx) => ({
                id: Date.now() + idx,
                tool: art.tool,
                args: art.args,
                result: art.result,
                timestamp: new Date().toLocaleTimeString()
            }));
            setAllArtifacts(prev => [...prev, ...newArtifacts]);
            setActiveArtifact(newArtifacts[newArtifacts.length - 1]);
        }
    }, []);

    // タスクエラーハンドラ
    const handleTaskError = useCallback((errorMsg, meta = {}) => {
        setIsLoading(false);
        setCurrentTaskId(null);
        setRepairingTaskId(null);
        repairTargetMsgIdRef.current = null;
        setMessages(prev => [...prev, {
            id: `err-${Date.now()}`,
            role: 'model',
            text: `❌ エラー: ${errorMsg || 'タスクの実行に失敗しました'}`,
            taskId: meta?.taskId || null,
            hasCheckpoint: Boolean(meta?.hasCheckpoint),
            checkpointCount: Number(meta?.checkpointCount || 0)
        }]);
    }, []);

    // タスク中断ハンドラ
    const handleTaskCancel = useCallback(async () => {
        const activeId = currentTaskIdRef.current;
        if (activeId) {
            try {
                await fetch(`/api/mcp/tasks/${activeId}/cancel`, { method: 'POST' });
            } catch (e) {
                console.error("Cancel task error:", e);
            }
        }
        setIsLoading(false);
        setCurrentTaskId(null);
        setRepairingTaskId(null);
        repairTargetMsgIdRef.current = null;
        setMessages(prev => [...prev, {
            id: `cancel-${Date.now()}`,
            role: 'model',
            text: "⚠️ タスクの実行がユーザーにより中断されました。"
        }]);
    }, []);

    // チェックポイント途中再開 / Sandbox HTML 再レンダリング修復
    const handleResumeFromCheckpoint = useCallback(async (targetTaskId, { renderError, brokenHtml, targetMsgId } = {}) => {
        if (!targetTaskId || isLoadingRef.current) return;

        setRepairingTaskId(targetTaskId);
        repairTargetMsgIdRef.current = targetMsgId || null;
        setIsLoading(true);

        try {
            const response = await fetch(`/api/mcp/tasks/${targetTaskId}/resume`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    renderError: renderError || undefined,
                    brokenHtml: brokenHtml || undefined
                })
            });

            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || `HTTP Error ${response.status}`);
            }

            const data = await response.json();
            if (data.taskId) {
                setCurrentTaskId(data.taskId);
            } else {
                throw new Error('再開タスクIDが返却されませんでした');
            }
        } catch (error) {
            console.error('Resume from checkpoint error:', error);
            setIsLoading(false);
            setRepairingTaskId(null);
            repairTargetMsgIdRef.current = null;
            setMessages(prev => [...prev, {
                id: `err-${Date.now()}`,
                role: 'model',
                text: `❌ 途中再開エラー: ${error.message || 'チェックポイントからの再開に失敗しました'}`
            }]);
        }
    }, []);

    const sendPromptText = useCallback(async (rawText, { overrideDomain, clearInput = false } = {}) => {
        const textToSend = (rawText || '').trim();
        if (!textToSend || isLoadingRef.current) return;

        const userMessage = { id: `user-${Date.now()}`, role: 'user', text: textToSend };
        setMessages(prev => [...prev, userMessage]);
        if (clearInput) {
            setInput('');
        }
        setIsLoading(true);
        if (inputRef.current) {
            inputRef.current.focus();
        }

        const effectiveDomain = overrideDomain || selectedDomain;

        try {
            const enrichedMessage = activeBriefingReport
                ? `【事前共有ブリーフィングレポート参照: ${activeBriefingReport.title}】\n${(activeBriefingReport.content || '').slice(0, 12000)}\n\n---\n【MCPデータ分析・単一ドメイン深掘り指示】\n${textToSend}`
                : textToSend;

            // SEP-2663 Tasks 拡張機能: 即時非同期タスク作成
            const response = await fetch('/api/mcp/tasks', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: enrichedMessage,
                    previous_interaction_id: previousInteractionId,
                    environment_id: environmentId,
                    pipelineDomain: effectiveDomain === 'auto' ? undefined : effectiveDomain
                })
            });

            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || `HTTP Error ${response.status}`);
            }

            const data = await response.json();

            // 202 Accepted: 非同期タスク開始（taskIdをセットするだけで親は一切ポーリングせず静止）
            if (data.taskId) {
                setCurrentTaskId(data.taskId);
            } else {
                // 同期フォールバック
                setIsLoading(false);
                if (data.reply) {
                    setMessages(prev => [...prev, {
                        id: `model-${Date.now()}`,
                        role: 'model',
                        text: data.reply,
                        taskId: null,
                        usage: data.usageMetadata,
                        model: data.model,
                        durationSeconds: data.durationSeconds,
                        artifacts: data.artifacts
                    }]);
                }
            }
        } catch (error) {
            console.error("MCP Chat Error:", error);
            setIsLoading(false);
            setCurrentTaskId(null);
            setMessages(prev => [...prev, { id: `err-${Date.now()}`, role: 'model', text: `❌ Error: ${error.message}` }]);
        }
    }, [activeBriefingReport, previousInteractionId, environmentId, selectedDomain]);

    const handleSend = useCallback(() => {
        sendPromptText(input, { clearInput: true });
    }, [input, sendPromptText]);

    // 入力欄へのセット（プロンプト本体クリック & 実行中セーフティ用）
    const handlePopulatePromptToInput = useCallback((item) => {
        if (!item?.prompt) return;
        setInput(item.prompt);
        setIsPromptPopoverOpen(false);
        const itemDomain = inferPromptDomain(item);
        if (selectedDomain === 'auto' && itemDomain !== 'general') {
            const matchedOption = pipelineOptions.find(opt => opt.domain === itemDomain);
            if (matchedOption) {
                setSelectedDomain(matchedOption.domain);
            } else if (itemDomain === 'aurora_rds' && auroraRdsInfo.primaryDomain) {
                setSelectedDomain(auroraRdsInfo.primaryDomain);
            }
        }
        if (inputRef.current) {
            inputRef.current.focus();
        }
    }, [selectedDomain, pipelineOptions, auroraRdsInfo.primaryDomain]);

    // ワンクリック即時実行（実行中は安全のため入力欄セットのみ）
    const executePromptDirectly = useCallback((item) => {
        if (!item?.prompt) return;
        setIsPromptPopoverOpen(false);
        if (isLoadingRef.current) {
            handlePopulatePromptToInput(item);
            return;
        }
        const itemDomain = inferPromptDomain(item);
        let overrideDomain = selectedDomain;
        if (selectedDomain === 'auto' && itemDomain !== 'general') {
            const matchedOption = pipelineOptions.find(opt => opt.domain === itemDomain);
            if (matchedOption) {
                setSelectedDomain(matchedOption.domain);
                overrideDomain = matchedOption.domain;
            } else if (itemDomain === 'aurora_rds' && auroraRdsInfo.primaryDomain) {
                setSelectedDomain(auroraRdsInfo.primaryDomain);
                overrideDomain = auroraRdsInfo.primaryDomain;
            } else {
                overrideDomain = itemDomain;
            }
        }
        sendPromptText(item.prompt, { overrideDomain });
    }, [selectedDomain, pipelineOptions, auroraRdsInfo.primaryDomain, handlePopulatePromptToInput, sendPromptText]);

    const handleKeyDown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            handleSend();
        }
    };

    // Helper to format artifact output
    const renderArtifactContent = (artifact) => {
        if (!artifact) return null;
        
        // MCP results often have a 'content' array containing text or images
        let displayContent = "";
        if (artifact.result && artifact.result.content) {
            displayContent = artifact.result.content.map(c => c.text || JSON.stringify(c)).join('\n\n');
        } else {
            // Fallback for raw JSON
            displayContent = JSON.stringify(artifact.result, null, 2);
        }

        return (
            <div className="h-full flex flex-col bg-[#1e1e1e] text-[#d4d4d4] font-mono text-sm">
                <div className="flex-none bg-[#2d2d2d] border-b border-[#3d3d3d] p-3 flex justify-between items-center shadow-sm">
                    <div className="flex items-center gap-2">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5 text-indigo-400">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 7.5l3 2.25-3 2.25m4.5 0h3m-9 8.25h13.5A2.25 2.25 0 0021 18V6a2.25 2.25 0 00-2.25-2.25H5.25A2.25 2.25 0 003 6v12a2.25 2.25 0 002.25 2.25z" />
                        </svg>
                        <span className="font-semibold text-gray-200">Tool: {artifact.tool}</span>
                    </div>
                    <span className="text-xs text-gray-500">{artifact.timestamp}</span>
                </div>
                
                <div className="flex-none bg-[#1e1e1e] border-b border-[#3d3d3d] p-3">
                    <h3 className="text-xs text-gray-500 mb-1 uppercase tracking-wider">Arguments</h3>
                    <pre className="text-emerald-400 text-xs overflow-x-auto whitespace-pre-wrap">
                        {JSON.stringify(artifact.args, null, 2) || "{}"}
                    </pre>
                </div>
                
                <div className="flex-1 overflow-auto p-4 custom-scrollbar relative group">
                    <div className="flex justify-between items-center mb-2">
                        <h3 className="text-xs text-gray-500 uppercase tracking-wider">Output</h3>
                        <button 
                            onClick={() => {
                                navigator.clipboard.writeText(displayContent);
                                // Optional: simple visual feedback could be added here
                            }}
                            className="p-1 px-2 bg-[#2d2d2d] border border-[#3d3d3d] hover:bg-[#3d3d3d] text-gray-300 rounded transition-colors opacity-0 group-hover:opacity-100 flex items-center gap-1.5 text-xs shadow-sm"
                            title="Copy output"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-3.5 h-3.5"><path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" /></svg>
                            Copy
                        </button>
                    </div>
                    <pre className="whitespace-pre-wrap break-words">{displayContent}</pre>
                </div>
            </div>
        );
    };

    return (
        <div className="flex h-full w-full bg-white overflow-hidden">
            
            {/* Left Pane: Chat Interface */}
            <div className={`flex flex-col h-full min-h-0 border-r border-gray-200 transition-all duration-300 ${activeArtifact ? 'w-1/2' : 'w-full border-r-0'}`}>
                
                {/* Header */}
                <div className="flex-none min-h-14 py-2 border-b border-gray-200 bg-white flex flex-wrap items-center px-6 justify-between gap-2 shadow-sm z-10">
                    <div className="flex flex-wrap items-center gap-2">
                        <div className="w-8 h-8 rounded-lg bg-indigo-100 flex items-center justify-center text-indigo-600 flex-shrink-0">
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5">
                                <path fillRule="evenodd" d="M2.25 12c0-5.385 4.365-9.75 9.75-9.75s9.75 4.365 9.75 9.75-4.365 9.75-9.75 9.75S2.25 17.385 2.25 12zM12 8.25a.75.75 0 01.75.75v3.75a.75.75 0 01-1.5 0V9a.75.75 0 01.75-.75zm0 8.25a.75.75 0 100-1.5.75.75 0 000 1.5z" clipRule="evenodd" />
                            </svg>
                        </div>
                        <h1 className="font-semibold text-gray-800 whitespace-nowrap">MCP Client</h1>
                        <span className="text-xs bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded-full border border-indigo-100 font-mono">v{APP_VERSION}</span>
                        {metaData && (
                            <div className="flex items-center gap-1.5 ml-1 px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-medium shadow-2xs whitespace-nowrap" title="ZTA-MCP-GATEWAY より取得した最新メタ情報">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                <span>ZTA Gateway: {metaData.totalServers}サーバー / {metaData.totalTools}ツール接続中</span>
                            </div>
                        )}
                        {auroraRdsInfo.connected && (
                            <div
                                className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-gradient-to-r from-teal-50 to-emerald-50 border border-teal-300 text-teal-800 text-[11px] font-semibold shadow-2xs whitespace-nowrap"
                                title={`接続サーバー: ${auroraRdsInfo.serverNames.join(', ') || 'aurora-rds-mcp'}${auroraRdsInfo.engine ? `\nエンジン: ${auroraRdsInfo.engine}` : ''}${auroraRdsInfo.awsRegion ? ` (${auroraRdsInfo.awsRegion})` : ''}\n認証方式: ${auroraRdsInfo.authModeLabel}\nアクセス権限: ${auroraRdsInfo.isReadOnly ? 'Read-Only (変更系SQLブロック)' : 'Read/Write'}`}
                            >
                                <span>🛡️ Aurora/RDS IAM 保護</span>
                                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono border ${
                                    auroraRdsInfo.isReadOnly
                                        ? 'bg-white/90 text-emerald-700 border-emerald-300'
                                        : 'bg-amber-50 text-amber-800 border-amber-300'
                                }`}>
                                    {auroraRdsInfo.isReadOnly ? '🔒 Read-Only' : '✍️ Read/Write'}
                                </span>
                            </div>
                        )}
                    </div>
                    <div className="flex items-center gap-3">
                        {allArtifacts.length > 0 && !activeArtifact && (
                            <button
                                type="button"
                                onClick={() => setActiveArtifact(allArtifacts[allArtifacts.length - 1])}
                                className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1 focus:outline-none focus:ring-2 focus:ring-indigo-400 rounded px-1.5 py-1"
                            >
                                <span>View Artifacts</span>
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true"><path fillRule="evenodd" d="M3 10a.75.75 0 01.75-.75h10.638L10.23 5.29a.75.75 0 111.04-1.08l5.5 5.25a.75.75 0 010 1.08l-5.5 5.25a.75.75 0 11-1.04-1.08l4.158-3.96H3.75A.75.75 0 013 10z" clipRule="evenodd" /></svg>
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={handleResetAndRefresh}
                            disabled={isRefreshing}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white hover:bg-indigo-50 hover:border-indigo-200 text-xs font-medium text-gray-600 hover:text-indigo-700 transition-colors shadow-2xs disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            title="最新のQuick Prompts・MCP接続設定を再読み込みし、チャットを初期状態に戻します"
                            aria-label="更新・初期状態に戻す"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor" className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-indigo-600' : ''}`} aria-hidden="true">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
                            </svg>
                            <span>更新・初期化</span>
                        </button>
                    </div>
                </div>

                {/* Messages List */}
                <div 
                    ref={messagesContainerRef}
                    className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6 bg-gray-50/50 scrollbar-thin"
                >
                    {messages.length === 0 && (
                        <div className="min-h-full flex flex-col items-center justify-center text-center max-w-2xl mx-auto py-4 animate-fadeIn">
                            <div className="w-14 h-14 bg-white border border-gray-200 rounded-2xl flex items-center justify-center shadow-sm mb-4">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-7 h-7 text-indigo-500" aria-hidden="true">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M14.25 9.75L16.5 12l-2.25 2.25m-4.5 0L7.5 12l2.25-2.25M6 20.25h12A2.25 2.25 0 0020.25 18V6A2.25 2.25 0 0018 3.75H6A2.25 2.25 0 003.75 6v12A2.25 2.25 0 006 20.25z" />
                                </svg>
                            </div>
                            <h2 className="text-xl font-semibold text-gray-800 mb-2">MCP AIエージェント</h2>
                            <p className="text-sm text-gray-500 mb-4 max-w-lg">
                                ZTAゲートウェイ経由で接続されたMCPサーバーと連携し、データ照会・クロス集計・インタラクティブな分析ダッシュボードを作成します。
                            </p>
                            {auroraRdsInfo.connected && (
                                <div className="mb-4 inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-teal-50/80 border border-teal-200 text-teal-800 text-xs font-medium shadow-2xs">
                                    <span>🛡️ Aurora/RDS IAM 保護が有効です</span>
                                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white border border-teal-200 text-teal-700">
                                        {auroraRdsInfo.authModeLabel} / {auroraRdsInfo.isReadOnly ? 'Read-Only' : 'Read/Write'}
                                    </span>
                                </div>
                            )}

                            {/* Welcome Pipeline Filter Pills */}
                            {pipelineOptions.length > 0 && (
                                <div className="flex flex-wrap items-center justify-center gap-1.5 mb-4" role="group" aria-label="パイプライン絞り込み">
                                    <button
                                        type="button"
                                        onClick={() => setSelectedDomain('auto')}
                                        className={`text-[11px] px-2.5 py-1 rounded-lg border font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                                            selectedDomain === 'auto'
                                                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                                                : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                                        }`}
                                    >
                                        ⚡ すべて (自動判定)
                                    </button>
                                    {pipelineOptions.map((opt) => (
                                        <button
                                            key={opt.domain}
                                            type="button"
                                            onClick={() => setSelectedDomain(selectedDomain === opt.domain ? 'auto' : opt.domain)}
                                            className={`text-[11px] px-2.5 py-1 rounded-lg border font-medium transition-colors flex items-center gap-1 focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                                                selectedDomain === opt.domain
                                                    ? (opt.isAurora
                                                        ? 'bg-teal-600 text-white border-teal-600 shadow-xs'
                                                        : 'bg-indigo-600 text-white border-indigo-600 shadow-xs')
                                                    : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                                            }`}
                                        >
                                            <span>{opt.icon}</span>
                                            <span>{opt.label}</span>
                                        </button>
                                    ))}
                                </div>
                            )}

                            {/* Simple Guide pointing to Category Quick Prompt Popover */}
                            <p className="mt-1 text-xs text-gray-500">
                                右下の{' '}
                                <button
                                    type="button"
                                    onClick={() => setIsPromptPopoverOpen(true)}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 mx-0.5 rounded-md bg-gray-100 hover:bg-indigo-50 text-gray-700 hover:text-indigo-700 border border-gray-200 hover:border-indigo-200 font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400"
                                >
                                    📋 定型プロンプト ({filteredPrompts.length})
                                </button>
                                {' '}からカテゴリー別に選べます（クリックで入力欄へコピー、▶ で即実行）
                            </p>
                        </div>
                    )}

                    <div className="w-full max-w-[96%] mx-auto space-y-6">
                        {messages.map((msg, index) => (
                            <ChatMessageItem
                                key={msg.id || `msg-${index}-${msg.role}`}
                                msg={msg}
                                index={index}
                                isCopied={copiedId === (msg.role === 'user' ? `user-${index}` : `model-${index}`)}
                                onCopy={handleCopy}
                                onReuse={handleReusePrompt}
                                onSaveToKnowledge={handleSaveToKnowledge}
                                hasKnowledgeStoreCapability={hasKnowledgeStoreCapability}
                                capabilities={capabilities}
                                isRepairing={Boolean(msg.taskId && repairingTaskId === msg.taskId)}
                                onRequestRepair={handleResumeFromCheckpoint}
                                onResumeFromCheckpoint={handleResumeFromCheckpoint}
                                isLoading={isLoading}
                                onOpen={onOpen}
                            />
                        ))}

                        {isLoading && currentTaskId && (
                            <TaskProgressIndicator 
                                taskId={currentTaskId}
                                onComplete={handleTaskComplete}
                                onError={handleTaskError}
                                onCancel={handleTaskCancel}
                            />
                        )}
                        <div ref={messagesEndRef} className="h-px w-full" />
                    </div>
                </div>

                {/* Input Area */}
                <div className="flex-none p-4 bg-white border-t border-gray-200">
                    <div className="w-full max-w-[96%] mx-auto">
                        {/* Executive Meeting Briefing Context Banner */}
                        {activeBriefingReport && (
                            <div className="mb-3 p-3 rounded-xl bg-indigo-50 border border-indigo-200 flex flex-col gap-2 shadow-2xs">
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <span className="px-2 py-0.5 rounded-full bg-indigo-600 text-white text-[10px] font-bold flex-shrink-0">
                                            📊 事前ブリーフィング引き継ぎ中
                                        </span>
                                        <span className="text-xs font-bold text-indigo-950 truncate">
                                            {activeBriefingReport.title}
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setActiveBriefingReport(null)}
                                        className="text-[11px] text-indigo-600 hover:text-indigo-900 px-2 py-0.5 rounded bg-white border border-indigo-200 flex-shrink-0 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                                    >
                                        解除 ✕
                                    </button>
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setInput('この全社まとめレポートに対し、単一ビジネスドメインの実績データをMCPで深掘り照会し、課題領域の特定および第2四半期(Q2)でアクセルを踏むべき成長ドメインの投資判断レポートを作成してください。');
                                            inputRef.current?.focus();
                                        }}
                                        className="text-[11px] px-2.5 py-1 rounded-lg bg-white hover:bg-indigo-100/70 text-indigo-700 border border-indigo-200 font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400"
                                    >
                                        🔍 単一ビジネスドメイン課題 & Q2投資判断をMCPデータで深掘り
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* Simplified 1-Row Pipeline + Category Quick Prompts Popover Bar */}
                        <div className="relative flex items-center justify-between gap-2 mb-2.5 min-w-0">
                            {/* Left: Compact Pipeline Selector Dropdown */}
                            <div className="flex items-center gap-1.5 min-w-0">
                                <select
                                    value={selectedDomain}
                                    onChange={(e) => {
                                        setSelectedDomain(e.target.value);
                                        setPopoverCategory('all');
                                    }}
                                    disabled={isLoadingMeta && pipelineOptions.length === 0}
                                    aria-label="MCPパイプライン選択"
                                    title="実行対象のMCPパイプラインドメインを選択"
                                    className={`text-xs font-medium rounded-lg border px-2.5 py-1.5 bg-white shadow-2xs transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400 max-w-[260px] ${
                                        selectedDomain !== 'auto'
                                            ? 'border-indigo-300 bg-indigo-50/70 text-indigo-800'
                                            : 'border-gray-200 text-gray-700 hover:border-gray-300'
                                    }`}
                                >
                                    <option value="auto">⚡ 自動判定 (Auto)</option>
                                    {pipelineOptions.map((opt) => (
                                        <option key={opt.domain} value={opt.domain}>
                                            {opt.icon} {opt.label} ({opt.toolCount})
                                        </option>
                                    ))}
                                    {selectedDomain !== 'auto' && !pipelineOptions.some(opt => opt.domain === selectedDomain) && (
                                        <option value={selectedDomain}>
                                            {DOMAIN_BADGE_LABELS[selectedDomain] || `🔌 ${selectedDomain}`}
                                        </option>
                                    )}
                                </select>
                            </div>

                            {/* Right: Category-Based Quick Prompts Popover Trigger */}
                            <div className="relative flex-shrink-0" ref={promptPopoverRef}>
                                <button
                                    type="button"
                                    onClick={() => setIsPromptPopoverOpen((prev) => !prev)}
                                    aria-expanded={isPromptPopoverOpen}
                                    aria-haspopup="menu"
                                    className={`text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors flex items-center gap-1.5 whitespace-nowrap focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                                        isPromptPopoverOpen
                                            ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                                            : 'bg-gray-50 hover:bg-indigo-50 text-gray-700 hover:text-indigo-700 border-gray-200 hover:border-indigo-200'
                                    }`}
                                    title="カテゴリー別に定型プロンプトを選択（クリックで入力欄へコピー、▶ で即実行）"
                                >
                                    <span>📋 定型プロンプト ({filteredPrompts.length})</span>
                                </button>

                                {isPromptPopoverOpen && (
                                    <div
                                        role="menu"
                                        aria-label="定型プロンプト一覧"
                                        className="absolute bottom-full right-0 mb-2 w-80 sm:w-[440px] max-h-[26rem] flex flex-col bg-white border border-gray-200 rounded-xl shadow-xl z-30 overflow-hidden animate-fadeIn"
                                    >
                                        <div className="flex-none px-3 py-2 border-b border-gray-100 bg-gray-50/70">
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-[11px] font-semibold text-gray-700">
                                                    {selectedDomain === 'auto'
                                                        ? '定型プロンプト（カテゴリー選択）'
                                                        : `${DOMAIN_BADGE_LABELS[selectedDomain] || selectedDomain} 定型プロンプト`}
                                                </span>
                                                <span className="text-[11px] font-mono text-gray-500">{displayedPopoverPrompts.length}件</span>
                                            </div>
                                            <p className="text-[10px] text-gray-500 mt-0.5">
                                                本体クリック：入力欄へコピー ／ 右の ▶：そのまま即実行
                                            </p>
                                            {popoverCategories.length > 1 && (
                                                <div className="flex flex-wrap gap-1 mt-2" role="tablist" aria-label="プロンプトカテゴリー絞り込み">
                                                    <button
                                                        type="button"
                                                        role="tab"
                                                        aria-selected={activePopoverCategory === 'all'}
                                                        onClick={() => setPopoverCategory('all')}
                                                        className={`text-[10px] px-2 py-0.5 rounded-full border font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                                                            activePopoverCategory === 'all'
                                                                ? 'bg-indigo-600 text-white border-indigo-600'
                                                                : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-100'
                                                        }`}
                                                    >
                                                        すべて ({filteredPrompts.length})
                                                    </button>
                                                    {popoverCategories.map((cat) => (
                                                        <button
                                                            key={cat.domain}
                                                            type="button"
                                                            role="tab"
                                                            aria-selected={activePopoverCategory === cat.domain}
                                                            onClick={() => setPopoverCategory(cat.domain)}
                                                            className={`text-[10px] px-2 py-0.5 rounded-full border font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400 ${
                                                                activePopoverCategory === cat.domain
                                                                    ? 'bg-indigo-600 text-white border-indigo-600'
                                                                    : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-100'
                                                            }`}
                                                        >
                                                            {cat.label} ({cat.count})
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                        <div className="flex-1 overflow-y-auto p-2 space-y-1 scrollbar-thin">
                                            {displayedPopoverPrompts.length === 0 ? (
                                                <div className="px-3 py-6 text-xs text-gray-500 text-center">
                                                    該当する定型プロンプトがありません
                                                </div>
                                            ) : (
                                                displayedPopoverPrompts.map((item, idx) => (
                                                    <div
                                                        key={`pop-${item.label}-${idx}`}
                                                        className="flex items-center justify-between gap-1.5 p-1 rounded-lg hover:bg-indigo-50/70 transition-colors"
                                                    >
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            onClick={() => handlePopulatePromptToInput(item)}
                                                            className="flex-1 min-w-0 text-left px-2 py-1.5 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-400"
                                                            title={`クリックして入力欄へコピー: ${item.prompt}`}
                                                        >
                                                            <div className="flex items-center gap-1.5">
                                                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 flex-shrink-0">
                                                                    {DOMAIN_BADGE_LABELS[item.domain] || item.domain}
                                                                </span>
                                                                <span className="text-xs font-medium text-gray-800 truncate">
                                                                    {item.label}
                                                                </span>
                                                            </div>
                                                            <p className="text-[11px] text-gray-500 truncate mt-0.5">
                                                                {item.prompt}
                                                            </p>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => executePromptDirectly(item)}
                                                            className="flex-shrink-0 p-1.5 text-xs text-gray-600 hover:text-indigo-600 hover:bg-white rounded-md border border-transparent hover:border-gray-200 transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-400"
                                                            title={isLoading ? `実行中のため入力欄へコピー: ${item.label}` : 'そのまま即座に実行'}
                                                            aria-label={`${item.label} を即座に実行`}
                                                        >
                                                            ▶
                                                        </button>
                                                    </div>
                                                ))
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className="relative flex items-end gap-2 bg-gray-50 border border-gray-200 rounded-2xl p-2 focus-within:bg-white focus-within:ring-2 focus-within:ring-indigo-100 focus-within:border-indigo-300 transition-all shadow-sm">
                            <textarea
                                ref={inputRef}
                                value={input}
                                onChange={(e) => setInput(e.target.value)}
                                onKeyDown={handleKeyDown}
                                placeholder="MCPエージェントに質問や分析指示を入力..."
                                aria-label="MCPエージェントへの指示入力欄"
                                className="w-full bg-transparent border-none focus:outline-none text-gray-800 placeholder-gray-400 text-sm py-2 px-3 resize-none max-h-32 min-h-[44px]"
                                rows={1}
                                style={{ height: "auto" }}
                            />
                            <button
                                type="button"
                                onClick={handleSend}
                                disabled={!input.trim() || isLoading}
                                aria-label="送信"
                                title="送信 (Enter)"
                                className="flex-shrink-0 w-10 h-10 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-300 disabled:cursor-not-allowed text-white flex items-center justify-center transition-colors shadow-sm mb-0.5 mr-0.5 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                                    <path d="M3.478 2.405a.75.75 0 00-.926.94l2.432 7.905H13.5a.75.75 0 010 1.5H4.984l-2.432 7.905a.75.75 0 00.926.94 60.519 60.519 0 0018.445-8.986.75.75 0 000-1.218A60.517 60.517 0 003.478 2.405z" />
                                </svg>
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* Right Pane: Artifact Viewer */}
            {activeArtifact && (
                <div className="w-1/2 h-full flex flex-col border-l border-gray-200 bg-[#1e1e1e] animate-slideInRight relative shadow-2xl z-20">
                    <div className="absolute top-3 right-3 z-30">
                        <button 
                            onClick={() => setActiveArtifact(null)}
                            className="p-1.5 bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white rounded-md transition-colors"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                            </svg>
                        </button>
                    </div>

                    {renderArtifactContent(activeArtifact)}
                </div>
            )}

            {/* Save to Knowledge Modal */}
            <SaveToKnowledgeModal
                isOpen={saveKnowledgeModalOpen}
                onClose={() => setSaveKnowledgeModalOpen(false)}
                code={codeToSave}
                defaultTitle={saveKnowledgeDefaultTitle}
                context={saveKnowledgeContext}
                onSaved={handleSavedToKnowledge}
            />

            {/* Toast Notification */}
            {toastMessage && (
                <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-gray-900/95 border border-indigo-500/50 text-white px-4 py-2.5 rounded-xl shadow-2xl backdrop-blur-md flex items-center gap-2.5 text-xs font-medium animate-fadeIn">
                    <span className="text-base">📚</span>
                    <span>{toastMessage}</span>
                </div>
            )}

            <style>{`
                @keyframes fadeIn {
                    from { opacity: 0; transform: translateY(5px); }
                    to { opacity: 1; transform: translateY(0); }
                }
                @keyframes slideInRight {
                    from { opacity: 0; transform: translateX(20px); }
                    to { opacity: 1; transform: translateX(0); }
                }
                .animate-fadeIn { animation: fadeIn 0.3s ease-out forwards; }
                .animate-slideInRight { animation: slideInRight 0.3s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
                
                .scrollbar-thin::-webkit-scrollbar { width: 6px; }
                .scrollbar-thin::-webkit-scrollbar-track { background: transparent; }
                .scrollbar-thin::-webkit-scrollbar-thumb { background-color: #cbd5e1; border-radius: 20px; }
                
                .custom-scrollbar::-webkit-scrollbar { width: 8px; height: 8px; }
                .custom-scrollbar::-webkit-scrollbar-track { background: #1e1e1e; }
                .custom-scrollbar::-webkit-scrollbar-thumb { background: #4b5563; border-radius: 4px; }
                .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #6b7280; }
            `}</style>
        </div>
    );
};

export default McpChat;
