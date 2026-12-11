import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLocalDocument, searchLocalKnowledge } from './local-store.js';
import { cuttingWorksheetEvidence, cuttingWorksheetRows } from './worksheet-evidence.js';

const table = `## 工作表：30KW-平面
30000W切割参数表
材料\t厚度(毫米)\t切割速度(米/分)\t气压(公斤)\t喷嘴（mm）
碳钢(氧气)\t14\t1.8-3.3\t0.7\t1.4
\t16\t1.6-3.2\t0.7\t1.4
材料\t厚度(毫米)\t切割速度(米/分)\t气压(公斤)\t喷嘴（mm）
碳钢(氮气)\t16\t6-9\t10\t5
不锈钢(氧气)\t15\t2.0\t0.7\t1.4
## 工作表：30KW-坡口
30000W坡口切割参数表
材料\t厚度(毫米)\t切割速度(米/分)\t气压(公斤)\t喷嘴（mm）
碳钢(氧气)\t15\t4\t0.7\t1.4
## 工作表：6kw(50um)
6000W雷霆切割参数表(50um)
材料\t厚度（毫米）\t切割速度（米/分）\t穿孔时间（秒）\t氮气气压（公斤）\t功率（瓦）\t喷嘴（毫米）
不锈钢/SS（N2）\t10\t2-2.5\t0.5\t14\t6000\t1900-01-02 12:00
\t10\t88\t0.5\t14\t5000\t2.5`;

const workbook = (title, content, originalPreviewUrl = 'http://127.0.0.1:3080/api/project-knowledge-review/knowledge/materials/abc-123/original') => ({ title, originalPreviewUrl, worksheetRows: cuttingWorksheetRows(content, originalPreviewUrl) });
const evidence = (docs, question) => cuttingWorksheetEvidence(docs, question, [], 20);

test('精确行优先；没有目标厚度时邻厚只作对照，且不跨条件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-worksheet-'));
    const path = join(dir, 'knowledge.json');
    try {
        await addLocalDocument(path, '切割参数表', table);
        const search = (question) => searchLocalKnowledge(path, question, 10, { enhanced: { enabled: true } });

        const nearby = await search('30000W 激光切割机切割 15mm 碳钢板推荐切割参数');
        assert.equal(nearby.length, 1);
        assert.equal(nearby[0].referenceOnly, true);
        assert.equal(nearby[0].requestedThicknessMm, 15);
        assert.deepEqual(nearby[0].referenceThicknessesMm, [14, 16]);
        assert.match(nearby[0].snippet, /碳钢\(氧气\) \| 14 \| 1.8-3.3/);
        assert.match(nearby[0].snippet, /碳钢\(氧气\) \| 16 \| 1.6-3.2/);
        assert.doesNotMatch(nearby[0].snippet, /不锈钢|坡口|氮气|\| 15 \|/);

        const exact = await search('30000W 切割 16mm 碳钢工艺参数');
        assert.equal(exact.length, 2);
        assert.ok(exact.every(({ referenceOnly, snippet }) => !referenceOnly && !/\| 14 \|/.test(snippet)));
    }
    finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});

test('日期格式的单元格不冒充数值，也不带出别的功率行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-worksheet-'));
    const path = join(dir, 'knowledge.json');
    try {
        await addLocalDocument(path, '切割参数表', table);
        const stainless = await searchLocalKnowledge(path, '6000W 50um 激光切割 10mm 不锈钢推荐工艺参数', 10, { enhanced: { enabled: true } });
        assert.equal(stainless.length, 1);
        assert.match(stainless[0].snippet, /\| 10 \| 2-2\.5 \| 0\.5 \| 14 \| 6000 \| —（原单元格为日期格式，无法确认） \|/);
        assert.doesNotMatch(stainless[0].snippet, /5000|1900-01-02/);
    }
    finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});

test('邻厚对照不能跨工作簿，也不能跨重复表头', () => {
    const query = '30000W 激光切割机 15mm 碳钢工艺参数';
    const lower = workbook('same title', table.split('\n\t16\t')[0]);
    const upper = workbook('same title', table.replace('14\t1.8-3.3\t0.7\t1.4\n\t', ''));
    assert.deepEqual(evidence([lower, upper], query), []);
    const repeated = workbook('repeat', table.replace('\n\t16\t', `\n${table.split('\n')[2]}\n碳钢(氧气)\t16\t`));
    assert.deepEqual(evidence([repeated], query), []);
});

test('工艺表证据保留原件预览链接，不再带视频链接字段', () => {
    const db = workbook('database', table);
    const hits = evidence([db], '30000W 切割 16mm 碳钢工艺参数');
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].originalPreviewUrl, 'http://127.0.0.1:3080/api/project-knowledge-review/knowledge/materials/abc-123/original');
    assert.equal(hits.some((item) => 'videoUrls' in item), false);
    assert.deepEqual(hits[0].images, []);
});
