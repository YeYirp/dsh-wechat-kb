import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addLocalDocument, buildSearchCache, invalidateSearchCache, searchLocalKnowledge, updateLocalDocumentMetadata, warmSearchCache } from './local-store.js';

const here = dirname(fileURLToPath(import.meta.url));

async function createStore() {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-kb-cache-'));
    return { directory, storePath: join(directory, 'knowledge.json') };
}

async function exists(target) {
    try {
        await stat(target);
        return true;
    }
    catch {
        return false;
    }
}

test('检索缓存只包含检索字段，并支持内存/文件/索引三种来源', async (t) => {
    const { directory, storePath } = await createStore();
    t.after(async () => { await rm(directory, { recursive: true, force: true }); });
    const cachePath = `${storePath}.search-cache.json`;

    await addLocalDocument(storePath, '考勤管理办法', '员工这个月迟到三次，将扣减当月绩效 200 元。', '测试');
    await addLocalDocument(storePath, '发票管理规定', '发票原件需要留存五年，逾期可按流程销毁。', '测试');
    const built = await buildSearchCache(storePath);
    assert.equal(built.documentCount, 2);
    assert.equal(built.source, 'index');
    assert.ok(built.bytes > 0);

    const cache = JSON.parse((await readFile(cachePath, 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(cache.version, 5);
    assert.equal(cache.documentCount, 2);
    assert.equal(typeof cache.contentSignature, 'string');
    assert.equal(typeof cache.fileSignature, 'string');
    assert.equal(typeof cache.totalLength, 'number');
    assert.ok(Object.keys(cache.documentFrequency).length > 0);
    assert.equal(cache.records.length, 2);
    for (const record of cache.records) {
        // 缓存记录只放打分要用的字段：tokens/searchLength 做 BM25，titleTokens 算标题覆盖率，
        // source 用于给截图类资料降权，title 用于标题命中加分。原文和摘要不进缓存。
        assert.deepEqual(Object.keys(record).sort(), ['id', 'searchLength', 'source', 'termVersion', 'title', 'titleTokens', 'tokens']);
        assert.equal('content' in record, false);
        assert.equal('summary' in record, false);
    }

    const before = await searchLocalKnowledge(storePath, '这个月我迟到了三次，会怎么样', 3);
    assert.equal(before[0]?.documentTitle, '考勤管理办法');

    const warmMemory = await warmSearchCache(storePath);
    assert.equal(warmMemory.source, 'memory');
    invalidateSearchCache(storePath);
    const warmFile = await warmSearchCache(storePath);
    assert.equal(warmFile.source, 'file');
});

test('单条新增增量生效，批量 defer 不提前重写缓存文件', async (t) => {
    const { directory, storePath } = await createStore();
    t.after(async () => { await rm(directory, { recursive: true, force: true }); });
    const cachePath = `${storePath}.search-cache.json`;

    const first = await addLocalDocument(storePath, '考勤管理办法', '员工这个月迟到三次，将扣减当月绩效 200 元。', '测试');
    await buildSearchCache(storePath);
    await addLocalDocument(storePath, '差旅管理办法', '高铁出差报销标准按职级执行，超标部分不予报销。', '测试');

    const afterAdd = await searchLocalKnowledge(storePath, '高铁出差报销标准', 3);
    assert.equal(afterAdd[0]?.documentTitle, '差旅管理办法');

    const cacheBeforeDefer = JSON.parse((await readFile(cachePath, 'utf8')).replace(/^\uFEFF/, ''));
    await addLocalDocument(storePath, '采购管理办法', '采购比价必须保留三家供应商报价。', '测试', [], { deferSearchCache: true });
    const afterDefer = await searchLocalKnowledge(storePath, '采购比价供应商', 3);
    assert.equal(afterDefer[0]?.documentTitle, '采购管理办法');
    const cacheAfterDefer = JSON.parse((await readFile(cachePath, 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(cacheAfterDefer.documentCount, cacheBeforeDefer.documentCount);

    const flushed = await buildSearchCache(storePath);
    assert.equal(flushed.documentCount, 3);

    const beforeMetadata = await stat(cachePath);
    await updateLocalDocumentMetadata(storePath, first.id, { summary: '新的考勤摘要' });
    const warmAfterMetadata = await warmSearchCache(storePath);
    assert.equal(warmAfterMetadata.source, 'memory');
    const afterMetadata = await stat(cachePath);
    assert.equal(afterMetadata.size, beforeMetadata.size);
});

test('检索缓存损坏、缺失或允许后台重建时都能安全回退', async (t) => {
    const { directory, storePath } = await createStore();
    t.after(async () => { await rm(directory, { recursive: true, force: true }); });
    const cachePath = `${storePath}.search-cache.json`;

    await addLocalDocument(storePath, '考勤管理办法', '员工这个月迟到三次，将扣减当月绩效 200 元。', '测试');
    await buildSearchCache(storePath);

    await writeFile(cachePath, '{bad cache', 'utf8');
    invalidateSearchCache(storePath);
    const corrupt = await searchLocalKnowledge(storePath, '这个月我迟到了三次，会怎么样', 3);
    assert.equal(corrupt[0]?.documentTitle, '考勤管理办法');

    await unlink(cachePath);
    invalidateSearchCache(storePath);
    const pending = await warmSearchCache(storePath, { rebuildIfMissing: false });
    assert.equal(pending.source, 'pending');
    assert.equal(await exists(cachePath), false);

    const rebuilt = await warmSearchCache(storePath);
    assert.equal(rebuilt.source, 'index');
    assert.equal(rebuilt.documentCount, 1);
    assert.equal(await exists(cachePath), true);
});

test('全新知识库点击启动桥接不会凭空创建空库', async (t) => {
    const { directory, storePath } = await createStore();
    t.after(async () => { await rm(directory, { recursive: true, force: true }); });

    const result = await warmSearchCache(storePath, { rebuildIfMissing: false });
    assert.equal(result.source, 'none');
    assert.equal(result.documentCount, 0);
    assert.equal(await exists(storePath), false);
    assert.equal(await exists(`${storePath}.index.jsonl`), false);
    assert.equal(await exists(`${storePath}.search-cache.json`), false);
});

test('批量导入结束生成缓存，host 使用设置路径并接入后台预热', async () => {
    const [host, store, importSource, bridge, client] = await Promise.all([
        readFile(join(here, '..', 'host.js'), 'utf8'),
        readFile(join(here, 'local-store.js'), 'utf8'),
        readFile(join(here, 'file-import.js'), 'utf8'),
        readFile(join(here, 'settings-bridge.js'), 'utf8'),
        readFile(join(here, 'web-client.js'), 'utf8'),
    ]);

    assert.match(host, /async function 取知识库路径\(库\)/);
    assert.match(host, /resolveLocalStorePath\(配路径 \|\| 知识库路径\)/);
    assert.match(host, /const 当前知识库路径 = await 取知识库路径\(库\)/);
    assert.match(host, /async function 异步预热知识库\(\) \{[\s\S]*?await 库\.warmSearchCache\(当前知识库路径\)/);
    const startup = host.slice(host.indexOf('const 启动桥接 ='), host.indexOf('const 停止桥接 ='));
    assert.match(startup, /const 挑 = await 挑python\(\)/);
    assert.doesNotMatch(startup, /预热|SearchCache/);
    assert.match(host, /export function apply\(ctx, config\) \{[\s\S]*void 异步预热知识库\(\)/);
    assert.match(store, /async function tryFastSearchCache\(path\)/);
    assert.match(store, /function makeContentSignature\(manifest\)/);
    assert.match(store, /raw\.contentSignature !== contentSignature/);
    assert.match(store, /if \(!options\.deferSearchCache\)\s*scheduleSearchCacheWrite\(path\)/);
    assert.match(importSource, /import \{ addLocalDocument, buildSearchCache, normalizeOriginalLink \} from '\.\/local-store\.js'/);
    assert.match(importSource, /deferSearchCache: true/);
    assert.match(importSource, /if \(imported\.length && !options\.deferSearchCache\)/);
    assert.match(bridge, /suffix === '\/finalize'/);
    assert.match(bridge, /deferSearchCache: true/);
    assert.match(client, /setUploadProgress\("生成检索缓存…"\)/);
    assert.match(client, /KNOWLEDGE_ENDPOINT\}\/finalize/);
});
