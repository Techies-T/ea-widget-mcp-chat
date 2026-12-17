/**
 * MCP Chat プロンプト分類・統合・ドメインフィルタリングユーティリティ
 * （ES Module 純粋関数）
 */

export const AURORA_RDS_QUICK_PROMPTS = [
    {
        label: '🛡️ Aurora/RDS テーブル＆スキーマ確認',
        prompt: '接続中の Aurora/RDS のテーブル一覧とスキーマを確認して、各テーブルの役割と主要カラム構成を整理してください。',
        domain: 'aurora_rds',
        category: 'aurora-rds'
    },
    {
        label: '📊 Aurora/RDS サマリーダッシュボード',
        prompt: '接続中の Aurora/RDS の主要テーブルのレコード件数とサマリーを集計し、インタラクティブなHTMLダッシュボード化してください。',
        domain: 'aurora_rds',
        category: 'aurora-rds'
    },
    {
        label: '🔐 Aurora/RDS IAM 接続ステータス',
        prompt: '接続中の Aurora/RDS の接続ステータス（エンジン種別・IAM認証状態・トークン残り有効期限・Read-Only保護状態）を確認してください。',
        domain: 'aurora_rds',
        category: 'aurora-rds'
    }
];

export const KNOWLEDGE_BASE_ANALYTICS_PROMPTS = [
    {
        label: '📊 Author×モデル別 AI活用分析',
        prompt: 'ナレッジベースMCP（get_ai_usage_by_author_and_model）を使って、Author別×AIモデル別の記事作成数とInput/Outputトークン数のクロス集計を取得し、誰がどのモデルをどれだけ活用しているか一目でわかるインタラクティブなHTMLダッシュボードを作成してください。',
        domain: 'knowledge_base',
        category: 'knowledge_base'
    },
    {
        label: '🧑‍🔬 社内 Know-Who（知見マップ）分析',
        prompt: 'ナレッジベースMCP（analyze_know_who）を使って、社内の誰がどのような専門知見・トピックに強いか（Know-Who分析、部門Pod別の強み、属人化トピック）を分析し、インタラクティブなタレント知見マップHTMLダッシュボードを作成してください。',
        domain: 'knowledge_base',
        category: 'knowledge_base'
    }
];

const CANONICAL_DOMAINS = new Set([
    'knowledge_base',
    'aurora_rds',
    'npb_baseball',
    'digital_agency',
    'local_ai',
    'google_workspace',
    'sales_forecast',
    'hr_database',
    'general'
]);

const DOMAIN_ALIASES = {
    knowledge: 'knowledge_base',
    knowledge_base: 'knowledge_base',
    knowledgebase: 'knowledge_base',
    aurora: 'aurora_rds',
    rds: 'aurora_rds',
    aurora_rds: 'aurora_rds',
    aurorards: 'aurora_rds',
    awslabs_mysql: 'aurora_rds',
    npb: 'npb_baseball',
    baseball: 'npb_baseball',
    npb_baseball: 'npb_baseball',
    digital_agency: 'digital_agency',
    digitalagency: 'digital_agency',
    admin_procedures: 'digital_agency',
    procedures: 'digital_agency',
    local_ai: 'local_ai',
    localai: 'local_ai',
    gemma: 'local_ai',
    google_workspace: 'google_workspace',
    googleworkspace: 'google_workspace',
    workspace: 'google_workspace',
    sales: 'sales_forecast',
    sales_forecast: 'sales_forecast',
    salesforecast: 'sales_forecast',
    hr: 'hr_database',
    hr_database: 'hr_database',
    hrdatabase: 'hr_database',
    personnel: 'hr_database',
    general: 'general'
};

/**
 * ドメイン文字列を正規化する
 * @param {string} rawDomain
 * @returns {string}
 */
export function normalizePromptDomain(rawDomain) {
    if (!rawDomain || typeof rawDomain !== 'string') return '';
    const cleaned = rawDomain.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!cleaned) return '';
    if (DOMAIN_ALIASES[cleaned]) return DOMAIN_ALIASES[cleaned];
    if (CANONICAL_DOMAINS.has(cleaned)) return cleaned;
    return cleaned;
}

const hasAsciiWord = (text, pattern) => (
    new RegExp(`(?:^|[^a-z0-9])${pattern}(?![a-z])`, 'i').test(text)
);

/**
 * クイックプロンプト項目から所属ドメインを決定論的に判定する
 * @param {object} item
 * @returns {string}
 */
export function inferPromptDomain(item) {
    if (!item || typeof item !== 'object') return 'general';

    if (item.domain && typeof item.domain === 'string') {
        const explicit = normalizePromptDomain(item.domain);
        if (explicit && explicit !== 'auto' && explicit !== 'all') {
            return explicit;
        }
    }

    if (item.category && typeof item.category === 'string') {
        const cat = normalizePromptDomain(item.category);
        if (cat && DOMAIN_ALIASES[cat]) {
            return DOMAIN_ALIASES[cat];
        }
    }

    const label = String(item.label || '').toLowerCase();
    const prompt = String(item.prompt || '').toLowerCase();
    const text = `${label} ${prompt}`.trim();

    if (!text) return 'general';

    // 汎用ツール確認プロンプトは常に general
    if (
        (text.includes('利用可能なツール') || text.includes('ツール一覧') || text.includes('available tools')) &&
        !hasAsciiWord(text, 'aurora') &&
        !hasAsciiWord(text, 'rds') &&
        !text.includes('ナレッジ')
    ) {
        return 'general';
    }

    // Aurora / RDS (単語境界判定により summarize_records / query_records / dashboards 等の部分文字列誤一致を防止)
    if (
        hasAsciiWord(text, 'aurora') ||
        hasAsciiWord(text, 'rds') ||
        text.includes('aurora_rds') ||
        text.includes('iam認証') ||
        text.includes('iam 認証') ||
        text.includes('iam 接続') ||
        text.includes('read-only保護') ||
        text.includes('awslabs') ||
        text.includes('check_connection_status')
    ) {
        return 'aurora_rds';
    }

    // NPB プロ野球データ分析
    if (
        hasAsciiWord(text, 'npb') ||
        text.includes('野球') ||
        text.includes('タイガース') ||
        text.includes('ホークス') ||
        text.includes('ソフトバンク') ||
        hasAsciiWord(text, 'dena') ||
        text.includes('日本シリーズ') ||
        text.includes('batting_stats') ||
        text.includes('pitching_stats') ||
        text.includes('team_standings') ||
        text.includes('打者成績') ||
        text.includes('投手成績') ||
        text.includes('セ・リーグ') ||
        text.includes('パ・リーグ') ||
        text.includes('球団') ||
        text.includes('打率') ||
        text.includes('防御率') ||
        text.includes('本塁打')
    ) {
        return 'npb_baseball';
    }

    // Knowledge Base 分析・Know-Who・トークン集計
    if (
        text.includes('ナレッジ') ||
        hasAsciiWord(text, 'knowledge(?:_?base)?') ||
        text.includes('know-who') ||
        text.includes('knowwho') ||
        text.includes('知見マップ') ||
        text.includes('属人化') ||
        text.includes('get_ai_usage_by_author_and_model') ||
        text.includes('analyze_know_who') ||
        text.includes('get_knowledge_') ||
        text.includes('get_author_post_counts') ||
        hasAsciiWord(text, 'authors?') ||
        text.includes('著者別') ||
        text.includes('投稿数') ||
        text.includes('トークン') ||
        hasAsciiWord(text, 'tokens?') ||
        text.includes('クロス集計') ||
        hasAsciiWord(text, 'crosstabs?') ||
        text.includes('社内規程') ||
        text.includes('マニュアル')
    ) {
        return 'knowledge_base';
    }

    // デジタル庁・行政手続
    if (
        text.includes('デジタル庁') ||
        text.includes('行政手続') ||
        text.includes('行政改革') ||
        text.includes('procedures-survey') ||
        text.includes('summarize_records') ||
        text.includes('query_records') ||
        text.includes('ライフイベント') ||
        text.includes('添付書類') ||
        text.includes('紙原本') ||
        text.includes('住民票') ||
        text.includes('戸籍') ||
        text.includes('印鑑登録') ||
        text.includes('所管府省庁') ||
        text.includes('オンライン化')
    ) {
        return 'digital_agency';
    }

    // ローカル AI (Gemma / Ollama)
    if (
        hasAsciiWord(text, 'gemma') ||
        text.includes('ローカルai') ||
        text.includes('ローカル ai') ||
        text.includes('local_ai') ||
        text.includes('local ai') ||
        text.includes('ローカル推論') ||
        hasAsciiWord(text, 'ollama')
    ) {
        return 'local_ai';
    }

    // Google Workspace
    if (
        text.includes('google workspace') ||
        text.includes('google_workspace') ||
        text.includes('カレンダー') ||
        hasAsciiWord(text, 'calendars?') ||
        hasAsciiWord(text, 'gmail') ||
        hasAsciiWord(text, 'todos?') ||
        text.includes('スケジュール') ||
        text.includes('ミーティング予定')
    ) {
        return 'google_workspace';
    }

    // 売上・経営見込み分析
    if (
        text.includes('売上') ||
        text.includes('sales_forecast') ||
        hasAsciiWord(text, 'forecasts?') ||
        text.includes('予実') ||
        text.includes('商談') ||
        text.includes('受注') ||
        text.includes('達成率') ||
        text.includes('予算実績')
    ) {
        return 'sales_forecast';
    }

    // 人事・組織データベース
    if (
        text.includes('人事') ||
        text.includes('hr_database') ||
        text.includes('社員') ||
        text.includes('従業員') ||
        text.includes('異動') ||
        text.includes('給与') ||
        text.includes('賞与') ||
        text.includes('組織図')
    ) {
        return 'hr_database';
    }

    return 'general';
}

/**
 * 設定由来のクイックプロンプト（System Settings）を正規化・分類して返す
 * デフォルト（includeBuiltIns = false）では設定由来のプロンプトのみを厳密に同期し、未設定のプロンプトを混入させない。
 * @param {Array} configPrompts
 * @param {{ includeBuiltIns?: boolean, auroraConnected?: boolean, hasKnowledgeDomain?: boolean }} options
 * @returns {Array}
 */
export function buildMergedQuickPrompts(
    configPrompts = [],
    { includeBuiltIns = false, auroraConnected = false, hasKnowledgeDomain = true } = {}
) {
    const baseList = Array.isArray(configPrompts) ? configPrompts : [];
    const knowledgeExtras = (includeBuiltIns && hasKnowledgeDomain) ? KNOWLEDGE_BASE_ANALYTICS_PROMPTS : [];
    const auroraExtras = includeBuiltIns ? AURORA_RDS_QUICK_PROMPTS : [];

    const rawCombined = includeBuiltIns
        ? (auroraConnected
            ? [...auroraExtras, ...knowledgeExtras, ...baseList]
            : [...baseList, ...knowledgeExtras, ...auroraExtras])
        : baseList;

    const seenLabels = new Set();
    const merged = [];

    for (const item of rawCombined) {
        if (!item || typeof item !== 'object') continue;
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
        if (!label || !prompt) continue;
        if (seenLabels.has(label)) continue;
        seenLabels.add(label);

        merged.push({
            ...item,
            label,
            prompt,
            domain: inferPromptDomain(item)
        });
    }

    return merged;
}

/**
 * 選択されたパイプラインドメインに応じてプロンプトを絞り込む
 * - selectedDomain === 'auto' のときは全件返却
 * - 特定ドメイン d のときは d 専用プロンプトを先頭、'general' を末尾にして返却
 * @param {Array} allPrompts
 * @param {string} selectedDomain
 * @returns {Array}
 */
export function filterPromptsForDomain(allPrompts = [], selectedDomain = 'auto') {
    if (!Array.isArray(allPrompts)) return [];

    const normalizedList = allPrompts
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
            ...item,
            domain: inferPromptDomain(item)
        }));

    if (!selectedDomain || selectedDomain === 'auto') {
        return normalizedList;
    }

    const targetDomain = normalizePromptDomain(selectedDomain) || selectedDomain;
    const domainSpecific = [];
    const generalPrompts = [];

    for (const item of normalizedList) {
        if (item.domain === targetDomain) {
            domainSpecific.push(item);
        } else if (item.domain === 'general') {
            generalPrompts.push(item);
        }
    }

    return [...domainSpecific, ...generalPrompts];
}
