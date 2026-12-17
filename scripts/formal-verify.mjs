#!/usr/bin/env node
/**
 * formal-verify.mjs — Cross-Model 形式検証スイート
 *
 * 実行: `node scripts/formal-verify.mjs` または `npm run verify:formal`
 *   --verbose : 被検査モジュールのログを抑制せず表示
 *
 * Model Check 1: ウィンドウ操作 × 非同期タスク × ZTA トークンの有限状態空間 BFS 網羅モデル検査
 *                (S1 Window Mutation Preservation / S2 Zero MCP Re-Query / L1 Silent Refresh Liveness)
 *                + Window.jsx / WindowManager.jsx / McpChat.jsx / main.jsx / mcpChat.cjs の構造アサーション（モデル前提の実コード紐付け）
 * Model Check 2: Capability × UI ボタン可視性 2^5 = 32 状態真理値表（実コンポーネントの SSR レンダリング）+ 固定文言除去スキャン
 * Model Check 3: promptClassifier.js 実インポートによる健全性・完全性・決定性・冪等性（実 DB クイックプロンプト標本）
 * Model Check 4: knowledgeMcp.cjs 実エクスポート × インメモリ SQLite による保存則・Know-Who 整合性・ZTA 認証・RBAC 非干渉性
 * Model Check 5: 実 SQLite + 実ルーターでのタスク状態遷移統合スモーク（作成→チェックポイント→/active→/resume）
 *
 * 失敗が 1 件でもあれば exit code 1。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const CORE = path.resolve(process.env.EA_CORE_DIR || path.join(ROOT, '..', 'EmployeeAgent-Core'));
const VERBOSE = process.argv.includes('--verbose');

// ============================================================================
// 共通ユーティリティ
// ============================================================================
class VerificationError extends Error {}
let assertionCount = 0;
function check(cond, message) {
    assertionCount += 1;
    if (!cond) throw new VerificationError(message);
}
function readText(p) {
    if (!fs.existsSync(p)) throw new VerificationError(`ファイルが見つかりません: ${p}`);
    return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}
/** トップレベル関数（`function name(` / `const name = (`）の本体を列0の閉じ括弧まで抽出 */
function extractTopLevelBlock(src, name) {
    const re = new RegExp(`(^|\\n)(?:async\\s+)?(?:function\\s+${name}\\s*\\(|const\\s+${name}\\s*=)`);
    const m = re.exec(src);
    if (!m) throw new VerificationError(`関数 ${name} がソースに見つかりません`);
    const start = m.index + m[1].length;
    const endRe = /\n\};?\n/g;
    endRe.lastIndex = start;
    const e = endRe.exec(src);
    return src.slice(start, e ? e.index + e[0].length : src.length);
}
/** JS/JSX のコメント（行コメント・ブロックコメント・JSX {/* *\/}）を除去した「コードのみ」のテキストを返す */
function stripJsComments(src) {
    return src
        .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}
function countOccurrences(haystack, needle) {
    let n = 0, i = 0;
    while ((i = haystack.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
    return n;
}
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const captured = [];
const originalConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info };
function muteConsole() {
    if (VERBOSE) return;
    const sink = (...args) => { captured.push(args.map(a => (typeof a === 'string' ? a : (a && a.message) || String(a))).join(' ')); };
    console.log = sink; console.warn = sink; console.error = sink; console.info = sink;
}
function restoreConsole() { Object.assign(console, originalConsole); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ============================================================================
// Model Check 1: 有限状態空間 BFS モデル検査
// ============================================================================
const MC1 = {
    R: 2,          // ForceReload（iframe 再生成）回数上限
    F: 2,          // 障害注入（合成エラー / Sandbox 描画エラー）回数上限
    A: 4,          // トークン経年（Valid→ExpiringSoon→Expired）ステップ上限
    N: 2           // Stage 1 で必要な MCP データクエリ数
};
const WIN = ['normal', 'maximized', 'minimized'];
const PHASES = ['idle', 'pending', 'fetching_data', 'data_fetched', 'synthesizing', 'synth_error', 'completed', 'render_error'];
const ACTIVE_PHASES = new Set(['pending', 'fetching_data', 'data_fetched', 'synthesizing']); // = status IN ('pending','running')
const TOK = ['Valid', 'ExpiringSoon', 'Expired', 'Refreshing'];
const tokUsable = (t) => t === 'Valid' || t === 'ExpiringSoon';

/** McpChat.jsx の sessionStorage スナップショット（sKnown/sHist/sObs）と一致しているか */
function storageSynced(s) {
    return !s.mounted || (s.known === s.sKnown && s.hist === s.sHist && s.obs === s.sObs);
}
function keyOf(s) {
    return [s.win, s.epoch, s.phase, +s.cp, s.q, s.tok, +s.mounted, +s.known, +s.hist, +s.obs,
        +s.sKnown, +s.sHist, +s.sObs, s.sends, s.qAtCp, s.faults, s.aging, s.resumes].join('|');
}
function isGoal(s) {
    return s.phase === 'completed' && s.obs && s.known && s.hist && s.mounted;
}

/**
 * 遷移関係。kind: 'progress'（システム／ユーザーの前進動作、弱公平性を仮定）| 'env'（環境・敵対的操作）
 * 各遷移の前提は MC1 構造アサーション（実コード）で裏付ける。
 */
function successors(s) {
    const out = [];
    const add = (label, kind, patch) => out.push({ label, kind, t: { ...s, ...patch } });

    // ---- ウィンドウ操作（env）: Window.jsx は単一ツリー・display:none 最小化 → React 状態/iframe を保持
    if (s.win === 'normal') add('Maximize', 'env', { win: 'maximized' });
    if (s.win === 'normal' || s.win === 'maximized') add('Minimize', 'env', { win: 'minimized' });
    if (s.win === 'maximized' || s.win === 'minimized') add('Restore', 'env', { win: 'normal' });

    // ---- ForceReload（env）: iframe 再生成 → メモリ消失、トークンも再取得が必要
    if (s.epoch < MC1.R) {
        add('ForceReload', 'env', { epoch: s.epoch + 1, mounted: false, known: false, hist: false, obs: false, tok: 'Refreshing' });
    }

    // ---- クライアント（progress）
    if (!s.mounted) {
        // useState 初期化子 readPersistedChatState(storageKey) による復元
        add('MountHydrateFromStorage', 'progress', { mounted: true, known: s.sKnown, hist: s.sHist, obs: s.sObs });
    }
    if (s.mounted && !storageSynced(s)) {
        // useEffect(writePersistedChatState, [messages, currentTaskId, ...])
        add('PersistToSessionStorage', 'progress', { sKnown: s.known, sHist: s.hist, sObs: s.obs });
    }
    if (s.mounted && !s.known && ACTIVE_PHASES.has(s.phase) && tokUsable(s.tok)) {
        // recoverActiveTask(): GET /api/mcp/tasks/active → prompt 復元 + setCurrentTaskId
        add('RecoverActiveTask', 'progress', { known: true, hist: true, obs: false });
    }
    if (s.phase === 'idle' && s.mounted && s.sends === 0 && tokUsable(s.tok)) {
        add('SendPrompt', 'progress', { phase: 'pending', known: true, hist: true, sends: 1 });
    }
    if (s.mounted && s.known && !s.obs && (s.phase === 'completed' || s.phase === 'synth_error' || s.phase === 'render_error') && tokUsable(s.tok)) {
        // GET /api/mcp/tasks/:taskId ポーリング（最小化中も display:none で継続）。
        // render_error はクライアント側描画失敗であり、サーバー上のタスクは completed のため再取得で観測可能。
        add('ObserveTaskResult', 'progress', { obs: true });
    }
    if (s.mounted && s.known && s.obs && s.cp && (s.phase === 'synth_error' || s.phase === 'render_error') && tokUsable(s.tok)) {
        // POST /api/mcp/tasks/:taskId/resume → 新 taskId（data.taskId）、Stage 2 のみ
        add('ResumeFromCheckpoint', 'progress', { phase: 'synthesizing', obs: false, sKnown: false, sObs: false, resumes: s.resumes + 1 });
    }

    // ---- ZTA トークン
    if (s.tok === 'Valid' && s.aging < MC1.A) add('TokenAging', 'env', { tok: 'ExpiringSoon', aging: s.aging + 1 });
    if (s.tok === 'ExpiringSoon' && s.aging < MC1.A) add('TokenAging', 'env', { tok: 'Expired', aging: s.aging + 1 });
    if (s.tok === 'ExpiringSoon' || s.tok === 'Expired') add('SilentRefreshRequest', 'progress', { tok: 'Refreshing' }); // REQUEST_A2A_TOKEN（401 時は 1 回リトライ）
    if (s.tok === 'Refreshing') add('SilentRefreshGrant', 'progress', { tok: 'Valid' });                              // ZTA_AUTH_TOKEN 受信

    // ---- サーバー（progress）。仮定 A-T1: レイテンシ律速の段（MCP/LLM）は taskId の永続化（sKnown）後にのみ完了
    if (s.phase === 'pending') add('ServerStart', 'progress', { phase: 'fetching_data' });
    if (s.sKnown) {
        if (s.phase === 'fetching_data' && s.q < MC1.N) add('McpQuery', 'progress', { q: s.q + 1 });
        if (s.phase === 'fetching_data' && s.q === MC1.N) add('SaveCheckpoint', 'progress', { phase: 'data_fetched', cp: true, qAtCp: s.q });
        if (s.phase === 'data_fetched') add('StartSynthesis', 'progress', { phase: 'synthesizing' });
        if (s.phase === 'synthesizing') add('SynthesisDone', 'progress', { phase: 'completed' });
        if (s.phase === 'synthesizing' && s.faults < MC1.F) add('SynthesisFault', 'env', { phase: 'synth_error', faults: s.faults + 1 });
    }
    if (s.phase === 'completed' && s.obs && s.faults < MC1.F) add('SandboxRenderFault', 'env', { phase: 'render_error', faults: s.faults + 1 });
    return out;
}

/** 順位関数（辞書式）。env は非増加、progress は厳密減少であることを全辺で検査 → 弱公平性下の AF Goal */
function rank(s) {
    const serverMeasure = ({
        idle: 20, pending: 13, fetching_data: 10 + (MC1.N - s.q), data_fetched: 6,
        synthesizing: 4, synth_error: 5, render_error: 5, completed: 0
    })[s.phase];
    const tokRank = { Valid: 0, Refreshing: 1, ExpiringSoon: 2, Expired: 3 }[s.tok];
    const clientMeasure = (s.mounted ? 0 : 4) + (s.known ? 0 : 2) + (s.hist ? 0 : 2) + (s.obs ? 0 : 2) + (storageSynced(s) ? 0 : 1) + tokRank;
    return [MC1.F - s.faults, MC1.R - s.epoch, MC1.A - s.aging, serverMeasure, clientMeasure];
}
function cmpRank(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return 0;
}

function mc1StructuralAssertions() {
    const win = stripJsComments(readText(path.join(CORE, 'src/components/Window.jsx')));
    const wm = readText(path.join(CORE, 'src/components/WindowManager.jsx'));
    const chat = readText(path.join(ROOT, 'src/apps/McpChat.jsx'));
    const main = readText(path.join(ROOT, 'src/main.jsx'));
    const server = readText(path.join(ROOT, 'server/routes/mcpChat.cjs'));
    const runner = readText(path.join(ROOT, 'server/claudeRunner.cjs'));
    const premises = [];
    const P = (id, desc, cond) => { check(cond, `[MC1 前提 ${id}] ${desc}`); premises.push(id); };

    // P1: Window.jsx 単一ツリー（Maximize/Restore/Minimize でアンマウントしない）
    P('P1a', 'Window.jsx に <Draggable> がちょうど1つ', countOccurrences(win, '<Draggable') === 1);
    P('P1b', 'Window.jsx に <Resizable> がちょうど1つ', countOccurrences(win, '<Resizable') === 1);
    P('P1c', 'Window.jsx の {children} 描画は1箇所のみ', countOccurrences(win, '{children}') === 1);
    P('P1d', '最小化時の早期 return（アンマウント）が無い', !/if\s*\(\s*!?\s*(minimized|isMinimized)\s*\)\s*\{?\s*return/.test(win));
    P('P1e', '最大化時の別ツリー return が無い', !/if\s*\(\s*isMaximized\s*\)\s*\{?\s*return\s*[(<]/.test(win));
    P('P1f', "最小化は display: minimized ? 'none' による非表示", /display:\s*minimized\s*\?\s*'none'/.test(win));
    P('P1g', 'コンポーネントのトップレベル return はツリー1つのみ (return null 無し)', !/return\s+null\s*;/.test(win));
    // P2: WindowManager は最小化ウィンドウもマウント維持・安定 key
    P('P2a', 'WindowManager は windows.map で全ウィンドウを描画', /windows\.map\(/.test(wm));
    P('P2b', 'WindowManager は minimized でフィルタしない', !/windows\.filter\([^)]*minimized/.test(wm));
    P('P2c', 'WindowManager の key は win.id（安定）', /key=\{win\.id\}/.test(wm));
    // P3: sessionStorage 同期
    P('P3a', 'McpChat 永続化 useEffect が messages/currentTaskId を依存配列に含む',
        /writePersistedChatState\(storageKey,[\s\S]{0,400}\}, \[storageKey, messages, currentTaskId[^\]]*\]\)/.test(chat));
    P('P3b', 'McpChat 初期状態は readPersistedChatState から復元', /initialPersistedRef[\s\S]{0,200}readPersistedChatState/.test(chat));
    // P4: /active による実行中タスク自動復帰（プロンプト再送なし）
    P('P4a', "recoverActiveTask が GET /api/mcp/tasks/active を呼ぶ", chat.includes("fetch('/api/mcp/tasks/active')"));
    P('P4b', 'activeTask.prompt を履歴に復元し再送信しない', /activeTask\.prompt[\s\S]{0,600}setCurrentTaskId\(activeTask\.taskId\)/.test(chat));
    const activeHandler = extractTopLevelBlock(server, 'getActiveTaskHandler');
    P('P4c', "/active は status IN ('pending','running') を返す（ACTIVE 集合）", activeHandler.includes("status IN ('pending', 'running')"));
    P('P4d', 'ルート順序: /tasks/active・/active が /:taskId より前', (() => {
        const iActive = server.indexOf("router.get('/active'");
        const iTasksActive = server.indexOf("router.get('/tasks/active'");
        const iParam = server.indexOf("router.get('/:taskId'");
        const iTasksParam = server.indexOf("router.get('/tasks/:taskId'");
        return iActive > 0 && iTasksActive > 0 && iActive < iParam && iTasksActive < iTasksParam;
    })());
    // P5: Resume の契約（新 taskId 採用）と MCP 再クエリ無し
    P('P5a', 'McpChat は /resume 応答の data.taskId を採用', /\/resume`[\s\S]{0,1200}setCurrentTaskId\(data\.taskId\)/.test(chat));
    const synth = extractTopLevelBlock(server, 'executeMcpSynthesisFromCheckpoint');
    P('P5b', 'executeMcpSynthesisFromCheckpoint は fetchMcpTools を呼ばない', !synth.includes('fetchMcpTools'));
    P('P5c', 'executeMcpSynthesisFromCheckpoint は callMcpToolViaCore を呼ばない', !synth.includes('callMcpToolViaCore'));
    P('P5d', 'Stage 2 合成リクエストに tools/functionDeclarations が無い', !/\btools\s*:/.test(synth) && !synth.includes('functionDeclarations'));
    const resumeClaude = extractTopLevelBlock(runner, 'resumeClaudeMcpSynthesis');
    P('P5e', 'resumeClaudeMcpSynthesis の API ペイロードに tools が無い', !/\btools\s*:/.test(resumeClaude));
    const resumeHandler = extractTopLevelBlock(server, 'resumeTaskHandler');
    P('P5f', 'resume はチェックポイント無しで 400', /checkpointArtifacts\.length === 0[\s\S]{0,200}status\(400\)/.test(resumeHandler));
    P('P5g', 'resume は実行中の親に 409（二重合成防止）', resumeHandler.includes('status(409)'));
    // P6: ZTA サイレントリフレッシュ
    P('P6a', 'main.jsx が REQUEST_A2A_TOKEN を親へ要求', main.includes("type: 'REQUEST_A2A_TOKEN'"));
    P('P6b', 'main.jsx が ZTA_AUTH_TOKEN を受理', main.includes("msg.type === 'ZTA_AUTH_TOKEN'"));
    P('P6c', 'main.jsx は event.origin を検証', /event\.origin\s*!==\s*window\.location\.origin/.test(main));
    P('P6d', 'main.jsx は event.source === window.parent を検証', /event\.source\s*!==\s*window\.parent/.test(main));
    P('P6e', 'main.jsx は 401 時にリフレッシュして再試行', /response\.status === 401/.test(main));
    return premises;
}

function runMc1() {
    const premises = mc1StructuralAssertions();
    const init = {
        win: 'normal', epoch: 0, phase: 'idle', cp: false, q: 0, tok: 'Valid', mounted: true,
        known: false, hist: false, obs: false, sKnown: false, sHist: false, sObs: false,
        sends: 0, qAtCp: -1, faults: 0, aging: 0, resumes: 0
    };
    const states = [];
    const index = new Map();
    const edges = []; // [from, to, label, kind]
    const intern = (s) => {
        const k = keyOf(s);
        let id = index.get(k);
        if (id === undefined) { id = states.length; index.set(k, id); states.push(s); queue.push(id); }
        return id;
    };
    const queue = [];
    intern(init);
    let head = 0;
    let maxDepth = 0;
    const depth = [0];
    while (head < queue.length) {
        const id = queue[head++];
        const s = states[id];
        for (const { label, kind, t } of successors(s)) {
            const before = states.length;
            const tid = intern(t);
            if (states.length > before) depth[tid] = depth[id] + 1;
            if (depth[tid] > maxDepth) maxDepth = depth[tid];
            edges.push([id, tid, label, kind]);
        }
    }
    const n = states.length;
    const outProgress = new Array(n).fill(0);
    const progLabels = Array.from({ length: n }, () => new Set());
    const rev = Array.from({ length: n }, () => []);
    for (const [f, t, label, kind] of edges) {
        rev[t].push([f, label, kind]);
        if (kind === 'progress') { outProgress[f]++; progLabels[f].add(label); }
    }
    const backward = (targetPred, edgeFilter = () => true) => {
        const seen = new Uint8Array(n);
        const q = [];
        for (let i = 0; i < n; i++) if (targetPred(states[i])) { seen[i] = 1; q.push(i); }
        let h = 0;
        while (h < q.length) {
            const v = q[h++];
            for (const [f, label, kind] of rev[v]) if (!seen[f] && edgeFilter(label, kind)) { seen[f] = 1; q.push(f); }
        }
        return seen;
    };

    // --- 安全性: 到達可能全状態の不変条件
    let goalStates = 0, deadlocks = 0;
    const deadlockSamples = [];
    for (let i = 0; i < n; i++) {
        const s = states[i];
        if (isGoal(s)) goalStates++;
        else if (outProgress[i] === 0) { deadlocks++; if (deadlockSamples.length < 3) deadlockSamples.push(JSON.stringify(s)); }
        check(s.sends <= 1, `[S1] プロンプト再送信が発生: ${keyOf(s)}`);
        check(!(s.sends === 1 && s.phase === 'idle'), `[S1] 送信後に idle へ逆行: ${keyOf(s)}`);
        check(!s.cp || (s.q === s.qAtCp && s.q === MC1.N), `[S2] チェックポイント後に mcpQueryCount が変化: ${keyOf(s)}`);
        check(!s.known || s.hist || !s.mounted, `[S1] taskId 保持中にメッセージ履歴欠落: ${keyOf(s)}`);
    }
    check(deadlocks === 0, `[L1/S1] デッドロック状態 ${deadlocks} 件 例: ${deadlockSamples.join(' ; ')}`);
    check(goalStates > 0, 'Goal（completed）状態が到達不能');

    // --- S1: ウィンドウ操作はタスク/履歴/クエリ/トークン状態を一切変更しない & 前進可能遷移集合を保存
    const PRESERVED = ['epoch', 'phase', 'cp', 'q', 'tok', 'mounted', 'known', 'hist', 'obs', 'sKnown', 'sHist', 'sObs', 'sends', 'qAtCp', 'faults', 'aging', 'resumes'];
    let windowEdges = 0, reloadEdges = 0, resumeEdges = 0, queryEdgesAfterResume = 0;
    let rankChecked = 0;
    for (const [f, t, label, kind] of edges) {
        const a = states[f], b = states[t];
        if (label === 'Maximize' || label === 'Restore' || label === 'Minimize') {
            windowEdges++;
            for (const k of PRESERVED) check(a[k] === b[k], `[S1] ${label} が ${k} を変更: ${keyOf(a)} -> ${keyOf(b)}`);
            const la = [...progLabels[f]].sort().join(','), lb = [...progLabels[t]].sort().join(',');
            check(la === lb, `[S1] ${label} が前進遷移の有効性を変更（公平性破壊）: {${la}} -> {${lb}}`);
        }
        if (label === 'ForceReload') reloadEdges++;
        if (label === 'ResumeFromCheckpoint') {
            resumeEdges++;
            check(b.q === a.q && a.cp, `[S2] Resume で mcpQueryCount が変化 / チェックポイント無し Resume`);
        }
        // 順位関数: progress は厳密減少（予算成分は不変）、env は非増加
        const ra = rank(a), rb = rank(b);
        const c = cmpRank(rb, ra);
        if (kind === 'progress') {
            check(ra[0] === rb[0] && ra[1] === rb[1] && ra[2] === rb[2], `[L1] progress 遷移 ${label} が環境予算を消費`);
            check(c < 0, `[L1] progress 遷移 ${label} が順位関数を減少させない: [${ra}] -> [${rb}]`);
        } else {
            check(c <= 0, `[L1] env 遷移 ${label} が順位関数を増加: [${ra}] -> [${rb}]`);
        }
        rankChecked++;
    }

    // --- S2: Resume 後の到達閉包で MCP クエリ遷移が 0 件、かつ完了到達可能
    const fwd = Array.from({ length: n }, () => []);
    for (const [f, t, label] of edges) fwd[f].push([t, label]);
    const postResume = new Uint8Array(n);
    const q2 = [];
    for (const [f, t, label] of edges) if (label === 'ResumeFromCheckpoint' && !postResume[t]) { postResume[t] = 1; q2.push(t); }
    let h2 = 0;
    while (h2 < q2.length) {
        const v = q2[h2++];
        for (const [t, label] of fwd[v]) {
            if (label === 'McpQuery') queryEdgesAfterResume++;
            if (!postResume[t]) { postResume[t] = 1; q2.push(t); }
        }
    }
    let postResumeStates = 0;
    for (let i = 0; i < n; i++) if (postResume[i]) { postResumeStates++; check(states[i].q === MC1.N, '[S2] Resume 後に mcpQueryCount 増分 ≠ 0'); }
    check(queryEdgesAfterResume === 0, `[S2] Resume 後に McpQuery 遷移が ${queryEdgesAfterResume} 件存在`);
    check(resumeEdges > 0, '[S2] Resume 遷移が到達不能（モデルが空虚）');

    // --- AG EF Goal（送信遷移を使わずに）: 全到達状態から completed へ到達可能
    const canReachGoalNoResend = backward(isGoal, (label) => label !== 'SendPrompt');
    let sentStates = 0;
    for (let i = 0; i < n; i++) {
        if (states[i].sends === 1) {
            sentStates++;
            check(canReachGoalNoResend[i] === 1, `[S1] プロンプト再送信なしで completed に到達不能: ${keyOf(states[i])}`);
        }
    }
    const canReachGoal = backward(isGoal);
    for (let i = 0; i < n; i++) check(canReachGoal[i] === 1, `[L1] completed へ到達不能な状態: ${keyOf(states[i])}`);

    // --- L1: ExpiringSoon/Expired/Refreshing の全状態から progress 遷移のみで Valid に到達
    const toValid = backward((s) => s.tok === 'Valid', (_l, kind) => kind === 'progress');
    let tokenStressStates = 0;
    for (let i = 0; i < n; i++) {
        if (states[i].tok !== 'Valid') {
            tokenStressStates++;
            check(toValid[i] === 1, `[L1] トークンがサイレントリフレッシュで回復不能: ${keyOf(states[i])}`);
        }
    }
    const postReload = states.filter(s => s.epoch > 0).length;
    const unsyncedReachable = states.filter(s => !storageSynced(s)).length;
    const recoveredViaActive = edges.filter(e => e[2] === 'RecoverActiveTask').length;
    check(recoveredViaActive > 0, '[S1] /active 復帰経路が到達不能（モデルが空虚）');

    return {
        premises: premises.length,
        states: n,
        transitions: edges.length,
        maxDepth,
        goalStates,
        deadlocks,
        windowEdges,
        reloadEdges,
        resumeEdges,
        postResumeStates,
        queryEdgesAfterResume,
        sentStates,
        tokenStressStates,
        postReloadStates: postReload,
        unsyncedStates: unsyncedReachable,
        recoverActiveEdges: recoveredViaActive,
        rankChecked,
        bounds: { ...MC1 }
    };
}

// ============================================================================
// Model Check 2: Capability × UI ボタン可視性 真理値表（実コンポーネント SSR）
// ============================================================================
async function runMc2() {
    const esbuild = await import('esbuild');
    const chatPath = path.join(ROOT, 'src/apps/McpChat.jsx');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-formal-mc2-'));
    const outFile = path.join(tmpDir, 'mc2-bundle.mjs');
    const entry = `
        export { ChatMessageItem, hasHtmlPreviewBlock } from ${JSON.stringify(chatPath)};
        export { default as HtmlPreviewCodeBlock } from ${JSON.stringify(path.join(ROOT, 'src/components/HtmlPreviewCodeBlock.jsx'))};
        export { createElement } from 'react';
        export { renderToStaticMarkup } from 'react-dom/server';
    `;
    try {
        await esbuild.build({
            stdin: { contents: entry, resolveDir: ROOT, loader: 'js' },
            bundle: true,
            platform: 'node',
            format: 'esm',
            outfile: outFile,
            write: true,
            logLevel: 'silent',
            jsx: 'automatic',
            loader: { '.js': 'jsx', '.jsx': 'jsx', '.css': 'empty' },
            define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{"MODE":"production","DEV":false,"PROD":true,"BASE_URL":"/"}' },
            banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
            plugins: [{
                name: 'expose-internal-for-verification',
                setup(build) {
                    build.onLoad({ filter: /McpChat\.jsx$/ }, async (args) => ({
                        contents: fs.readFileSync(args.path, 'utf8') + '\nexport { ChatMessageItem, hasHtmlPreviewBlock };\n',
                        loader: 'jsx'
                    }));
                }
            }]
        });
        const mod = await import(pathToFileURL(outFile).href);
        const { ChatMessageItem, createElement, renderToStaticMarkup } = mod;
        check(typeof ChatMessageItem === 'object' || typeof ChatMessageItem === 'function', 'ChatMessageItem を取得できない');

        const htmlText = '分析結果は以下の通りです。\n\n```html\n<!DOCTYPE html><html><head><title>KPI Board</title></head><body><h1>KPI</h1><div id="c"></div></body></html>\n```\n';
        const plainText = '通常の分析回答です。\n\n| 指標 | 値 |\n|---|---|\n| 売上 | 100 |\n';
        const SAVE = '<span>ナレッジに保存</span>';
        const LIVE = '<span>Live解説</span>';
        const DESK = '<span>デスクトップで開く</span>';
        const REPAIR = '<span>再構築</span>';
        let rows = 0;
        const table = [];
        for (let bits = 0; bits < 32; bits++) {
            const K = !!(bits & 1), L = !!(bits & 2), D = !!(bits & 4), O = !!(bits & 8), H = !!(bits & 16);
            const capabilities = [K && 'capability:knowledge-store', L && 'capability:live-concierge', D && 'capability:desktop-browser'].filter(Boolean);
            const noop = () => {};
            const markup = renderToStaticMarkup(createElement(ChatMessageItem, {
                msg: { id: `m-${bits}`, role: 'model', text: H ? htmlText : plainText, taskId: 'task-mc2' },
                index: 1,
                isCopied: false,
                onCopy: noop,
                onReuse: noop,
                onSaveToKnowledge: noop,
                hasKnowledgeStoreCapability: capabilities.includes('capability:knowledge-store'),
                capabilities,
                isRepairing: false,
                onRequestRepair: noop,
                onResumeFromCheckpoint: noop,
                isLoading: false,
                onOpen: O ? noop : undefined
            }));
            const got = { save: countOccurrences(markup, SAVE), live: countOccurrences(markup, LIVE), desk: countOccurrences(markup, DESK), repair: countOccurrences(markup, REPAIR) };
            const exp = { save: K ? 1 : 0, live: (H && L && O) ? 1 : 0, desk: (H && D && O) ? 1 : 0, repair: H ? 1 : 0 };
            const label = `K=${+K} L=${+L} D=${+D} O=${+O} H=${+H}`;
            check(got.live === exp.live, `[MC2] Live解説ボタン数不一致 (${label}): ${got.live} ≠ ${exp.live}`);
            check(got.desk === exp.desk, `[MC2] デスクトップで開くボタン数不一致 (${label}): ${got.desk} ≠ ${exp.desk}`);
            check(got.save === exp.save, `[MC2] ナレッジ保存ボタン数不一致・重複 (${label}): ${got.save} ≠ ${exp.save}`);
            check(got.repair === exp.repair, `[MC2] 再構築ボタン数不一致 (${label}): ${got.repair} ≠ ${exp.repair}`);
            check(!L ? got.live === 0 : true, `[MC2] live-concierge 未保持で Live解説 出力 (${label})`);
            check(!D ? got.desk === 0 : true, `[MC2] desktop-browser 未保持で デスクトップで開く 出力 (${label})`);
            check(got.save <= 1, `[MC2] 保存ボタン重複 (${label})`);
            if (H && K) check(markup.indexOf(SAVE) < markup.indexOf('<iframe') || !markup.includes('<iframe'), `[MC2] HTML ブロック時の保存ボタン位置がブロックツールバー外 (${label})`);
            table.push({ label, ...got });
            rows++;
        }

        // 固定文言・強制選択の除去スキャン（src 全体）
        const srcFiles = [];
        const walk = (dir) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) walk(p);
                else if (/\.(jsx?|mjs|cjs|tsx?)$/.test(e.name)) srcFiles.push(p);
            }
        };
        walk(path.join(ROOT, 'src'));
        let scanned = 0;
        for (const f of srcFiles) {
            const t = readText(f);
            scanned++;
            check(!t.includes('経営会議ブリーフィング（ナレッジ）に登録'), `[MC2] 固定文言「経営会議ブリーフィング（ナレッジ）に登録」が残存: ${path.relative(ROOT, f)}`);
            check(!/['"`]デジ庁['"`]/.test(t), `[MC2] 'デジ庁' の強制選択リテラルが残存: ${path.relative(ROOT, f)}`);
        }
        const modal = readText(path.join(ROOT, 'src/components/SaveToKnowledgeModal.jsx'));
        check(/model_name:\s*modelName/.test(modal), '[MC2] SaveToKnowledgeModal が model_name をペイロードに含めない');
        const hp = readText(path.join(ROOT, 'src/components/HtmlPreviewCodeBlock.jsx'));
        check(/event\.source\s*!==?\s*iframeRef\.current\?\.contentWindow|event\.source\s*===\s*iframeRef\.current\?\.contentWindow/.test(hp), '[MC2] Sandbox エラー postMessage の event.source 検証が無い');
        const mcSrc = readText(path.join(ROOT, 'src/apps/McpChat.jsx'));
        check(/handleResetAndRefresh/.test(mcSrc), '[MC2] McpChat.jsx に更新・初期化ハンドラ（handleResetAndRefresh）が無い');
        return { truthTableRows: rows, srcFilesScanned: scanned, sample: table.filter((_, i) => [0, 15, 16, 31].includes(i)) };
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

// ============================================================================
// Model Check 3: パイプライン × 定型プロンプト連動の集合論的検証
// ============================================================================
const FALLBACK_DB_PROMPTS = [
    { label: '利用可能なツール', prompt: '利用可能なツール一覧を表示してください。' },
    { label: 'Authorごとの月別投稿数', prompt: 'ナレッジベースのAuthorごとの月別投稿数を教えてください' },
    { label: '記事トークン数', prompt: 'ナレッジベースの記事ごとのトークン数を教えてください' },
    { label: 'トークン数のクロス集計', prompt: '月別と著者別のインプットトークンとアウトプットトークンをクロス集計して表にして' },
    { label: 'AppRunnerメトリクス', prompt: 'AppRunnerの最新メトリクスを教えてください' },
    { label: 'Docker一覧', prompt: 'Dockerのコンテナ一覧を取得して表にまとめてください' },
    { label: '行政手続・ライフイベント別デジタル化ダッシュボード', prompt: 'デジタル庁の行政手続等の棚卸調査データ（procedures-survey-r7）を分析し、summarize_records ツールを用いて集計してください' },
    { label: '紙原本（戸籍・住民票）添付義務の手続き分析', prompt: 'summarize_records や query_records を用いて、添付書類の撤廃状況を集計してください。' },
    { label: '2025年阪神タイガース優勝の立役者', prompt: 'MariaDBの「打者成績（batting_stats）」および「投手成績（pitching_stats）」から比較してください' },
    { label: '2026年日本シリーズ（ソフトバンクvsDeNA）戦力徹底比較', prompt: 'MariaDBの「打者成績（batting_stats）」、「対戦データ（games）」から分析してください' },
    { label: 'Gemma4推論', prompt: 'ローカルのGemma4で推論してください' },
    { label: '投手部門最優秀選手候補', prompt: 'NPB の投手成績から最優秀選手候補を挙げてください' }
];
/** 意味論的オラクル（ラベルからの期待ドメイン） */
function oracleDomain(label) {
    if (/Aurora\/RDS/.test(label)) return 'aurora_rds';
    if (/デジタル|行政手続|紙原本/.test(label)) return 'digital_agency';
    if (/タイガース|打者|投手|日本シリーズ|セパ/.test(label)) return 'npb_baseball';
    if (/Gemma/i.test(label)) return 'local_ai';
    if (/Author|トークン|Know-Who|記事/.test(label)) return 'knowledge_base';
    if (/利用可能なツール|AppRunner|Docker/.test(label)) return 'general';
    return null;
}
async function loadDbQuickPrompts() {
    const dbFile = path.join(CORE, 'data/database.sqlite');
    if (!fs.existsSync(dbFile)) return { source: 'fallback(seed)', prompts: FALLBACK_DB_PROMPTS };
    try {
        const req = createRequire(path.join(CORE, 'server/db_sqlite.cjs'));
        const sqlite3 = req('sqlite3');
        const rows = await new Promise((resolve, reject) => {
            const d = new sqlite3.Database(dbFile, sqlite3.OPEN_READONLY, (err) => {
                if (err) return reject(err);
                d.all("SELECT value FROM settings WHERE key = 'MCP_QUICK_PROMPTS'", [], (e, r) => { d.close(); e ? reject(e) : resolve(r); });
            });
        });
        const arr = rows && rows[0] ? JSON.parse(rows[0].value) : [];
        if (Array.isArray(arr) && arr.length) return { source: 'EmployeeAgent-Core/data/database.sqlite (read-only)', prompts: arr };
    } catch (e) { /* フォールバック */ }
    return { source: 'fallback(seed)', prompts: FALLBACK_DB_PROMPTS };
}
async function runMc3() {
    const pc = await import(pathToFileURL(path.join(ROOT, 'src/utils/promptClassifier.js')).href);
    const { buildMergedQuickPrompts, filterPromptsForDomain, inferPromptDomain, normalizePromptDomain, AURORA_RDS_QUICK_PROMPTS, KNOWLEDGE_BASE_ANALYTICS_PROMPTS } = pc;
    const { source, prompts: dbPrompts } = await loadDbQuickPrompts();
    const adversarial = [
        { label: 'records 部分一致耐性', prompt: 'summarize_records と query_records で dashboards と cards を集計' },
        { label: '明示ドメイン(alias npb)', prompt: '任意', domain: 'NPB' },
        { label: '明示ドメイン(Knowledge Base)', prompt: '任意', domain: 'Knowledge Base' },
        { label: 'カテゴリ(hr)', prompt: '任意', category: 'hr' },
        { label: '明示ドメイン(workspace)', prompt: '任意', domain: 'workspace' },
        { label: '売上見込み', prompt: '今期の売上予実と受注達成率を分析' },
        { label: '人事異動', prompt: '社員の異動と組織図を可視化' },
        { label: 'Aurora/RDS 手動', prompt: 'Aurora の IAM 認証で接続確認' }
    ];
    const results = {};
    let checks0 = assertionCount;
    // Single Source of Truth Invariant: デフォルト呼び出しでは System Settings 由来配列に無いプロンプトを混入しない
    check(buildMergedQuickPrompts([]).length === 0, '[MC3] 空設定時に組み込みプロンプトが混入している');
    const customSubset = [
        { label: 'カスタム1', prompt: 'ナレッジベースの記事ごとのトークン数を教えてください' },
        { label: 'カスタム2', prompt: '利用可能なツール一覧を表示してください。' }
    ];
    const syncedLabels = buildMergedQuickPrompts(customSubset).map(p => p.label);
    check(
        syncedLabels.length === 2 && syncedLabels[0] === 'カスタム1' && syncedLabels[1] === 'カスタム2',
        `[MC3] Single Source of Truth 違反: ${JSON.stringify(syncedLabels)}`
    );
    for (const auroraConnected of [false, true]) {
        const all = buildMergedQuickPrompts([...dbPrompts, ...adversarial], { includeBuiltIns: true, auroraConnected, hasKnowledgeDomain: true });
        const labels = all.map(p => p.label);
        check(new Set(labels).size === labels.length, '[MC3] マージ結果にラベル重複');
        const domains = Array.from(new Set(all.map(p => p.domain)));
        const selections = ['auto', ...domains.filter(d => d !== 'general'), 'npb', 'knowledge', 'rds', 'gemma', 'hr', 'Digital-Agency', 'google_workspace', 'sales_forecast'];
        // Completeness (auto)
        const autoList = filterPromptsForDomain(all, 'auto');
        check(autoList.length === all.length && autoList.every((p, i) => p.label === all[i].label), '[MC3] auto が全集合を被覆しない');
        for (const sel of selections) {
            if (sel === 'auto') continue;
            const d = normalizePromptDomain(sel) || sel;
            const out = filterPromptsForDomain(all, sel);
            // Soundness
            for (const p of out) check(p.domain === d || p.domain === 'general', `[MC3] Soundness 違反: ${sel} に ${p.label}(${p.domain})`);
            // Exact partition: {p | domain=d} ⊎ {general}
            const expected = all.filter(p => p.domain === d).concat(all.filter(p => p.domain === 'general'));
            check(out.length === expected.length && out.every((p, i) => p.label === expected[i].label), `[MC3] 分割/順序不一致: ${sel}`);
            // 冪等性 filter∘filter = filter
            const twice = filterPromptsForDomain(out, sel);
            check(JSON.stringify(twice) === JSON.stringify(out), `[MC3] filter の冪等性違反: ${sel}`);
        }
        // Completeness: 各固有プロンプトは対応ドメイン選択時に必ず含まれる
        for (const p of all) {
            if (p.domain === 'general') {
                for (const sel of selections) check(filterPromptsForDomain(all, sel).some(x => x.label === p.label), `[MC3] general プロンプト ${p.label} が ${sel} で欠落`);
            } else {
                check(filterPromptsForDomain(all, p.domain).some(x => x.label === p.label), `[MC3] Completeness 違反: ${p.label} が ${p.domain} で欠落`);
            }
            // 決定性・冪等性
            check(inferPromptDomain(p) === p.domain, `[MC3] 冪等性違反 classify(classify(p)) ≠ classify(p): ${p.label}`);
            const raw = [...dbPrompts, ...adversarial, ...AURORA_RDS_QUICK_PROMPTS, ...KNOWLEDGE_BASE_ANALYTICS_PROMPTS].find(x => (x.label || '').trim() === p.label);
            check(inferPromptDomain(raw) === inferPromptDomain(raw) && inferPromptDomain(raw) === p.domain, `[MC3] 決定性違反: ${p.label}`);
            // 意味論オラクル
            const exp = oracleDomain(p.label);
            if (exp) check(p.domain === exp, `[MC3] 誤分類: 「${p.label}」→ ${p.domain}（期待 ${exp}）`);
        }
        // 標本の明示ドメイン
        const byLabel = Object.fromEntries(all.map(p => [p.label, p.domain]));
        check(byLabel['records 部分一致耐性'] !== 'aurora_rds', '[MC3] "records" が rds に部分一致');
        check(byLabel['明示ドメイン(alias npb)'] === 'npb_baseball', '[MC3] alias npb 正規化失敗');
        check(byLabel['明示ドメイン(Knowledge Base)'] === 'knowledge_base', '[MC3] Knowledge Base 正規化失敗');
        check(byLabel['カテゴリ(hr)'] === 'hr_database', '[MC3] category hr 正規化失敗');
        check(byLabel['明示ドメイン(workspace)'] === 'google_workspace', '[MC3] workspace 正規化失敗');
        results[auroraConnected ? 'auroraConnected' : 'auroraDisconnected'] = { prompts: all.length, domains: domains.length, selections: selections.length };
        // 並び順非依存: aurora 接続有無でマージ集合（ラベル→ドメイン）が一致
        results[`map_${auroraConnected}`] = JSON.stringify(Object.entries(byLabel).sort());
    }
    check(results.map_false === results.map_true, '[MC3] auroraConnected の有無で分類結果が変化（非決定的）');
    // normalizePromptDomain の冪等性
    for (const a of ['npb', 'NPB', 'Knowledge Base', 'aurora-rds', 'hr', 'gemma', 'workspace', 'sales', 'general', 'unknown_domain']) {
        const n1 = normalizePromptDomain(a);
        check(normalizePromptDomain(n1) === n1, `[MC3] normalize の冪等性違反: ${a}`);
    }
    const digital = buildMergedQuickPrompts(dbPrompts).filter(p => p.domain === 'digital_agency').length;
    delete results.map_false; delete results.map_true;
    return { source, dbPrompts: dbPrompts.length, builtIns: AURORA_RDS_QUICK_PROMPTS.length + KNOWLEDGE_BASE_ANALYTICS_PROMPTS.length, adversarial: adversarial.length, digitalAgencyPrompts: digital, assertions: assertionCount - checks0, ...results };
}

// ============================================================================
// Model Check 4: ナレッジ分析の保存則・Know-Who・ZTA・RBAC 非干渉性
// ============================================================================
const PODS = { PUBLIC: null, EMPTY: '', SALES: 'pod-sales', HR: 'pod-hr-secret', EXEC: 'pod-exec-secret' };
const PRIVATE_PODS = [PODS.HR, PODS.EXEC];
const USERS = [
    { id: 1, name: 'Alice', role: 'admin' },
    { id: 2, name: 'Bob', role: 'user' },
    { id: 3, name: 'Carol', role: 'user' },
    { id: 4, name: 'Dave', role: 'manager' },
    { id: 9, name: 'Mallory', role: 'user' } // 機密 Pod のみに投稿する著者（漏洩検出用）
];
const TOPICS = ['kubernetes', 'aws', 'セキュリティ', 'gemini', 'react', 'sql', 'npb', '採用', 'コスト最適化', 'zta'];
const MODEL_VARIANTS = [
    { col: 'gemini-2.5-pro', content: '', expected: 'gemini-2.5-pro' },
    { col: 'claude-sonnet-4-6', content: '', expected: 'claude-sonnet-4-6' },
    { col: null, content: '\n- 🤖 **対象モデル:** models/gemini-3.8-flash\n', expected: 'gemini-3.8-flash' },
    { col: null, content: '\n🤖 **対象モデル:** スキップ (Task1) / models/gemini-2.5-pro (Task2)\n', expected: 'gemini-2.5-pro' },
    { col: '', content: '\n**対象モデル:** Claude-Opus-4 (分析)\n', expected: 'claude-opus-4' },
    { col: null, content: '\n手動で作成した記事です。\n', expected: 'manual' },
    { col: null, content: '\n🤖 **対象モデル:** なし\n', expected: 'manual' }
];
function genArticles(seed, count = 60) {
    const rnd = mulberry32(seed);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const arts = [];
    const pods = [PODS.PUBLIC, PODS.EMPTY, PODS.SALES, PODS.HR, PODS.EXEC];
    for (let i = 1; i <= count; i++) {
        const pod = pick(pods);
        const author = PRIVATE_PODS.includes(pod) && rnd() < 0.4 ? USERS[4] : pick(USERS.slice(0, 4));
        const mv = pick(MODEL_VARIANTS);
        const tags = Array.from(new Set([pick(TOPICS), pick(TOPICS)])).slice(0, 1 + Math.floor(rnd() * 2));
        if (PRIVATE_PODS.includes(pod) && rnd() < 0.5) tags.push('secret-project-x');
        const zeroIo = rnd() < 0.15;
        const input = zeroIo ? 0 : Math.floor(rnd() * 5000);
        const output = zeroIo ? 0 : Math.floor(rnd() * 3000) + (input === 0 ? 1 : 0);
        arts.push({
            id: i,
            title: `${tags[0]} の知見 #${i}`,
            tags: rnd() < 0.5 ? JSON.stringify(tags) : tags.join(','),
            content: `# ${tags[0]} 調査\n本文 ${tags.join(' ')} ${tags[0]}${mv.content}`,
            created_at: `2026-${String(1 + Math.floor(rnd() * 11)).padStart(2, '0')}-${String(1 + Math.floor(rnd() * 27)).padStart(2, '0')} 10:00:00`,
            token_count: Math.floor(rnd() * 9000),
            input_tokens: input,
            output_tokens: output,
            pod_id: pod,
            author_id: author.id,
            model_name: mv.col,
            expectedModel: mv.expected,
            authorName: author.name
        });
    }
    return arts;
}
function accessible(a, allowedPods) {
    if (allowedPods.includes('*')) return true;
    if (a.pod_id === null || a.pod_id === '') return true;
    return allowedPods.includes(a.pod_id);
}
async function withMemoryDb(sqlite3, articles, fn) {
    const db = new sqlite3.Database(':memory:');
    const run = (sql, params = []) => new Promise((res, rej) => db.run(sql, params, (e) => (e ? rej(e) : res())));
    try {
        await run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT)');
        await run('CREATE TABLE pods (id TEXT PRIMARY KEY, name TEXT)');
        await run(`CREATE TABLE knowledge_articles (id INTEGER PRIMARY KEY, title TEXT, tags TEXT, content TEXT, created_at TEXT,
            token_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, pod_id TEXT, author_id INTEGER, model_name TEXT)`);
        for (const u of USERS) await run('INSERT INTO users (id, name, role) VALUES (?, ?, ?)', [u.id, u.name, u.role]);
        for (const p of [PODS.SALES, PODS.HR, PODS.EXEC]) await run('INSERT INTO pods (id, name) VALUES (?, ?)', [p, p.toUpperCase()]);
        for (const a of articles) {
            await run(`INSERT INTO knowledge_articles (id, title, tags, content, created_at, token_count, input_tokens, output_tokens, pod_id, author_id, model_name)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [a.id, a.title, a.tags, a.content, a.created_at, a.token_count, a.input_tokens, a.output_tokens, a.pod_id, a.author_id, a.model_name]);
        }
        return await fn(db);
    } finally {
        await new Promise(r => db.close(() => r()));
    }
}
function mockRes() {
    return {
        statusCode: 200, headers: {}, body: undefined,
        set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
        send(b) { this.body = b; return this; }
    };
}
async function runMc4() {
    const kmPath = path.join(CORE, 'server/routes/knowledgeMcp.cjs');
    const reqCore = createRequire(kmPath);
    const km = reqCore(kmPath);
    const { buildKnowledgeAnalyticsService, extractModelNameFromContent, verifyZtaMcpAuth, resolveModelName } = km;
    check(typeof buildKnowledgeAnalyticsService === 'function' && typeof extractModelNameFromContent === 'function' && typeof verifyZtaMcpAuth === 'function', '[MC4] 必須エクスポートが欠落');
    let sqlite3;
    try { sqlite3 = reqCore('sqlite3'); } catch { sqlite3 = createRequire(path.join(ROOT, 'server/db.cjs'))('sqlite3'); }
    const jwt = reqCore('jsonwebtoken');
    const evidence = {};

    // --- モデル名抽出（過去記事表記）
    let extractionVectors = 0;
    for (const mv of MODEL_VARIANTS) {
        const got = resolveModelName(mv.col, mv.content);
        check(got === mv.expected, `[MC4] resolveModelName 不一致: col=${JSON.stringify(mv.col)} content=${JSON.stringify(mv.content)} → ${got}（期待 ${mv.expected}）`);
        if (!mv.col) check(extractModelNameFromContent(mv.content) === mv.expected, `[MC4] extractModelNameFromContent 不一致: ${JSON.stringify(mv.content)}`);
        extractionVectors++;
    }
    check(resolveModelName('models/Gemini-2.5-Pro', '') === 'gemini-2.5-pro', '[MC4] resolveModelName の models/ 除去・小文字化');
    check(resolveModelName('', '🤖 **対象モデル:** models/gemini-3.8-flash') === 'gemini-3.8-flash', '[MC4] resolveModelName の本文フォールバック');
    check(extractModelNameFromContent(null) === 'manual', '[MC4] null 本文は manual');
    extractionVectors += 3;
    evidence.modelExtractionVectors = extractionVectors;

    // --- トークン保存則（複数スコープ × 複数データセット × 期間展開）
    const scopes = [['*'], [], [PODS.SALES], [PODS.SALES, PODS.HR]];
    let conservationRuns = 0, cellsVerified = 0, tokensVerified = 0;
    for (const seed of [11, 23, 37, 41, 59]) {
        const arts = genArticles(seed);
        await withMemoryDb(sqlite3, arts, async (db) => {
            const svc = buildKnowledgeAnalyticsService(db);
            for (const scope of scopes) {
                const acc = arts.filter(a => accessible(a, scope));
                const oracle = { posts: acc.length, input: 0, output: 0, total: 0 };
                const cellOracle = new Map();
                for (const a of acc) {
                    const io = a.input_tokens + a.output_tokens;
                    const tot = io > 0 ? io : a.token_count;
                    oracle.input += a.input_tokens; oracle.output += a.output_tokens; oracle.total += tot;
                    const k = `${a.authorName}\u0000${a.expectedModel}`;
                    const c = cellOracle.get(k) || { posts: 0, input: 0, output: 0, total: 0 };
                    c.posts++; c.input += a.input_tokens; c.output += a.output_tokens; c.total += tot;
                    cellOracle.set(k, c);
                }
                for (const [period, groupByPeriod] of [['all', false], ['monthly', true], ['quarterly', true], ['yearly', true]]) {
                    const r = await svc.getAiUsageByAuthorAndModel({ period, groupByPeriod }, { allowedPods: scope });
                    let sumTotal = 0, sumIn = 0, sumOut = 0, sumPosts = 0;
                    const cellAgg = new Map();
                    for (const row of r.matrix_rows) {
                        let rowTotal = 0, rowIn = 0, rowOut = 0, rowPosts = 0;
                        for (const m of r.models) {
                            rowTotal += row[`${m} (Total)`]; rowIn += row[`${m} (Input)`]; rowOut += row[`${m} (Output)`]; rowPosts += row[`${m} (Posts)`];
                            const k = `${row.Author}\u0000${m}`;
                            const c = cellAgg.get(k) || { posts: 0, input: 0, output: 0, total: 0 };
                            c.posts += row[`${m} (Posts)`]; c.input += row[`${m} (Input)`]; c.output += row[`${m} (Output)`]; c.total += row[`${m} (Total)`];
                            cellAgg.set(k, c);
                        }
                        check(rowTotal === row['Total Tokens'] && rowIn === row['Total Input'] && rowOut === row['Total Output'] && rowPosts === row['Total Posts'], `[MC4] 行内保存則違反 (${row.Author})`);
                        sumTotal += rowTotal; sumIn += rowIn; sumOut += rowOut; sumPosts += rowPosts;
                    }
                    const g = r.grand_total;
                    check(sumTotal === oracle.total && g.total_tokens === oracle.total, `[MC4] Σtotal_tokens 不一致 scope=${JSON.stringify(scope)} period=${period}: ${sumTotal}/${g.total_tokens} ≠ ${oracle.total}`);
                    check(sumIn === oracle.input && g.input_tokens === oracle.input, `[MC4] ΣInput 不一致 scope=${JSON.stringify(scope)} period=${period}`);
                    check(sumOut === oracle.output && g.output_tokens === oracle.output, `[MC4] ΣOutput 不一致 scope=${JSON.stringify(scope)} period=${period}`);
                    check(sumPosts === oracle.posts && g.post_count === oracle.posts, `[MC4] Σ投稿数 不一致 scope=${JSON.stringify(scope)} period=${period}`);
                    const at = r.author_totals.reduce((s, x) => s + x.total_tokens, 0);
                    const mt = r.model_totals.reduce((s, x) => s + x.total_tokens, 0);
                    check(at === oracle.total && mt === oracle.total, `[MC4] author_totals/model_totals 周辺和不一致`);
                    // (author, model) セル単位の完全一致
                    const nonZeroAgg = [...cellAgg.entries()].filter(([, c]) => c.posts > 0);
                    check(nonZeroAgg.length === cellOracle.size, `[MC4] クロス集計セル数不一致 ${nonZeroAgg.length} ≠ ${cellOracle.size}`);
                    for (const [k, c] of cellOracle) {
                        const got = cellAgg.get(k);
                        check(got && got.posts === c.posts && got.input === c.input && got.output === c.output && got.total === c.total, `[MC4] セル不一致 ${k.replace('\u0000', ' × ')}`);
                        cellsVerified++;
                    }
                    tokensVerified += oracle.total;
                    conservationRuns++;
                }
            }
        });
    }
    evidence.conservation = { runs: conservationRuns, cellsVerified, tokensSummed: tokensVerified };

    // --- Know-Who: 順位単調性・メタモルフィック単調性・属人化トピック
    let knowWhoChecks = 0;
    {
        const arts = genArticles(101);
        const keyword = 'kubernetes';
        const scope = ['*'];
        const base = await withMemoryDb(sqlite3, arts, (db) => buildKnowledgeAnalyticsService(db).analyzeKnowWho({ topicKeyword: keyword, topTagsLimit: 5 }, { allowedPods: scope }));
        const ranking = base.matched_experts_ranking || [];
        check(ranking.length > 0, '[MC4] Know-Who ランキングが空');
        for (let i = 0; i < ranking.length; i++) {
            check(ranking[i].rank === i + 1, '[MC4] rank が連番でない');
            if (i > 0) check(ranking[i - 1].match_score >= ranking[i].match_score, '[MC4] match_score が単調非増加でない');
            check(ranking[i].match_score > 0, '[MC4] スコア 0 の著者がランキングに混入');
            knowWhoChecks += 3;
        }
        check(base.experts.reduce((s, e) => s + e.article_count, 0) === base.total_articles && base.total_articles === arts.length, '[MC4] experts 記事数の総和 ≠ total_articles');
        // メタモルフィック: 最下位著者に一致記事を追加 → その著者のスコアは厳密増加、他著者は不変
        const target = ranking[ranking.length - 1].author;
        const targetUser = USERS.find(u => u.name === target);
        const extra = { ...arts[0], id: 9999, title: `${keyword} 運用ガイド`, tags: JSON.stringify([keyword]), content: `# ${keyword}\n${keyword} ${keyword}`, author_id: targetUser.id, pod_id: null, authorName: target };
        const after = await withMemoryDb(sqlite3, [...arts, extra], (db) => buildKnowledgeAnalyticsService(db).analyzeKnowWho({ topicKeyword: keyword }, { allowedPods: scope }));
        const scoreOf = (res, a) => (res.matched_experts_ranking.find(x => x.author === a) || { match_score: 0 }).match_score;
        const rankOf = (res, a) => (res.matched_experts_ranking.find(x => x.author === a) || { rank: Infinity }).rank;
        check(scoreOf(after, target) > scoreOf(base, target), '[MC4] 一致記事追加で著者スコアが増加しない（単調性違反）');
        check(rankOf(after, target) <= rankOf(base, target), '[MC4] 一致記事追加で順位が悪化（単調性違反）');
        for (const r of ranking) if (r.author !== target) check(scoreOf(after, r.author) === r.match_score, `[MC4] 無関係著者 ${r.author} のスコアが変化（非干渉違反）`);
        knowWhoChecks += 2 + ranking.length;
        // 属人化トピック（Single-Expert Topics）オラクル
        for (const sc of [['*'], [], [PODS.SALES]]) {
            const res = await withMemoryDb(sqlite3, arts, (db) => buildKnowledgeAnalyticsService(db).analyzeKnowWho({}, { allowedPods: sc }));
            const topicAuthors = new Map();
            const topicCount = new Map();
            for (const a of arts.filter(x => accessible(x, sc))) {
                let tags;
                try { tags = JSON.parse(a.tags); if (!Array.isArray(tags)) throw 0; } catch { tags = a.tags.split(/[,、]/); }
                for (const t of tags.map(x => String(x).trim()).filter(Boolean)) {
                    const k = t.toLowerCase();
                    if (!topicAuthors.has(k)) topicAuthors.set(k, new Set());
                    topicAuthors.get(k).add(a.authorName);
                    topicCount.set(k, (topicCount.get(k) || 0) + 1);
                }
            }
            const oracleSingle = [...topicAuthors.entries()].filter(([, s]) => s.size === 1);
            const reported = res.organization_insights.single_expert_topics;
            for (const t of reported) {
                const k = t.topic.toLowerCase();
                check(topicAuthors.has(k) && topicAuthors.get(k).size === 1, `[MC4] 属人化でないトピック ${t.topic} を誤検出`);
                check(t.sole_expert === [...topicAuthors.get(k)][0], `[MC4] 属人化トピック ${t.topic} の sole_expert 不一致`);
                check(t.article_count === topicCount.get(k), `[MC4] 属人化トピック ${t.topic} の記事数不一致`);
                knowWhoChecks += 3;
            }
            if (oracleSingle.length <= 30) check(reported.length === oracleSingle.length, `[MC4] 属人化トピック検出漏れ ${reported.length} ≠ ${oracleSingle.length}`);
            knowWhoChecks++;
        }
    }
    evidence.knowWhoChecks = knowWhoChecks;

    // --- ZTA 認証: 不正トークン 100% 401
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = `formal-verify-${crypto.randomBytes(16).toString('hex')}`;
    const secret = process.env.JWT_SECRET;
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const badTokens = {
        wrongSignature: jwt.sign({ type: 'agent_token', aud: 'mcp:knowledge', sub: 'agent' }, 'attacker-secret', { expiresIn: 300 }),
        expired: jwt.sign({ type: 'agent_token', aud: 'mcp:knowledge', sub: 'agent', exp: now - 10 }, secret),
        wrongTypeUser: jwt.sign({ type: 'user', aud: 'mcp:knowledge', sub: '1' }, secret, { expiresIn: 300 }),
        wrongTypeAccess: jwt.sign({ type: 'access_token', aud: 'mcp:knowledge', sub: '1' }, secret, { expiresIn: 300 }),
        missingType: jwt.sign({ aud: 'mcp:knowledge', sub: '1' }, secret, { expiresIn: 300 }),
        wrongAudience: jwt.sign({ type: 'agent_token', aud: 'app:hr-database', sub: 'agent' }, secret, { expiresIn: 300 }),
        algNone: `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ type: 'agent_token', aud: 'mcp:knowledge', exp: now + 300 })}.`,
        malformed: 'not-a-jwt',
        empty: '',
        notBefore: jwt.sign({ type: 'agent_token', aud: 'mcp:knowledge', nbf: now + 3600 }, secret, { expiresIn: 7200 })
    };
    let rejected401 = 0, zTotal = 0, accepted = 0;
    const runAuth = (req) => { const res = mockRes(); let nextCalled = false; verifyZtaMcpAuth(req, res, () => { nextCalled = true; }); return { res, nextCalled }; };
    try {
        for (const [name, tok] of Object.entries(badTokens)) {
            for (const transport of ['header', 'query']) {
                for (const method of ['GET', 'POST']) {
                    const req = { method, headers: transport === 'header' && tok ? { authorization: `Bearer ${tok}` } : {}, query: transport === 'query' && tok ? { access_token: tok } : { sessionId: 'unknown-session' } };
                    const { res, nextCalled } = runAuth(req);
                    zTotal++;
                    check(!nextCalled && res.statusCode === 401, `[MC4] 不正トークン ${name} (${transport}/${method}) が拒否されない: ${res.statusCode}`);
                    check(/Bearer/.test(res.headers['www-authenticate'] || ''), `[MC4] 401 に WWW-Authenticate が無い (${name})`);
                    rejected401++;
                }
            }
        }
        // トークン無し / 未認証セッション
        for (const req of [{ method: 'GET', headers: {}, query: {} }, { method: 'POST', headers: {}, query: {} }, { method: 'POST', headers: {}, query: { sessionId: 'forged' } }, { method: 'GET', headers: { authorization: 'Basic abc' }, query: {} }]) {
            const { res, nextCalled } = runAuth(req);
            zTotal++;
            check(!nextCalled && res.statusCode === 401, '[MC4] トークン無し要求が拒否されない');
            rejected401++;
        }
        // 正当トークンは受理（ヘッダ / クエリ）
        const good = jwt.sign({ type: 'agent_token', aud: 'mcp:knowledge', sub: 'core-agent' }, secret, { expiresIn: 300 });
        for (const req of [{ method: 'GET', headers: { authorization: `Bearer ${good}` }, query: {} }, { method: 'GET', headers: {}, query: { access_token: good } }]) {
            const { nextCalled } = runAuth(req);
            check(nextCalled && req.ztaClaims && req.ztaClaims.type === 'agent_token', '[MC4] 正当 agent_token が受理されない');
            accepted++;
        }
    } finally {
        if (prevSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prevSecret;
    }
    evidence.zta = { invalidAttempts: zTotal, rejected401, rejectionRate: `${((rejected401 / zTotal) * 100).toFixed(1)}%`, validAccepted: accepted };

    // --- RBAC 非干渉性（low-equivalence）: 権限外 Pod の任意改変が低権限出力に 1 bit も影響しない
    let niComparisons = 0;
    const baseArts = genArticles(202);
    for (const scope of [[], [PODS.SALES]]) {
        const runAll = async (arts) => withMemoryDb(sqlite3, arts, async (db) => {
            const svc = buildKnowledgeAnalyticsService(db);
            return JSON.stringify([
                await svc.getAiUsageByAuthorAndModel({ period: 'all' }, { allowedPods: scope }),
                await svc.getAiUsageByAuthorAndModel({ period: 'monthly', groupByPeriod: true }, { allowedPods: scope }),
                await svc.analyzeKnowWho({}, { allowedPods: scope }),
                await svc.analyzeKnowWho({ topicKeyword: 'secret-project-x kubernetes' }, { allowedPods: scope }),
                await svc.analyzeKnowWho({ podId: PODS.HR }, { allowedPods: scope }),
                await svc.analyzeKnowWho({ podId: PODS.EXEC, topicKeyword: 'secret-project-x' }, { allowedPods: scope })
            ]);
        });
        const baseline = await runAll(baseArts);
        check(!baseline.includes('Mallory'), `[MC4] 機密 Pod 専用著者 Mallory が低権限出力に漏洩 scope=${JSON.stringify(scope)}`);
        // 入力パラメータのエコー（"topicKeyword"/"podId"）は呼び出し側が与えた値のため除外し、それ以外の出力全体で機密値の不出現を検査
        const scrubbed = baseline.replace(/"(?:topicKeyword|podId)":(?:"[^"]*"|null)/g, '');
        check(!scrubbed.toLowerCase().includes('secret-project-x'), `[MC4] 機密トピックが低権限出力に漏洩 scope=${JSON.stringify(scope)}`);
        check(!scrubbed.includes(PODS.HR) && !scrubbed.includes(PODS.EXEC), '[MC4] 機密 Pod 名が漏洩');
        for (let v = 0; v < 25; v++) {
            const rnd = mulberry32(1000 + v);
            const mutated = baseArts.map(a => {
                if (!PRIVATE_PODS.includes(a.pod_id)) return a;
                return {
                    ...a,
                    title: `MUTATED-${v}-${Math.floor(rnd() * 1e6)} kubernetes`,
                    tags: JSON.stringify(['secret-project-x', `leak-${v}`, 'kubernetes']),
                    content: `# kubernetes secret-project-x\n🤖 **対象モデル:** models/leaky-model-${v}`,
                    input_tokens: Math.floor(rnd() * 1e6), output_tokens: Math.floor(rnd() * 1e6), token_count: Math.floor(rnd() * 1e6),
                    author_id: USERS[Math.floor(rnd() * USERS.length)].id,
                    model_name: rnd() < 0.5 ? `leaky-${v}` : null,
                    pod_id: rnd() < 0.5 ? PODS.HR : PODS.EXEC
                };
            });
            for (let k = 0; k < 3; k++) mutated.push({ ...baseArts[0], id: 5000 + v * 10 + k, pod_id: PRIVATE_PODS[k % 2], author_id: 9, title: 'secret kubernetes', tags: 'secret-project-x,kubernetes', content: 'kubernetes', input_tokens: 777, output_tokens: 333 });
            const out = await runAll(mutated);
            check(out === baseline, `[MC4] 非干渉性違反: 権限外 Pod の改変が scope=${JSON.stringify(scope)} の出力を変化させた (variant ${v})`);
            niComparisons++;
        }
    }
    evidence.nonInterference = { scopes: 2, variantsPerScope: 25, lowEquivalenceComparisons: niComparisons, queriesPerComparison: 6 };

    // --- fail-closed 既定（#13 修正）の構造確認
    const kmSrc = readText(kmPath);
    check(/options\.allowedPods\s*\|\|\s*\[\]/.test(kmSrc) || /Array\.isArray\(\s*options\.allowedPods\s*\)\s*\?\s*options\.allowedPods\s*:\s*\[\]/.test(kmSrc), '[MC4] createMcpServer の allowedPods 既定が fail-closed([]) でない');
    const mcpClientSrc = readText(path.join(CORE, 'server/mcpClient.cjs'));
    check(/toolCallArgs\s*=\s*\{\s*\.\.\.toolCallArgs,\s*_allowedPods:\s*injectedAllowedPods\s*\}/.test(mcpClientSrc), '[MC4] mcpClient が _allowedPods をユーザー引数の後に強制上書きしていない');
    const scopedTools = (mcpClientSrc.match(/KNOWLEDGE_POD_SCOPED_TOOLS = new Set\(\[([\s\S]*?)\]\)/) || [])[1] || '';
    const toolNames = [...kmSrc.matchAll(/name:\s*'([a-z_]+)'/g)].map(m => m[1]).filter(n => n !== 'knowledge');
    for (const t of toolNames.filter(n => n.startsWith('get_') || n.startsWith('analyze_'))) {
        check(scopedTools.includes(`'${t}'`), `[MC4] ナレッジツール ${t} が _allowedPods 注入対象外`);
    }
    evidence.podScopedToolsVerified = toolNames.filter(n => n.startsWith('get_') || n.startsWith('analyze_')).length;
    return evidence;
}

// ============================================================================
// Model Check 5: 実 SQLite + 実ルーターでのタスク状態遷移統合スモーク
// ============================================================================
function invokeRouter(router, { method, url, body = {}, user, agentToken = 'stub-agent-token' }) {
    return new Promise((resolve, reject) => {
        const [pathname, qs] = url.split('?');
        const req = {
            method, url, originalUrl: url, path: pathname, baseUrl: '',
            headers: { 'content-type': 'application/json' },
            query: Object.fromEntries(new URLSearchParams(qs || '')),
            params: {}, body, user, agentToken, eaHostUrl: '',
            get(h) { return this.headers[String(h).toLowerCase()]; },
            header(h) { return this.get(h); },
            on() { return this; }
        };
        let settled = false;
        const finish = (status, payload) => { if (!settled) { settled = true; resolve({ status, body: payload }); } };
        const res = {
            statusCode: 200, headers: {}, headersSent: false,
            status(c) { this.statusCode = c; return this; },
            set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
            setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
            getHeader(k) { return this.headers[String(k).toLowerCase()]; },
            json(b) { this.headersSent = true; finish(this.statusCode, b); return this; },
            send(b) { this.headersSent = true; finish(this.statusCode, b); return this; },
            end(b) { this.headersSent = true; finish(this.statusCode, b); return this; }
        };
        try {
            router(req, res, (err) => (err ? reject(err) : finish(404, { unhandled: true })));
        } catch (e) { reject(e); }
    });
}
async function runMc5() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-formal-mc5-'));
    const savedEnv = { DATA_DIR: process.env.DATA_DIR, GEMINI_API_KEY: process.env.GEMINI_API_KEY, CLAUDE_API_KEY: process.env.CLAUDE_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    process.env.DATA_DIR = dataDir;
    delete process.env.GEMINI_API_KEY; delete process.env.CLAUDE_API_KEY; delete process.env.ANTHROPIC_API_KEY;
    const routerPath = path.join(ROOT, 'server/routes/mcpChat.cjs');
    const req = createRequire(routerPath);
    const dbMod = req('../db.cjs');
    const evidence = { steps: [] };
    const step = (name, detail) => evidence.steps.push(detail ? `${name}: ${detail}` : name);
    try {
        await dbMod.initDb();
        const coreClient = req('../coreClient.cjs');
        const claudeRunner = req('../claudeRunner.cjs');
        const counters = { fetchMcpTools: 0, callMcpToolViaCore: 0, fetchMcpConfig: 0, resumeSynth: 0, runClaudeMcpWorkflow: 0 };
        const synthCalls = [];
        let cfgMode = 'nokey';
        coreClient.fetchMcpConfig = async () => { counters.fetchMcpConfig++; return cfgMode === 'nokey' ? {} : { claudeApiKey: 'stub-claude-key', aiProvider: 'claude', mcpAiProvider: 'claude', globalClaudeModel: 'claude-sonnet-4-6' }; };
        coreClient.fetchMcpTools = async () => { counters.fetchMcpTools++; return { tools: [] }; };
        coreClient.callMcpToolViaCore = async () => { counters.callMcpToolViaCore++; return { result: 'stub' }; };
        claudeRunner.runClaudeMcpWorkflow = async () => { counters.runClaudeMcpWorkflow++; throw new Error('stub: Stage 1 not expected in MC5'); };
        claudeRunner.resumeClaudeMcpSynthesis = async (opts) => {
            counters.resumeSynth++;
            synthCalls.push({ artifacts: (opts.artifacts || []).length, renderError: opts.renderError || null, hasBrokenHtml: !!opts.brokenHtml });
            await sleep(30);
            return {
                reply: '取得済みデータから再構築しました。\n\n```html\n<!DOCTYPE html><html><head><title>Resumed</title></head><body><div id="c"></div><script>document.getElementById("c").textContent="ok";</script></body></html>\n```\n',
                model: opts.model,
                usage: { input_tokens: 10, output_tokens: 20 }
            };
        };
        const router = req('../routes/mcpChat.cjs');
        const { updateCheckpoint } = router;
        check(typeof updateCheckpoint === 'function', '[MC5] updateCheckpoint エクスポートが無い');
        const U1 = { id: 101, role: 'user', name: 'Owner' };
        const U2 = { id: 202, role: 'user', name: 'Other' };
        const call = (method, url, user, body) => invokeRouter(router, { method, url, user, body });
        const dbGet = (sql, p) => new Promise((res, rej) => dbMod.db.get(sql, p, (e, r) => (e ? rej(e) : res(r))));
        const dbRun = (sql, p) => new Promise((res, rej) => dbMod.db.run(sql, p, (e) => (e ? rej(e) : res())));
        const waitFor = async (taskId, user, pred, timeoutMs = 8000) => {
            const t0 = Date.now();
            for (;;) {
                const r = await call('GET', `/${taskId}`, user);
                if (pred(r)) return r;
                if (Date.now() - t0 > timeoutMs) throw new VerificationError(`[MC5] タイムアウト: ${taskId} status=${r.body && r.body.status}`);
                await sleep(40);
            }
        };

        // (1) 実タスク作成（202）→ API キー無しで即時 failed（チェックポイント無し）→ Resume は 400
        const created = await call('POST', '/tasks', U1, { message: 'MC5 smoke: ナレッジ集計ダッシュボード', pipelineDomain: 'knowledge_base' });
        check(created.status === 202 && typeof created.body.taskId === 'string' && created.body.phase === 'pending', `[MC5] タスク作成が 202 でない: ${created.status}`);
        const T1 = created.body.taskId;
        step('POST /tasks', `202 taskId=${T1.slice(0, 8)}…`);
        const t1Row = await dbGet('SELECT user_id, prompt FROM mcp_tasks WHERE id = ?', [T1]);
        check(t1Row && t1Row.user_id === U1.id, '[MC5] 作成タスクの user_id 不一致');
        const t1Failed = await waitFor(T1, U1, r => r.body && r.body.status === 'failed');
        check(t1Failed.body.hasCheckpoint === false && t1Failed.body.checkpointCount === 0, '[MC5] チェックポイント無しタスクの hasCheckpoint/checkpointCount 不正');
        const noCp = await call('POST', `/${T1}/resume`, U1, {});
        check(noCp.status === 400, `[MC5] チェックポイント無し Resume が 400 でない: ${noCp.status}`);
        step('POST /:id/resume (no checkpoint)', '400');

        // (2) Stage 1 実行中タスク → updateCheckpoint（実エクスポート）→ /active 取得
        cfgMode = 'claude';
        const T2 = crypto.randomUUID();
        await dbRun(`INSERT INTO mcp_tasks (id, user_id, prompt, status, phase, progress_message, current_turn, pipeline_domain, model_name) VALUES (?, ?, ?, 'running', 'fetching_data', 'MCPデータ取得中', 1, 'knowledge_base', NULL)`, [T2, U1.id, 'Author×モデル別のAI活用分析ダッシュボードを作成']);
        const act0 = await call('GET', '/active', U1);
        check(act0.status === 200 && act0.body.activeTask && act0.body.activeTask.taskId === T2 && act0.body.activeTask.phase === 'fetching_data', `[MC5] /active が実行中タスクを返さない（ルート優先順位）: ${JSON.stringify(act0.body)}`);
        const act0b = await call('GET', '/tasks/active', U1);
        check(act0b.body.activeTask && act0b.body.activeTask.taskId === T2, '[MC5] /tasks/active エイリアス不一致');
        const artifacts = [
            { tool: 'get_ai_usage_by_author_and_model', args: { period: 'all' }, result: { grand_total: { total_tokens: 1234 } } },
            { tool: 'analyze_know_who', args: { topicKeyword: 'kubernetes' }, result: { experts: [] } },
            { tool: 'read_query', args: { query: 'SELECT 1' }, result: [{ one: 1 }] }
        ];
        await updateCheckpoint(T2, artifacts, 'data_fetched');
        const act1 = await call('GET', '/active', U1);
        check(act1.body.activeTask && act1.body.activeTask.phase === 'data_fetched' && act1.body.activeTask.prompt.includes('Author'), '[MC5] チェックポイント後の /active phase/prompt 不正');
        const g2 = await call('GET', `/${T2}`, U1);
        check(g2.status === 200 && g2.body.hasCheckpoint === true && g2.body.checkpointCount === 3 && g2.body.phase === 'data_fetched', `[MC5] GET /:id のチェックポイント情報不正: ${JSON.stringify({ h: g2.body.hasCheckpoint, c: g2.body.checkpointCount, p: g2.body.phase })}`);
        step('updateCheckpoint → GET /active', 'phase=data_fetched, checkpointCount=3');

        // ZTA 所有者分離
        check((await call('GET', '/active', U2)).body.activeTask === null, '[MC5] 他ユーザーの /active に漏洩');
        check((await call('GET', `/${T2}`, U2)).status === 403, '[MC5] 他ユーザーの GET /:id が 403 でない');
        check((await call('POST', `/${T2}/resume`, U2, {})).status === 403, '[MC5] 他ユーザーの Resume が 403 でない');
        check((await call('POST', `/${T2}/cancel`, U2, {})).status === 403, '[MC5] 他ユーザーの Cancel が 403 でない');
        const running409 = await call('POST', `/${T2}/resume`, U1, {});
        check(running409.status === 409, `[MC5] 実行中タスクの Resume が 409 でない: ${running409.status}`);
        step('owner isolation', 'GET/resume/cancel 403, /active null, running resume 409');

        // (3) Stage 2 失敗 → Resume（202）→ completed、MCP 呼び出し 0
        await dbRun("UPDATE mcp_tasks SET status = 'failed', phase = 'failed', error = 'synthetic Stage 2 failure' WHERE id = ?", [T2]);
        const mcpBefore = counters.fetchMcpTools + counters.callMcpToolViaCore + counters.runClaudeMcpWorkflow;
        const r3 = await call('POST', `/${T2}/resume`, U1, {});
        check(r3.status === 202 && r3.body.taskId && r3.body.taskId !== T2 && r3.body.parentTaskId === T2 && r3.body.resumedFromCheckpoint === true && r3.body.checkpointCount === 3 && r3.body.phase === 'synthesizing', `[MC5] Resume 応答契約違反: ${JSON.stringify(r3.body)}`);
        const T3 = r3.body.taskId;
        const done3 = await waitFor(T3, U1, r => r.body && (r.body.status === 'completed' || r.body.status === 'failed'));
        check(done3.body.status === 'completed', `[MC5] Resume タスクが completed にならない: ${done3.body.error}`);
        const reply3 = (done3.body.result && (done3.body.result.reply || done3.body.result.response)) || '';
        check(reply3.includes('```html') && done3.body.result.taskId === T3, '[MC5] Resume 結果の reply/taskId 不正');
        step('POST /:id/resume', `202 → ${T3.slice(0, 8)}… completed`);

        // (4) 描画エラー修復の連鎖 Resume（チェックポイント継承）
        const r4 = await call('POST', `/${T3}/resume`, U1, { renderError: 'ReferenceError: Chart is not defined', brokenHtml: '<html><body><canvas id="x"></canvas><script>new Chart()</script></body></html>' });
        check(r4.status === 202 && r4.body.checkpointCount === 3, `[MC5] 連鎖 Resume が 202/checkpointCount=3 でない: ${r4.status}`);
        const T4 = r4.body.taskId;
        const done4 = await waitFor(T4, U1, r => r.body && (r.body.status === 'completed' || r.body.status === 'failed'));
        check(done4.body.status === 'completed', '[MC5] 修復 Resume が completed にならない');
        check(synthCalls.length === 2 && synthCalls[0].artifacts === 3 && synthCalls[1].artifacts === 3 && synthCalls[1].renderError && synthCalls[1].hasBrokenHtml, `[MC5] Stage 2 へのチェックポイント/描画エラー受け渡し不正: ${JSON.stringify(synthCalls)}`);
        const mcpAfter = counters.fetchMcpTools + counters.callMcpToolViaCore + counters.runClaudeMcpWorkflow;
        check(mcpAfter - mcpBefore === 0, `[MC5] Resume 中に MCP 呼び出しが ${mcpAfter - mcpBefore} 回発生`);
        step('repair resume (renderError+brokenHtml)', `202 → completed, MCP Δ=${mcpAfter - mcpBefore}`);
        check((await call('GET', '/active', U1)).body.activeTask === null, '[MC5] 完了後も /active がタスクを返す');

        // (5) 孤児タスク回収（再起動相当の initDb 再実行）
        const T5 = crypto.randomUUID();
        await dbRun(`INSERT INTO mcp_tasks (id, user_id, prompt, status, phase, checkpoint_artifacts) VALUES (?, ?, 'orphan', 'running', 'data_fetched', ?)`, [T5, U1.id, JSON.stringify(artifacts)]);
        await dbMod.initDb();
        const t5 = await dbGet('SELECT status, phase, checkpoint_artifacts FROM mcp_tasks WHERE id = ?', [T5]);
        check(t5.status === 'failed' && t5.phase === 'failed' && JSON.parse(t5.checkpoint_artifacts).length === 3, '[MC5] 再起動時の孤児タスク回収が機能しない');
        check((await call('GET', '/active', U1)).body.activeTask === null, '[MC5] 孤児タスクが /active に残存');
        const r5 = await call('POST', `/${T5}/resume`, U1, {});
        check(r5.status === 202, '[MC5] 回収済み孤児タスクがチェックポイントから Resume できない');
        await waitFor(r5.body.taskId, U1, r => r.body && r.body.status === 'completed');
        step('orphan recovery (initDb)', 'running→failed, checkpoint 保持, resume 202→completed');

        evidence.mcpCallsDuringResume = mcpAfter - mcpBefore;
        evidence.stage2Calls = counters.resumeSynth;
        evidence.counters = counters;
        // バックグラウンド処理の収束を待機
        for (let i = 0; i < 100; i++) {
            const row = await dbGet("SELECT COUNT(*) AS n FROM mcp_tasks WHERE status IN ('pending','running')", []);
            if (!row.n) break;
            await sleep(30);
        }
        await sleep(50);
        return evidence;
    } finally {
        await new Promise(r => dbMod.db.close(() => r()));
        for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

// ============================================================================
// メイン
// ============================================================================
const CHECKS = [
    ['Model Check 1: ウィンドウ×非同期タスク×ZTAトークン BFS モデル検査 (S1/S2/L1)', runMc1, false],
    ['Model Check 2: Capability × UIボタン可視性 2^5 真理値表', runMc2, false],
    ['Model Check 3: パイプライン × 定型プロンプト 集合論的不変条件', runMc3, false],
    ['Model Check 4: ナレッジ分析 保存則・Know-Who・ZTA・RBAC 非干渉性', runMc4, true],
    ['Model Check 5: 実 SQLite タスク状態遷移 統合スモーク', runMc5, true]
];
const results = [];
const t0 = Date.now();
for (const [name, fn, mute] of CHECKS) {
    const start = Date.now();
    const a0 = assertionCount;
    captured.length = 0;
    try {
        if (mute) muteConsole();
        const evidence = await fn();
        restoreConsole();
        results.push({ name, ok: true, ms: Date.now() - start, assertions: assertionCount - a0, evidence });
    } catch (e) {
        restoreConsole();
        results.push({ name, ok: false, ms: Date.now() - start, assertions: assertionCount - a0, error: e, logs: captured.slice(-20) });
    }
}
console.log('\n================ Formal Verification Report ================');
for (const r of results) {
    console.log(`\n${r.ok ? '✅ PASS' : '❌ FAIL'}  ${r.name}  (${r.ms}ms, assertions=${r.assertions})`);
    if (r.ok) console.log(JSON.stringify(r.evidence, null, 2).split('\n').map(l => `    ${l}`).join('\n'));
    else {
        console.log(`    ${r.error instanceof VerificationError ? '違反' : '例外'}: ${r.error && (r.error.stack || r.error.message)}`);
        if (r.logs && r.logs.length) console.log('    --- 直近ログ ---\n' + r.logs.map(l => `    ${l}`).join('\n'));
    }
}
const failed = results.filter(r => !r.ok).length;
console.log(`\n総アサーション数: ${assertionCount} / 所要: ${Date.now() - t0}ms`);
console.log(failed === 0 ? `\n🎉 全 ${results.length} Model Check PASS` : `\n💥 ${failed}/${results.length} Model Check FAIL`);
process.exit(failed === 0 ? 0 : 1);
