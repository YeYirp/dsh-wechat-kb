import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

test('exact worksheet rows take precedence; nearby rows are separate reference evidence only, within one condition', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-worksheet-'));
    const path = join(dir, 'knowledge.json');
    try {
        await addLocalDocument(path, '切割参数表', table);
        const search = (question) => searchLocalKnowledge(path, question, 10, { enhanced: { enabled: true } });
        const nearby = await search('30000W 激光切割机切割 15mm 碳钢板推荐切割参数');
        assert.equal(nearby.length, 1);
        assert.equal(nearby[0].referenceOnly, true);
        assert.equal(nearby[0].requestedThicknessMm, 15);
        assert.deepEqual(nearby[0].referenceThicknessesMm, [14,16]);
        assert.match(nearby[0].snippet, /碳钢\(氧气\) \| 14 \| 1.8-3.3/);
        assert.match(nearby[0].snippet, /碳钢\(氧气\) \| 16 \| 1.6-3.2/);
        assert.doesNotMatch(nearby[0].snippet, /不锈钢|坡口|氮气|\| 15 \|/);
        const exact = await search('30000W 切割 16mm 碳钢工艺参数');
        assert.equal(exact.length, 2);
        assert.ok(exact.every(({ referenceOnly, snippet }) => !referenceOnly && !/\| 14 \|/.test(snippet)));
        const stainless = await search('6000W 50um 激光切割 10mm 不锈钢推荐工艺参数');
        assert.equal(stainless.length, 1);
        assert.match(stainless[0].snippet, /\| 10 \| 2-2\.5 \| 0\.5 \| 14 \| 6000 \| —（原单元格为日期格式，无法确认） \|/);
        assert.doesNotMatch(stainless[0].snippet, /5000|1900-01-02/);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

const raycusHeader = '材料\t厚度[mm]\t速度[m/min]\t功率 [W]\t气体\t气压 [bar]\t喷嘴[mm]\t焦点位置 [mm]\t切割高度[mm]\t频率[HZ]\t占空比[%]';
const raycus = `## 工作表：6000S（34μm）
激光器型号\t\tRFL-6000S(34u)\t\t切割头光学配比\t\t准直100/聚焦200
${raycusHeader}
碳钢\t1\t45-60\t6000\tN₂/Air\t6\t1.5S\t0\t1
\t2\t38-45\t\t\t6\t2.0S\t-1\t0.5
不锈钢\t1\t45-60\t6000\tN₂\t10\t1.5S\t0\t0.8
\t10\t2.5-3\t\t\t15\t3.5B\t-6\t0.5
\t11\t9-99\t6000\tN₂＆O₂\t14\t1.0B\t-6\t0.5
\t12\t9-99\t\tAir\t14\t1.0B\t-6\t0.5
铝合金\t1\t45-60\t6000\tN₂\t12\t1.5S\t0\t1
\t10\t1.5-1.8\t\t\t18\t3.5B\t-8\t0.5
备注：表中红标参数为打样参数，在实际加工中受各类因素影响较大，仅适合小批量生产，不推荐大批量生产加工，建议使用更高功率激光器。
## 工作表：6000S（75μm）
激光器型号\t\tRFL-6000S(75u)\t\t切割头光学配比\t\t准直100/聚焦200
${raycusHeader}
不锈钢\t1\t45-60\t6000\tN₂\t10\t1.5S\t0\t0.8
\t10\t2-2.5\t\t\t15\t3.5B\t-6\t0.5
## 工作表：30000W  (100μm)
激光器型号\t\tRFL-30000(100u)\t\t切割头光学配比\t\t准直100/聚焦300
${raycusHeader}
碳钢\t14\t9-10\t28000~30000\tN₂/Air\t8\t4.0S\t-3\t0.5
\t16\t7-9\t28000~30000\t\t8\t5.0S\t-4\t0.5
碳钢\t14\t1.6-1.8\t8500\tO₂ 正焦\t0.6\t1.4E\t+10\t0.8
\t16\t1.6-1.8\t9500\t\t0.6\t1.4E\t+11\t0.8
## 工作表：C060（50μm）
激光器型号\t\tRFL-5000(50u)\t\t切割头光学配比\t\t准直100/聚焦200
${raycusHeader}
不锈钢\t10\t1.5-1.7\t5000\tN₂\t15\t3.5B\t-6\t0.5`;
const internal = `## 工作表： 6000W
测试设备规格\t\t6000W  Precitec f150
Thickness (mm)\t切割功率（W）\t切割气压（bar）\t切割速度(M/Min)
\tMild Steel中碳钢 氧气（红色部分为氮气）\t\t\t\t空气切割 m/min\t穿孔时间S
1\t2000(6000)\t1.5(12N2)\t10--12(45--60)\t\t40--50\t0(0)
10\t6000\t0.95\t2.0--2.5\t\t\t1
SUS不锈钢氮气切割
Thickness (mm)\t切割功率（W）\t切割气压（bar）\t切割速度(M/Min)\tSuper Cut 切割速度(M/Min)
\tSS(SUS304) 氮气切割\t\t\t\t空气切割 m/min\t穿孔时间S
10\t6000\t15\t1.8--2.5\t1.1\t2.2--2.8\t1.2
AL(2A12)铝氮气切割
Thickness (mm)\t切割功率（W）\t切割气压（bar）\t切割速度(M/Min)
\tAL(2A12) 氮气切割
15\t6000\t15\t999`;
const workbook = (title, content, originalPreviewUrl = 'http://127.0.0.1:3080/api/project-knowledge-review/knowledge/materials/abc-123/original') => ({ title, originalPreviewUrl, worksheetRows: cuttingWorksheetRows(content, originalPreviewUrl) });
const evidence = (docs, question) => cuttingWorksheetEvidence(docs, question, [], 20);

test('Raycus database rows retain model, optics, column order, raw blanks, and exact inherited condition', () => {
    const db = workbook('database', raycus);
    const query = '6000w 激光切割机 切割 10mm 的不锈钢 推荐工艺参数';
    const unqualified = evidence([db], query);
    assert.equal(unqualified.length, 2);
    assert.equal(unqualified[0].originalPreviewUrl, 'http://127.0.0.1:3080/api/project-knowledge-review/knowledge/materials/abc-123/original');
    assert.match(unqualified[0].snippet, /6000S（34μm）/);
    assert.match(unqualified[0].snippet, /RFL-6000S\(34u\)｜切割头光学配比｜准直100\/聚焦200/);
    assert.match(unqualified[0].snippet, /\| 材料 \| 厚度\[mm\] \| 速度\[m\/min\] \| 功率 \[W\] \| 气体 \| 气压 \[bar\] \|/);
    assert.match(unqualified[0].snippet, /\|  \| 10 \| 2\.5-3 \|  \|  \| 15 \| 3\.5B \| -6 \| 0\.5 \|  \|  \|/);
    assert.match(unqualified[0].snippet, /材料：不锈钢｜气体：N₂｜功率 \[W\]：6000/);
    assert.match(unqualified[0].snippet, /红标参数为打样参数/);
    assert.match(unqualified[1].snippet, /6000S（75μm）[\s\S]+\| 10 \| 2-2\.5 \|/);
    assert.equal(evidence([db], `${query} 75µm 氮气`).length, 1);
    assert.deepEqual(evidence([db], `${query} 50um`), []);
    assert.deepEqual(evidence([db], `${query} 空气`), []);
    assert.equal(evidence([db], '5000W 氮气切割10mm不锈钢参数').length, 1);
});

test('ranges, distinct setting versus rated power, and gas alternatives are not coerced', () => {
    const db = workbook('database', raycus);
    assert.equal(db.worksheetRows.find(({ thickness, power, gas }) => thickness === 16 && power === 30000 && gas === 'air/nitrogen').setting, null);
    for (const question of [
        '30000W 切割16mm碳钢参数', '30000W 切割15mm碳钢参数', '9500W 切割16mm碳钢参数',
        '6000W 氮气切割2mm碳钢参数', '6000W 氮气切割11mm不锈钢参数', '6000W 空气切割12mm不锈钢参数',
        '5000-6000W 切割10mm不锈钢参数', '6000W 切割9-10mm不锈钢参数',
    ]) assert.deepEqual(evidence([db], question), [], question);
    assert.equal(evidence([db], '6000W 氮气或空气切割2mm碳钢参数').length, 1);
    assert.equal(evidence([db], '6000W 氮气+氧气切割11mm不锈钢参数').length, 1);
});

test('internal reference sheets require explicit units and unambiguous material/gas blocks', () => {
    const db = workbook('internal', internal);
    const hits = evidence([db], '6000W 氮气切割10mm不锈钢参数');
    assert.equal(hits.length, 1);
    assert.match(hits[0].snippet, /Precitec f150\nSS\(SUS304\) 氮气切割/);
    assert.match(hits[0].snippet, /\| Thickness \(mm\) \| 切割功率（W） \| 切割气压（bar） \| 切割速度\(M\/Min\) \| Super Cut 切割速度\(M\/Min\) \| 空气切割 m\/min \| 穿孔时间S \|/);
    assert.match(hits[0].snippet, /\| 10 \| 6000 \| 15 \| 1\.8--2\.5 \| 1\.1 \| 2\.2--2\.8 \| 1\.2 \|/);
    for (const question of ['6000W 切割10mm碳钢参数', '6000W 切割15mm不锈钢参数', '6000W 空气切割10mm不锈钢参数']) {
        assert.deepEqual(evidence([db], question), [], question);
    }
    assert.deepEqual(evidence([workbook('internal', internal.replace('Thickness (mm)', 'Thickness'))],
        '6000W 氮气切割10mm不锈钢参数'), hits);
    assert.deepEqual(cuttingWorksheetRows(internal.replaceAll('Thickness (mm)', 'Thickness')), []);
});

test('neighbor rows cannot cross a workbook, repeated header, focus regime, or fiber', () => {
    const query = '30000W 激光切割机 15mm 碳钢工艺参数';
    const lower = workbook('same title', table.split('\n\t16\t')[0]);
    const upper = workbook('same title', table.replace('14\t1.8-3.3\t0.7\t1.4\n\t', ''));
    assert.deepEqual(evidence([lower, upper], query), []);
    const repeated = workbook('repeat', table.replace('\n\t16\t', `\n${table.split('\n')[2]}\n碳钢(氧气)\t16\t`));
    assert.deepEqual(evidence([repeated], query), []);
    const rh = (sheet, fiber, content) => `## 工作表：${sheet}\n激光器型号\t\tRFL-30000(${fiber}u)\t\t切割头光学配比\t\t准直100/聚焦300\n${raycusHeader}\n${content}`;
    const row = (thickness, focus) => `碳钢\t${thickness}\t7-9\t30000\tO₂ ${focus}\t8\t5.0S\t-4\t0.5`;
    const separated = workbook('distinct fibers', `${rh('30000W (100μm)', 100, row(14, '正焦'))}\n${rh('30000W (150μm)', 150, row(16, '正焦'))}`);
    assert.deepEqual(evidence([separated], query), []);
    const changedFocus = workbook('distinct focus', rh('30000W (100μm)', 100, `${row(14, '正焦')}\n${row(16, '负焦')}`));
    assert.deepEqual(evidence([changedFocus], query), []);
});
