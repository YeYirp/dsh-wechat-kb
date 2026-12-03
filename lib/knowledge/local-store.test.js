import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLocalDocument, createLocalUserCategory, getLocalDocument, listLocalDocuments, listLocalSummaries, normalizeMarkdownSummary, replaceLocalDocumentContent, searchLocalKnowledge, tokenize, updateLocalDocumentMetadata } from './local-store.js';
test('本地知识库写入后可按中文与技术词检索并返回证据片段', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, 'React Hooks 笔记', 'useEffect 用于处理组件渲染后的副作用，例如订阅和请求。', '课程笔记');
        const evidences = await searchLocalKnowledge(storePath, 'useEffect 有什么作用？', 5);
        assert.equal(evidences.length, 1);
        assert.equal(evidences[0].documentTitle, 'React Hooks 笔记');
        assert.match(evidences[0].snippet, /副作用/);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('本地知识库列表只分页返回元数据，原文按单条读取', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-page-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const first = await addLocalDocument(storePath, '第一份资料', '第一份原文'.repeat(20), '测试来源');
        await addLocalDocument(storePath, '第二份资料', '第二份原文'.repeat(20), '测试来源');
        const page = await listLocalDocuments(storePath, undefined, 1);
        assert.equal(page.items.length, 1);
        assert.equal('content' in page.items[0], false);
        assert.equal(page.hasMore, true);
        assert.ok(page.nextCursor);
        assert.equal((await getLocalDocument(storePath, first.id))?.content.includes('第一份原文'), true);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('入库立即生成 Markdown 提要和可解释的系统初分类', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-summary-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const document = await addLocalDocument(storePath, 'RAG 架构课程笔记', '# 1. Evidence-first\n\nRAG 通过检索证据约束模型回答。\n\n# 2. 混合召回\n\n向量检索负责语义召回。BM25 负责关键词召回。', '课程讲义');
        assert.match(document.summary ?? '', /^## 知识点摘要\n\n- /);
        assert.doesNotMatch(document.summary ?? '', /^- \d+[.)、]?$/m);
        assert.equal(document.summarySource, 'extractive');
        assert.equal(document.systemCategory, '课程笔记');
        const page = await listLocalSummaries(storePath, undefined, 30);
        assert.equal(page.items[0].summary, document.summary);
        assert.equal(page.systemCategoryCounts['课程笔记'], 1);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('音视频导入提要忽略元数据、RAG 模板和纯时间标题', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-video-summary-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const document = await addLocalDocument(storePath, 'Redis 数据淘汰策略', '> 当前项目资料导入；materialId=48；类型=mp4；项目状态=READY；原来源=bilibili\n\n# Redis 数据淘汰策略\n\n> 当前页面由该资料已入库的 RAG 原文片段组成，章节和页码用于定位答案来源。\n\n## 00:00:01 - 00:00:15\n\n> 时间 00:00:01-00:00:15\n\nRedis 内存不足时会按照配置的数据淘汰策略删除部分 key。');
        assert.match(document.summary ?? '', /Redis 内存不足时/);
        assert.doesNotMatch(document.summary ?? '', /当前项目资料导入|当前页面由该资料|00:00:01/);
        assert.doesNotMatch(document.summary ?? '', /- Redis 数据淘汰策略$/m);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('替换本地正文会重建摘要和检索索引并保持资料顺序', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-replace-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const document = await addLocalDocument(storePath, 'Kafka 学习笔记', '旧正文只讨论 RabbitMQ。');
        const before = JSON.parse((await readFile(`${storePath}.index.jsonl`, 'utf8')).trim());
        const updated = await replaceLocalDocumentContent(storePath, document.id, 'Kafka 通过生产者确认、副本同步和消费者手动提交降低消息丢失风险。');
        const after = JSON.parse((await readFile(`${storePath}.index.jsonl`, 'utf8')).trim());
        assert.equal(after.sequence, before.sequence);
        assert.match(updated.summary ?? '', /Kafka 通过生产者确认/);
        assert.equal(updated.summarySource, 'extractive');
        assert.equal((await searchLocalKnowledge(storePath, 'Kafka 消息丢失', 5))[0].documentTitle, 'Kafka 学习笔记');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('用户二次分类支持空目录、移动和服务端筛选', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-category-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const document = await addLocalDocument(storePath, '数据库事务原理', '事务通过原子性、一致性、隔离性和持久性保证数据正确。', '学习资料');
        assert.deepEqual(await createLocalUserCategory(storePath, '后端复习'), ['后端复习']);
        await updateLocalDocumentMetadata(storePath, document.id, { userCategory: '后端复习' });
        const page = await listLocalSummaries(storePath, undefined, 30, '', '', '后端复习');
        assert.equal(page.total, 1);
        assert.equal(page.items[0].userCategory, '后端复习');
        assert.equal(page.userCategoryCounts['后端复习'], 1);
        assert.deepEqual(page.userCategories, ['后端复习']);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('模型摘要回写保留 Markdown 结构且不改变索引顺序和总数', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-model-summary-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const document = await addLocalDocument(storePath, 'React Hooks', 'useEffect 处理副作用。useMemo 缓存计算结果。', '课程');
        const before = JSON.parse((await readFile(`${storePath}.index.jsonl`, 'utf8')).trim());
        const markdown = '# 核心概念\n\n- **useEffect**：处理副作用\n- `useMemo`：缓存计算\n\n```ts\nuseEffect(() => {})\n```';
        const updated = await updateLocalDocumentMetadata(storePath, document.id, { summary: markdown, summarySource: 'model' });
        const after = JSON.parse((await readFile(`${storePath}.index.jsonl`, 'utf8')).trim());
        assert.equal(updated.summary, markdown);
        assert.equal(updated.summarySource, 'model');
        assert.equal(after.sequence, before.sequence);
        assert.deepEqual(after.tokens, before.tokens);
        assert.equal((await listLocalDocuments(storePath, undefined, 30)).total, 1);
        assert.equal(normalizeMarkdownSummary('纯文本摘要'), '## 知识点摘要\n\n纯文本摘要');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('索引末尾半行与残留 journal 会在下次访问时自动恢复', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-journal-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, '已有资料', '已有原文', '恢复测试');
        const document = { id: 'pending-2', title: '待恢复资料', source: '恢复测试', content: '待恢复原文', createdAt: '2025-01-02T00:00:00.000Z' };
        const crypto = await import('node:crypto');
        const record = { sequence: 2, id: document.id, title: document.title, source: document.source, createdAt: document.createdAt, contentLength: document.content.length, tokens: ['待', '恢', '复'], contentFile: `${crypto.createHash('sha256').update(document.id).digest('hex')}.json` };
        await writeFile(`${storePath}.journal.json`, JSON.stringify({ version: 1, document, record }), 'utf8');
        await import('node:fs/promises').then(({ appendFile }) => appendFile(`${storePath}.index.jsonl`, '{"sequence":2,"id":"pending'));
        const page = await listLocalDocuments(storePath, undefined, 30);
        assert.equal(page.total, 2);
        assert.equal(page.items[0].id, 'pending-2');
        assert.equal((await getLocalDocument(storePath, 'pending-2'))?.content, '待恢复原文');
        await assert.rejects(stat(`${storePath}.journal.json`), /ENOENT/);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('并发写入保持唯一顺序与准确总数', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-concurrent-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await Promise.all(Array.from({ length: 40 }, (_, index) => addLocalDocument(storePath, `并发资料 ${index}`, `并发原文 ${index}`, '并发测试')));
        const first = await listLocalDocuments(storePath, undefined, 25);
        const second = await listLocalDocuments(storePath, first.nextCursor, 25);
        assert.equal(first.total, 40);
        assert.equal(first.items.length, 25);
        assert.equal(second.items.length, 15);
        assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, 40);
        assert.equal(JSON.parse(await readFile(storePath, 'utf8')).documentCount, 40);
        const lines = (await readFile(`${storePath}.index.jsonl`, 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
        assert.equal(new Set(lines.map((line) => line.sequence)).size, 40);
    }
    finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});
test('已有旧备份时迁移会创建唯一新备份而不覆盖历史备份', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-backup-'));
    const storePath = join(directory, 'knowledge.json');
    const legacy = { version: 1, documents: [{ id: 'new-old', title: '当前旧库', source: '迁移', content: '当前完整原文', createdAt: '2025-01-01T00:00:00.000Z' }] };
    try {
        await writeFile(storePath, JSON.stringify(legacy), 'utf8');
        await writeFile(`${storePath}.v1.backup.json`, '历史备份不得覆盖', 'utf8');
        await listLocalDocuments(storePath, undefined, 30);
        assert.equal(await readFile(`${storePath}.v1.backup.json`, 'utf8'), '历史备份不得覆盖');
        const names = await import('node:fs/promises').then(({ readdir }) => readdir(directory));
        const unique = names.find((name) => name.startsWith('knowledge.json.v1.backup.') && name.endsWith('.json'));
        assert.ok(unique);
        assert.equal(JSON.parse(await readFile(join(directory, unique), 'utf8')).documents[0].id, 'new-old');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('旧版整库 JSON 自动迁移并保留原始备份', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-migrate-'));
    const storePath = join(directory, 'knowledge.json');
    const legacy = { version: 1, documents: [
            { id: 'old-1', title: '旧资料一', source: '旧来源', content: '旧原文一', createdAt: '2025-01-01T00:00:00.000Z' },
            { id: 'old-2', title: '旧资料二', source: '旧来源', content: '旧原文二', createdAt: '2025-01-02T00:00:00.000Z' },
        ] };
    try {
        await writeFile(storePath, JSON.stringify(legacy), 'utf8');
        const page = await listLocalDocuments(storePath, undefined, 1);
        assert.equal(page.items[0].id, 'old-2');
        assert.equal(page.hasMore, true);
        const second = await listLocalDocuments(storePath, page.nextCursor, 1);
        assert.equal(second.items[0].id, 'old-1');
        assert.equal((await getLocalDocument(storePath, 'old-1'))?.content, '旧原文一');
        assert.equal(JSON.parse(await readFile(storePath, 'utf8')).version, 2);
        assert.equal(JSON.parse(await readFile(`${storePath}.v1.backup.json`, 'utf8')).documents.length, 2);
        assert.ok((await stat(`${storePath}.index.jsonl`)).size > 0);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('分词保留中文字符与技术标识', () => {
    assert.deepEqual(tokenize('学习 React useEffect'), ['学', '习', 'react', 'useeffect']);
});
test('升级插件后旧索引原地重建：不重新导入也能按标题检索', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-upgrade-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, 'BCS100实时标定', '开启实时标定后，切割头每次上抬自动标定本体电容。', '本地文件：BCS100实时标定.md');
        // 模拟上一个版本留下的索引：termVersion 落后、没有 titleTokens 字段。
        const indexFile = `${storePath}.index.jsonl`;
        const records = (await readFile(indexFile, 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
        const stale = records.map(({ titleTokens, ...rest }) => ({ ...rest, termVersion: 1, tokens: ['实', '时', '标', '定'], searchLength: 4 }));
        await writeFile(indexFile, `${stale.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
        await rm(`${storePath}.search-cache.json`, { force: true });
        const evidences = await searchLocalKnowledge(storePath, 'BCS100怎么实时标定', 5);
        assert.equal(evidences[0].documentTitle, 'BCS100实时标定');
        const rebuilt = JSON.parse((await readFile(indexFile, 'utf8')).trim().split(/\r?\n/)[0]);
        assert.equal(rebuilt.termVersion > 1, true);
        assert.equal(Array.isArray(rebuilt.titleTokens) && rebuilt.titleTokens.length > 0, true);
        // 原索引留了备份，重建不会毁掉升级前的数据。
        assert.ok((await stat(`${indexFile}.v1.backup`)).size > 0);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('标题正中的那篇排第一，正文顺带提一句的排后面', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-title-rank-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, 'BCS100实时标定', '因为受电子元器件的温漂影响，BCS100赖以定位的电容值会漂移。开启实时标定后，切割头每次上抬自动做一次本体电容标定。', '本地文件：a.md');
        await addLocalDocument(storePath, '【参数释义】BCS100高级参数', '参数界面按<8>进入高级参数界面。实时标定：开启后自动标定。跟随振动抑制：抑制振动。伺服增益：调节响应。回原点速度：设置速度。本体电容变小报警阈值。', '本地文件：b.md');
        const evidences = await searchLocalKnowledge(storePath, 'BCS100怎么实时标定', 5);
        assert.equal(evidences[0].documentTitle, 'BCS100实时标定');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test('正文只有视频或配图的资料会在证据里说明没有文字步骤', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-knowledge-shell-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, 'CypNest-余料线', '# CypNest-余料线\n\n- 分类：CypNest / 常用小技巧(视频)\n- 更新时间：2023-03-09 17:07:06\n\n---\n\n> [视频已排除] https://example.com/video-a.mp4', '本地文件：CypNest-余料线.md');
        const evidences = await searchLocalKnowledge(storePath, '余料线怎么画', 5);
        assert.equal(evidences[0].documentTitle, 'CypNest-余料线');
        assert.match(evidences[0].snippet, /只有视频教程/);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
