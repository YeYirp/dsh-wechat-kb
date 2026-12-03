import { homedir } from 'node:os';
import { join } from 'node:path';
import Schema from './schema.js';
import { KIB, MIB, MINUTE_MS, SECOND_MS } from './units.js';
// dsh 0.2.x 删除了 settingsNamespace 辅助函数：设置命名空间就是 profile 条目 id，
// 这里直接用插件条目 id，并让所有字段 volatile，以便设置页可就地修改而不重启插件。
export const KNOWLEDGE_SETTINGS_NAMESPACE = 'dsh-wechat-kb';
export const OCR_API_KEY_REF = 'DSH_KNOWLEDGE_OCR_API_KEY';
export const ASR_API_KEY_REF = 'DSH_KNOWLEDGE_ASR_API_KEY';
export const MINERU_API_KEY_REF = 'DSH_KNOWLEDGE_MINERU_API_KEY';
export const MINERU_AGENT_BASE_URL = 'https://mineru.net/api';
export const MINERU_AGENT_MAX_BYTES = 10 * MIB;
/** 知识库默认落在 DSH 家目录（DSH_HOME，缺省 ~/.dsh）下，与插件安装位置在同一目录树下。 */
export function defaultLocalStorePath() {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    return join(home, 'project-knowledge-review', 'knowledge.json');
}
export const KnowledgeSettingsSchema = Schema.object({
    enabled: Schema.boolean().default(true).volatile(),
    answerPolicy: Schema.union(['strict', 'reference']).default('reference').volatile(),
    localStorePath: Schema.string().default(defaultLocalStorePath()).volatile(),
    projectName: Schema.string().default('我的知识库').volatile(),
    enhancedKnowledgeEnabled: Schema.boolean().default(true).volatile(),
    localEmbeddingEnabled: Schema.boolean().default(true).volatile(),
    embeddingBaseUrl: Schema.string().default('http://127.0.0.1:11434/v1').volatile(),
    embeddingModel: Schema.string().default('').volatile(),
    embeddingAllowRemote: Schema.boolean().default(false).volatile(),
    embeddingApiKeyEnv: Schema.string().role('credential-ref').default('DSH_KNOWLEDGE_EMBEDDING_API_KEY').volatile(),
    evidenceCount: Schema.number().min(1).max(10).default(3).volatile(),
    evidenceMaxChars: Schema.number().min(80).max(1200).default(320).volatile(),
    requestTimeoutMs: Schema.number().min(SECOND_MS).max(10 * MINUTE_MS).default(2 * MINUTE_MS).volatile(),
    ocrEnabled: Schema.boolean().default(true).volatile(),
    ocrBaseUrl: Schema.string().default('http://127.0.0.1:8326/v1').volatile(),
    ocrModel: Schema.string().default('deepseek-official/deepseek-flash').volatile(),
    ocrApiKeyEnv: Schema.string().role('credential-ref').default(OCR_API_KEY_REF).volatile(),
    ocrApiKey: Schema.string().role('secret').default('').volatile(),
    mineruEnabled: Schema.boolean().default(true).volatile(),
    mineruBaseUrl: Schema.string().default(MINERU_AGENT_BASE_URL).volatile(),
    mineruApiKeyEnv: Schema.string().role('credential-ref').default(MINERU_API_KEY_REF).volatile(),
    mineruApiKey: Schema.string().role('secret').default('').volatile(),
    mineruMaxBytes: Schema.number().min(KIB).max(MINERU_AGENT_MAX_BYTES).default(MINERU_AGENT_MAX_BYTES).volatile(),
    mineruTimeoutMs: Schema.number().min(5 * SECOND_MS).max(10 * MINUTE_MS).default(2 * MINUTE_MS).volatile(),
    mineruLanguage: Schema.string().default('ch').volatile(),
    asrEnabled: Schema.boolean().default(false).volatile(),
    asrBaseUrl: Schema.string().default('https://api.openai.com/v1').volatile(),
    asrModel: Schema.string().default('whisper-1').volatile(),
    asrApiKeyEnv: Schema.string().role('credential-ref').default(ASR_API_KEY_REF).volatile(),
    asrApiKey: Schema.string().role('secret').default('').volatile(),
});
export function validateKnowledgeSettings(settings) {
    if (!settings.projectName.trim())
        throw new Error('知识库名称不能为空');
    if (!settings.localStorePath.trim())
        throw new Error('本地知识库路径不能为空');
    if (!Number.isSafeInteger(settings.evidenceCount) || settings.evidenceCount < 1 || settings.evidenceCount > 10)
        throw new Error('返回证据条数必须是 1 到 10 的整数');
    if (!Number.isSafeInteger(settings.evidenceMaxChars) || settings.evidenceMaxChars < 80 || settings.evidenceMaxChars > 1200)
        throw new Error('每条证据最多字数必须是 80 到 1200 的整数');
    if (settings.enhancedKnowledgeEnabled && settings.embeddingModel?.trim()) {
        if (!isHttpUrl(settings.embeddingBaseUrl))
            throw new Error('嵌入服务地址必须是无用户信息的 HTTP(S) 地址');
        const url = new URL(settings.embeddingBaseUrl);
        const local = ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
        if (url.search || url.hash || (!local && (!settings.embeddingAllowRemote || url.protocol !== 'https:')))
            throw new Error('仅允许本机嵌入服务；使用外部服务需明确开启并使用 HTTPS');
    }
    if (settings.ocrEnabled) {
        if (!isHttpUrl(settings.ocrBaseUrl))
            throw new Error('OCR Base URL 必须使用无用户信息的 http 或 https 地址');
        if (!settings.ocrModel.trim())
            throw new Error('OCR 模型不能为空');
    }
    if (settings.mineruEnabled) {
        if (!isHttpUrl(settings.mineruBaseUrl))
            throw new Error('MinerU Base URL 必须使用无用户信息的 http 或 https 地址');
        if (!Number.isSafeInteger(settings.mineruMaxBytes) || settings.mineruMaxBytes < KIB || settings.mineruMaxBytes > MINERU_AGENT_MAX_BYTES)
            throw new Error('MinerU 文件大小上限必须是 1KB 到 10MB 的整数');
        if (!Number.isSafeInteger(settings.mineruTimeoutMs) || settings.mineruTimeoutMs < 5 * SECOND_MS || settings.mineruTimeoutMs > 10 * MINUTE_MS)
            throw new Error('MinerU 超时必须是 5000 到 600000 毫秒的整数');
        if (!settings.mineruLanguage.trim())
            throw new Error('MinerU 语言不能为空');
    }
    if (settings.asrEnabled) {
        if (!isHttpUrl(settings.asrBaseUrl))
            throw new Error('ASR Base URL 必须使用无用户信息的 http 或 https 地址');
        if (!settings.asrModel.trim())
            throw new Error('ASR 模型不能为空');
    }
}
/**
 * MinerU 与原有 OCR 只要有一个没被显式关闭，图片识别就可用。
 * 旧配置里可能还没有 mineruEnabled 字段，按 schema 默认值（开启）处理，避免升级后图片识别被误判为关闭。
 */
export function isImageRecognitionAvailable(settings) {
    if (!settings)
        return false;
    return settings.ocrEnabled !== false || settings.mineruEnabled !== false;
}
function isHttpUrl(value) {
    try {
        const url = new URL(value);
        return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    }
    catch {
        return false;
    }
}
