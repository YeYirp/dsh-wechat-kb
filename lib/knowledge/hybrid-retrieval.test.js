import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { documentVectorKeys, indexLocalDocumentVectors, waitForHybridBackfill } from './hybrid-retrieval.js';
import { addLocalDocument, searchLocalKnowledge } from './local-store.js';

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'kb-hybrid-'));
    const path = join(dir, 'knowledge.json');
    t.after(async () => {
        await waitForHybridBackfill(path);
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    return path;
}

const search = (path, question, options = {}, limit = 5) =>
    searchLocalKnowledge(path, question, limit, { enhanced: { enabled: true, ...options } });

async function addPumpDocuments(path) {
    await addLocalDocument(path, 'Reset hydraulic pump', 'To reset the hydraulic pump, refer to the reset instructions for the hydraulic pump. Reset the hydraulic pump again if needed.');
    await addLocalDocument(path, 'Maintenance bulletin', 'To reset the hydraulic pump, pull the blue lever.');
}

const PUMP_QUESTION = 'How to reset the hydraulic pump?';

test('增强检索返回证据，且结果里不再带视频链接', async (t) => {
    const path = await fixture(t);
    await addLocalDocument(path, '切割参数', '碳钢 3mm 切割速度 3000，气压 0.5。视频教程 https://example.com/a.mp4', '测试');
    const results = await search(path, '碳钢 3mm 切割速度是多少');
    assert.ok(results.length >= 1);
    assert.match(results[0].snippet, /3000/);
    assert.equal(results.some((item) => 'videoUrls' in item), false);
});

test('关掉增强模式时退回传统检索；增强模式可重排，重排可关', async (t) => {
    const path = await fixture(t);
    await addPumpDocuments(path);
    const legacy = await searchLocalKnowledge(path, PUMP_QUESTION, 1);
    assert.equal(legacy[0].documentTitle, 'Reset hydraulic pump');
    const 不重排 = await search(path, PUMP_QUESTION, { rerankEnabled: false }, 1);
    assert.equal(不重排[0].documentTitle, legacy[0].documentTitle);
    const 重排 = await search(path, PUMP_QUESTION, {}, 1);
    assert.ok(['Reset hydraulic pump', 'Maintenance bulletin'].includes(重排[0].documentTitle));
    assert.match(重排[0].snippet, /hydraulic pump/);
});

test('documentVectorKeys 与实际写进 sidecar 的向量文件一一对应', async (t) => {
    const path = await fixture(t);
    const document = await addLocalDocument(path, '向量键验证', '第一章 切割头结构。\n\n第二章 气压设置。', '测试');
    const backend = { modelId: 'fixture-e5', embed: async (texts) => texts.map(() => Array(384).fill(0.1)) };
    await indexLocalDocumentVectors(path, document, backend, new AbortController().signal);
    const 键 = documentVectorKeys(document);
    assert.ok(键.length > 0);
    const 文件 = (await readdir(`${path}.hybrid/vectors`, { recursive: true }))
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.split(/[\\/]/).at(-1).replace(/\.json$/, ''));
    assert.deepEqual([...文件].sort(), [...键].sort());
});

test('向量后端冷启动或停用时退回同一份词法证据', async (t) => {
    const path = await fixture(t);
    await addPumpDocuments(path);
    const calls = [];
    let state = 'cold';
    const localEmbedding = {
        modelId: 'fixture-e5',
        start() {},
        async embed(input) {
            calls.push(...input);
            if (state === 'cold') return null;
            if (state === 'invalid') return input.map(() => [0, 0]);
            return input.map((text) => (text.startsWith('query: ') || text.includes('blue lever') ? [4, 0] : [1, 5]));
        },
    };
    const plain = await search(path, PUMP_QUESTION, { localEmbedding, localEmbeddingEnabled: false, rerankEnabled: false });
    assert.deepEqual(calls, []);
    const cold = await search(path, PUMP_QUESTION, { localEmbedding, rerankEnabled: false });
    assert.deepEqual(cold, plain);
    assert.deepEqual(calls, [`query: ${PUMP_QUESTION}`]);
    state = 'invalid';
    assert.deepEqual(await search(path, PUMP_QUESTION, { localEmbedding, rerankEnabled: false }), plain);
});

test('跨语言、没有任何词法锚点的提问不能只靠向量相似度变成证据', async (t) => {
    const path = await fixture(t);
    await addPumpDocuments(path);
    const localEmbedding = {
        modelId: 'fixture-e5',
        start() {},
        async embed(input) {
            return input.map((text) => (text.startsWith('query: ') || text.includes('blue lever') ? [4, 0] : [1, 5]));
        },
    };
    assert.deepEqual(await search(path, 'วิธีรีเซ็ตปั๊มไฮดรอลิกทำอย่างไร', { localEmbedding }), []);
    assert.deepEqual(await search(path, 'Làm thế nào để đặt lại bơm thủy lực?', { localEmbedding }), []);
});

test('增强检索不会把短操作指引截在步骤 1，并带回对应配图', async (t) => {
    const path = await fixture(t);
    const title = '切管机下料随动支架无法上升的解决方法';
    const content = [
        title,
        '问题描述  切管机下料随动支架无法上升，应如何处理？',
        '答：首先查看日志，确认具体提示内容，再根据提示按下列情况处理。',
        '情况一  日志提示“支架禁止上升”',
        '若日志提示“支架禁止上升”，需在 PLC 程序中运行“支架允许上升”程序。具体步骤如下：',
        '步骤 1｜点击 PLC 编辑按钮。',
        '图 1  点击“PLC 编辑”按钮',
        '步骤 2｜在列表中任选一个空白程序位。',
        '图 2  选择空白程序位',
        '步骤 3｜点击“连续运行”按钮。',
        '情况二  日志中无提示',
    ].join('\n');
    const blocks = [
        { kind: 'paragraph', text: `${title}\n问题描述  切管机下料随动支架无法上升，应如何处理？\n答：首先查看日志，确认具体提示内容，再根据提示按下列情况处理。\n情况一  日志提示“支架禁止上升”\n若日志提示“支架禁止上升”，需在 PLC 程序中运行“支架允许上升”程序。具体步骤如下：\n步骤 1｜点击 PLC 编辑按钮。` },
        { kind: 'paragraph', text: '图 1  点击“PLC 编辑”按钮\n步骤 2｜在列表中任选一个空白程序位。' },
        { kind: 'paragraph', text: '图 2  选择空白程序位\n步骤 3｜点击“连续运行”按钮。' },
        { kind: 'paragraph', text: '情况二  日志中无提示' },
        { kind: 'ocr', text: 'Program list' },
    ];
    await addLocalDocument(path, title, content, '测试', [
        { path: 'figure-1.jpg', mediaType: 'image/jpeg' },
        { path: 'figure-2.jpg', mediaType: 'image/jpeg' },
    ], { blocks });
    const results = await searchLocalKnowledge(path, title, 3, {
        maxSnippetChars: 1200,
        enhanced: { enabled: true, localEmbeddingEnabled: false },
    });
    assert.equal(results[0]?.documentTitle, title);
    assert.match(results[0].snippet, /步骤 2/);
    assert.match(results[0].snippet, /步骤 3/);
    assert.equal(results[0].images?.length, 2);
});
