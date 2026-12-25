import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLocalDocument, searchLocalKnowledge } from './local-store.js';
import {
    COVERAGE_STRONG_CHARS,
    completeProcedureSnippet,
    coverageRatio,
    detectLanguage,
    extractTerms,
    hasStrongTermMatch,
    informativeTerms,
    isCoverageHit,
    isKnowledgeHit,
    isTopicalMatch,
    KNOWLEDGE_HIT_THRESHOLD,
    matchedCharCount,
    normalizeQuantities,
    standaloneNumbersIn,
    termProminence,
    TOPICAL_DENSITY_CHARS,
} from './retrieval.js';

const 考勤规章 = '1、迟到或早退三十分钟以内、上下班忘打卡的，第一次口头警告；按月累计，自第二次开始，每次罚款30元；月累计三次以上的，除罚款外还通报批评。2、迟到或早退超过三十分钟，且未履行临时请假手续的，按旷工半天处理。';
const 发票规章 = '发票原件要留存三年，复印件需加盖财务专用章；丢失发票需在五个工作日内向财务部说明。';

async function withStore(action) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-retrieval-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, '考勤管理办法', 考勤规章, '测试');
        await addLocalDocument(storePath, '发票管理规定', 发票规章, '测试');
        return await action(storePath);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
}

test('数量词归一：三次/三十/半小时/半天/一周两侧一致', () => {
    assert.equal(normalizeQuantities('三次'), '3次');
    assert.equal(normalizeQuantities('三十元'), '30元');
    assert.equal(normalizeQuantities('半小时'), '30分钟');
    assert.equal(normalizeQuantities('半天'), '0.5天');
    assert.equal(normalizeQuantities('一天'), '1天');
    assert.equal(normalizeQuantities('一周'), '7天');
});

test('停用词与问句壳不参与打分，数字/单位成为检索项', () => {
    assert.deepEqual(extractTerms('这个办法怎么样'), ['办法']);
    const terms = extractTerms('这个月我迟到了三次，会怎么样');
    assert.ok(terms.includes('迟到'));
    assert.ok(terms.includes('n:3'));
    assert.ok(terms.includes('u:次'));
    assert.equal(terms.some((term) => term === '我迟' || term === '个这'), false);
    const 壳 = extractTerms('寻边不准怎么回事');
    assert.equal(壳.includes('回事'), false);
    assert.ok(壳.includes('寻边'));
});

test('分词：连接符不算词尾，型号里的数字不当尺寸', () => {
    assert.ok(extractTerms('TubePro-回原点').includes('tubepro'));
    assert.equal(extractTerms('TubePro-回原点').includes('tubepro-'), false);
    assert.ok(extractTerms('升级到 v1.2 的 C++ 模块').includes('v1.2'));
    assert.ok(extractTerms('升级到 v1.2 的 C++ 模块').includes('c++'));
    assert.equal(standaloneNumbersIn('BCS100怎么实时标定').has('100'), false);
    assert.ok(standaloneNumbersIn('3mm碳钢用多少气压').has('3'));
});

test('只靠泛化词/数字不能构成命中，领域词可以', () => {
    assert.equal(hasStrongTermMatch(['办法']), false);
    assert.equal(hasStrongTermMatch(['n:3', 'u:次']), false);
    assert.equal(hasStrongTermMatch(['发票']), true);
    assert.equal(hasStrongTermMatch(['迟到']), true);
});

test('语种按字符区段判断', () => {
    assert.equal(detectLanguage('这个月迟到了三次'), '中文');
    assert.equal(detectLanguage('How many times was I late?'), '英语');
    assert.equal(detectLanguage('Сколько раз я опаздывал?'), '俄语');
    assert.equal(detectLanguage('كم مرة تأخرت؟'), '阿拉伯语');
    assert.equal(detectLanguage('이번 달에 세 번 지각했습니다'), '韩语');
    assert.equal(detectLanguage('今月は三回遅刻しました'), '日语');
});

test('覆盖率命中：实词覆盖够就命中，只靠泛词擦边不算', () => {
    const 提问 = extractTerms('发票原件要留存多久');
    const 信息项 = informativeTerms(提问);
    assert.equal(信息项.includes('多久'), false);

    assert.equal(coverageRatio(信息项, 信息项), 1);
    assert.equal(isCoverageHit(1, matchedCharCount(信息项)), true);
    assert.equal(coverageRatio(信息项, ['管理']), 0);
    assert.equal(isCoverageHit(0, 0), false);

    assert.equal(isCoverageHit(0.2, COVERAGE_STRONG_CHARS), true);
    assert.equal(isCoverageHit(0, COVERAGE_STRONG_CHARS), false);
    assert.equal(isCoverageHit(0.5, 2), false);
    assert.ok(COVERAGE_STRONG_CHARS > 2);
    assert.ok(KNOWLEDGE_HIT_THRESHOLD > 0.5);

    assert.equal(isKnowledgeHit({ score: 0.467, coverage: 0.286, matchedChars: 4 }), true);
    assert.equal(isKnowledgeHit({ score: 0.5, coverage: 0.5, matchedChars: 2 }), false);
    assert.equal(isKnowledgeHit({ score: 0.8 }), true);
    assert.equal(isKnowledgeHit({ score: 0.5 }), false);
    assert.equal(isKnowledgeHit(undefined), false);
});

test('标题就在讲这件事时，覆盖率被碎片稀释也算命中', () => {
    assert.equal(isCoverageHit(0.5, 2, 0.5, false), true);
    assert.equal(isCoverageHit(0.5, 2, 0, false), false);
});

test('密度判据：整篇在讲这个词才算，順口提一句不算', () => {
    const 讲迟到 = '迟到迟到'.repeat(20);
    const 提一句 = `${'老板'.repeat(1)}${'无关内容'.repeat(200)}`;
    assert.ok(termProminence(讲迟到, ['迟到']) >= 20);
    assert.equal(isTopicalMatch(讲迟到, ['迟到']), true);
    assert.equal(isTopicalMatch(提一句, ['老板']), false);
    assert.equal(isTopicalMatch('完全没有这个词的正文', ['迟到']), false);
    assert.ok(TOPICAL_DENSITY_CHARS > 0);
});

test('检索层不再提供照抄判定函数', async () => {
    const 模块 = await import('./retrieval.js');
    assert.equal('hasVerbatimCopy' in 模块, false);
});

test('长口语提问不会被长度归一压到阈值以下', async () => {
    await withStore(async (storePath) => {
        const short = await searchLocalKnowledge(storePath, '迟到三次会怎么样', 3);
        const verbose = await searchLocalKnowledge(storePath, '你好，我想问一下，这个月我迟到了三次，会怎么样呢？', 3);
        assert.equal(short[0]?.documentTitle, '考勤管理办法');
        assert.equal(verbose[0]?.documentTitle, '考勤管理办法');
        assert.ok(verbose[0].score >= KNOWLEDGE_HIT_THRESHOLD);
    });
});

test('无关提问必须未命中，真正的问题不能被误拦', async () => {
    await withStore(async (storePath) => {
        assert.deepEqual(await searchLocalKnowledge(storePath, '今天天气怎么样', 3), []);
        assert.deepEqual(await searchLocalKnowledge(storePath, '这个办法怎么样', 3), []);
        assert.deepEqual(await searchLocalKnowledge(storePath, '今天迟到了天气怎么样', 3), []);
        assert.equal((await searchLocalKnowledge(storePath, '发票原件要留存多久', 3))[0]?.documentTitle, '发票管理规定');
    });
});

test('命中与库里有多少篇无关：加无关资料不会翻转已有问题的结论', async () => {
    const 问句 = '迟到三次会怎么样';
    const directory = await mkdtemp(join(tmpdir(), 'dsh-scale-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, '考勤管理办法', 考勤规章, '测试');
        const 两篇 = await searchLocalKnowledge(storePath, 问句, 3);
        assert.equal(两篇[0]?.documentTitle, '考勤管理办法');

        await addLocalDocument(storePath, '发票管理规定', 发票规章, '测试');
        await addLocalDocument(storePath, '食堂开放时间', '食堂早餐 7:00 到 9:00，午餐 11:30 到 13:00。', '测试');
        const 四篇 = await searchLocalKnowledge(storePath, 问句, 3);
        assert.equal(四篇[0]?.documentTitle, '考勤管理办法');
        assert.equal(四篇[0].score, 两篇[0].score);
        assert.ok(四篇[0].score >= KNOWLEDGE_HIT_THRESHOLD);
        assert.deepEqual(await searchLocalKnowledge(storePath, '打标机重量是多少', 3), []);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('命中带图资料时证据带回图片元数据，图片不参与打分', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-images-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, '打标机说明', '便携式打标机重量 6.4KG，支持锂电池。', '测试', [
            { path: 'a.jpg', mediaType: 'image/jpeg', page: 1 },
            { path: 'b.jpg', mediaType: 'image/png' },
        ]);
        const evidences = await searchLocalKnowledge(storePath, '打标机重量是多少', 3);
        assert.equal(evidences[0]?.documentTitle, '打标机说明');
        assert.equal(evidences[0]?.images?.length, 2);
        assert.equal(evidences[0]?.images?.[0]?.path, 'a.jpg');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('片段停在步骤 1 时补全同一篇短指引的后续步骤', () => {
    const content = [
        '切管机下料随动支架无法上升的解决方法',
        '问题描述  切管机下料随动支架无法上升，应如何处理？',
        '步骤 1｜点击 PLC 编辑按钮。',
        '图 1  点击“PLC 编辑”按钮',
        '步骤 2｜在列表中任选一个空白程序位。',
        '图 2  选择空白程序位',
        '步骤 3｜点击“连续运行”按钮。',
        '【图内文字】',
        'Program list',
    ].join('\n');
    const first = '切管机下料随动支架无法上升的解决方法 问题描述  切管机下料随动支架无法上升，应如何处理？ 步骤 1｜点击 PLC 编辑按钮。';
    const completed = completeProcedureSnippet(content, first, 1200);
    assert.match(completed, /步骤 3/);
    assert.doesNotMatch(completed, /【图内文字】|Program list/);
    assert.match(completeProcedureSnippet(content, '切管机下料随动支架无法上升的解决方法 问题描述  切管机下料随动支架无法上升，应如何处理？', 1200), /步骤 3/);
    assert.equal(completeProcedureSnippet(content, '图 2  选择空白程序位', 1200), '图 2  选择空白程序位');
    assert.equal(completeProcedureSnippet(content, first, 40), first);
    assert.equal(completeProcedureSnippet('车间安全须知：进入车间请戴安全帽。', '车间安全须知：进入车间请戴安全帽。', 1200), '车间安全须知：进入车间请戴安全帽。');
});
