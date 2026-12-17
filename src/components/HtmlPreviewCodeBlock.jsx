import React, { useState, useRef, useEffect, useId, useMemo } from 'react';

// Generative UI: HTML Live Preview Component with Sandbox Error Detection & Checkpoint Repair Bridge
const HtmlPreviewCodeBlock = ({
    code,
    capabilities = [],
    taskId = null,
    isRepairing = false,
    onSaveToKnowledge,
    onOpen,
    onRequestRepair
}) => {
    const [viewMode, setViewMode] = useState('preview'); // 'preview' or 'code'
    const [isExpanded, setIsExpanded] = useState(false);
    const [errorState, setErrorState] = useState({ codeKey: null, message: null });
    const iframeRef = useRef(null);

    const rawId = useId();
    const previewId = useMemo(
        () => `genui_${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
        [rawId]
    );

    const sandboxError = errorState.codeKey === code ? errorState.message : null;

    const canOpenLiveConcierge = Array.isArray(capabilities) &&
        capabilities.includes('capability:live-concierge') &&
        Boolean(onOpen);

    const canOpenDesktopBrowser = Array.isArray(capabilities) &&
        capabilities.includes('capability:desktop-browser') &&
        Boolean(onOpen);

    const updateHeight = () => {
        try {
            if (iframeRef.current && iframeRef.current.contentWindow) {
                const doc = iframeRef.current.contentWindow.document;
                if (doc && doc.body) {
                    const scrollH = Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight, 500);
                    iframeRef.current.style.height = `${Math.min(scrollH + 30, 1200)}px`;
                }
            }
        } catch {
            // Ignore cross-origin / transient layout read errors
        }
    };

    useEffect(() => {
        if (viewMode === 'preview') {
            const timer = setTimeout(updateHeight, 400);
            return () => clearTimeout(timer);
        }
    }, [viewMode, code, isExpanded]);

    useEffect(() => {
        const handleSandboxMessage = (event) => {
            if (
                event.source === iframeRef.current?.contentWindow &&
                event.data?.type === 'EA_GENUI_SANDBOX_ERROR' &&
                event.data?.previewId === previewId
            ) {
                const baseMsg = String(event.data.message || 'スクリプトまたは描画エラーが発生しました');
                const loc = typeof event.data.line === 'number' && event.data.line > 0
                    ? ` (L${event.data.line}${typeof event.data.col === 'number' && event.data.col > 0 ? `:${event.data.col}` : ''})`
                    : '';
                setErrorState({
                    codeKey: code,
                    message: `${baseMsg}${loc}`
                });
            }
        };

        window.addEventListener('message', handleSandboxMessage);
        return () => window.removeEventListener('message', handleSandboxMessage);
    }, [previewId, code]);

    const openInNewTab = () => {
        const blob = new Blob([preparedCode || code], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank');
    };

    const openInBrowserWindow = () => {
        if (canOpenDesktopBrowser && onOpen) {
            const windowId = `analytics-dashboard-${Date.now()}`;
            let title = 'AI Analytics ダッシュボード';
            const titleMatch = code.match(/<title>([^<]+)<\/title>/i) || code.match(/<h[12][^>]*>([^<]+)<\/h[12]>/i);
            if (titleMatch && titleMatch[1]) {
                title = titleMatch[1].replace(/<[^>]+>/g, '').trim();
            }
            onOpen(windowId, 'browser', title, { liveContent: code });
        } else {
            openInNewTab();
        }
    };

    const handleTriggerRepair = (customReason) => {
        if (!onRequestRepair || isRepairing) return;
        const errorMessage = customReason || sandboxError || 'ダッシュボードの再構築・描画修復リクエスト';
        onRequestRepair({
            taskId,
            error: errorMessage,
            brokenHtml: code
        });
    };

    // srcDoc 用に未完結スクリプトの自動補完および Sandbox 異常検知・耐障害ブリッジを注入
    const preparedCode = useMemo(() => {
        if (!code) return '';
        let sanitized = code;
        const scriptOpenCount = (sanitized.match(/<script\b[^>]*>/gi) || []).length;
        const scriptCloseCount = (sanitized.match(/<\/script>/gi) || []).length;
        if (scriptOpenCount > scriptCloseCount) {
            sanitized += '\n;/* unclosed block auto-recovery */\n</script></body></html>';
        }

        const serializedPreviewId = JSON.stringify(previewId);
        const headSafetyScript = `
<script>
(function() {
    var PREVIEW_ID = ${serializedPreviewId};
    var __eaSandboxErrorSent = false;
    var __eaCapturedConsoleErrors = [];

    var origConsoleError = console.error;
    console.error = function() {
        try {
            var joined = Array.prototype.slice.call(arguments).map(function(a) {
                if (a && a.message) return a.message;
                return typeof a === 'string' ? a : JSON.stringify(a);
            }).join(' ');
            if (joined) __eaCapturedConsoleErrors.push(joined);
        } catch (_) {}
        if (origConsoleError) return origConsoleError.apply(console, arguments);
    };

    function notifyParentError(message, line, col) {
        if (__eaSandboxErrorSent) return;
        var cleanMsg = String(message || 'Unknown sandbox error');
        if (cleanMsg.indexOf('ResizeObserver loop') !== -1) return;
        __eaSandboxErrorSent = true;
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: 'EA_GENUI_SANDBOX_ERROR',
                    previewId: PREVIEW_ID,
                    message: cleanMsg,
                    line: typeof line === 'number' ? line : null,
                    col: typeof col === 'number' ? col : null
                }, '*');
            }
        } catch (_) {}
    }

    window.onerror = function(msg, url, line, col, error) {
        console.warn("GenUI Widget script error intercepted:", msg);
        var detail = (error && error.message) ? error.message : String(msg || 'Script execution error');
        notifyParentError(detail, line, col);
        // スクリプトエラーでタブ切り替え等が停止した場合に備え、デフォルトで最初のタブコンテンツを表示
        setTimeout(function() {
            var panels = document.querySelectorAll('[id^="content-"], [id^="tab-content-"]');
            if (panels.length > 0) {
                var anyVisible = false;
                panels.forEach(function(p) {
                    if (!p.classList.contains('hidden') && p.style.display !== 'none') anyVisible = true;
                });
                if (!anyVisible && panels[0]) {
                    panels[0].classList.remove('hidden');
                    panels[0].style.display = 'block';
                }
            }
        }, 150);
        return false;
    };

    window.addEventListener('unhandledrejection', function(event) {
        var reason = event && event.reason;
        var detail = (reason && reason.message) ? reason.message : String(reason || 'Unhandled Promise Rejection');
        notifyParentError('Unhandled Promise Rejection: ' + detail, null, null);
    });

    var __eaHealthChecked = false;
    function checkSandboxRenderHealth() {
        if (__eaHealthChecked || __eaSandboxErrorSent) return;
        __eaHealthChecked = true;
        try {
            var body = document.body;
            if (!body) {
                notifyParentError('HTML body 要素が存在せず、ダッシュボードが描画されていません。', null, null);
                return;
            }
            var visibleText = (body.innerText || '').replace(/\\s+/g, '');
            var visualNodes = body.querySelectorAll('canvas, svg, table, img, iframe');
            if (visibleText.length === 0 && visualNodes.length === 0) {
                notifyParentError('ダッシュボードの描画結果が空（空白画面）です。スクリプト初期化が中断された可能性があります。', null, null);
                return;
            }

            var canvases = Array.prototype.slice.call(body.querySelectorAll('canvas'));
            if (canvases.length > 0) {
                var scriptsText = Array.prototype.slice.call(document.querySelectorAll('script'))
                    .map(function(s) { return (s.src || '') + ' ' + (s.textContent || ''); })
                    .join(' ');
                var usesChartJs = /chart(\\.umd|\\.min)?\\.js|new\\s+Chart\\s*\\(/i.test(scriptsText);
                if (usesChartJs && typeof window.Chart === 'undefined') {
                    notifyParentError('Chart.js ライブラリが読み込まれていないためグラフを描画できません。', null, null);
                    return;
                }
                if (typeof window.Chart !== 'undefined' && typeof window.Chart.getChart === 'function') {
                    var anyChartMounted = canvases.some(function(c) {
                        return Boolean(window.Chart.getChart(c) || c.__chartjs);
                    });
                    if (!anyChartMounted) {
                        var errHint = __eaCapturedConsoleErrors.length > 0
                            ? ' (' + __eaCapturedConsoleErrors[0].slice(0, 140) + ')'
                            : '';
                        notifyParentError('Chart.js グラフが1件も初期化・描画されていません' + errHint, null, null);
                        return;
                    }
                }
            }
        } catch (_) {}
    }

    function fireReady() {
        try {
            window.dispatchEvent(new Event('DOMContentLoaded'));
            window.dispatchEvent(new Event('load'));
        } catch (_) {}
    }

    window.addEventListener('load', function() {
        setTimeout(checkSandboxRenderHealth, 600);
    });

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(fireReady, 50);
        setTimeout(fireReady, 300);
        setTimeout(checkSandboxRenderHealth, 650);
    } else {
        document.addEventListener('DOMContentLoaded', function() { setTimeout(fireReady, 50); });
        window.addEventListener('load', function() { setTimeout(fireReady, 50); });
    }
})();
</script>
`;
        if (sanitized.includes('<head>')) {
            return sanitized.replace('<head>', `<head>${headSafetyScript}`);
        }
        if (sanitized.includes('<html')) {
            return sanitized.replace(/<html[^>]*>/i, (m) => `${m}<head>${headSafetyScript}</head>`);
        }
        return headSafetyScript + sanitized;
    }, [code, previewId]);

    return (
        <div className={`my-4 border border-gray-200 dark:border-gray-800 rounded-xl overflow-hidden shadow-sm bg-white dark:bg-[#1a1a1a] not-prose transition-all ${isExpanded ? 'ring-2 ring-indigo-400' : ''}`}>
            <div className="bg-gray-100/90 dark:bg-[#252526] backdrop-blur px-3 py-2 border-b border-gray-200 dark:border-gray-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                    <span className="text-base" aria-hidden="true">⚡</span>
                    <span className="font-semibold text-gray-700 dark:text-gray-200">Generative UI Widget</span>
                    <span className="text-[10px] bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 px-2 py-0.5 rounded border border-indigo-100 dark:border-indigo-800/40 font-medium">Interactive Preview</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {taskId && onRequestRepair && (
                        <button
                            type="button"
                            disabled={isRepairing}
                            onClick={() => handleTriggerRepair()}
                            className="px-2.5 py-1 rounded-md bg-amber-50 hover:bg-amber-100 disabled:opacity-60 disabled:cursor-not-allowed dark:bg-amber-950/40 dark:hover:bg-amber-900/60 text-amber-800 dark:text-amber-300 text-xs font-semibold transition-colors border border-amber-200 dark:border-amber-800/50 flex items-center gap-1.5 shadow-xs focus:outline-none focus:ring-2 focus:ring-amber-400"
                            title="MCPツールの再クエリを行わず、取得済みチェックポイントデータからダッシュボードHTMLを再構築します"
                        >
                            {isRepairing ? (
                                <>
                                    <span className="inline-block w-3 h-3 border-2 border-amber-600 border-t-transparent rounded-full animate-spin" aria-hidden="true"></span>
                                    <span>再構築中...</span>
                                </>
                            ) : (
                                <>
                                    <span aria-hidden="true">🔄</span>
                                    <span>再構築</span>
                                </>
                            )}
                        </button>
                    )}
                    {onSaveToKnowledge && (
                        <button
                            type="button"
                            onClick={() => onSaveToKnowledge(code)}
                            className="px-2.5 py-1 rounded-md bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-900/40 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 text-xs font-semibold transition-colors border border-indigo-200 dark:border-indigo-700/50 flex items-center gap-1.5 shadow-xs"
                            title="このダッシュボードをナレッジベースに保存してチームで共有"
                        >
                            <span aria-hidden="true">📚</span>
                            <span>ナレッジに保存</span>
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => setIsExpanded(!isExpanded)}
                        className="px-2 py-1 rounded-md text-gray-600 dark:text-gray-300 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-white dark:hover:bg-gray-800 text-xs font-medium transition-colors border border-transparent hover:border-gray-200 dark:hover:border-gray-700"
                        title={isExpanded ? "通常サイズに戻す" : "ウィジェットを縦に拡大表示"}
                    >
                        {isExpanded ? "縮小" : "拡大"}
                    </button>
                    {canOpenLiveConcierge && (
                        <button
                            type="button"
                            onClick={() => {
                                const titleMatch = code.match(/<title>([^<]+)<\/title>/i) || code.match(/<h[12][^>]*>([^<]+)<\/h[12]>/i);
                                const title = (titleMatch && titleMatch[1]) ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : 'AI Analytics ダッシュボード';
                                onOpen('live-concierge', 'live-concierge', 'Live Concierge', {
                                    initialKnowledgeTitle: title,
                                    initialRawHtml: code,
                                    triggerTs: Date.now()
                                });
                            }}
                            className="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors flex items-center gap-1.5 shadow-xs"
                            title="Live Concierge を起動し、この HTML/SVG ダッシュボードを画面表示しながら音声解説を聞く"
                        >
                            <span aria-hidden="true">🎙️</span>
                            <span>Live解説</span>
                        </button>
                    )}
                    {canOpenDesktopBrowser && (
                        <button
                            type="button"
                            onClick={openInBrowserWindow}
                            className="px-2.5 py-1 rounded-md bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 text-xs font-semibold transition-colors border border-emerald-200 dark:border-emerald-800/50 flex items-center gap-1.5 shadow-xs"
                            title="Employee Agent デスクトップ内のBrowserウィンドウとして開く（リサイズ・スクロール対応）"
                        >
                            <span aria-hidden="true">🖥️</span>
                            <span>デスクトップで開く</span>
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={openInNewTab}
                        className="px-2 py-1 rounded-md text-gray-600 dark:text-gray-300 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-white dark:hover:bg-gray-800 text-xs font-medium transition-colors border border-transparent hover:border-gray-200 dark:hover:border-gray-700"
                        title="別タブで全画面表示"
                    >
                        別タブ
                    </button>
                    <div className="flex bg-gray-200 dark:bg-gray-800 p-0.5 rounded-lg text-xs">
                        <button
                            type="button"
                            onClick={() => setViewMode('preview')}
                            className={`px-3 py-1 rounded-md transition-all font-medium ${viewMode === 'preview' ? 'bg-white dark:bg-gray-700 text-indigo-600 dark:text-indigo-300 shadow-sm' : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'}`}
                        >
                            プレビュー
                        </button>
                        <button
                            type="button"
                            onClick={() => setViewMode('code')}
                            className={`px-3 py-1 rounded-md transition-all font-medium ${viewMode === 'code' ? 'bg-white dark:bg-gray-700 text-indigo-600 dark:text-indigo-300 shadow-sm' : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'}`}
                        >
                            HTMLコード
                        </button>
                    </div>
                </div>
            </div>

            {sandboxError && (
                <div
                    role="alert"
                    className="bg-amber-50 dark:bg-amber-950/50 border-b border-amber-200 dark:border-amber-800/60 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900 dark:text-amber-200"
                >
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                        <span className="text-sm flex-shrink-0 mt-0.5" aria-hidden="true">⚠️</span>
                        <div className="min-w-0">
                            <p className="font-semibold text-amber-900 dark:text-amber-100">
                                ダッシュボードの描画異常・スクリプトエラーを検知しました
                            </p>
                            <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90 font-mono truncate" title={sandboxError}>
                                {sandboxError}
                            </p>
                        </div>
                    </div>
                    {onRequestRepair && (
                        <button
                            type="button"
                            disabled={isRepairing}
                            onClick={() => handleTriggerRepair(sandboxError)}
                            className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-semibold transition-colors flex items-center gap-1.5 shadow-xs flex-shrink-0 focus:outline-none focus:ring-2 focus:ring-amber-500"
                        >
                            {isRepairing ? (
                                <>
                                    <span className="inline-block w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" aria-hidden="true"></span>
                                    <span>取得済みデータから再レンダリング中...</span>
                                </>
                            ) : (
                                <>
                                    <span aria-hidden="true">🛠️</span>
                                    <span>取得済みデータから再レンダリング（データ再取得不要）</span>
                                </>
                            )}
                        </button>
                    )}
                </div>
            )}

            {viewMode === 'preview' ? (
                <div className="relative w-full bg-slate-900/5 p-2 overflow-auto">
                    {isRepairing && (
                        <div className="absolute inset-2 z-10 rounded-lg bg-white/75 dark:bg-gray-900/75 backdrop-blur-[2px] flex flex-col items-center justify-center gap-2 text-indigo-900 dark:text-indigo-200">
                            <div className="w-7 h-7 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" aria-hidden="true"></div>
                            <span className="text-xs font-semibold">
                                取得済みMCPデータからダッシュボードを再レンダリングしています...
                            </span>
                        </div>
                    )}
                    <iframe
                        ref={iframeRef}
                        onLoad={updateHeight}
                        srcDoc={preparedCode}
                        className={`w-full rounded-lg border border-gray-200 dark:border-gray-800 bg-white transition-all ${isExpanded ? 'h-[800px]' : 'min-h-[500px] h-[520px]'}`}
                        sandbox="allow-scripts allow-same-origin allow-popups allow-modals allow-forms allow-downloads"
                        title="GenUI Preview"
                    />
                </div>
            ) : (
                <pre className="p-4 bg-gray-900 text-gray-100 text-xs overflow-x-auto m-0">
                    <code>{code}</code>
                </pre>
            )}
        </div>
    );
};

export default React.memo(HtmlPreviewCodeBlock);
