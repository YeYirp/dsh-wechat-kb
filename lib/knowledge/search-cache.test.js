import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLocalDocument, buildSearchCache, invalidateSearchCache, searchLocalKnowledge, updateLocalDocumentMetadata, warmSearchCache } from './local-store.js';

async function createStore(t) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-kb-cache-'));
    t.after(async () => { await rm(directory, { recursive: true, force: true }); });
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

test('缓存只存检索字段，来源在索引、内存、文件之间切换', async (t) => {
    const { storePath } = await createStore(t);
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
    assert.equal(cache.records.length, 2);
    for (const record of cache.records) {
        assert.deepEqual(Object.keys(record).sort(), ['id', 'searchLength', 'source', 'termVersion', 'title', 'titleTokens', 'tokens']);
        assert.equal('content' in record, false);
        assert.equal('summary' in record, false);
    }

    assert.equal((await searchLocalKnowledge(storePath, '这个月我迟到了三次，会怎么样', 3))[0]?.documentTitle, '考勤管理办法');
    assert.equal((await warmSearchCache(storePath)).source, 'memory');
    invalidateSearchCache(storePath);
    assert.equal((await warmSearchCache(storePath)).source, 'file');
});

test('单条新增立刻生效；批量导入不提前重写缓存文件；改摘要不动缓存', async (t) => {
    const { storePath } = await createStore(t);
    const cachePath = `${storePath}.search-cache.json`;

    const first = await addLocalDocument(storePath, '考勤管理办法', '员工这个月迟到三次，将扣减当月绩效 200 元。', '测试');
    await buildSearchCache(storePath);
    await addLocalDocument(storePath, '差旅管理办法', '高铁出差报销标准按职级执行，超标部分不予报销。', '测试');
    assert.equal((await searchLocalKnowledge(storePath, '高铁出差报销标准', 3))[0]?.documentTitle, '差旅管理办法');

    const 延迟前 = JSON.parse((await readFile(cachePath, 'utf8')).replace(/^\uFEFF/, ''));
    await addLocalDocument(storePath, '采购管理办法', '采购比价必须保留三家供应商报价。', '测试', [], { deferSearchCache: true });
    assert.equal((await searchLocalKnowledge(storePath, '采购比价供应商', 3))[0]?.documentTitle, '采购管理办法');
    const 延迟后 = JSON.parse((await readFile(cachePath, 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(延迟后.documentCount, 延迟前.documentCount);

    assert.equal((await buildSearchCache(storePath)).documentCount, 3);

    const 改摘要前 = await stat(cachePath);
    await updateLocalDocumentMetadata(storePath, first.id, { summary: '新的考勤摘要' });
    assert.equal((await warmSearchCache(storePath)).source, 'memory');
    assert.equal((await stat(cachePath)).size, 改摘要前.size);
});

test('缓存损坏、缺失、只许后台重建时都能安全回退', async (t) => {
    const { storePath } = await createStore(t);
    const cachePath = `${storePath}.search-cache.json`;

    await addLocalDocument(storePath, '考勤管理办法', '员工这个月迟到三次，将扣减当月绩效 200 元。', '测试');
    await buildSearchCache(storePath);

    await writeFile(cachePath, '{bad cache', 'utf8');
    invalidateSearchCache(storePath);
    assert.equal((await searchLocalKnowledge(storePath, '这个月我迟到了三次，会怎么样', 3))[0]?.documentTitle, '考勤管理办法');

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

test('全新知识库不会因为预热就凭空建出空库', async (t) => {
    const { storePath } = await createStore(t);
    const result = await warmSearchCache(storePath, { rebuildIfMissing: false });
    assert.equal(result.source, 'none');
    assert.equal(result.documentCount, 0);
    assert.equal(await exists(storePath), false);
    assert.equal(await exists(`${storePath}.index.jsonl`), false);
    assert.equal(await exists(`${storePath}.search-cache.json`), false);
});

test('删除资料后缓存里不再有这条，删掉的词不会被召回', async (t) => {
    const { storePath } = await createStore(t);
    const 待删 = await addLocalDocument(storePath, '临时资料', '这份资料讲的是蜂窝板切割气压设置。', '测试');
    await addLocalDocument(storePath, '常驻资料', '这份资料讲的是考勤管理办法。', '测试');
    await buildSearchCache(storePath);
    const { deleteLocalDocument } = await import('./local-store.js');
    await deleteLocalDocument(storePath, 待删.id);
    const cache = JSON.parse((await readFile(`${storePath}.search-cache.json`, 'utf8')).replace(/^\uFEFF/, ''));
    assert.equal(cache.records.some((record) => record.id === 待删.id), false);
    assert.deepEqual(await searchLocalKnowledge(storePath, '蜂窝板切割气压', 3), []);
});
