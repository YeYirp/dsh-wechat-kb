import { resolve } from 'node:path';
import { buildKnowledgeBlocks } from './structure.js';
import { cosine, createEmbeddingClient, normalizeVector } from './embedding-client.js';
import { createHybridSidecar, documentFingerprint, hash } from './hybrid-sidecar.js';
import { mapConcurrent } from './map-concurrent.js';
import { chooseSnippet, completeProcedureSnippet, coverageRatio, extractTerms, isCoverageHit, isNoiseClause, isShellContent, matchedCharCount, normalizeQuantities, standaloneNumbersIn } from './retrieval.js';
import { expandBySynonyms } from './synonyms.js';
import { cuttingWorksheetEvidence, cuttingWorksheetRows } from './worksheet-evidence.js';

const BLOCK_TEXT_LIMIT = 1800;
const MAX_BLOCKS_PER_DOCUMENT = 5000;
const VECTOR_LIMIT = 72;
const MAX_BACKFILL = 32;
const RRF_K = 12;
const SEMANTIC_MIN = 0.80;
const DENSE_MIN = 0.40;
const RERANK_LIMIT = 72;
const LOCAL_BATCH_SIZE = 4;
const cache = new Map();
const embeddingCaches = new Map();
const pendingBackfills = new Map();
const MAX_RESIDENT_VECTORS = 6000;
const MAX_BACKGROUND_SCAN = 160;
const MAX_BACKGROUND_BACKFILL = 24;
const INFLIGHT_LIMIT = 4;
let activeSearches = 0;
const STOP_WORDS = new Set('the and how what who when where which why this that does did can could for not are was were with you your from tell about please have has want need much many use used steps step help file information document whether will would one page show first method procedure title video http https com www'.split(' '));
const GENERIC_CN = new Set('办法 规定 制度 流程 管理 公司 员工 情况 问题 内容 资料 文件 工作 时间 处理 执行 要求 相关 具体 以上 需要 多久 要多 上班 下班 每天 今天 明天 昨天 时候 现在 可以 可能 一定 一般 进行 使用 通过 方式 方面 部分 一些 事情 东西 多少 怎样 如何 怎么 方法 步骤 操作 视频 教程 参数 是否'.split(' '));
const NUMERIC_INTENT = /多少|多大|多高|多长|多久|几次|几天|几分钟|百分之|\bhow (?:much|many|long|high|wide)\b|\b(?:percentage|temperature|pressure|voltage|weight|duration|speed)\b/iu;
const ACTION_INTENT = /怎么|怎样|如何|步骤|怎么做|方法|\bhow (?!much\b|many\b|long\b|high\b|wide\b)|\b(?:procedure|instructions|steps)\b/iu;
const ACTION_EVIDENCE = /[。；;.!?！？]|\n|[:：]|选择|点击|按下|设置|输入|打开|确认|连接|保持|关闭|依次|调整|校准|切换|\b(?:press|click|select|set|hold|use|open|reset|disconnect|switch|enter|adjust|connect|turn|keep|check|follow|restart|navigate|wait|replace|remove|configure|disable|enable|insert|install|submit|fill|verify|calibrate|measure|run)\b/iu;
const CONCRETE_ACTION = /选择|点击|按下|设置|输入|打开|确认|连接|保持|关闭|依次|调整|校准|切换|等待|更换|拆下|装入|长按|松开|检查|重启|\b(?:press|pull|push|click|select|set|hold|open|disconnect|switch|enter|adjust|connect|turn|keep|check|restart|navigate|wait|replace|remove|configure|disable|enable|insert|install|submit|fill|verify|calibrate|measure|run|release)\b/iu;
const VALUE_WITH_UNIT = /(-?\d+(?:\.\d+)?)\s*(?:%|℃|°\s*[cf]|[km]?w|kpa|mpa|pa|bar|psi|[mk]?v|ma|a|m\/min|mm\/s|rpm|hz|kg|mm|cm|ms|s|min|h|seconds?|minutes?|hours?|days?|毫米|厘米|分钟|小时|秒|天|年|次|伏|瓦|度|元)(?![a-z])/giu;
const MODEL_PATTERN = /(?<![a-z0-9_.+-])[a-z][a-z0-9_.+-]*\d[a-z0-9_.+-]*/gi;
const DIMENSION = /(?<![\d.])(-?\d+(?:\.\d+)?)\s*(毫米|厘米|mm|cm|英寸|inch(?:es)?)(?![a-z])/giu;
const EXACT_ENGINEERING_VALUE = /(?<![a-z\d.])(-?\d+(?:\.\d+)?)\s*(w|瓦|bar|kpa|mpa|psi|v|伏|a|安培|hz|rpm|%)(?![a-z\d])/giu;
const MATERIALS = [/不锈钢|stainless(?:\s+steel)?/iu, /碳钢|低碳钢|carbon\s+steel|mild\s+steel/iu, /铝(?!箔)|\balumin(?:um|ium)\b/iu, /铜|\bcopper\b/iu, /黄铜|\bbrass\b/iu, /钛|\btitanium\b/iu, /镀锌|galvani[sz]ed/iu];

export function filterLegacyForEnhanced(evidence, question) {
    return evidence.filter((item) => {
        const clean = stripDecorations(item.snippet);
        if (!substantive({ text: clean }, item.documentTitle) || /没有文字步骤/.test(clean)) return false;
        if (!matchesFacts(question, clean, item.documentTitle)) return false;
        if (NUMERIC_INTENT.test(question) && ![...relevantNumbers(clean)].some((number) => !relevantNumbers(question).has(number))) return false;
        return !ACTION_INTENT.test(question) || ACTION_EVIDENCE.test(clean);
    });
}

export function normalizeQuestionAliases(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((item) => typeof item === 'string').map((item) => item.replace(/\s+/g, ' ').trim().slice(0, 240)).filter(Boolean))].slice(0, 30);
}

function stripDecorations(text) {
    return String(text ?? '')
        .replace(/!\[[^\]\n]*\]\([^\r\n)]*\)/gu, ' ')
        .replace(/\[([^\]\n]*)\]\((?:https?:\/\/|\/|\.\/)[^\s)]*\)/giu, '$1')
        .replace(/https?:\/\/[^\s<>]+/giu, ' ')
        .replace(/^\s*[-*]?\s*(?:[【\[])?(?:更新时间|资料来源|分类|标签|作者|附件|来源|来源文件|文档标题|视频链接|Source|Tags|Updated|Author|Video\s+link)\s*(?:[】\]])?\s*[:：].*$/gimu, ' ')
        .replace(/^(?:\*\*|__)?\s*(?:第\s*\d+\s*页|P(?:age)?\s*\d+)\s*(?:\*\*|__)?\s*$/gimu, ' ')
        .trim();
}

function aliasKey(text) {
    return normalizeQuantities(String(text ?? '')).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function substantive(block, title) {
    if (!block || block.kind === 'heading' || block.header === true || typeof block.text !== 'string') return false;
    const text = stripDecorations(block.text);
    if (!text || aliasKey(text) === aliasKey(title) || isNoiseClause(text) || isShellContent(text)) return false;
    if (/^(?:[【\[])?(?:视频(?:已排除|教程)?|图片(?:已排除)?|截图|配图|下载链接|附件|图内文字|video(?: tutorial)?|image|screenshot|attachment)(?:[】\]])?[\s：:.,。…\d-]*$/iu.test(text)) return false;
    if (block.kind === 'table') return !/^\|?[\s\-:|]+\|?$/u.test(text);
    return (text.match(/\p{L}/gu)?.length ?? 0) >= 6;
}

function termsFor(text) {
    return extractTerms(text).filter((term) => !STOP_WORDS.has(term) && !GENERIC_CN.has(term));
}

function countTerms(text, words) {
    const corpus = normalizeQuantities(text).toLowerCase();
    const counter = Object.create(null);
    for (const term of words) {
        if (term.startsWith('n:') || term.startsWith('u:')) { counter[term] = 1; continue; }
        let from = 0;
        let count = 0;
        while (count < 5) {
            const offset = corpus.indexOf(term, from);
            if (offset < 0) break;
            count++;
            from = offset + term.length;
        }
        counter[term] = Math.max(1, count);
    }
    return counter;
}

function asMarkdownRow(values) {
    return `| ${values.map((value) => String(value).replace(/\r?\n/g, ' ').replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`;
}

function prepareBlocks(document) {
    const input = Array.isArray(document.blocks) && document.blocks.length ? document.blocks : buildKnowledgeBlocks(document.content);
    const blocks = [];
    for (const block of input) {
        if (!substantive(block, document.title)) continue;
        const sectionPath = Array.isArray(block.sectionPath) ? block.sectionPath.filter((item) => typeof item === 'string' && item.trim()).slice(-5).map((item) => item.slice(0, 120)) : [];
        const section = sectionPath.join(' › ').slice(0, 320);
        const page = Number.isInteger(block.page) && block.page > 0 ? block.page : undefined;
        const header = block.kind === 'table' && Array.isArray(block.columnHeaders) && block.columnHeaders.length
            ? `${asMarkdownRow(block.columnHeaders)}\n${asMarkdownRow(block.columnHeaders.map(() => '---'))}` : '';
        const texts = block.kind === 'table' ? [Array.isArray(block.cells) && block.cells.length ? asMarkdownRow(block.cells) : block.text] : splitLongText(block.text);
        for (const text of texts) {
            const clean = stripDecorations(text);
            if (!clean) continue;
            const bodyTerms = termsFor(clean);
            const headerTerms = termsFor(header);
            const contextTerms = termsFor(`${document.title}\n${section}`);
            const counts = countTerms(clean, bodyTerms);
            const length = Object.values(counts).reduce((sum, value) => sum + value, 0);
            blocks.push({ key: `${document.id}:${blocks.length}`, kind: block.kind, text, clean, section, sectionPath, header, page,
                imagePath: block.imagePath, imageName: block.imageName,
                bodyTerms, headerTerms, contextTerms, sectionTerms: termsFor(section), counts, length });
            if (blocks.length >= MAX_BLOCKS_PER_DOCUMENT) return blocks;
        }
    }
    return blocks;
}

function splitLongText(text) {
    if (text.length <= BLOCK_TEXT_LIMIT) return [text];
    const chunks = [];
    for (let start = 0; start < text.length;) {
        let end = Math.min(text.length, start + BLOCK_TEXT_LIMIT);
        if (end < text.length) {
            const tail = text.slice(start + Math.floor(BLOCK_TEXT_LIMIT * 0.67), end);
            const boundaries = [...tail.matchAll(/[\n。！？.!?;；]/g)];
            if (boundaries.length) end = start + Math.floor(BLOCK_TEXT_LIMIT * 0.67) + boundaries.at(-1).index + 1;
            else if (/^[\uDC00-\uDFFF]$/.test(text[end])) end--;
        }
        chunks.push(text.slice(start, end).trim());
        start = end;
    }
    return chunks;
}

async function readCorpus(path, records, sidecar, loadDocument) {
    const key = resolve(path);
    let store = cache.get(key);
    if (!store) store = new Map();
    cache.delete(key);
    cache.set(key, store);
    if (cache.size > 2) cache.delete(cache.keys().next().value);
    const currentDocs = new Set(records.map(({ id }) => id));
    for (const previous of store.keys()) if (!currentDocs.has(previous)) store.delete(previous);
    return (await mapConcurrent(records, 4, async (record) => {
        try {
            let documentDigest = record.hybridDigest;
            let doc;
            const previous = store.get(record.id);
            // Older index rows have no digest. Reuse only while the original in-memory index row survives;
            // any replacement or cache reload gives a different identity and revalidates from disk.
            if (!documentDigest && previous?.indexRecord === record) return previous;
            if (!documentDigest) {
                doc = await loadDocument(record.id);
                documentDigest = documentFingerprint(doc);
            }
            if (previous?.documentDigest === documentDigest) {
                previous.indexRecord = record;
                return previous;
            }
            let entry = await sidecar.readBlocks(record.id, documentDigest);
            if (!validEntry(entry)) {
                doc ??= await loadDocument(record.id);
                // Never index a concurrent replacement under the previous revision's fingerprint.
                if (record.hybridDigest && documentFingerprint(doc) !== documentDigest) return null;
                entry = { documentDigest, title: String(doc.title), source: String(doc.source ?? ''),
                    previewSchema: 2, ...(doc.originalFile?.path ? { originalPreviewUrl: `/api/project-knowledge-review/knowledge/materials/${encodeURIComponent(doc.id)}/original` } : {}),
                    ...(doc.originalLink ? { originalLink: String(doc.originalLink) } : {}),
                    images: Array.isArray(doc.images) ? doc.images.slice(0, 200) : [],
                    aliases: normalizeQuestionAliases(doc.questionAliases), blocks: prepareBlocks(doc), worksheetSchema: 2, worksheetRows: cuttingWorksheetRows(doc.content, doc.originalPreviewUrl || '') };
                await sidecar.writeBlocks(record.id, documentDigest, entry);
            }
            Object.defineProperty(entry, 'indexRecord', { value: record, writable: true });
            store.set(record.id, entry);
            return entry;
        } catch { return null; }
    })).filter(Boolean);
}

function validEntry(entry) {
    return entry && typeof entry.title === 'string' && typeof entry.source === 'string' && Array.isArray(entry.images) && Array.isArray(entry.aliases)
        && entry.worksheetSchema === 2 && entry.previewSchema === 2 && Array.isArray(entry.worksheetRows) && entry.blocks.length <= MAX_BLOCKS_PER_DOCUMENT && entry.blocks.every((block) => typeof block?.key === 'string' && typeof block.text === 'string'
            && typeof block.clean === 'string' && typeof block.section === 'string' && typeof block.header === 'string' && Number.isFinite(block.length)
            && Array.isArray(block.bodyTerms) && Array.isArray(block.contextTerms) && Array.isArray(block.headerTerms) && Array.isArray(block.sectionTerms)
            && Array.isArray(block.sectionPath) && block.counts && typeof block.counts === 'object');
}

function documentFrequency(documents, querySet) {
    const df = new Map();
    let count = 0;
    let totalLength = 0;
    for (const { blocks } of documents) for (const block of blocks) {
        const terms = new Set([...block.bodyTerms, ...block.headerTerms, ...block.contextTerms]);
        for (const term of terms) if (querySet.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
        count++;
        totalLength += Math.max(1, block.length);
    }
    return { idf: (term) => Math.log(1 + (count - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5)), average: totalLength / Math.max(1, count) };
}

function hasExactModels(question, text) {
    const ids = question.match(MODEL_PATTERN) ?? [];
    const values = new Set((text.match(MODEL_PATTERN) ?? []).map((model) => model.toLowerCase()));
    return ids.every((model) => values.has(model.toLowerCase()));
}

function dimensions(text) {
    return new Set([...text.matchAll(DIMENSION)].map(([, n, unit]) => {
        const scale = /厘米|cm/i.test(unit) ? 10 : /英寸|inch/i.test(unit) ? 25.4 : 1;
        return +(Number(n) * scale).toFixed(5);
    }));
}

function engineeringValues(text) {
    return new Set([...text.matchAll(EXACT_ENGINEERING_VALUE)].map(([, n, unit]) =>
        `${Number(n)}:${unit.toLowerCase().replace('瓦', 'w').replace('伏', 'v').replace('安培', 'a')}`));
}

function materialIds(text) {
    return MATERIALS.flatMap((pattern, index) => pattern.test(text) && !(index === 3 && /黄铜|brass/i.test(text)) ? [index] : []);
}

function matchesFacts(question, body, context, requestedDimensions = dimensions(question), requestedMaterials = materialIds(question), requestedValues = engineeringValues(normalizeQuantities(question))) {
    if (!hasExactModels(question, `${body} ${context}`)) return false;
    if (requestedDimensions.size) {
        const found = dimensions(body);
        // Use row/cell values when present; a table title's size cannot override an incompatible row.
        const provided = found.size ? found : dimensions(context);
        if (![...requestedDimensions].every((value) => provided.has(value))) return false;
    }
    if (requestedMaterials.length) {
        const found = materialIds(body);
        const provided = found.length ? found : materialIds(context);
        if (!requestedMaterials.every((material) => provided.includes(material))) return false;
    }
    if (requestedValues.size) {
        const found = engineeringValues(normalizeQuantities(body));
        const ambient = engineeringValues(normalizeQuantities(context));
        for (const value of requestedValues) {
            const unit = value.split(':')[1];
            if (!found.has(value) && ([...found].some((item) => item.endsWith(`:${unit}`)) || !ambient.has(value))) return false;
        }
    }
    return true;
}

function relevantNumbers(text) {
    return standaloneNumbersIn(normalizeQuantities(text).replace(MODEL_PATTERN, ' '));
}

function diagnosticIntent(question) {
    if (/切不透|未切透/u.test(question) && /回退|回切|补刀/u.test(question)) return 'recut';
    if (/下保护(?:镜|片)/u.test(question) && /温升|温度|过热/u.test(question) && /换新|换过|换了|更换/u.test(question)) return 'lens';
    if (/电容(?:变小|异常)/u.test(question) && /报警|警报|排查|解决/u.test(question)) return 'capacitance';
    if (/零件|管材|TubePro|TubesT/iu.test(question) && /终点|收刀/u.test(question) && /烧痕|过烧/u.test(question)) return 'end-burn';
    if (/水冷机|冷水机|водян\p{L}*\s+охлажден/iu.test(question) && /报警|警报|сигнализац/iu.test(question) && !/汉立|hanli|[a-z]+[- ]?\d+/iu.test(question)) return 'chiller-alarm';
    return undefined;
}

function diagnosticMatch(intent, doc, block) {
    const text = block.clean;
    const context = `${doc.title} ${block.section}`;
    if (intent === 'recut') {
        if (!/过程监控|检测到切不透/u.test(text)) return 0;
        if (/切不透|未切透|等离子体/u.test(text) && /回退|回切|补刀/u.test(text)) return 3;
        if (/BLT功能性传感器|智能工艺/u.test(context) && /启用过程监控|工艺修正|灵敏度/u.test(text)) return 2;
    }
    if (intent === 'lens' && /BLT.*下保护.*(?:温升|Temperature)/iu.test(context)) {
        if (/更换新镜片|换新|new lens|下二保护镜|原厂|original lens/iu.test(text) && /温升|报警|污染|更换|temperature rise|alarm/iu.test(text)) return 3;
        if (/原因|方案/u.test(text) && /镜片|保护镜/u.test(text)) return 1;
    }
    if (intent === 'capacitance' && /电容排查|电容异常的处理/u.test(context) && /电容|射频线/u.test(text) && /检查|观察|更换|测试/u.test(text)) return 2;
    if (intent === 'end-burn' && /TubesT.*终点.*烧痕/iu.test(doc.title) && /\.png$/iu.test(doc.source) && doc.images.length === 1 && /收刀工艺/u.test(text)) return 3;
    if (intent === 'chiller-alarm' && /常见故障排查手册/u.test(doc.title) && /检查/u.test(text)) {
        if (/水冷机故障代码/u.test(text) && /无故障代码.*报警线缆/u.test(text)) return 3;
        if (/存在警报代码/u.test(text) && /水冷机品牌.*说明书/u.test(text)) return 2;
    }
    return 0;
}

function collectCandidates(documents, question, queryTerms, stats) {
    const candidates = [];
    const diagnostic = diagnosticIntent(question);
    const exactNumbers = relevantNumbers(question);
    const requestedDimensions = dimensions(question);
    const requestedMaterials = materialIds(question);
    const requestedValues = engineeringValues(normalizeQuantities(question));
    const numeric = NUMERIC_INTENT.test(question);
    const action = ACTION_INTENT.test(question);
    const queryKey = aliasKey(question);
    for (const doc of documents) {
        const topicAlias = doc.aliases.find((alias) => aliasKey(alias).length >= 4 && aliasKey(alias) === queryKey);
        for (const block of doc.blocks) {
            const context = `${doc.title} ${block.section} ${block.header}`;
            if (!matchesFacts(question, block.clean, context, requestedDimensions, requestedMaterials, requestedValues)) continue;
            const bodyNumbers = relevantNumbers(block.clean);
            if (numeric && ![...bodyNumbers].some((number) => !exactNumbers.has(number))) continue;
            const diagnosticScore = diagnosticMatch(diagnostic, doc, block);
            if (!diagnosticScore && action && block.kind !== 'table' && !ACTION_EVIDENCE.test(block.clean)) continue;
            if (!requestedDimensions.size && exactNumbers.size && ![...exactNumbers].every((value) => bodyNumbers.has(value) || relevantNumbers(context).has(value))) continue;
            const bodyMatches = queryTerms.filter((term) => block.bodyTerms.includes(term));
            const headerMatches = queryTerms.filter((term) => block.headerTerms.includes(term));
            const contextMatches = queryTerms.filter((term) => block.contextTerms.includes(term));
            const supported = [...new Set([...bodyMatches, ...headerMatches, ...contextMatches])];
            const coverage = coverageRatio(queryTerms, supported);
            const titleCoverage = coverageRatio(queryTerms, contextMatches);
            const matchedChars = matchedCharCount(supported);
            const direct = [...new Set([...bodyMatches, ...headerMatches])].some((term) => !/^[nu]:/.test(term));
            const blockAnchor = direct || contextMatches.some((term) => !/^[nu]:/.test(term)
                && (block.sectionTerms.includes(term) || doc.blocks.length === 1));
            const topical = direct;
            const aliasExact = !!topicAlias && (doc.blocks.length === 1 || blockAnchor);
            const lexical = !!diagnosticScore || aliasExact || (blockAnchor && isCoverageHit(coverage, matchedChars, titleCoverage, topical));
            if (!diagnosticScore && !blockAnchor && !aliasExact) continue;
            let score = 0;
            for (const term of supported) {
                const count = (Object.hasOwn(block.counts, term) ? block.counts[term] : 0) + (headerMatches.includes(term) ? 0.7 : 0) + (contextMatches.includes(term) ? 0.4 : 0);
                score += stats.idf(term) * (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * Math.max(8, block.length) / Math.max(8, stats.average)));
            }
            score *= 1 + 0.25 * coverage + 0.2 * titleCoverage;
            if (direct && block.kind === 'table' && exactNumbers.size) score *= 1.25;
            if (block.kind === 'ocr') score *= 0.82;
            if (aliasExact) score += 2;
            candidates.push({ doc, block, score, lexical, aliasExact, coverage, titleCoverage, matchedChars, topical, diagnosticScore });
        }
    }
    return candidates.sort((a, b) => b.score - a.score || a.block.key.localeCompare(b.block.key));
}

export function reciprocalRankFusion(lists, k = RRF_K) {
    const fused = new Map();
    for (const list of lists) for (let index = 0; index < list.length; index++) {
        const candidate = list[index];
        const key = candidate.block.key;
        const previous = fused.get(key);
        fused.set(key, { candidate, rank: (previous?.rank ?? 0) + 1 / (k + index + 1) });
    }
    return [...fused.values()].sort((a, b) => b.rank - a.rank || b.candidate.score - a.candidate.score || a.candidate.block.key.localeCompare(b.candidate.block.key));
}

function clamp01(value) {
    return Math.max(0, Math.min(1, value));
}

function exactFactStrength(question, candidate) {
    const { doc, block } = candidate;
    const body = normalizeQuantities(block.clean);
    const section = normalizeQuantities(`${block.section} ${block.header}`);
    const title = normalizeQuantities(doc.title);
    const strengths = [];
    const count = (requested, extract) => {
        if (!requested.size) return;
        const direct = extract(body);
        const nearby = extract(section);
        const inherited = extract(title);
        for (const value of requested) strengths.push(direct.has(value) ? 1 : nearby.has(value) ? 0.65 : inherited.has(value) ? 0.35 : 0);
    };
    const query = normalizeQuantities(question);
    const models = (text) => new Set((text.match(MODEL_PATTERN) ?? []).map((value) => value.toLowerCase().replace(/[.+-]+$/, '')));
    const materials = (text) => new Set(materialIds(text));
    const sizes = dimensions(query);
    count(models(query), models);
    count(sizes, dimensions);
    count(materials(query), materials);
    const values = engineeringValues(query);
    count(values, engineeringValues);
    if (!sizes.size && !values.size) count(relevantNumbers(query), relevantNumbers);
    return strengths.length ? strengths.reduce((sum, value) => sum + value, 0) / strengths.length : 0;
}

function evidenceCompleteness(candidate, queryTerms, question) {
    const { block } = candidate;
    const directTerms = [...new Set([...block.bodyTerms, ...block.headerTerms])];
    const coverage = coverageRatio(queryTerms, directTerms);
    const text = normalizeQuantities(block.clean);
    if (NUMERIC_INTENT.test(question)) {
        const requested = relevantNumbers(question);
        const unitBearingValue = [...text.matchAll(VALUE_WITH_UNIT)].some(([, value]) => !requested.has(value.replace(/^-/, '')));
        const tableFields = block.kind === 'table' && !!block.header;
        return 0.45 * coverage + 0.35 * Number(unitBearingValue) + 0.20 * Number(tableFields);
    }
    if (ACTION_INTENT.test(question)) {
        // Punctuation is an eligibility cue, not a complete instruction.
        const meaningfulAction = CONCRETE_ACTION.test(text);
        return 0.40 * coverage + 0.60 * Number(meaningfulAction || block.kind === 'table' && !!block.header);
    }
    return 0.75 * coverage + 0.25 * Number(block.kind === 'table' && !!block.header);
}

/** Score only the admitted RRF shortlist; never use rerank features to admit new evidence. */
function rerankEvidence(fused, question, queryTerms, hasVectors) {
    const shortlist = fused.slice(0, RERANK_LIMIT);
    if (shortlist.length < 2) return fused;
    const peakLexical = Math.max(1e-9, ...shortlist.filter(({ candidate }) => candidate.lexical).map(({ candidate }) => candidate.score));
    const peakFusion = Math.max(1e-9, shortlist[0].rank);
    const reranked = shortlist.map((item, position) => {
        const { candidate, rank } = item;
        const lexical = clamp01(candidate.score / peakLexical);
        const semantic = candidate.similarity == null ? 0 : clamp01((candidate.similarity - DENSE_MIN) / (1 - DENSE_MIN));
        const exact = exactFactStrength(question, candidate);
        const completeness = evidenceCompleteness(candidate, queryTerms, question);
        const score = (hasVectors ? 0.24 : 0.41) * lexical + (hasVectors ? 0.31 : 0) * semantic
            + 0.12 * clamp01(rank / peakFusion) + 0.15 * exact + (hasVectors ? 0.18 : 0.32) * completeness;
        return { item, position, score };
    });
    reranked.sort((a, b) => b.score - a.score || a.position - b.position);
    return [...reranked.map(({ item }) => item), ...fused.slice(RERANK_LIMIT)];
}

function abortable(pending, signal) {
    if (!signal) return pending;
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(new Error('embedding_timeout'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
        Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

function hybridEmbeddingClient(options) {
    if (options?.enabled !== true || options.localEmbeddingEnabled === false) return null;
    const backend = options.localEmbedding;
    if (!backend) return createEmbeddingClient(options);
    if (typeof backend.modelId !== 'string' || typeof backend.embed !== 'function') return null;
    return {
        identity: hash(JSON.stringify(['local-e5-prefix-v1', backend.modelId])),
        batchSize: LOCAL_BATCH_SIZE,
        readOnlySearch: true,
        async embed(texts, signal, purpose = 'passage') {
            const active = () => !signal?.aborted && (typeof options.isActive !== 'function' || options.isActive() === true);
            if (!active()) throw new Error('embedding_inactive');
            if (purpose === 'query') backend.start?.(); // Preparation is asynchronous; a cold backend returns null.
            const values = await abortable(backend.embed(texts.map((text) => `${purpose}: ${text}`.slice(0, 3000)), { signal }), signal);
            if (!active() || !Array.isArray(values) || values.length !== texts.length) throw new Error('embedding_unavailable');
            const vectors = values.map(normalizeVector);
            if (vectors.some((value) => !value || value.length !== vectors[0]?.length)) throw new Error('embedding_invalid_vector');
            return vectors;
        },
    };
}

function vectorInput(doc, block) {
    if (block.vectorInput) return block.vectorInput;
    const input = [doc.title, block.section, block.header, block.clean].filter(Boolean).join('\n').slice(0, 3000);
    const value = { key: hash(input), input };
    Object.defineProperty(block, 'vectorInput', { value });
    return value;
}

/** 这份资料所有分块向量的 key —— 与写入时同一套算法，删除资料时用它清 sidecar。 */
export function documentVectorKeys(document) {
    if (!document)
        return [];
    const inputs = prepareBlocks(document).map((block) => vectorInput(document, block));
    return [...new Set(inputs.map((item) => item.key))];
}

function vectorState(path, identity) {
    const key = `${resolve(path)}:${identity}`;
    const state = embeddingCaches.get(key) ?? { vectors: new Map(), cursor: 0, busy: false };
    embeddingCaches.delete(key);
    embeddingCaches.set(key, state);
    if (embeddingCaches.size > 2) embeddingCaches.delete(embeddingCaches.keys().next().value);
    return state;
}

function rememberVector(state, key, vector) {
    if (!vector) return;
    state.vectors.set(key, Float32Array.from(vector));
    if (state.vectors.size > MAX_RESIDENT_VECTORS) state.vectors.delete(state.vectors.keys().next().value);
}

export async function indexLocalDocumentVectors(path, document, backend, signal) {
    const client = hybridEmbeddingClient({ enabled: true, localEmbedding: backend });
    const sidecar = createHybridSidecar(path, client.identity);
    const state = vectorState(path, client.identity);
    const inputs = [...new Map(prepareBlocks(document).map((block) => {
        const input = vectorInput(document, block);
        return [input.key, input];
    })).values()];
    // Keep local inference sequential and yield at every I/O batch; no question is embedded here.
    for (let start = 0; start < inputs.length; start += client.batchSize) {
        signal.throwIfAborted();
        const batch = inputs.slice(start, start + client.batchSize);
        const existing = await Promise.all(batch.map(({ key }) => sidecar.readVector(key)));
        const missing = batch.filter((_item, index) => !existing[index]);
        if (!missing.length) continue;
        const vectors = await client.embed(missing.map(({ input }) => input), signal);
        signal.throwIfAborted();
        const written = await Promise.all(missing.map(async ({ key }, index) => {
            const stored = await sidecar.writeVector(key, vectors[index]);
            if (stored) rememberVector(state, key, vectors[index]);
            return stored;
        }));
        if (!written.every(Boolean)) throw new Error('embedding_write_failed');
    }
}

async function fillVectors(client, sidecar, state, inputs, dimension, controller, limit) {
    const distinct = [...new Map(inputs.map((item) => [item.key, item])).values()];
    await mapConcurrent(distinct, 6, async ({ key }) => {
        if (state.vectors.get(key)?.length !== dimension) rememberVector(state, key, await sidecar.readVector(key));
    });
    const missing = distinct.filter(({ key }) => state.vectors.get(key)?.length !== dimension).slice(0, limit);
    const batches = [];
    for (let index = 0; index < missing.length; index += client.batchSize) batches.push(missing.slice(index, index + client.batchSize));
    let failed = false;
    await mapConcurrent(batches, 2, async (batch) => {
        if (failed || controller.signal.aborted) return;
        try {
            const vectors = await client.embed(batch.map(({ input }) => input), controller.signal);
            if (vectors[0]?.length !== dimension) throw new Error('embedding_dimension_changed');
            await Promise.all(batch.map(async ({ key }, index) => {
                rememberVector(state, key, vectors[index]);
                await sidecar.writeVector(key, vectors[index]);
            }));
        } catch { failed = true; controller.abort(); }
    });
    return !failed && !controller.signal.aborted;
}

// Wait for scheduled and in-progress writes before a caller removes a knowledge store.
export async function waitForHybridBackfill(path) {
    const key = resolve(path);
    while (pendingBackfills.has(key)) await Promise.all([...pendingBackfills.get(key)].map(({ timer, done }) => {
        timer.ref?.();
        return done;
    }));
}

function backfillCorpus(path, client, sidecar, state, documents, dimension) {
    if (state.busy) return;
    if (state.documents !== documents && (state.documents?.length !== documents.length || documents.some((doc, index) => doc !== state.documents?.[index]))) {
        state.cursor = 0;
        state.documents = documents;
    }
    const pool = [];
    let position = 0;
    outer: for (const doc of documents) for (const block of doc.blocks) {
        if (position++ < state.cursor) continue;
        const item = vectorInput(doc, block);
        if (state.vectors.get(item.key)?.length !== dimension) pool.push(item);
        if (pool.length >= MAX_BACKGROUND_SCAN) break outer;
    }
    if (!pool.length) return;
    state.busy = true;
    const pathKey = resolve(path);
    const tasks = pendingBackfills.get(pathKey) ?? new Set();
    pendingBackfills.set(pathKey, tasks);
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const task = { done, timer: undefined };
    tasks.add(task);
    const timer = task.timer = setTimeout(async () => {
        const controller = new AbortController();
        const deadline = setTimeout(() => controller.abort(), 2200);
        try {
            if (await fillVectors(client, sidecar, state, pool, dimension, controller, MAX_BACKGROUND_BACKFILL)) {
                // Advance only over consecutive ready blocks; later searches continue incremental warming.
                let next = 0;
                outer: for (const doc of documents) for (const block of doc.blocks) {
                    if (next < state.cursor) { next++; continue; }
                    if (state.vectors.get(vectorInput(doc, block).key)?.length !== dimension) break outer;
                    next++;
                }
                state.cursor = next;
            }
        } catch { /* Lexical retrieval remains available. */ }
        finally {
            clearTimeout(deadline);
            state.busy = false;
            tasks.delete(task);
            if (!tasks.size) pendingBackfills.delete(pathKey);
            finish();
        }
    }, 0);
    timer.unref?.();
}

async function vectorRanks(path, client, sidecar, documents, candidates, question) {
    if (!documents.length) return [];
    // Candidate-focused cold startup is bounded; subsequently rank available dense vectors across the corpus independently.
    const state = vectorState(path, client.identity);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
        const [query] = await client.embed([question], controller.signal, 'query');
        const coldInputs = candidates.slice(0, VECTOR_LIMIT).map(({ doc, block }) => vectorInput(doc, block));
        if (client.readOnlySearch) {
            // Hydrate persisted candidates when they have fallen out of the in-memory cache.
            await mapConcurrent(coldInputs, 6, async ({ key }) => {
                if (state.vectors.get(key)?.length !== query.length) rememberVector(state, key, await sidecar.readVector(key));
            });
        } else {
            if (!await fillVectors(client, sidecar, state, coldInputs, query.length, controller, MAX_BACKFILL)) return [];
            backfillCorpus(path, client, sidecar, state, documents, query.length);
        }
        const eligible = new Map(candidates.map((candidate) => [candidate.block.key, candidate]));
        const dense = [];
        for (const doc of documents) for (const block of doc.blocks) {
            const vector = state.vectors.get(vectorInput(doc, block).key);
            if (vector?.length !== query.length) continue;
            const similarity = cosine(query, vector);
            if (similarity >= DENSE_MIN) dense.push({ key: block.key, similarity });
        }
        dense.sort((a, b) => b.similarity - a.similarity || a.key.localeCompare(b.key));
        return dense.flatMap(({ key, similarity }) => {
            const item = eligible.get(key);
            return item && (item.lexical || similarity >= SEMANTIC_MIN && item.topical && item.coverage >= 0.34 && item.matchedChars >= 2)
                ? [{ ...item, similarity }] : [];
        }).slice(0, VECTOR_LIMIT);
    } catch { return []; }
    finally { clearTimeout(timer); }
}

function snippetFor(block, queryTerms, maxChars) {
    const prefix = [block.section, block.page ? `第${block.page}页` : ''].filter(Boolean).join(' · ');
    const body = block.kind === 'table'
        ? [block.header, block.text].filter(Boolean).join('\n')
        : block.text.length <= maxChars ? block.text : chooseSnippet(block.text, queryTerms, maxChars);
    if (!body || !stripDecorations(body)) return '';
    // Do not clip a data row mid-cell or detach it from its source header.
    if (block.kind === 'table' && body.length > Math.max(2000, maxChars)) return '';
    return prefix ? `${prefix}\n${body}` : body;
}

/** 短操作指引：命中的开头块带步骤时，把同一篇开头连续正文一起带上，避免只给方案第一句。 */
function leadingProcedureBody(doc, block) {
    if (!Array.isArray(doc.blocks) || doc.blocks.length < 2) return '';
    const leading = [];
    let matched = false;
    for (const item of doc.blocks) {
        if (item.kind === 'ocr') break;
        leading.push(item);
        if (item === block) matched = true;
    }
    if (!matched || leading.length < 2) return '';
    return leading.map((item) => item.text).join('\n').trim();
}

function evidenceFor(item, queryTerms, maxChars) {
    const { candidate } = item;
    const { doc, block } = candidate;
    const fragment = snippetFor(block, queryTerms, maxChars);
    if (!fragment) return null;
    const body = leadingProcedureBody(doc, block);
    const completed = body ? completeProcedureSnippet(body, fragment, maxChars) : '';
    const expanded = completed && completed !== fragment ? completed : '';
    const screenshotExample = candidate.diagnosticScore && /TubesT.*终点.*烧痕/iu.test(doc.title) && /\.png$/iu.test(doc.source) && doc.images.length === 1;
    const prefix = [block.section, block.page ? `第${block.page}页` : ''].filter(Boolean).join(' · ');
    const snippet = expanded
        ? (prefix ? `${prefix}\n${expanded}` : expanded)
        : screenshotExample ? `【TubesT 截图案例】软件与 TubePro 不同；OCR 文本为界面摘录，未确认标签和值的对应，不作为通用加工设定。\n${fragment}` : fragment;
    const blockImages = doc.images.filter((image) => (block.imagePath && image.path === block.imagePath)
        || (block.imageName && String(image.path).split(/[\\/]/).at(-1) === block.imageName));
    const currentImages = expanded
        ? (/(?:图|Figure|Fig\.?)\s*\d+/iu.test(expanded) ? doc.images.slice(0, 10) : blockImages)
        : screenshotExample ? doc.images : blockImages;
    // Preserve the established coverage contract without overstating similarity as lexical overlap.
    // Older consumers already treat evidence without a lexical coverage field by its score.
    const compatibility = isCoverageHit(candidate.coverage, candidate.matchedChars, candidate.titleCoverage, candidate.topical) && !candidate.aliasExact;
    return {
        documentTitle: doc.title,
        source: doc.source,
        ...(doc.originalPreviewUrl ? { originalPreviewUrl: doc.originalPreviewUrl } : {}),
        ...(doc.originalLink ? { originalLink: doc.originalLink } : {}),
        snippet,
        images: currentImages.slice(0, 10),
        ...(block.sectionPath.length ? { sectionPath: block.sectionPath } : {}),
        ...(block.page ? { page: block.page } : {}),
        ...(currentImages.length ? { relatedImageCount: currentImages.length } : {}),
        score: compatibility ? +Math.min(1, candidate.coverage * (1 + candidate.titleCoverage * 0.25)).toFixed(3) : Math.max(0.6, +((candidate.similarity ?? 0.7) * 0.8).toFixed(3)),
        ...(compatibility ? { coverage: candidate.coverage, titleCoverage: candidate.titleCoverage, matchedChars: candidate.matchedChars, topical: candidate.topical } : {}),
    };
}

/** Return null only when local retrieval couldn't run, so callers can use gated legacy evidence. */
export async function searchHybrid({ path, records, question, evidenceLimit, maxChars, options, loadDocument }) {
    if (activeSearches >= INFLIGHT_LIMIT) return null;
    activeSearches++;
    try {
        const client = hybridEmbeddingClient(options);
        const sidecar = createHybridSidecar(path, client?.identity);
        const documents = await readCorpus(path, records, sidecar, loadDocument);
        if (records.length && !documents.length) return null;
        const queryTerms = [...new Set([...termsFor(question), ...expandBySynonyms(question).flatMap(termsFor)])];
        const stats = documentFrequency(documents, new Set(queryTerms));
        const candidates = collectCandidates(documents, question, queryTerms, stats);
        const lexical = candidates.filter((item) => item.lexical);
        // Non-answerable source blocks never reach either list and cannot be promoted by rank fusion.
        const vector = client ? await vectorRanks(path, client, sidecar, documents, candidates, question) : [];
        const fused = vector.length ? reciprocalRankFusion([lexical, vector]) : lexical.map((candidate) => ({ candidate, rank: candidate.score }));
        // Keep the original lexical quality floor measured against the pre-rerank leader.
        const lexicalFloor = vector.length || !fused.length ? 0 : fused[0].rank * 0.55;
        const admitted = fused.filter((item) => item.rank >= lexicalFloor);
        const ordered = options?.rerankEnabled === false ? fused
            : [...fused.filter(({ candidate }) => candidate.diagnosticScore).sort((a, b) => b.candidate.diagnosticScore - a.candidate.diagnosticScore || b.rank - a.rank),
                ...rerankEvidence(admitted.filter(({ candidate }) => !candidate.diagnosticScore), question, queryTerms, !!vector.length)];
        const evidence = [];
        const seen = new Set();
        for (const item of ordered) {
            if (evidence.length >= evidenceLimit) break;
            if (!item.candidate.diagnosticScore && evidence.length && item.rank < lexicalFloor) break;
            const output = evidenceFor(item, queryTerms, maxChars);
            const snippetKey = output && aliasKey(output.snippet);
            if (!output || !snippetKey || seen.has(snippetKey)) continue;
            seen.add(snippetKey);
            evidence.push(output);
        }
        const worksheet = cuttingWorksheetEvidence(documents, question, evidence, evidenceLimit);
        return worksheet.length ? worksheet : evidence;
    } catch { return null; }
    finally { activeSearches--; }
}
