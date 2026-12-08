import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { appendFile, copyFile, mkdir, open, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chooseNumberRowSnippet, chooseSectionSnippet, chooseSnippet, chooseTableSnippet, coverageRatio, extractTerms, hasStrongTermMatch, informativeTerms, isCoverageHit, isShellContent, isTableLeadIn, isTopicalMatch, matchedCharCount, normalizeQuantities, shellCarrier, standaloneNumbersIn } from './retrieval.js';
import { expandBySynonyms } from './synonyms.js';
import { filterLegacyForEnhanced, normalizeQuestionAliases, searchHybrid } from './hybrid-retrieval.js';
import { documentFingerprint } from './hybrid-sidecar.js';
import { MIB } from './units.js';
export { KNOWLEDGE_HIT_THRESHOLD, detectLanguage, hasVerbatimCopy, isKnowledgeHit, normalizeQuantities } from './retrieval.js';const TOKEN_PATTERN = /[\p{Script=Han}]|[a-zA-Z][a-zA-Z0-9_+#.-]*/gu;
// 4：索引记录新增 titleTokens（标题单独分词），用于「标题覆盖率」排序。
// 版本前进后，旧库在下一次检索时由 rebuildSearchIndex 原地重算，不需要重新导入资料。
const SEARCH_INDEX_VERSION = 4;
const SEARCH_CACHE_VERSION = 5;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
/**
 * 证据的相对截断线：排名分低于「最相关那条的 65%」的不再送进提示词。
 *
 * 不凑满 evidenceCount 条。多给一条弱相关的资料，模型就可能从里面硬凑答案；
 * 真有多篇同样相关时（「贴边怎么弄」的三篇），它们分数接近，一条都不会被切掉。
 */
const EVIDENCE_RELATIVE_CUTOFF = 0.65;
const processQueues = new Map();
/** 进程内检索缓存：key 为知识库路径，value 为 { fileSignature, contentSignature, records, stats, ... }。 */
const searchCaches = new Map();
const SEARCH_CACHE_MAX_ENTRIES = 2;
/** 单条写入后延迟合并写缓存文件，避免每加一篇就整份重写。 */
const SEARCH_CACHE_WRITE_DEBOUNCE_MS = 1_000;
const pendingCacheWrites = new Map();
const enrichedSnapshots = new WeakMap();
/** 将用户目录快捷写法解析为实际本地资料库路径。 */
export function resolveLocalStorePath(configuredPath) {
    const dshHome = process.env.DSH_HOME?.trim() || `${homedir()}/.dsh`;
    const expanded = configuredPath
        .trim()
        .replace(/^~(?=[\\/])/, homedir())
        .replace(/\$\{DSH_HOME\}|\$DSH_HOME(?![\w])/g, dshHome)
        .replace(/%DSH_HOME%/gi, dshHome);
    return resolve(expanded || `${dshHome}/project-knowledge-review/knowledge.json`);
}
/** 从中文、英文和技术标识中提取可用于零配置词法检索的 token。 */
export function tokenize(text) {
    return (text.toLowerCase().match(TOKEN_PATTERN) ?? []).filter((token) => token.length > 0);
}
function indexPath(path) { return `${path}.index.jsonl`; }
function searchCachePath(path) { return `${path}.search-cache.json`; }
function documentsPath(path) { return `${path}.documents`; }
function journalPath(path) { return `${path}.journal.json`; }
function categoriesPath(path) { return `${path}.categories.json`; }
function lockDirectory(path) { return `${path}.locks`; }
function contentFileName(id) { return `${createHash('sha256').update(id).digest('hex')}.json`; }
/** 同一进程按库排队，再用独占锁协调其他 DSH 进程，防止 sequence 与计数竞争。 */
async function withStoreLock(path, action) {
    const key = resolve(path);
    const previous = processQueues.get(key) ?? Promise.resolve();
    let releaseQueue;
    const current = new Promise((resolvePromise) => { releaseQueue = resolvePromise; });
    const queued = previous.then(() => current);
    processQueues.set(key, queued);
    await previous;
    let releaseFile;
    try {
        releaseFile = await acquireFileLock(key);
        return await action();
    }
    finally {
        await releaseFile?.();
        releaseQueue();
        if (processQueues.get(key) === queued)
            processQueues.delete(key);
    }
}
async function acquireFileLock(path) {
    const directory = lockDirectory(path);
    await mkdir(directory, { recursive: true });
    const token = randomUUID();
    const ticket = resolve(directory, `${Date.now()}-${process.pid}-${token}.ticket`);
    await writeFile(ticket, `${process.pid}\n${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    for (let attempt = 0; attempt < 400; attempt += 1) {
        await removeDeadTickets(directory, ticket);
        const tickets = (await readdir(directory)).filter((name) => name.endsWith('.ticket')).sort();
        if (tickets[0] === ticket.slice(directory.length + 1)) {
            const heartbeat = setInterval(() => { void utimes(ticket, new Date(), new Date()).catch(() => undefined); }, 15_000);
            heartbeat.unref();
            return async () => { clearInterval(heartbeat); try {
                await unlink(ticket);
            }
            catch { /* ticket 名唯一，只删除自身。 */ } };
        }
        await delay(25);
    }
    try {
        await unlink(ticket);
    }
    catch { /* 超时清理自身票据。 */ }
    throw new Error('本地知识库正被另一个进程写入，请稍后重试');
}
async function removeDeadTickets(directory, ownTicket) {
    for (const name of await readdir(directory)) {
        if (!name.endsWith('.ticket'))
            continue;
        const target = resolve(directory, name);
        if (target === ownTicket)
            continue;
        try {
            const [ownerPidText] = (await readFile(target, 'utf8')).split(/\r?\n/);
            const ownerPid = Number(ownerPidText);
            const info = await stat(target);
            if ((!Number.isSafeInteger(ownerPid) || !processExists(ownerPid)) && Date.now() - info.mtimeMs > 2_000)
                await unlink(target);
        }
        catch { /* 票据可能正被其所有者释放。 */ }
    }
}
/** 读取 v2 清单；首次遇到旧 v1 JSON 时自动迁移且保留原始备份。 */
async function ensureIndexedStore(path) {
    try {
        const parsed = await readStoreJson(path);
        if (parsed.version === 2 && typeof parsed.documentCount === 'number')
            return recoverPendingWrite(path, normalizeManifest(parsed));
        if ('documents' in parsed && Array.isArray(parsed.documents))
            return migrateLegacyStore(path, parsed.documents);
        throw new Error('本地知识库格式不受支持');
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw new Error('本地知识库文件无法读取，请检查 localStorePath 是否指向合法 JSON 文件');
        const manifest = { version: 2, documentCount: 0, retrievalRevision: 0 };
        await mkdir(dirname(path), { recursive: true });
        await mkdir(documentsPath(path), { recursive: true });
        await writeFile(indexPath(path), '', 'utf8');
        await saveManifest(path, manifest);
        return manifest;
    }
}
function normalizeManifest(manifest) {
    const documentCount = Number.isFinite(manifest.documentCount) ? Math.max(0, Math.trunc(manifest.documentCount)) : 0;
    const retrievalRevision = Number.isFinite(manifest.retrievalRevision) ? Math.max(0, Math.trunc(manifest.retrievalRevision)) : 0;
    return { version: 2, documentCount, retrievalRevision };
}
function advanceManifest(manifest, documentCount = manifest.documentCount) {
    return normalizeManifest({ version: 2, documentCount, retrievalRevision: (manifest.retrievalRevision || 0) + 1 });
}
/** 将旧版整库 JSON 一次迁移为轻量 JSONL 索引与按单条保存的原文。 */
async function migrateLegacyStore(path, documents) {
    await mkdir(dirname(path), { recursive: true });
    await mkdir(documentsPath(path), { recursive: true });
    await preserveLegacyBackup(path);
    await writeIndex(path, `${indexPath(path)}.tmp`, async (handle) => {
        for (let sequence = 0; sequence < documents.length; sequence += 1) {
            const document = documents[sequence];
            const record = toIndexRecord(document, sequence + 1);
            await writeStoreJson(resolveContentPath(path, record.contentFile), document);
            await handle.write(`${JSON.stringify(record)}\n`);
        }
    });
    const manifest = normalizeManifest({ version: 2, documentCount: documents.length, retrievalRevision: 1 });
    await saveManifest(path, manifest);
    invalidateSearchCache(path);
    return manifest;
}
async function preserveLegacyBackup(path) {
    const preferred = `${path}.v1.backup.json`;
    try {
        await copyFile(path, preferred, constants.COPYFILE_EXCL);
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
        const unique = `${path}.v1.backup.${Date.now()}-${randomUUID().slice(0, 8)}.json`;
        await copyFile(path, unique, constants.COPYFILE_EXCL);
    }
}
function toIndexRecord(document, sequence) {
    const terms = [...new Set(extractTerms(`${document.title}\n${document.content}`))];
    const titleTerms = [...new Set(extractTerms(document.title))];
    return {
        sequence,
        id: document.id,
        title: document.title,
        source: document.source,
        createdAt: document.createdAt,
        contentLength: document.content.length,
        updatedAt: document.updatedAt ?? document.createdAt,
        summary: document.summary,
        summarySource: document.summarySource,
        systemCategory: document.systemCategory,
        userCategory: document.userCategory,
        images: Array.isArray(document.images) ? document.images.slice(0, 10) : [],
        ...(document.originalFile?.path ? { originalFile: document.originalFile } : {}),
        ...(document.originalLink ? { originalLink: document.originalLink } : {}),
        tokens: terms,
        // 标题词单独存一份：排序时要能区分「标题就是在讲这件事」和「正文顺带提到」。
        titleTokens: titleTerms,
        searchLength: terms.length,
        termVersion: SEARCH_INDEX_VERSION,
        hybridDigest: documentFingerprint(document),
        contentFile: contentFileName(document.id),
    };
}
async function readStoreJson(path) {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}
async function writeStoreJson(path, value, indent) {
    const content = `${JSON.stringify(value, null, indent)}\n`;
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, path);
}
function saveManifest(path, manifest) {
    return writeStoreJson(path, manifest, 2);
}
function appendIndexRecord(path, record) {
    return appendFile(indexPath(path), `${JSON.stringify(record)}\n`, 'utf8');
}
/** 调用方持有库锁。只有新增和正文替换会更新清单。 */
async function persistDocument(path, document, record, version, newManifest) {
    const journal = journalPath(path);
    await writeStoreJson(journal, { version, document, record });
    await writeStoreJson(resolveContentPath(path, record.contentFile), document);
    if (version === 1)
        await appendIndexRecord(path, record);
    else
        await replaceIndexRecord(path, record);
    if (newManifest)
        await saveManifest(path, newManifest);
    await unlink(journal);
}
/** 若上次进程在写入中退出，按 journal 幂等补齐原文、索引与清单。 */
async function recoverPendingWrite(path, manifest) {
    let journal;
    try {
        journal = await readStoreJson(journalPath(path));
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return manifest;
        throw new Error('本地知识库恢复日志损坏，请检查 journal 文件');
    }
    await writeStoreJson(resolveContentPath(path, journal.record.contentFile), journal.document);
    await repairTrailingIndexLine(path);
    if (journal.version === 2)
        await replaceIndexRecord(path, journal.record);
    else if (!(await indexContainsId(path, journal.record.id)))
        await appendIndexRecord(path, journal.record);
    const recovered = advanceManifest(manifest, Math.max(manifest.documentCount, journal.record.sequence));
    await saveManifest(path, recovered);
    await unlink(journalPath(path));
    invalidateSearchCache(path);
    return recovered;
}
/** 流式遍历轻量索引；不会把全部原文或全部元数据同时载入内存。 */
async function forEachIndex(path, visit) {
    const lines = createInterface({ input: createReadStream(indexPath(path), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) {
        if (!line.trim())
            continue;
        try {
            await visit(JSON.parse(line.replace(/^\uFEFF/, '')));
        }
        catch (error) {
            if (error instanceof SyntaxError)
                throw new Error('本地知识库轻量索引损坏，请从 v1 备份恢复或重新导入资料');
            throw error;
        }
    }
}
async function indexContainsId(path, id) {
    let found = false;
    await forEachIndex(path, (record) => { if (record.id === id)
        found = true; });
    return found;
}
async function writeIndex(path, temporary, write) {
    const handle = await open(temporary, 'w');
    try {
        await write(handle);
    }
    finally {
        await handle.close();
    }
    await rename(temporary, indexPath(path));
}
/** 原子替换一条轻量索引记录，保持其他资料的 sequence 与顺序不变。 */
async function replaceIndexRecord(path, replacement) {
    const temporary = `${indexPath(path)}.${process.pid}.${randomUUID()}.tmp`;
    await writeIndex(path, temporary, async (handle) => {
        let replaced = false;
        await forEachIndex(path, async (record) => {
            if (record.id === replacement.id) {
                replaced = true;
                record = replacement;
            }
            await handle.write(`${JSON.stringify(record)}\n`);
        });
        if (!replaced)
            throw new Error('要更新的本地资料索引不存在');
    });
}
/** journal 存在时只修复末尾半行；中间损坏不会被静默吞掉。 */
async function repairTrailingIndexLine(path) {
    const target = indexPath(path);
    const handle = await open(target, 'r+');
    try {
        const info = await handle.stat();
        if (!info.size)
            return;
        const readSize = Math.min(info.size, MIB);
        const buffer = Buffer.alloc(readSize);
        await handle.read(buffer, 0, readSize, info.size - readSize);
        if (buffer[readSize - 1] === 0x0a)
            return;
        const lastNewline = buffer.lastIndexOf(0x0a);
        const truncateAt = info.size - readSize + lastNewline + 1;
        await handle.truncate(Math.max(0, truncateAt));
    }
    finally {
        await handle.close();
    }
}
/** 将纯文本资料持久化到零配置本地库，journal 保证中断后可自动补偿。 */
const documentSavedListeners = new Map();

export function onLocalDocumentSaved(path, listener) {
    const key = resolve(path);
    const listeners = documentSavedListeners.get(key) ?? new Set();
    listeners.add(listener);
    documentSavedListeners.set(key, listeners);
    return () => {
        listeners.delete(listener);
        if (!listeners.size) documentSavedListeners.delete(key);
    };
}

function notifyDocumentSaved(path, id) {
    for (const listener of documentSavedListeners.get(resolve(path)) ?? []) {
        try { listener(id); } catch { /* Background indexing must not change the save result. */ }
    }
}

export async function listLocalDocumentIds(path) {
    return withStoreLock(path, async () => {
        await ensureIndexedStore(path);
        const ids = [];
        await forEachIndex(path, ({ id }) => ids.push(id));
        return ids;
    });
}

export async function addLocalDocument(path, title, content, source = '用户粘贴文本', images = [], options = {}) {
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (!cleanTitle || !cleanContent)
        throw new Error('资料标题和内容不能为空');
    const cleanImages = normalizeDocumentImages(images);
    const questionAliases = normalizeQuestionAliases(options.questionAliases);
    const originalLink = normalizeOriginalLink(options.originalLink);
    return withStoreLock(path, async () => {
        const manifest = await ensureIndexedStore(path);
        const now = new Date().toISOString();
        const document = {
            id: `${Date.now()}-${randomUUID().slice(0, 8)}`,
            title: cleanTitle,
            source: source.trim() || '用户粘贴文本',
            content: cleanContent,
            createdAt: now,
            updatedAt: now,
            summary: buildExtractiveSummary(cleanContent, cleanTitle),
            summarySource: 'extractive',
            systemCategory: classifyLocalDocument(cleanTitle, cleanContent),
            userCategory: null,
            images: cleanImages,
            ...(originalLink ? { originalLink } : {}),
            ...(options.originalFile?.path && /^[a-f0-9]{64}\.[a-z0-9]{1,15}$/i.test(options.originalFile.path) ? { originalFile: { path: options.originalFile.path, name: String(options.originalFile.name || '原件').slice(0, 240), size: Number(options.originalFile.size) || 0, mediaType: String(options.originalFile.mediaType || 'application/octet-stream') } } : {}),
            ...(Array.isArray(options.blocks) && options.blocks.length ? { blocks: options.blocks } : {}),
            ...(questionAliases.length ? { questionAliases } : {}),
        };
        const record = toIndexRecord(document, manifest.documentCount + 1);
        const newManifest = advanceManifest(manifest, record.sequence);
        await persistDocument(path, document, record, 1, newManifest);
        const cacheUpdated = await addRecordToSearchCache(path, record, manifest.documentCount, makeContentSignature(newManifest));
        if (!cacheUpdated)
            invalidateSearchCache(path);
        if (!options.deferSearchCache)
            scheduleSearchCacheWrite(path);
        notifyDocumentSaved(path, document.id);
        return document;
    });
}
/**
 * 先扫描轻量 token 索引做 BM25 召回，再在本地做一次轻量精排，最后按条款边界截取证据。
 *
 * 打分不再用“命中词数 ÷ 问题词数”：问题说得越长分母越大、分数越低。现在按词的稀有度
 * （IDF）累加，长度归一只用资料自身长度，问句长短不会再把正常提问挡在门外。
 */
export async function searchLocalKnowledge(path, question, topK, options = {}) {
    const enhanced = options.enhanced?.enabled === true ? options.enhanced : undefined;
    if (enhanced && typeof question === 'string' && question.trim()) {
        const snapshot = (await tryFastSearchCache(path)) ?? await withStoreLock(path, () => getSearchCacheLocked(path));
        const evidenceLimit = clampInteger(options.evidenceCount ?? topK ?? 5, 1, 10);
        const maxChars = clampInteger(options.maxSnippetChars ?? 320, 40, 2000);
        // Snapshot index metadata; don't hold the store lock while waiting on the embedding service.
        const records = snapshot.records.slice();
        if (records.some((record) => !Object.hasOwn(record, 'hybridDigest'))) {
            let digestSnapshot = enrichedSnapshots.get(snapshot.records);
            if (!digestSnapshot) {
                digestSnapshot = new Map();
                await forEachIndex(path, (record) => { if (record.hybridDigest) digestSnapshot.set(record.id, record.hybridDigest); });
                enrichedSnapshots.set(snapshot.records, digestSnapshot);
            }
            for (const record of records) if (!Object.hasOwn(record, 'hybridDigest'))
                Object.defineProperty(record, 'hybridDigest', { value: digestSnapshot.get(record.id) });
        }
        const result = await searchHybrid({ path, records, question: question.trim().slice(0, 3000),
            evidenceLimit, maxChars, options: enhanced, loadDocument: (id) => readIndexedDocument(path, id) });
        if (result !== null)
            return result;
        const legacy = await searchLegacyKnowledge(path, question, topK, options);
        return filterLegacyForEnhanced(legacy, question);
    }
    return searchLegacyKnowledge(path, question, topK, options);
}

async function searchLegacyKnowledge(path, question, topK, options) {
    let baseTerms = extractTerms(question);
    const normalizedQuestion = normalizeQuantities(question);
    if (!baseTerms.length) {
        // 纯俄语 / 泰语 / 越南语提问：本地分词拿不到中文词，先用同义词表映射成中文再检索。
        const mapped = expandBySynonyms(normalizedQuestion);
        baseTerms = [...new Set(mapped.flatMap((word) => extractTerms(word)))];
    }
    if (!baseTerms.length)
        return [];
    const evidenceLimit = clampInteger(options.evidenceCount ?? topK ?? 5, 1, 10);
    const maxChars = clampInteger(options.maxSnippetChars ?? 320, 40, 2000);
    const fast = await tryFastSearchCache(path);
    if (fast)
        return runSearchWithCache(path, fast.records, fast.stats, baseTerms, evidenceLimit, maxChars, normalizedQuestion);
    return withStoreLock(path, async () => {
        const { records, stats } = await getSearchCacheLocked(path);
        return runSearchWithCache(path, records, stats, baseTerms, evidenceLimit, maxChars, normalizedQuestion);
    });
}

async function runSearchWithCache(path, records, stats, baseTerms, evidenceLimit, maxChars, normalizedQuestion) {
    if (!records.length)
        return [];
    // 「问打标机但库里没有打标机资料」这种擦边命中，由每条结果自己的覆盖率挡掉（见 scoreRecords）：
    // 覆盖率只看提问与这一篇资料的重合度，不会像旧的「词表里缺几个词就整句拦掉」那样，
    // 把「M10 以下职级去美国出差」这类带地名、带修饰语的正常提问一起拦死。
    let queryTerms = baseTerms;
    let scored = scoreRecords(records, queryTerms, stats);
    // 第一次没命中：用本地同义词扩展再查一遍，仍然只走本地检索。
    if (!hasHit(scored)) {
        const extra = expandBySynonyms(normalizedQuestion);
        if (extra.length) {
            const expanded = [...new Set([...baseTerms, ...extra.flatMap((word) => extractTerms(word))])];
            if (expanded.length > baseTerms.length) {
                const rescored = scoreRecords(records, expanded, stats);
                if (hasHit(rescored)) {
                    queryTerms = expanded;
                    scored = rescored;
                }
            }
        }
    }
    const candidateLimit = Math.max(24, evidenceLimit * 6);
    const candidates = scored
        .sort((left, right) => right.baseScore - left.baseScore)
        .slice(0, candidateLimit);
    const queryNumbers = standaloneNumbersIn(normalizedQuestion);
    const results = [];
    for (const candidate of candidates) {
        const document = await readIndexedDocument(path, candidate.record.id);
        // 长资料（整本手册、整份参数表）先定位章节再在章节内取片段，
        // 否则窗口会落在第一个撞词的地方，真正讲这件事的那一节拿不到。
        const sectionSnippet = chooseSectionSnippet(document.content, queryTerms, maxChars, (term) => stats.idf(term));
        const rawSnippet = sectionSnippet || chooseSnippet(document.content, queryTerms, maxChars, (term) => stats.idf(term));
        if (!rawSnippet)
            continue;
        // 正文只有视频链接或配图占位的资料（这套语料里有三百来篇）：片段里说清楚载体，
        // 否则模型只看到一行标题，会自己编一套步骤出来。
        const carrier = isShellContent(document.content) ? shellCarrier(document.content) : '';
        const snippet = carrier ? `${rawSnippet}（本篇只有${carrier}，没有文字步骤）` : rawSnippet;
        const videoUrls = [...new Set((String(document.content || '').match(/https?:\/\/[^\s<>"'，。；）)】]+/g) || []).map((url) => url.replace(/[.,，。；;）)】]+$/, '')).filter((url) => /(?:\.mp4(?:\?|$)|\.mov(?:\?|$)|\.m3u8(?:\?|$)|youtube\.com\/watch|youtu\.be\/|bilibili\.com\/video|v\.qq\.com\/|douyin\.com\/video|tiktok\.com\/@)/i.test(url)))].slice(0, 8);
        const titleTerms = new Set(extractTerms(document.title));
        const titleHits = queryTerms.filter((term) => titleTerms.has(term)).length;
        const titleBoost = 1 + Math.min(0.36, titleHits * 0.12);
        const snippetNumbers = numbersIn(snippet);
        const numberBoost = queryNumbers.size && snippetNumbers.size
            ? ([...queryNumbers].some((value) => snippetNumbers.has(value)) ? 1.1 : 0.85)
            : 1;
        const 条们 = [{ snippet, rankingScore: candidate.baseScore * titleBoost * numberBoost, strong: false }];
        // 这篇资料是不是真的在讲提问里的词（出现多次或密度够），
        // 还是只在某一句里顺口提过一次。单薄提问靠它决定算不算命中。
        const topical = isTopicalMatch(document.content, queryTerms);
        // “职级分类如下：”这种引导句后面才是表；表格被切成另一段时补一条，便于部分回答。
        if (isTableLeadIn(snippet)) {
            const table = chooseTableSnippet(document.content, queryTerms, maxChars);
            if (table && !duplicateSnippet(snippet, table))
                条们.push({ snippet: table, rankingScore: candidate.baseScore * titleBoost * numberBoost * 0.98 });
        }
        // 参数表题：把「最接近提问尺寸的那一行」连表头一起补进来，
        // 否则只按关键词取窗，经常只拿到 5mm 开头的那几行，看不到 14/16mm。
        if (queryNumbers.size) {
            const rowSnippet = chooseNumberRowSnippet(document.content, queryNumbers, Math.max(maxChars, 500), queryTerms);
            if (rowSnippet)
                条们.push({ snippet: rowSnippet, rankingScore: candidate.baseScore * titleBoost * 2.0, strong: true });
        }
        for (const item of 条们) {
            results.push({
                documentTitle: document.title,
                source: document.source,
                ...(document.originalLink ? { originalLink: document.originalLink } : {}),
                ...(document.originalFile?.path ? { originalPreviewUrl: `/api/project-knowledge-review/knowledge/materials/${encodeURIComponent(document.id)}/original` } : {}),
                snippet: item.snippet,
                images: Array.isArray(document.images) ? document.images.slice(0, 10) : [],
                videoUrls,
                // 对外的 score 是覆盖率（0~1），标题命中最多再补 0.1，整体不超过 1。
                // 它不随库里的篇数变化，调用方（host.js 的 是命中、index.js 的 confidence）
                // 看到的数值在加减资料之后仍然可比。
                score: Number(Math.min(1, candidate.coverage * titleBoost).toFixed(3)),
                coverage: candidate.coverage,
                titleCoverage: candidate.titleCoverage,
                matchedChars: candidate.matchedChars,
                topical,
                rankingScore: item.rankingScore,
                baseScore: candidate.baseScore,
                strong: item.strong === true,
            });
        }
    }
    results.sort((left, right) => right.rankingScore - left.rankingScore || right.baseScore - left.baseScore);
    const eligible = results.filter((result) => isCoverageHit(result.coverage, result.matchedChars, result.titleCoverage, result.topical));
    // 截图类资料（正文只有几个 OCR 词）不该挤掉真正的文档：先用文档类结果填充，
    // 名额有剩再补截图类。这样“怎么操作”这类问题仍能拿到图，但不会被图占满。
    const isImageResult = (item) => /\.(png|jpe?g|gif|bmp|webp)$/i.test(String(item.source || ''));
    const ordered = [...eligible.filter((item) => !isImageResult(item)), ...eligible.filter(isImageResult)];
    // 相对截断：凑满 evidenceCount 条不是目标。最相关的那篇之外，分数掉到它
    // 六成五以下的就不要了 —— 「TubesT怎么关闭渲染」会带出同产品的《TubesT-手动排序》
    // 《TubesT-切割头配置》（标题覆盖率只有 0.56），它们一进提示词，模型就会从里面硬凑答案。
    // 同分或接近的仍然全给（「贴边怎么弄」确实有三篇都在讲贴边）。
    const bestRank = ordered.reduce((best, item) => Math.max(best, Number(item.rankingScore) || 0), 0);
    const rankFloor = bestRank * EVIDENCE_RELATIVE_CUTOFF;
    const final = [];
    for (const result of ordered) {
        if (final.length >= evidenceLimit)
            break;
        // 第一条无论如何都要留：它就是最相关的那篇。
        if (final.length && !result.strong && (Number(result.rankingScore) || 0) < rankFloor)
            continue;
        if (!result.strong && final.some((existing) => duplicateSnippet(existing.snippet, result.snippet)))
            continue;
        final.push({
            documentTitle: result.documentTitle,
            source: result.source,
            ...(result.originalLink ? { originalLink: result.originalLink } : {}),
            snippet: result.snippet,
            images: result.images ?? [],
            videoUrls: result.videoUrls ?? [],
            score: result.score,
            // 带上判定输入：调用方（host.js 的 是命中）要能复算同一条命中线。
            // 只看 score 会漏掉「覆盖率不到线、但实词命中够多」这一类，
            // 比如「M10以下职级去美国出差的交通费标准是？」覆盖率只有 0.438。
            coverage: result.coverage,
            titleCoverage: result.titleCoverage,
            matchedChars: result.matchedChars,
            topical: result.topical,
        });
    }
    return final;
}

function clampInteger(value, minimum, maximum) {
    const number = Math.trunc(Number(value));
    return Math.max(minimum, Math.min(maximum, Number.isFinite(number) ? number : minimum));
}

async function loadIndexRecords(path) {
    const records = [];
    await forEachIndex(path, (record) => { records.push(record); });
    return records;
}

function toSearchCacheRecord(record) {
    const tokens = Array.isArray(record.tokens) ? record.tokens : [];
    const result = {
        id: record.id,
        tokens,
        titleTokens: Array.isArray(record.titleTokens) ? record.titleTokens : [],
        searchLength: Number.isFinite(record.searchLength) ? record.searchLength : tokens.length,
        termVersion: record.termVersion ?? SEARCH_INDEX_VERSION,
        source: String(record.source ?? ''),
        title: String(record.title ?? ''),
    };
    if (record.originalLink)
        result.originalLink = record.originalLink;
    if (typeof record.hybridDigest === 'string')
        Object.defineProperty(result, 'hybridDigest', { value: record.hybridDigest });
    return result;
}

function isSearchCacheRecord(value) {
    return Boolean(value)
        && typeof value.id === 'string'
        && Array.isArray(value.tokens)
        && value.tokens.every((token) => typeof token === 'string')
        && Number.isFinite(value.searchLength)
        && value.searchLength >= 0;
}

/** 只 stat 索引和清单，不读文件；用于内存命中时的快速过期判断。 */
async function fastIndexSignature(path) {
    const [indexInfo, manifestInfo] = await Promise.all([stat(indexPath(path)), stat(path)]);
    return `${indexInfo.size}:${Math.trunc(indexInfo.mtimeMs)}:${manifestInfo.size}:${Math.trunc(manifestInfo.mtimeMs)}`;
}

function makeContentSignature(manifest) {
    const normalized = normalizeManifest(manifest);
    return `${normalized.retrievalRevision}:${normalized.documentCount}`;
}

function collectSearchStats(records) {
    const documentFrequency = new Map();
    let totalLength = 0;
    for (const record of records) {
        const terms = new Set(record.tokens ?? []);
        totalLength += Math.max(1, record.searchLength ?? terms.size);
        for (const term of terms)
            documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
    const averageLength = totalLength / Math.max(1, records.length);
    const total = records.length;
    return { documentFrequency, totalLength, averageLength, total };
}

function makeSearchStats(documentFrequency, averageLength, total) {
    return {
        idf(term) {
            const frequency = documentFrequency.get(term) ?? 0;
            // 带 +1 平滑的 BM25 IDF：小资料库里单篇命中也有稳定的正分，
            // 大资料库里罕见词权重更高。
            return Math.log(1 + (total + 1) / (frequency + 0.5));
        },
        averageLength,
    };
}

/** 删除本进程的缓存条目；缓存文件靠签名判断过期，不需要立即删除。 */
export function invalidateSearchCache(path) {
    searchCaches.delete(resolve(path));
    clearPendingSearchCacheWrite(path);
}

function clearPendingSearchCacheWrite(path) {
    const key = resolve(path);
    const timer = pendingCacheWrites.get(key);
    if (timer) {
        clearTimeout(timer);
        pendingCacheWrites.delete(key);
    }
}

/** 单条写入后延迟合并写缓存文件；内存已增量更新，文件暂时过期不会导致错误。 */
function scheduleSearchCacheWrite(path) {
    const key = resolve(path);
    if (pendingCacheWrites.has(key))
        return;
    const timer = setTimeout(() => {
        pendingCacheWrites.delete(key);
        void buildSearchCache(path).catch((error) => {
            console.warn(`[project-knowledge-review] 检索缓存后台写入失败：${error instanceof Error ? error.message : error}`);
        });
    }, SEARCH_CACHE_WRITE_DEBOUNCE_MS);
    timer.unref?.();
    pendingCacheWrites.set(key, timer);
}

function makeCacheEntry(fileSignature, contentSignature, records, documentFrequency, totalLength) {
    const documentCount = records.length;
    return {
        fileSignature,
        contentSignature,
        records,
        documentFrequency,
        totalLength,
        documentCount,
        stats: makeSearchStats(documentFrequency, totalLength / Math.max(1, documentCount), documentCount),
    };
}

/** 记住一个缓存条目；最多保留两条，避免用户切换知识库路径后旧缓存一直占内存。 */
function rememberSearchCache(key, entry) {
    searchCaches.set(key, entry);
    while (searchCaches.size > SEARCH_CACHE_MAX_ENTRIES) {
        for (const oldKey of searchCaches.keys()) {
            if (oldKey === key)
                continue;
            searchCaches.delete(oldKey);
            break;
        }
    }
}

async function fileExists(target) {
    try {
        await stat(target);
        return true;
    }
    catch {
        return false;
    }
}

async function fileSize(target) {
    try {
        return (await stat(target)).size;
    }
    catch {
        return 0;
    }
}

/** 内存命中且没有 journal 时，只 stat 索引/清单/journal，不加锁、不读文件。 */
async function tryFastSearchCache(path) {
    const key = resolve(path);
    const entry = searchCaches.get(key);
    if (!entry)
        return null;
    try {
        const [fast, journalExists] = await Promise.all([
            fastIndexSignature(path),
            fileExists(journalPath(path)),
        ]);
        if (journalExists || entry.fileSignature !== fast)
            return null;
        return entry;
    }
    catch {
        return null;
    }
}

async function readSearchCacheFile(path, contentSignature, fileSignature) {
    try {
        const raw = await readStoreJson(searchCachePath(path));
        if (raw.version !== SEARCH_CACHE_VERSION || raw.termVersion !== SEARCH_INDEX_VERSION || raw.contentSignature !== contentSignature || !Array.isArray(raw.records))
            return null;
        if (!raw.records.every(isSearchCacheRecord) || raw.records.length !== raw.documentCount)
            return null;
        const records = raw.records.map(toSearchCacheRecord);
        const documentFrequency = new Map(Object.entries(raw.documentFrequency ?? {}));
        const totalLength = Number(raw.totalLength) || 0;
        return makeCacheEntry(fileSignature, contentSignature, records, documentFrequency, totalLength);
    }
    catch {
        return null;
    }
}

/** 调用方必须已持有 withStoreLock；从当前索引重建缓存文件并载入内存。 */
async function buildSearchCacheLocked(path) {
    let manifest = await ensureIndexedStore(path);
    let records = await loadIndexRecords(path);
    if (records.some((record) => record.termVersion !== SEARCH_INDEX_VERSION)) {
        await rebuildSearchIndex(path);
        records = await loadIndexRecords(path);
        manifest = await ensureIndexedStore(path);
    }
    const fileSignature = await fastIndexSignature(path);
    const contentSignature = makeContentSignature(manifest);
    const cacheRecords = records.map(toSearchCacheRecord);
    const statsRaw = collectSearchStats(cacheRecords);
    const payload = {
        version: SEARCH_CACHE_VERSION,
        termVersion: SEARCH_INDEX_VERSION,
        contentSignature,
        fileSignature,
        createdAt: new Date().toISOString(),
        documentCount: cacheRecords.length,
        averageLength: statsRaw.averageLength,
        totalLength: statsRaw.totalLength,
        documentFrequency: Object.fromEntries(statsRaw.documentFrequency),
        records: cacheRecords,
    };
    await writeStoreJson(searchCachePath(path), payload);
    clearPendingSearchCacheWrite(path);
    rememberSearchCache(resolve(path), makeCacheEntry(fileSignature, contentSignature, cacheRecords, statsRaw.documentFrequency, statsRaw.totalLength));
    const info = await stat(searchCachePath(path));
    return { documentCount: cacheRecords.length, cachePath: searchCachePath(path), bytes: info.size, source: 'index' };
}

export async function buildSearchCache(path) {
    return withStoreLock(path, async () => buildSearchCacheLocked(path));
}

/** 调用方必须已持有 withStoreLock；优先内存，其次缓存文件。 */
async function loadSearchCacheLocked(path) {
    const manifest = await ensureIndexedStore(path);
    const key = resolve(path);
    const fileSignature = await fastIndexSignature(path);
    const contentSignature = makeContentSignature(manifest);
    const cached = searchCaches.get(key);
    if (cached?.contentSignature === contentSignature) {
        cached.fileSignature = fileSignature;
        return { entry: cached, source: 'memory' };
    }
    const fromFile = await readSearchCacheFile(path, contentSignature, fileSignature);
    if (fromFile) {
        rememberSearchCache(key, fromFile);
        return { entry: fromFile, source: 'file' };
    }
}
async function getSearchCacheLocked(path) {
    const cached = await loadSearchCacheLocked(path);
    if (cached)
        return { records: cached.entry.records, stats: cached.entry.stats, source: cached.source };
    await buildSearchCacheLocked(path);
    const built = searchCaches.get(resolve(path));
    if (!built)
        throw new Error('知识库检索缓存生成失败');
    return { records: built.records, stats: built.stats, source: 'index' };
}

/** 后台预热时调用；缓存文件存在则读入内存，缺失或过期时按选项重建。 */
export async function warmSearchCache(path, options = {}) {
    const rebuildIfMissing = options.rebuildIfMissing !== false;
    if (!(await fileExists(path)))
        return { documentCount: 0, cachePath: searchCachePath(path), bytes: 0, source: 'none' };
    return withStoreLock(path, async () => {
        const cached = await loadSearchCacheLocked(path);
        if (cached)
            return { documentCount: cached.entry.documentCount, cachePath: searchCachePath(path), bytes: await fileSize(searchCachePath(path)), source: cached.source };
        if (!rebuildIfMissing)
            return { documentCount: 0, cachePath: searchCachePath(path), bytes: 0, source: 'pending' };
        return buildSearchCacheLocked(path);
    });
}

/** 单条新增后增量更新内存缓存；文件延迟合并写入，避免首问等整份重建。 */
async function addRecordToSearchCache(path, record, expectedDocumentCount, contentSignature) {
    const key = resolve(path);
    const entry = searchCaches.get(key);
    if (!entry || entry.documentCount !== expectedDocumentCount)
        return false;
    const cacheRecord = toSearchCacheRecord(record);
    entry.records.push(cacheRecord);
    entry.documentCount += 1;
    return applySearchCacheRecord(path, entry, cacheRecord, contentSignature);
}

/** 替换正文后增量更新内存缓存；找不到旧记录时保守失效。 */
async function replaceRecordInSearchCache(path, id, record, expectedDocumentCount, contentSignature) {
    const key = resolve(path);
    const entry = searchCaches.get(key);
    if (!entry || entry.documentCount !== expectedDocumentCount)
        return false;
    const index = entry.records.findIndex((item) => item.id === id);
    if (index === -1)
        return false;
    const oldRecord = entry.records[index];
    for (const term of new Set(oldRecord.tokens)) {
        const next = (entry.documentFrequency.get(term) ?? 0) - 1;
        if (next > 0)
            entry.documentFrequency.set(term, next);
        else
            entry.documentFrequency.delete(term);
    }
    entry.totalLength -= Math.max(1, oldRecord.searchLength);
    const cacheRecord = toSearchCacheRecord(record);
    entry.records[index] = cacheRecord;
    return applySearchCacheRecord(path, entry, cacheRecord, contentSignature);
}

async function applySearchCacheRecord(path, entry, cacheRecord, contentSignature) {
    entry.totalLength += Math.max(1, cacheRecord.searchLength);
    for (const term of new Set(cacheRecord.tokens))
        entry.documentFrequency.set(term, (entry.documentFrequency.get(term) ?? 0) + 1);
    entry.contentSignature = contentSignature;
    entry.stats = makeSearchStats(entry.documentFrequency, entry.totalLength / Math.max(1, entry.documentCount), entry.documentCount);
    await refreshSearchCacheFileSignature(path, entry);
    return true;
}

/** 元数据更新不影响检索字段，只刷新文件签名，避免无谓重建。 */
async function touchSearchCacheSignature(path, contentSignature) {
    const key = resolve(path);
    const entry = searchCaches.get(key);
    if (!entry || entry.contentSignature !== contentSignature)
        return false;
    await refreshSearchCacheFileSignature(path, entry);
    return true;
}

async function refreshSearchCacheFileSignature(path, entry) {
    try {
        entry.fileSignature = await fastIndexSignature(path);
    }
    catch {
        invalidateSearchCache(path);
    }
}

function scoreRecords(records, queryTerms, stats) {
    const uniqueTerms = [...new Set(queryTerms)];
    const informative = informativeTerms(uniqueTerms);
    const queryNumbers = new Set(uniqueTerms.filter((term) => term.startsWith('n:')));
    const scored = [];
    for (const record of records) {
        const termSet = new Set(record.tokens ?? []);
        const matched = uniqueTerms.filter((term) => termSet.has(term));
        if (!matched.length || !hasStrongTermMatch(matched))
            continue;
        const rawLength = Math.max(1, record.searchLength ?? termSet.size);
        // 极短正文（截图 OCR 常见几十个字）在 BM25 里会被长度归一化过度抬高，
        // 这里给一个下限，避免一两个关键词就把整条资料顶到第一位。
        const length = Math.max(rawLength, 120);
        const ratio = Math.min(length / Math.max(1, stats.averageLength), 2.5);
        const normalization = 1 - BM25_B + BM25_B * ratio;
        const saturation = (BM25_K1 + 1) / (1 + BM25_K1 * normalization);
        let baseScore = 0;
        for (const term of matched)
            baseScore += stats.idf(term) * saturation;
        // 标题覆盖率：提问的实词里有多少落在标题上。
        // 这套语料的标题就是「产品名 + 功能名」（CypNest-“分板”功能、BCS100实时标定），
        // 问的是哪件事，答案几乎总在标题匹配度最高的那一篇。正文顺带提一句的
        // （【参数释义】BCS100高级参数 的正文里出现「实时标定」）不该压过标题正中的那篇。
        const titleTokens = new Set(record.titleTokens ?? []);
        const titleMatched = uniqueTerms.filter((term) => titleTokens.has(term));
        const titleCoverage = coverageRatio(informative, titleMatched);
        // 截图类资料信息量低、关键词密集，容易挤掉真正的文档：按来源与正文长度降权。
        let quality = 1;
        if (/\.(png|jpe?g|gif|bmp|webp)$/i.test(String(record.source || '')))
            quality *= 0.55;
        if (rawLength < 240) {
            // 短正文降权是为了压住截图碎片，但「标题就是在讲这件事」的短资料
            // （BCS100实时标定 全文 254 字）是最该排第一的那种，按标题覆盖率免掉这笔降权。
            const shortPenalty = 0.6 + 0.4 * (rawLength / 240);
            quality *= shortPenalty + (1 - shortPenalty) * titleCoverage;
        }
        baseScore *= quality;
        // 型号数字：提问写了 120，标题里是 220 的那篇要让位。
        // informativeTerms 不含 n: 项，覆盖率本身区分不了 120 和 220D，这里单独算。
        let numberPenalty = 1;
        if (queryNumbers.size) {
            const titleNumbers = [...titleTokens].filter((term) => term.startsWith('n:'));
            const hitNumber = [...queryNumbers].some((term) => titleTokens.has(term));
            if (hitNumber)
                numberPenalty = 1.35;
            else if (titleNumbers.length)
                numberPenalty = 0.6;
        }
        const titleBonus = titleMatched.reduce((sum, term) => sum + 0.35 * stats.idf(term), 0);
        // 标题被问全（「TubesT工字钢怎么加工」对上《TubesT-工字钢加工方法》）时再加一档：
        // 同一产品下有一堆都提到工字钢的教程，标题整句对上的那篇才是用户要的。
        const titleExact = titleCoverage >= 0.999 ? 1.3 : 1;
        baseScore = (baseScore + titleBonus) * (1 + 1.6 * titleCoverage) * titleExact * numberPenalty;
        // baseScore 只用来排序；命中与否看覆盖率，它不随库里的篇数和平均长度漂移。
        const coverage = coverageRatio(informative, matched);
        scored.push({
            record,
            baseScore: Number(baseScore.toFixed(3)),
            matched,
            coverage,
            titleCoverage,
            matchedChars: matchedCharCount(matched),
        });
    }
    return scored;
}

function hasHit(scored) {
    return scored.some((item) => isCoverageHit(item.coverage, item.matchedChars, item.titleCoverage));
}

/** 同一条款被切成多份、或同一份资料重复入库时，按文本重合度去重。 */
function duplicateSnippet(left, right) {
    const normalize = (value) => value.replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '');
    const first = normalize(left);
    const second = normalize(right);
    if (!first || !second)
        return false;
    if (first === second || first.includes(second) || second.includes(first))
        return true;
    if (Math.min(first.length, second.length) < 24)
        return false;
    const grams = (value) => new Set(Array.from({ length: value.length - 1 }, (_, index) => value.slice(index, index + 2)));
    const leftGrams = grams(first);
    const rightGrams = grams(second);
    let overlap = 0;
    for (const gram of leftGrams) {
        if (rightGrams.has(gram))
            overlap += 1;
    }
    return overlap / Math.max(1, Math.min(leftGrams.size, rightGrams.size)) >= 0.8;
}

function numbersIn(text) {
    return new Set([...String(text ?? '').matchAll(/\d+(?:\.\d+)?/g)].map((match) => match[0]));
}

/** 规范化预览原件链接：http(s) 绝对链接或站内相对路径，返回可用字符串，否则返回 undefined。 */
export function normalizeOriginalLink(value) {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!text || text.length > 2048 || /[\s\u0000-\u001f\u007f<>"`\\]/u.test(text)) return undefined;
    try {
        if (/^https?:\/\//i.test(text)) {
            const url = new URL(text);
            if (!url.hostname || url.username || url.password) return undefined;
            return url.href;
        }
        if (!text.startsWith('/') || text.startsWith('//')) return undefined;
        const url = new URL(text, 'http://original-link.invalid');
        if (url.origin !== 'http://original-link.invalid') return undefined;
        return url.pathname + url.search;
    } catch { return undefined; }
}

/** 旧索引的 token 是单字；首次检索时一次性重建成二元词索引，并保留原始索引备份。 */
async function rebuildSearchIndex(path) {
    try {
        await copyFile(indexPath(path), `${indexPath(path)}.v1.backup`, constants.COPYFILE_EXCL);
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
    }
    const records = await loadIndexRecords(path);
    const temporary = `${indexPath(path)}.${process.pid}.${randomUUID()}.tmp`;
    await writeIndex(path, temporary, async (handle) => {
        for (const record of records) {
            let updated = record;
            if (record.termVersion !== SEARCH_INDEX_VERSION) {
                const document = await readIndexedDocument(path, record.id);
                const terms = [...new Set(extractTerms(`${document.title}\n${document.content}`))];
                const titleTerms = [...new Set(extractTerms(document.title))];
                updated = { ...record, tokens: terms, titleTokens: titleTerms, searchLength: terms.length, termVersion: SEARCH_INDEX_VERSION };
            }
            await handle.write(`${JSON.stringify(updated)}\n`);
        }
    });
    await saveManifest(path, advanceManifest(await ensureIndexedStore(path)));
    invalidateSearchCache(path);
}
/** 返回本地知识库概览，只读取常数大小清单。 */
export async function localKnowledgeOverview(path) {
    return withStoreLock(path, async () => {
        const manifest = await ensureIndexedStore(path);
        return { documentCount: manifest.documentCount, storePath: path, scope: 'dsh-user-global' };
    });
}
/** 流式分页返回元数据，内存仅保留当前页；原文不进入列表请求。 */
export async function listLocalDocuments(path, cursor, limit, query = '') {
    return withStoreLock(path, async () => {
        const manifest = await ensureIndexedStore(path);
        const keyword = query.trim().toLowerCase();
        const boundary = cursor && /^\d+$/.test(cursor) ? Number(cursor) : Number.POSITIVE_INFINITY;
        const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 30, 100));
        const page = [];
        let total = 0;
        let eligible = 0;
        await forEachIndex(path, (record) => {
            const matches = !keyword || `${record.title}\n${record.source}`.toLowerCase().includes(keyword);
            if (!matches)
                return;
            total += 1;
            if (record.sequence >= boundary)
                return;
            eligible += 1;
            page.push(record);
            if (page.length > safeLimit)
                page.shift();
        });
        page.reverse();
        const oldest = page.at(-1);
        return {
            items: page.map(({ id, title, source, createdAt, updatedAt, contentLength, summary, summarySource, systemCategory, userCategory, originalFile }) => ({ id, title, source, createdAt, updatedAt, contentLength, summary, summarySource, systemCategory, userCategory, ...(originalFile?.path ? { originalFile } : {}) })),
            ...(eligible > page.length && oldest ? { nextCursor: String(oldest.sequence) } : {}),
            hasMore: eligible > page.length,
            total: keyword ? total : manifest.documentCount,
        };
    });
}
/** 分页读取摘要工作区元数据，并按系统分类或用户二次分类过滤。 */
export async function listLocalSummaries(path, cursor, limit, query = '', systemCategory = '', userCategory = undefined) {
    return withStoreLock(path, async () => {
        const manifest = await ensureIndexedStore(path);
        const keyword = query.trim().toLowerCase();
        const normalizedSystem = systemCategory.trim();
        const boundary = cursor && /^\d+$/.test(cursor) ? Number(cursor) : Number.POSITIVE_INFINITY;
        const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 30, 100));
        const page = [];
        const systemCategoryCounts = {};
        const userCategoryCounts = {};
        let total = 0;
        let eligible = 0;
        await forEachIndex(path, (record) => {
            const category = record.systemCategory || '待分类';
            const personal = record.userCategory || '未分类';
            systemCategoryCounts[category] = (systemCategoryCounts[category] ?? 0) + 1;
            userCategoryCounts[personal] = (userCategoryCounts[personal] ?? 0) + 1;
            const matchesQuery = !keyword || `${record.title}\n${record.source}\n${record.summary ?? ''}`.toLowerCase().includes(keyword);
            const matchesSystem = !normalizedSystem || category === normalizedSystem;
            const matchesUser = userCategory === undefined || (userCategory === '' ? !record.userCategory : record.userCategory === userCategory);
            if (!matchesQuery || !matchesSystem || !matchesUser)
                return;
            total += 1;
            if (record.sequence >= boundary)
                return;
            eligible += 1;
            page.push(record);
            if (page.length > safeLimit)
                page.shift();
        });
        page.reverse();
        const oldest = page.at(-1);
        const categories = await readUserCategories(path);
        return {
            items: page.map(({ id, title, source, createdAt, updatedAt, contentLength, summary, summarySource, systemCategory: category, userCategory: personal, originalFile }) => ({ id, title, source, createdAt, updatedAt, contentLength, summary, summarySource, systemCategory: category, userCategory: personal, ...(originalFile?.path ? { originalFile } : {}) })),
            ...(eligible > page.length && oldest ? { nextCursor: String(oldest.sequence) } : {}),
            hasMore: eligible > page.length,
            total: keyword || normalizedSystem || userCategory !== undefined ? total : manifest.documentCount,
            systemCategoryCounts,
            userCategoryCounts,
            userCategories: categories,
        };
    });
}
/** 创建用户二次分类；空分类也独立持久化，便于先建目录再整理资料。 */
export async function createLocalUserCategory(path, name) {
    const normalized = name.replace(/\s+/g, ' ').trim();
    if (!normalized || normalized.length > 80)
        throw new Error('分类名称必须为 1 到 80 个字符');
    return withStoreLock(path, async () => {
        await ensureIndexedStore(path);
        const current = await readUserCategories(path);
        if (current.some((value) => value.toLowerCase() === normalized.toLowerCase()))
            throw new Error('已存在同名分类');
        const categories = [...current, normalized];
        await saveUserCategories(path, categories);
        return categories;
    });
}
/** 替换一份本地资料正文并原子重建摘要、分类和检索索引。 */
export async function replaceLocalDocumentContent(path, id, content, summary, options = {}) {
    const cleanContent = content.trim();
    if (!cleanContent)
        throw new Error('资料正文不能为空');
    return withStoreLock(path, async () => {
        const manifest = await ensureIndexedStore(path);
        const { document, sequence } = await loadDocumentForUpdate(path, id);
        const updated = {
            ...document,
            content: cleanContent,
            updatedAt: new Date().toISOString(),
            summary: summary === undefined ? buildExtractiveSummary(cleanContent, document.title) : normalizeMarkdownSummary(summary),
            summarySource: 'extractive',
            systemCategory: classifyLocalDocument(document.title, cleanContent),
        };
        if (Array.isArray(options.blocks) && options.blocks.length)
            updated.blocks = options.blocks;
        else
            delete updated.blocks;
        const aliases = normalizeQuestionAliases(options.questionAliases);
        if (aliases.length)
            updated.questionAliases = aliases;
        else if (options.questionAliases !== undefined || document.content !== cleanContent)
            delete updated.questionAliases;
        if (!updated.summary)
            throw new Error('资料摘要不能为空');
        const record = toIndexRecord(updated, sequence);
        const newManifest = advanceManifest(manifest);
        await persistDocument(path, updated, record, 2, newManifest);
        const cacheUpdated = await replaceRecordInSearchCache(path, id, record, manifest.documentCount, makeContentSignature(newManifest));
        if (!cacheUpdated)
            invalidateSearchCache(path);
        scheduleSearchCacheWrite(path);
        notifyDocumentSaved(path, updated.id);
        return updated;
    });
}
/** 更新本地摘要、摘要来源、系统初分类或用户二次分类。 */
export async function updateLocalDocumentMetadata(path, id, patch) {
    return withStoreLock(path, async () => {
        const manifest = await ensureIndexedStore(path);
        const { document, sequence } = await loadDocumentForUpdate(path, id);
        const summary = patch.summary === undefined ? document.summary : normalizeMarkdownSummary(patch.summary);
        if (summary !== undefined && (!summary || summary.length > 5000))
            throw new Error('摘要必须为 1 到 5000 个字符');
        const systemCategory = patch.systemCategory === undefined ? document.systemCategory : patch.systemCategory.replace(/\s+/g, ' ').trim();
        if (systemCategory !== undefined && (!systemCategory || systemCategory.length > 80))
            throw new Error('系统分类必须为 1 到 80 个字符');
        const userCategory = patch.userCategory === undefined ? document.userCategory : patch.userCategory?.replace(/\s+/g, ' ').trim() || null;
        if (userCategory && userCategory.length > 80)
            throw new Error('用户分类最多 80 个字符');
        const updated = {
            ...document,
            updatedAt: new Date().toISOString(),
            ...(summary !== undefined ? { summary } : {}),
            ...(patch.summarySource !== undefined ? { summarySource: patch.summarySource } : {}),
            ...(systemCategory !== undefined ? { systemCategory } : {}),
            ...(patch.userCategory !== undefined ? { userCategory } : {}),
        };
        if (userCategory) {
            const categories = await readUserCategories(path);
            if (!categories.includes(userCategory))
                await saveUserCategories(path, [...categories, userCategory]);
        }
        const record = toIndexRecord(updated, sequence);
        await persistDocument(path, updated, record, 2);
        const cacheTouched = await touchSearchCacheSignature(path, makeContentSignature(manifest));
        if (!cacheTouched)
            invalidateSearchCache(path);
        return updated;
    });
}
/** 单条原文文件名由 ID 哈希直接推导，展开无需扫描整个索引。 */
/**
 * 删除一份资料及其全部关联数据：原文 JSON、轻量索引记录、摘要缓存、向量与
 * 分块 sidecar、原件和导入图片。删完重建检索缓存，保证删掉的词不再被召回。
 * 返回被删资料的标题，供界面提示使用；资料不存在时返回 undefined。
 */
export async function deleteLocalDocument(path, id) {
    return withStoreLock(path, async () => {
        await ensureIndexedStore(path);
        const cleanId = String(id || '').trim();
        const record = await new Promise((resolveRecord, reject) => {
            let found;
            forEachIndex(path, (item) => { if (item.id === cleanId) found = item; })
                .then(() => resolveRecord(found), reject);
        });
        if (!record)
            return undefined;
        // 先读原文，拿到图片 / 原件 / 分块信息，删完索引后再清理这些文件。
        let document;
        try { document = await readIndexedDocument(path, cleanId); }
        catch { document = undefined; }

        // 1) 原子重写索引，去掉这条记录（其余记录的 sequence 保持不变）。
        const indexTemp = `${indexPath(path)}.${process.pid}.${randomUUID()}.tmp`;
        await writeIndex(path, indexTemp, async (handle) => {
            await forEachIndex(path, async (item) => {
                if (item.id !== cleanId) await handle.write(`${JSON.stringify(item)}\n`);
            });
        });

        // 2) 清单计数减一、版本号前进。
        const manifest = await ensureIndexedStore(path);
        const remaining = await new Promise((resolveCount, reject) => {
            let count = 0;
            forEachIndex(path, () => { count += 1; }).then(() => resolveCount(count), reject);
        });
        await saveManifest(path, advanceManifest(manifest, remaining));

        // 3) 原文单条 JSON。
        await unlink(resolveContentPath(path, record.contentFile)).catch(() => undefined);

        // 4) 检索缓存：内存失效并从缓存文件里去掉这条，随后重建。
        invalidateSearchCache(path);
        await removeRecordFromSearchCacheFile(path, cleanId).catch(() => undefined);
        await buildSearchCacheLocked(path).catch(() => undefined);

        // 5) 向量 / 分块 sidecar：按这条资料的分块文本算出 vector key，逐个删。
        await removeHybridSidecars(path, document, record).catch(() => undefined);

        // 6) 原件与导入图片（只在没有别处引用时删，避免误删共享文件）。
        await removeOriginalAndImages(path, document, record, cleanId).catch(() => undefined);

        return { title: record.title || document?.title || cleanId };
    });
}

/** 从检索缓存文件里移除一条记录；文件缺失或损坏时静默跳过。 */
async function removeRecordFromSearchCacheFile(path, id) {
    const target = searchCachePath(path);
    let cache;
    try { cache = JSON.parse(await readFile(target, 'utf8')); }
    catch { return; }
    if (!cache || !Array.isArray(cache.records)) return;
    const before = cache.records.length;
    cache.records = cache.records.filter((item) => item.id !== id);
    if (cache.records.length === before) return;
    await writeStoreJson(target, cache);
}

/** 删除这条资料的分块与向量 sidecar；向量的 key 由分块文本哈希得到。 */
async function removeHybridSidecars(path, document, record) {
    const hybrid = `${path}.hybrid`;
    // lexical blocks 按 id 哈希命名。
    const { hash } = await import('./hybrid-sidecar.js');
    await unlink(join(hybrid, 'blocks', `${hash(record.id)}.json`)).catch(() => undefined);
    // 向量内容寻址：需要模型的 identity，逐个已知身份目录清理命中 key。
    const digest = record.hybridDigest;
    const blocks = document?.blocks;
    if (!digest || !Array.isArray(blocks)) return;
    const vectorsRoot = join(hybrid, 'vectors');
    let identities = [];
    try { identities = await readdir(vectorsRoot); }
    catch { return; }
    for (const identity of identities) {
        for (const block of blocks) {
            const input = [document.title, block.section, block.header, block.clean].filter(Boolean).join('\n').slice(0, 3000);
            const key = hash(input);
            await unlink(join(vectorsRoot, identity, key.slice(0, 2), `${key}.json`)).catch(() => undefined);
        }
    }
}

/** 删除原件和图片，但仅当知识库内没有其他资料引用同一文件时才删。 */
async function removeOriginalAndImages(path, document, record, deletedId) {
    const originalPath = record.originalFile?.path || document?.originalFile?.path;
    const images = Array.isArray(record.images) && record.images.length ? record.images : (document?.images || []);
    // 收集库内其余资料仍在用的文件。
    const inUse = new Set();
    await forEachIndex(path, (item) => {
        if (item.id === deletedId) return;
        if (item.originalFile?.path) inUse.add(`o:${item.originalFile.path}`);
        for (const image of (Array.isArray(item.images) ? item.images : [])) {
            if (image?.path) inUse.add(`i:${image.path}`);
        }
    });
    if (originalPath && !inUse.has(`o:${originalPath}`))
        await unlink(join(`${path}.originals`, originalPath)).catch(() => undefined);
    const imageDir = join(dirname(path), 'uploads', 'images');
    for (const image of images) {
        if (image?.path && !inUse.has(`i:${image.path}`))
            await unlink(join(imageDir, image.path)).catch(() => undefined);
    }
}

export async function getLocalDocument(path, id) {
    return withStoreLock(path, async () => {
        await ensureIndexedStore(path);
        try {
            return await readIndexedDocument(path, id);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return undefined;
            throw error;
        }
    });
}
async function readIndexedDocument(path, id) {
    const target = resolveContentPath(path, contentFileName(id));
    const document = await readStoreJson(target);
    if (document.id !== id)
        throw new Error('本地知识库原文 ID 校验失败');
    return document;
}
async function loadDocumentForUpdate(path, id) {
    const document = await readIndexedDocument(path, id);
    let sequence;
    await forEachIndex(path, (record) => { if (record.id === id)
        sequence = record.sequence; });
    if (sequence === undefined)
        throw new Error('资料不存在');
    return { document, sequence };
}
function saveUserCategories(path, categories) {
    return writeStoreJson(categoriesPath(path), { version: 1, categories }, 2);
}
async function readUserCategories(path) {
    try {
        const value = await readStoreJson(categoriesPath(path));
        return value.version === 1 && Array.isArray(value.categories)
            ? [...new Set(value.categories.map((item) => String(item).replace(/\s+/g, ' ').trim()).filter(Boolean))]
            : [];
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw new Error('本地知识库分类文件无法读取');
    }
}
/** 图片只保存元数据，不把 base64 写进资料 JSON。路径相对知识库的 uploads/images。 */
function normalizeDocumentImages(images) {
    if (!Array.isArray(images))
        return [];
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const result = [];
    const seen = new Set();
    for (const image of images) {
        if (!image || typeof image !== 'object')
            continue;
        const path = String(image.path ?? image.路径 ?? '').replace(/\\/g, '/').trim();
        const mediaType = String(image.mediaType ?? image.media_type ?? '').trim().toLowerCase();
        if (!path || path.startsWith('/') || path.includes('..') || !allowed.has(mediaType))
            continue;
        if (seen.has(path))
            continue;
        seen.add(path);
        result.push({
            path,
            mediaType,
            ...(Number.isFinite(Number(image.page)) ? { page: Math.max(1, Math.trunc(Number(image.page))) } : {}),
            ...(image.caption ? { caption: String(image.caption).slice(0, 500) } : {}),
        });
    }
    return result.slice(0, 200);
}

function buildExtractiveSummary(content, title = '') {
    const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const normalizedTitle = title.toLowerCase().replace(/\s+/g, '');
    const candidates = normalized
        .split(/(?<=[。！？!?\.])\s+|\n+/)
        .map((value) => value.replace(/^#{1,6}\s+|^[-*+]\s+/, '').trim())
        .filter((value) => isSummaryCandidate(value) && value.toLowerCase().replace(/\s+/g, '') !== normalizedTitle);
    const selected = [];
    const seen = new Set();
    let length = 0;
    for (const segment of candidates) {
        const key = segment.toLowerCase().replace(/\s+/g, '');
        if (seen.has(key))
            continue;
        if (selected.length >= 5 || length + segment.length > 700)
            break;
        seen.add(key);
        selected.push(segment);
        length += segment.length;
    }
    const fallback = normalized.split('\n').map((value) => value.trim()).find((value) => isSummaryCandidate(value) && value.toLowerCase().replace(/\s+/g, '') !== normalizedTitle) || '暂无可提取的知识点摘要。';
    const bullets = (selected.length ? selected : [fallback.slice(0, 600)]).map((value) => `- ${value}`);
    return `## 知识点摘要\n\n${bullets.join('\n')}`;
}
/** 自动提要忽略导入元数据、RAG 预览模板、纯时间标题和其他非知识内容。 */
function isSummaryCandidate(value) {
    if (!value || /^\d+[.)、]?$/u.test(value))
        return false;
    if (/^(?:>\s*)?当前项目资料导入[；;]/u.test(value))
        return false;
    if (/^(?:>\s*)?当前页面由该资料已入库的\s*RAG\s*原文片段组成/u.test(value))
        return false;
    if (/^(?:>\s*)?(?:幻灯片\s*\d+\s*[·・]?\s*)?时间\s*\d{1,2}:\d{2}:\d{2}(?:\s*-\s*\d{1,2}:\d{2}:\d{2})?$/u.test(value))
        return false;
    if (/^\d{1,2}:\d{2}:\d{2}(?:\s*-\s*\d{1,2}:\d{2}:\d{2})?$/u.test(value))
        return false;
    if (/^当前页面由/u.test(value) || /^RAG Source$/iu.test(value))
        return false;
    return value.length >= 12;
}
/** 复用当前项目的 Markdown 摘要规范：保留标题、列表、表格和代码块结构。 */
export function normalizeMarkdownSummary(value) {
    const lines = String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().split('\n').map((line) => line.replace(/[ \t]+$/g, ''));
    const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text)
        return '';
    const markdown = /^#{1,6}\s|^[-*+]\s|^\d+[.)]\s|^>\s|^```|^\|/m.test(text);
    return markdown ? text.slice(0, 5000) : `## 知识点摘要\n\n${text.slice(0, 4950)}`;
}
function classifyLocalDocument(title, content) {
    const corpus = `${title}\n${content}`.toLowerCase();
    const categories = [
        ['面试复习', /面经|面试题|八股|interview question/],
        ['课程笔记', /课程|教程|讲义|课堂|教学|course|tutorial|lesson/],
        ['技术原理', /原理|机制|算法|架构|分布式|数据库|缓存|向量|rag|embedding|algorithm|architecture|database|distributed/],
        ['语言学习', /英语|日语|韩语|语法|词汇|口语|english|japanese|grammar|vocabulary/],
        ['考试复习', /考试|考纲|真题|错题|quiz|exam|test preparation/],
    ];
    return categories.find(([, pattern]) => pattern.test(corpus))?.[0] ?? '学习资料';
}
function resolveContentPath(path, fileName) {
    const base = resolve(documentsPath(path));
    const target = resolve(base, fileName);
    const rel = relative(base, target);
    if (!rel || rel.startsWith('..') || resolve(rel) === rel)
        throw new Error('本地知识库索引包含非法原文路径');
    return target;
}
function processExists(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
}
function delay(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
