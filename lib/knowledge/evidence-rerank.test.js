import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { waitForHybridBackfill } from './hybrid-retrieval.js';
import { addLocalDocument, searchLocalKnowledge } from './local-store.js';
import { startLocalVectorIndex } from './local-vector-index.js';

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

test('diagnostic scenario prefers matching procedures over topic-only fragments', async (t) => {
    const path = await fixture(t);
    await addLocalDocument(path, 'CypCut 软件手册', '暂停后继续时会按设置距离自动回退。');
    await addLocalDocument(path, 'BLT功能性传感器调试-FAQ', '在工艺修正里启用过程监控，并调整灵敏度。');
    await addLocalDocument(path, 'BLT切割头说明书', '保护镜片温度过高会报警，请更换下保护镜片。');
    await addLocalDocument(path, 'BLT下保护温升报警FAQ', '更换新镜片点射温升正常，切割一段时间后温升高，请按前述流程复查。');
    await addLocalDocument(path, 'TubesT-零件终点有烧痕', '界面截图：收刀工艺；距离、速度、占空比。', '上传文件：TubesT案例.png', [{ path: 'example.jpg', mediaType: 'image/jpeg' }]);
    assert.match((await search(path, '切割头切不透自动回退功能怎么使用？', {}, 1))[0].snippet, /过程监控/);
    assert.match((await search(path, 'BLT 切割头报下保护镜片温度过高，换新镜片依旧报警怎么排查？', {}, 1))[0].snippet, /切割一段时间/);
    const [example] = await search(path, 'TubePro 加工管材，零件终点有烧痕怎么解决？', {}, 1);
    assert.match(example.snippet, /截图案例.*不作为通用加工设定/);
    assert.equal(example.images[0].path, 'example.jpg');
});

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
    const index = startLocalVectorIndex(path, localEmbedding);
    t.after(() => index.stop());
    await index.waitForIdle();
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
