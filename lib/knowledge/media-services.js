import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { MINERU_AGENT_BASE_URL, MINERU_AGENT_MAX_BYTES } from './settings.js';
const IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const AUDIO_MAX_BYTES = 100 * 1024 * 1024;
const MINERU_SUPPORTED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/jp2']);
const MINERU_SUPPORTED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'jp2']);
const MINERU_MIME_TO_EXTENSION = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/gif', 'gif'], ['image/bmp', 'bmp'], ['image/jp2', 'jp2']]);
/** MinerU 轻量接口除图片外还能解析文档；图片 OCR 入口必须把它们挡掉，否则工具语义会被放大。 */
const MINERU_DOCUMENT_EXTENSIONS = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'html', 'htm']);
const MINERU_POLL_INTERVAL_MS = 2000;
/** Shared across imports/settings uploads: never mutate the user's route configuration. */
const mineruScheduler = createMineruScheduler();

/** Bounded FIFO workflow pool; exported only to permit deterministic scheduler tests. */
export function createMineruScheduler({ concurrency = 2, maxQueue = 32, now = Date.now, pause = sleep, random = Math.random } = {}) {
    let active = 0;
    let cooldownUntil = 0;
    const queue = [];
    const remaining = (deadline) => {
        const value = deadline - now();
        if (value <= 0)
            throw new Error('MinerU 总时间预算已耗尽');
        return Math.ceil(value);
    };
    async function bounded(work, deadline) {
        let timer;
        try {
            return await Promise.race([
                Promise.resolve().then(() => { remaining(deadline); return work(); }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('MinerU 总时间预算已耗尽')), remaining(deadline)); }),
            ]);
        }
        finally { clearTimeout(timer); }
    }
    function drain() {
        while (active < concurrency && queue.length) {
            const entry = queue.shift();
            clearTimeout(entry.timer);
            if (entry.deadline <= now()) {
                entry.reject(new Error('MinerU 排队超时'));
                continue;
            }
            active += 1;
            bounded(entry.work, entry.deadline).then(entry.resolve, entry.reject).finally(() => { active -= 1; drain(); });
        }
    }
    function run(work, deadline) {
        if (active >= concurrency && queue.length >= maxQueue)
            return Promise.reject(new Error('MinerU 等待队列已满，请稍后重试'));
        return new Promise((resolve, reject) => {
            const entry = { work, deadline, resolve, reject };
            entry.timer = setTimeout(() => {
                const index = queue.indexOf(entry);
                if (index >= 0) { queue.splice(index, 1); reject(new Error('MinerU 排队超时')); }
            }, Math.max(1, deadline - now()));
            queue.push(entry);
            drain();
        });
    }
    async function wait(delay, deadline) {
        if (delay >= remaining(deadline))
            throw new Error('MinerU 重试等待超出总时间预算');
        if (delay > 0)
            await bounded(() => pause(delay), deadline);
    }
    async function request(url, options, deadline, consume) {
        for (let attempt = 0; attempt < 4; attempt += 1) {
            // Recheck after waking: another request may have extended the server's cooldown.
            while (cooldownUntil > now())
                await wait(cooldownUntil - now(), deadline);
            try {
                return await bounded(async () => {
                    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(remaining(deadline)) });
                    if (!response.ok) {
                        const error = new Error(`MinerU 请求失败（HTTP ${response.status}）`);
                        error.retryable = response.status === 429 || response.status >= 500 && response.status <= 599;
                        if (response.status === 429) {
                            const header = response.headers?.get('retry-after');
                            const seconds = header != null && /^\s*\d+(?:\.\d+)?\s*$/.test(header) ? Number(header) * 1000 : NaN;
                            const date = header ? Date.parse(header) - now() : NaN;
                            const retryAfter = Number.isFinite(seconds) ? seconds : Number.isFinite(date) ? Math.max(0, date) : 0;
                            error.delay = Math.max(retryAfter, 500 * 2 ** attempt * (1 + random() * 0.5));
                            cooldownUntil = Math.max(cooldownUntil, now() + error.delay);
                        }
                        // Release the response body/connection before a retry.
                        await response.body?.cancel();
                        throw error;
                    }
                    return consume(response);
                }, deadline);
            }
            catch (error) {
                const network = error instanceof TypeError || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET'].includes(error?.cause?.code || error?.code);
                if (attempt === 3 || !(error?.retryable || network))
                    throw error;
                await wait(error.delay || 500 * 2 ** attempt * (1 + random() * 0.5), deadline);
            }
        }
    }
    return { run, request };
}
/** 推理型视觉模型会先把输出预算用在推理上，给足输出上限才能拿到最终文字。 */
const OCR_MAX_OUTPUT_TOKENS = 16384;
const OCR_PROMPT = '请完整识别图片中的文字，保留标题、段落、列表和表格语义。只输出识别文本，不要解释。如果图片里没有任何文字，只回复固定标记 NO_TEXT，不要描述画面，不要编内容。';
/**
 * 识别图片文字。默认走 OpenAI 兼容的 chat/completions（DeepSeek 官方接口即为该协议）；
 * base URL 以 /anthropic 结尾时改走 Anthropic Messages（DeepSeek 的 multimodal 端点），
 * 用于只想用 DeepSeek 模型、或端点仅提供 Messages 的情况。
 */
async function recognizeImageUrlWithLegacyOcr(config, imageUrl) {
    const media = await downloadPublicMedia(imageUrl, IMAGE_MAX_BYTES, config.timeoutMs);
    if (!media.contentType.startsWith('image/'))
        throw new Error('URL 返回的内容不是图片');
    return recognizeImageBytesWithLegacyOcr(config, media.bytes, media.contentType, media.filename);
}
/** 直接识别本地图片字节，供本地文件导入和设置页上传复用。 */
async function recognizeImageBytesWithLegacyOcr(config, bytes, contentType = 'image/png', fileName = 'image.png') {
    if (!contentType.startsWith('image/'))
        throw new Error('文件不是可识别的图片');
    if (bytes.byteLength > IMAGE_MAX_BYTES)
        throw new Error(`图片超过大小限制 ${Math.floor(IMAGE_MAX_BYTES / 1024 / 1024)}MB`);
    const media = { bytes, contentType };
    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    if (isAnthropicEndpoint(baseUrl))
        return recognizeWithAnthropic(config, baseUrl, media);
    return recognizeWithOpenAiCompatible(config, baseUrl, media);
}
function isAnthropicEndpoint(baseUrl) {
    return /\/anthropic(?:\/v1)?$/i.test(baseUrl);
}
function anthropicMessagesUrl(baseUrl) {
    return /\/v1$/i.test(baseUrl) ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
}
async function recognizeWithOpenAiCompatible(config, baseUrl, media) {
    const response = await fetch(joinApiPath(baseUrl, 'chat/completions'), {
        method: 'POST',
        headers: await apiHeaders(config),
        signal: AbortSignal.timeout(config.timeoutMs),
        body: JSON.stringify({
            model: config.model,
            temperature: 0,
            max_tokens: OCR_MAX_OUTPUT_TOKENS,
            messages: [{
                    role: 'user',
                    content: [
                        { type: 'text', text: OCR_PROMPT },
                        { type: 'image_url', image_url: { url: `data:${media.contentType};base64,${media.bytes.toString('base64')}` } },
                    ],
                }],
        }),
    });
    const payload = await jsonResponse(response);
    const message = payload?.choices?.[0]?.message;
    const text = typeof message?.content === 'string' ? message.content.trim() : '';
    if (text)
        return text;
    if (typeof message?.reasoning_content === 'string' && message.reasoning_content.trim())
        throw new Error('OCR 模型只返回了推理过程，没有输出最终文字；请换用非推理视觉模型或重试');
    throw new Error('OCR 服务没有返回可用文字');
}
async function recognizeWithAnthropic(config, baseUrl, media) {
    const apiKey = await resolveApiKeyForConfig(config);
    const response = await fetch(anthropicMessagesUrl(baseUrl), {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(config.timeoutMs),
        body: JSON.stringify({
            model: config.model,
            max_tokens: OCR_MAX_OUTPUT_TOKENS,
            temperature: 0,
            messages: [{
                    role: 'user',
                    content: [
                        { type: 'image', source: { type: 'base64', media_type: media.contentType, data: media.bytes.toString('base64') } },
                        { type: 'text', text: OCR_PROMPT },
                    ],
                }],
        }),
    });
    const payload = await jsonResponse(response);
    const blocks = Array.isArray(payload?.content) ? payload.content : [];
    const text = blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();
    if (text)
        return text;
    if (blocks.some((block) => block?.type === 'thinking' || block?.type === 'reasoning'))
        throw new Error('OCR 模型只返回了推理过程，没有输出最终文字；请换用非推理视觉模型或重试');
    throw new Error('OCR 服务没有返回可用文字');
}
export async function recognizeImageUrl(config, imageUrl) {
    const fallback = () => recognizeImageUrlWithLegacyOcr(config, imageUrl);
    if (!config?.mineruEnabled)
        return fallback();
    const urlFileName = fileNameFromUrl(imageUrl);
    if (!isMineruUrlCandidate(urlFileName))
        return legacyOrReject(config, fallback, 'MinerU 不支持该图片 URL 的文件类型');
    try {
        const deadline = mineruDeadline(config);
        return await mineruScheduler.run(() => recognizeUrlWithMineruAgent(config, imageUrl, urlFileName, deadline), deadline);
    }
    catch (error) {
        warnMineruFailure('图片 URL 解析失败', error);
        return legacyOrReject(config, fallback, 'MinerU 图片 URL 解析失败');
    }
}
/** 识别本地图片字节；优先使用 MinerU 官方 Agent API，失败或超出官方限制时回退原有 OCR。 */
export async function recognizeImageBytes(config, bytes, contentType = 'image/png', fileName = 'image.png') {
    const fallback = () => recognizeImageBytesWithLegacyOcr(config, bytes, contentType, fileName);
    if (!config?.mineruEnabled)
        return fallback();
    const maxBytes = Number.isSafeInteger(config.mineruMaxBytes) ? Math.min(Math.max(config.mineruMaxBytes, 1024), MINERU_AGENT_MAX_BYTES) : MINERU_AGENT_MAX_BYTES;
    if (bytes.byteLength > maxBytes || !isMineruSupported(contentType, fileName))
        return legacyOrReject(config, fallback, '图片超过 MinerU 官方轻量接口限制或格式不受支持');
    try {
        const deadline = mineruDeadline(config);
        return await mineruScheduler.run(() => recognizeBytesWithMineruAgent(config, bytes, contentType, fileName, deadline), deadline);
    }
    catch (error) {
        warnMineruFailure('图片解析失败', error);
        return legacyOrReject(config, fallback, 'MinerU 图片解析失败');
    }
}
/** 回退不能把 MinerU 的真实原因吃掉，否则限频、超时、类型不支持都只剩一句“旧 OCR 失败”。 */
function warnMineruFailure(stage, error) {
    console.warn(`[knowledge] MinerU ${stage}，回退原有 OCR：${error instanceof Error ? error.message : String(error)}`);
}
function legacyOrReject(config, fallback, message) {
    if (config?.allowLegacyOcr === false)
        return Promise.reject(new Error(`${message}，且未开启原有 OCR 回退`));
    return fallback();
}
function isMineruSupported(contentType, fileName) {
    const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
    const extension = extensionFromFileName(fileName).toLowerCase();
    return MINERU_SUPPORTED_MIME.has(mime) || MINERU_SUPPORTED_EXTENSIONS.has(extension);
}
/** URL 只能靠路径扩展名预判：明确的文档类型直接走旧 OCR（它会校验 content-type），其余交给 MinerU 试。 */
function isMineruUrlCandidate(fileName) {
    const extension = extensionFromFileName(fileName).toLowerCase();
    return !MINERU_DOCUMENT_EXTENSIONS.has(extension);
}
function extensionFromFileName(fileName) {
    const clean = basenameFromPath(fileName);
    const dot = clean.lastIndexOf('.');
    return dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
}
function basenameFromPath(fileName) {
    return String(fileName || '').split(/[\\/]/).filter(Boolean).pop() || '';
}
function fileNameFromUrl(rawUrl) {
    try {
        return basenameFromPath(new URL(rawUrl).pathname);
    }
    catch {
        return '';
    }
}
/**
 * MinerU 用 file_name 的后缀判断文件类型，而 PDF/Office 内嵌图在识别前会被压成 JPEG：
 * 后缀必须以真实字节为准，否则 .png 名字配 JPEG 内容会让 MinerU 判错类型直接失败。
 */
function mineruFileName(fileName, contentType) {
    const clean = basenameFromPath(fileName || '').replace(/[<>:"|?*\u0000-\u001F]/g, '_').slice(0, 120) || 'mineru-image';
    const expected = extensionFromContentType(contentType);
    const dot = clean.lastIndexOf('.');
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    if (expected)
        return `${stem || 'mineru-image'}.${expected}`;
    if (MINERU_SUPPORTED_EXTENSIONS.has(extensionFromFileName(clean)))
        return clean;
    return `${stem.replace(/\.+$/, '') || 'mineru-image'}.jpg`;
}
function extensionFromContentType(contentType) {
    const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
    return MINERU_MIME_TO_EXTENSION.get(mime) || '';
}
function mineruDeadline(config) {
    return Date.now() + mineruTimeoutMs(config);
}
function mineruRemainingMs(deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
        throw new Error('MinerU 总时间预算已耗尽');
    return Math.ceil(remaining);
}
function mineruAgentUrl(baseUrl, suffix) {
    let base = String(baseUrl || MINERU_AGENT_BASE_URL).replace(/\/+$/, '');
    if (/\/api\/v1\/agent\/parse$/i.test(base))
        return `${base}/${suffix}`;
    if (/\/api\/v1\/agent$/i.test(base))
        return `${base}/${suffix}`;
    if (/\/api\/v1$/i.test(base))
        return `${base}/agent/${suffix}`;
    if (/\/api$/i.test(base))
        return `${base}/v1/agent/${suffix}`;
    if (/\/v1$/i.test(base))
        return `${base}/agent/${suffix}`;
    return `${base}/api/v1/agent/${suffix}`;
}
function mineruTimeoutMs(config) {
    const value = Number.isSafeInteger(config?.mineruTimeoutMs) ? config.mineruTimeoutMs : Number.isSafeInteger(config?.timeoutMs) ? config.timeoutMs : 120000;
    return Math.max(5000, Math.min(value, 600000));
}
async function mineruJson(response) {
    const text = await response.text();
    let payload;
    try {
        payload = JSON.parse(text);
    }
    catch {
        throw new Error(`MinerU 返回了非 JSON 响应（HTTP ${response.status}）`);
    }
    if (!response.ok || Number(payload?.code) !== 0) {
        const message = payload?.msg || payload?.error?.message || payload?.data?.err_msg || text.slice(0, 160);
        throw new Error(`MinerU 请求失败：HTTP ${response.status} ${String(message)}`);
    }
    return payload.data || {};
}
async function recognizeUrlWithMineruAgent(config, imageUrl, fileName, deadline) {
    const url = new URL(imageUrl);
    await assertPublicHttpUrl(url);
    const data = await mineruScheduler.request(mineruAgentUrl(config.mineruBaseUrl, 'parse/url'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            url: url.toString(),
            file_name: fileName || undefined,
            language: String(config.mineruLanguage || 'ch').trim() || 'ch',
            enable_table: true,
            is_ocr: true,
            enable_formula: false,
        }),
    }, deadline, mineruJson);
    if (!data.task_id)
        throw new Error('MinerU 未返回 task_id');
    return waitForMineruAgentResult(config, String(data.task_id), deadline);
}
async function recognizeBytesWithMineruAgent(config, bytes, contentType, fileName, deadline) {
    const uploadName = mineruFileName(fileName, contentType);
    const data = await mineruScheduler.request(mineruAgentUrl(config.mineruBaseUrl, 'parse/file'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            file_name: uploadName,
            language: String(config.mineruLanguage || 'ch').trim() || 'ch',
            enable_table: true,
            is_ocr: true,
            enable_formula: false,
        }),
    }, deadline, mineruJson);
    if (!data.task_id || !data.file_url)
        throw new Error('MinerU 未返回上传地址');
    // 上传地址来自服务端响应，mineruBaseUrl 又是可配置项：和入参 URL 一样过一遍私网校验。
    const uploadUrl = await assertServerMediaUrl(data.file_url);
    await mineruScheduler.request(uploadUrl, {
        method: 'PUT',
        // 多数 OSS 预签名只签 object key，但签了 content-type 的会因为缺这个头直接 403。
        headers: { 'content-type': contentType || 'application/octet-stream' },
        body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    }, deadline, async (response) => { await response.body?.cancel(); });
    return waitForMineruAgentResult(config, String(data.task_id), deadline);
}
async function waitForMineruAgentResult(config, taskId, deadline) {
    while (Date.now() < deadline) {
        const data = await mineruScheduler.request(mineruAgentUrl(config.mineruBaseUrl, `parse/${encodeURIComponent(taskId)}`), {}, deadline, mineruJson);
        if (data.state === 'done') {
            if (!data.markdown_url)
                throw new Error('MinerU 完成状态没有返回 Markdown 地址');
            const markdownUrl = await assertServerMediaUrl(data.markdown_url);
            const text = cleanMineruMarkdown(await mineruScheduler.request(markdownUrl, {}, deadline, (response) => response.text()));
            if (!text)
                throw new Error('MinerU 未返回可识别文字');
            return text;
        }
        if (data.state === 'failed')
            throw new Error(data.err_msg ? `MinerU 解析失败：${data.err_msg}` : 'MinerU 解析失败');
        await sleep(Math.min(MINERU_POLL_INTERVAL_MS, mineruRemainingMs(deadline)));
    }
    throw new Error(`MinerU 解析超时（task ${taskId}）`);
}
function cleanMineruMarkdown(text) {
    return String(text || '')
        .replace(/^\s*---\s*\n[\s\S]*?\n---\s*\n/, '')
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/<img\b[^>]*>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/** 使用 OpenAI 兼容 audio/transcriptions 接口转写可直接下载的音频 URL。 */
export async function transcribeAudioUrl(config, audioUrl) {
    const media = await downloadPublicMedia(audioUrl, AUDIO_MAX_BYTES, config.timeoutMs);
    return transcribeAudioBytes(config, media.bytes, media.contentType, media.filename);
}
/** 直接转写本地音频字节，供本地文件导入和设置页上传复用。 */
export async function transcribeAudioBytes(config, bytes, contentType = 'application/octet-stream', filename = 'audio.bin') {
    if (bytes.byteLength > AUDIO_MAX_BYTES)
        throw new Error(`音频超过大小限制 ${Math.floor(AUDIO_MAX_BYTES / 1024 / 1024)}MB`);
    const form = new FormData();
    form.set('model', config.model);
    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    form.set('file', new Blob([arrayBuffer], { type: contentType }), filename);
    const headers = {};
    const apiKey = await resolveApiKeyForConfig(config);
    if (apiKey)
        headers.authorization = `Bearer ${apiKey}`;
    const response = await fetch(joinApiPath(config.baseUrl, 'audio/transcriptions'), {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(config.timeoutMs),
        body: form,
    });
    const payload = await jsonResponse(response);
    const text = payload?.text;
    if (typeof text !== 'string' || !text.trim())
        throw new Error('ASR 服务没有返回可用转写文本');
    return text.trim();
}
async function resolveApiKeyForConfig(config) {
    if (typeof config?.apiKey === 'function')
        return String(await config.apiKey() || '').trim();
    return String(config?.apiKey || '').trim();
}
async function apiHeaders(config) {
    const apiKey = await resolveApiKeyForConfig(config);
    return {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    };
}
function joinApiPath(baseUrl, path) {
    return `${baseUrl.replace(/\/$/, '')}/${path}`;
}
async function jsonResponse(response) {
    const text = await response.text();
    let payload;
    try {
        payload = JSON.parse(text);
    }
    catch {
        throw new Error(`模型服务返回了非 JSON 响应（HTTP ${response.status}）`);
    }
    if (!response.ok) {
        const message = payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`;
        throw new Error(`模型服务请求失败：${String(message)}`);
    }
    return payload;
}
async function downloadPublicMedia(rawUrl, maxBytes, timeoutMs) {
    let current = new URL(rawUrl);
    for (let redirect = 0; redirect < 5; redirect += 1) {
        await assertPublicHttpUrl(current);
        const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location)
                throw new Error('媒体 URL 重定向缺少 Location');
            current = new URL(location, current);
            continue;
        }
        if (!response.ok)
            throw new Error(`媒体下载失败（HTTP ${response.status}）`);
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (declared > maxBytes)
            throw new Error(`媒体文件超过大小限制 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.byteLength > maxBytes)
            throw new Error(`媒体文件超过大小限制 ${Math.floor(maxBytes / 1024 / 1024)}MB`);
        const contentType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim();
        const filename = decodeURIComponent(current.pathname.split('/').pop() || 'media.bin');
        return { bytes, contentType, filename };
    }
    throw new Error('媒体 URL 重定向次数过多');
}
/**
 * 服务端响应里给出的上传/下载地址同样要防私网跳转：mineruBaseUrl 是可配置项，
 * 不能只信任入参 URL。域名解析不出来时无法构成 SSRF（fetch 自己会失败），
 * 把连接错误留给调用方，只在这里拦「能解析到私网」的情况。
 */
async function assertServerMediaUrl(rawUrl) {
    const url = new URL(String(rawUrl));
    try {
        await assertPublicHttpUrl(url);
    }
    catch (error) {
        const code = error?.code;
        if (code !== 'ENOTFOUND' && code !== 'ENODATA' && code !== 'EAI_AGAIN' && code !== 'EAI_NONAME')
            throw error;
    }
    return url;
}
async function assertPublicHttpUrl(url) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new Error('媒体 URL 只允许 http 或 https');
    if (url.username || url.password)
        throw new Error('媒体 URL 不允许携带用户名或密码');
    const addresses = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address)))
        throw new Error('媒体 URL 不能指向本机或私有网络地址');
}
function isPrivateAddress(address) {
    const normalized = address.toLowerCase();
    if (normalized === '::1' || normalized === '0.0.0.0' || normalized === '127.0.0.1')
        return true;
    if (normalized.startsWith('10.') || normalized.startsWith('127.') || normalized.startsWith('169.254.') || normalized.startsWith('192.168.'))
        return true;
    const match = /^172\.(\d+)\./.exec(normalized);
    if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31)
        return true;
    return normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe80:') || normalized === '::';
}
