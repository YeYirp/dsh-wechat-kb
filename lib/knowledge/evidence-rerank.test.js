import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { waitForHybridBackfill } from './hybrid-retrieval.js';
import { addLocalDocument, searchLocalKnowledge } from './local-store.js';

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'kb-rerank-'));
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

test('lexical-only rerank prefers an actionable answer to repeated topical words and can be disabled', async (t) => {
    const path = await fixture(t);
    await addPumpDocuments(path);
    const plain = await search(path, PUMP_QUESTION, { rerankEnabled: false }, 1);
    assert.equal(plain[0].documentTitle, 'Reset hydraulic pump');
    for (let attempt = 0; attempt < 3; attempt++) {
        const refined = await search(path, PUMP_QUESTION, {}, 1);
        assert.equal(refined[0].documentTitle, 'Maintenance bulletin');
        assert.match(refined[0].snippet, /pull the blue lever/);
    }
});

test('rerank rewards facts in the evidence body and a value with units without relaxing exact guards', async (t) => {
    const path = await fixture(t);
    await addLocalDocument(path, 'AX900 不锈钢 6 mm 切割气压', '切割气压数据 8，切割气压记录。');
    await addLocalDocument(path, '车间表格', '# 切割气压\n\n| 型号 | 材料 | 厚度 | 切割气压 |\n| --- | --- | --- | --- |\n| AX900 | 不锈钢 | 6 mm | 8 bar |');
    await addLocalDocument(path, 'AX800 不锈钢 6 mm 切割气压', 'AX800 不锈钢 6 mm 切割气压为 3 bar。');
    await addLocalDocument(path, 'AX900 不锈钢 8 mm 切割气压', 'AX900 不锈钢 8 mm 切割气压为 10 bar。');
    await addLocalDocument(path, 'AX900 不锈钢 6 mm 切割气压视频', 'https://example.org/demo.mp4');
    const results = await search(path, 'AX900 不锈钢 6mm 切割气压是多少？');
    assert.equal(results[0].documentTitle, '车间表格');
    assert.match(results[0].snippet, /\| AX900 \| 不锈钢 \| 6 mm \| 8 bar \|/);
    assert.ok(results.every(({ snippet, videoUrls }) => !/3 bar|10 bar/.test(snippet) && !videoUrls.length));
    assert.deepEqual(await search(path, 'AX900 不锈钢 11mm 切割气压是多少？'), []);

    await addLocalDocument(path, 'AX900 不锈钢 6 mm 30 kW 切割气压', '# 工艺表\n\n| 材料 | 厚度 | 功率 | 切割气压 |\n| --- | --- | --- | --- |\n| 不锈钢 | 6 mm | 40000 W | 12 bar |\n| 不锈钢 | 6 mm | 30000 W | 9 bar |');
    const power = await search(path, 'AX900 不锈钢 6mm 30kW 切割气压是多少？');
    assert.equal(power.length, 1);
    assert.match(power[0].snippet, /\| 不锈钢 \| 6 mm \| 30000 W \| 9 bar \|/);
});

test('local vectors use E5 roles, survive caching, and fall back to the same lexical evidence when cold or disabled', async (t) => {
    const path = await fixture(t);
    await addPumpDocuments(path);
    const calls = [];
    let state = 'cold';
    let starts = 0;
    const localEmbedding = {
        modelId: 'fixture-e5',
        start() { starts++; },
        async embed(input) {
            calls.push(...input);
            if (state === 'cold') return null;
            if (state === 'invalid') return input.map(() => [0, 0]);
            return input.map((text) => text.startsWith('query: ') || text.includes('blue lever') ? [4, 0] : [1, 5]);
        },
    };
    const plain = await search(path, PUMP_QUESTION, { localEmbedding, localEmbeddingEnabled: false, rerankEnabled: false });
    assert.equal(starts, 0);
    assert.deepEqual(calls, []);
    const cold = await search(path, PUMP_QUESTION, { localEmbedding, rerankEnabled: false });
    assert.deepEqual(cold, plain);
    assert.deepEqual(calls, [`query: ${PUMP_QUESTION}`]);
    assert.equal(starts, 1);
    state = 'invalid';
    assert.deepEqual(await search(path, PUMP_QUESTION, { localEmbedding, rerankEnabled: false }), plain);
    state = 'ready';
    const dense = await search(path, PUMP_QUESTION, { localEmbedding });
    assert.equal(dense[0].documentTitle, 'Maintenance bulletin');
    assert.ok(calls.some((text) => text.startsWith('passage: ') && text.includes('blue lever')));
    const passages = calls.filter((text) => text.startsWith('passage: ')).length;
    assert.deepEqual(await search(path, PUMP_QUESTION, { localEmbedding }), dense);
    assert.equal(calls.filter((text) => text.startsWith('passage: ')).length, passages);

    // Reuse previously indexed passages with an intentionally overconfident query vector.
    // Cosine alone must not make a cross-language, unanchored block into evidence.
    assert.deepEqual(await search(path, 'วิธีรีเซ็ตปั๊มไฮดรอลิกทำอย่างไร', { localEmbedding }), []);
    assert.deepEqual(await search(path, 'Làm thế nào để đặt lại bơm thủy lực?', { localEmbedding }), []);
});
