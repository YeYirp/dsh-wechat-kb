import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLocalDocument, searchLocalKnowledge } from './local-store.js';
import { buildProjectKnowledgeReviewPrompt } from './prompt.js';
import { coverageRatio, COVERAGE_STRONG_CHARS, detectLanguage, extractTerms, hasStrongTermMatch, hasVerbatimCopy, informativeTerms, isCoverageHit, isKnowledgeHit, KNOWLEDGE_HIT_THRESHOLD, matchedCharCount, normalizeQuantities, standaloneNumbersIn } from './retrieval.js';
import { KnowledgeSettingsSchema } from './settings.js';

const 考勤规章 = '1、迟到或早退三十分钟以内、上下班忘打卡（经核实确按规定作息时间出勤）的，第一次口头警告；按月累计，自第二次开始，每次罚款30元；月累计三次以上的，除罚款外还通报批评。2、迟到或早退超过三十分钟，且未通过电话、短信等方式履行临时请假手续的，按旷工半天处理。';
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
    assert.equal(normalizeQuantities('三十'), '30');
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
    assert.equal(extractTerms('这个月我迟到了三次，会怎么样').some((term) => term === '我迟' || term === '个这'), false);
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

test('长口语提问不会被长度归一压到阈值以下', async () => {
    await withStore(async (storePath) => {
        const short = await searchLocalKnowledge(storePath, '迟到三次会怎么样', 3);
        const verbose = await searchLocalKnowledge(storePath, '你好，我想问一下，这个月我迟到了三次，会怎么样呢？', 3);
        assert.equal(short[0]?.documentTitle, '考勤管理办法');
        assert.equal(verbose[0]?.documentTitle, '考勤管理办法');
        assert.ok(verbose[0].score >= KNOWLEDGE_HIT_THRESHOLD);
    });
});

test('验收：迟到三次排第一、证据短于上限、总字数低于旧基线 60%', async () => {
    await withStore(async (storePath) => {
        const settings = KnowledgeSettingsSchema({});
        const evidences = await searchLocalKnowledge(storePath, '这个月我迟到了三次，会怎么样', settings.evidenceCount, { evidenceCount: settings.evidenceCount, maxSnippetChars: settings.evidenceMaxChars });
        assert.equal(evidences[0]?.documentTitle, '考勤管理办法');
        assert.ok(evidences[0].snippet.length <= settings.evidenceMaxChars);
        const payloadChars = evidences.map((item) => `${item.documentTitle}\n${item.snippet}`).join('\n').length;
        // 旧实现在同一份固定资料上返回“考勤 135 字 + 发票 29 字”，证据文本共 179 字。
        const 旧基线 = 179;
        assert.ok(payloadChars <= 旧基线 * 0.6, `证据 ${payloadChars} 字，应 ≤ ${旧基线 * 0.6}`);
        assert.ok(evidences[0].snippet.includes('罚款30元'));
    });
});

test('验收：微信出站不得照抄原文，推导结果可以过守卫', async () => {
    await withStore(async (storePath) => {
        const evidences = await searchLocalKnowledge(storePath, '这个月我迟到了三次，会怎么样', 3);
        const sources = evidences.map((item) => item.snippet);
        const 原文 = evidences[0].snippet;
        const 推导答案 = '本月迟到三次：第二次、第三次各罚款30元，共60元；月累计三次以上还要通报批评。';
        assert.equal(hasVerbatimCopy(原文, sources, 30), true);
        assert.equal(hasVerbatimCopy(推导答案, sources, 30), false);
        assert.match(推导答案, /60元/);
        assert.match(推导答案, /通报批评/);
    });
});

test('验收：无关提问必须未命中并只走拒答出口', async () => {
    await withStore(async (storePath) => {
        assert.deepEqual(await searchLocalKnowledge(storePath, '今天天气怎么样', 3), []);
        assert.deepEqual(await searchLocalKnowledge(storePath, '这个办法怎么样', 3), []);
        // 只沾一个词的提问不算命中：库里有「迟到」条款，但问的是天气。
        assert.deepEqual(await searchLocalKnowledge(storePath, '今天迟到了天气怎么样', 3), []);
        // 反向对照：同一套阈值不能把真正的问题也拦掉。
        assert.equal((await searchLocalKnowledge(storePath, '发票原件要留存多久', 3))[0]?.documentTitle, '发票管理规定');
    });
});

test('表格题会把 M10 所在行补进证据，支持部分回答', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-table-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, '差旅管理办法', '第十一条 依据职级，出差人员享有不同的差旅费标准，职级分类如下：\n城市交通各层级标准见下表：\n飞机 动车/高铁 火车 轮船 用车\nM5 普通 一等座 一等软席 二等舱 经济型、舒适型\nM6-M8 普通 一等座 一等软席 二等舱 经济型、舒适型\nM9 普通 二等座 二等软席 三等舱 经济型\nM10 及以下 / 二等座 硬席（硬座、硬卧） 三等舱 经济型', '测试');
        const evidences = await searchLocalKnowledge(storePath, 'M10以下职级去美国出差的交通费标准是？', 3);
        assert.ok(evidences.some((item) => item.snippet.includes('M10 及以下') && item.snippet.includes('二等座')));
        // 微信层会再用 isKnowledgeHit 过一遍证据，所以每条都要带上判定输入。
        assert.ok(evidences.every((item) => Number.isFinite(item.coverage) && Number.isFinite(item.matchedChars)));
        assert.ok(evidences.every((item) => isKnowledgeHit(item)), '微信层复算命中线不能把检索已认可的证据丢掉');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('命中与库里有多少篇无关：加一篇无关资料不会翻转已有问题的结论', async () => {
    const 问句 = '迟到三次会怎么样';
    const directory = await mkdtemp(join(tmpdir(), 'dsh-scale-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        await addLocalDocument(storePath, '考勤管理办法', 考勤规章, '测试');
        const 两篇 = await searchLocalKnowledge(storePath, 问句, 3);
        assert.equal(两篇[0]?.documentTitle, '考勤管理办法');

        // 旧实现里 score 是 BM25 绝对分，IDF 和平均长度都随库规模变化：
        // 同一句话在 2 篇库里是 1.392（低于旧阈值 1.4，判没查到），
        // 加一篇完全无关的资料后变成 1.719 就命中了。score 改成覆盖率后不再漂移。
        await addLocalDocument(storePath, '发票管理规定', 发票规章, '测试');
        await addLocalDocument(storePath, '食堂开放时间', '食堂早餐 7:00 到 9:00，午餐 11:30 到 13:00。', '测试');
        const 四篇 = await searchLocalKnowledge(storePath, 问句, 3);
        assert.equal(四篇[0]?.documentTitle, '考勤管理办法');
        assert.equal(四篇[0].score, 两篇[0].score);
        assert.ok(四篇[0].score >= KNOWLEDGE_HIT_THRESHOLD);

        // 负例同样不能因为库变大就擦出证据。
        assert.deepEqual(await searchLocalKnowledge(storePath, '打标机重量是多少', 3), []);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('覆盖率命中：实词覆盖够就命中，只靠泛词擦边不算', () => {
    const 提问 = extractTerms('发票原件要留存多久');
    const 信息项 = informativeTerms(提问);
    assert.equal(信息项.includes('多久'), false, '多久属于 GENERIC_TERMS，不该进覆盖率分母');

    const 全中 = coverageRatio(信息项, 信息项);
    assert.equal(全中, 1);
    assert.equal(isCoverageHit(全中, matchedCharCount(信息项)), true);

    // 只命中一个泛词：覆盖率为 0，不算证据。
    assert.equal(coverageRatio(信息项, ['管理']), 0);
    assert.equal(isCoverageHit(0, 0), false);

    // 长提问被二元词碎片稀释，但实词命中字符足够多时仍按命中处理。
    assert.equal(isCoverageHit(0.2, COVERAGE_STRONG_CHARS), true);
    assert.equal(isCoverageHit(0, COVERAGE_STRONG_CHARS), false, '一个实词都没命中时不能靠字符数兜底');
    // 兜底线要留在「只沾一个双字词」之上：那是旧版本会答错的一类。
    assert.equal(isCoverageHit(0.5, 2), false, '覆盖率 0.5、只命中一个双字词不能算命中');
    assert.ok(COVERAGE_STRONG_CHARS > 2);
    assert.ok(KNOWLEDGE_HIT_THRESHOLD > 0.5, '阈值要高于「只沾一个词」样本的 0.5');

    // 微信层按 coverage / matchedChars 复算，而不是只看 score：
    // 覆盖率被二元词碎片稀释的长提问（「差旅费多久能报下来」cov≈0.286）要保住。
    assert.equal(isKnowledgeHit({ score: 0.467, coverage: 0.286, matchedChars: 4 }), true);
    assert.equal(isKnowledgeHit({ score: 0.5, coverage: 0.5, matchedChars: 2 }), false);
    // 没有判定输入的旧结构（或别处构造的证据）退回按 score 比阈值。
    assert.equal(isKnowledgeHit({ score: 0.8 }), true);
    assert.equal(isKnowledgeHit({ score: 0.5 }), false);
    assert.equal(isKnowledgeHit(undefined), false);
});

test('分词：标题里的连接符不算词尾，型号数字不当尺寸', () => {
    // 「TubePro-回原点」切出来的英文词如果留着尾部连接符，就跟正文里的 tubepro 对不上，
    // 整套「产品-功能」式标题都会匹配不到标题词。
    assert.ok(extractTerms('TubePro-回原点').includes('tubepro'));
    assert.equal(extractTerms('TubePro-回原点').includes('tubepro-'), false);
    // 版本号与 C++ 这类词内部的符号要保留。
    assert.ok(extractTerms('升级到 v1.2 的 C++ 模块').includes('v1.2'));
    assert.ok(extractTerms('升级到 v1.2 的 C++ 模块').includes('c++'));
    // 型号里的数字不是提问的尺寸：BCS100 的 100 不能触发「按尺寸找表格行」。
    assert.equal(standaloneNumbersIn('BCS100怎么实时标定').has('100'), false);
    assert.ok(standaloneNumbersIn('3mm碳钢用多少气压').has('3'));
});

test('问句壳：长的壳先去掉，不留下「回事」这类残片', () => {
    const terms = extractTerms('寻边不准怎么回事');
    assert.equal(terms.includes('回事'), false);
    assert.ok(terms.includes('寻边'));
});

test('标题就在讲这件事时，覆盖率被碎片稀释也算命中', () => {
    // 「寻边不准怎么回事」切出 寻边 / 边不 / 不准，《HypCut-电容寻边》只对上「寻边」，
    // 覆盖率 0.5 不到线，但标题正中，必须算命中。
    assert.equal(isCoverageHit(0.5, 2, 0.5, false), true);
    // 标题完全不沾、正文也不是在讲这件事的，仍然不算。
    assert.equal(isCoverageHit(0.5, 2, 0, false), false);
});

test('命中带图资料时证据会带回图片元数据，图片不参与打分', async () => {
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
        const textOnly = await searchLocalKnowledge(storePath, '便携式打标机', 3);
        assert.equal(textOnly[0]?.images?.length, 2);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('提示词包含“读规定推结论”和语种镜像语义', () => {
    const prompt = buildProjectKnowledgeReviewPrompt({ projectName: '测试知识库', answerPolicy: 'strict', ocrEnabled: false, asrEnabled: false });
    assert.match(prompt, /计数与换算/);
    assert.match(prompt, /先给结论/);
    assert.match(prompt, /回答按问题本身来/);
    assert.match(prompt, /只挑和问题直接相关的说/);
    assert.match(prompt, /超过 20 个字/);
    assert.match(prompt, /不要写“依据：”/);
    assert.match(prompt, /能按资料算出总数/);
    assert.match(prompt, /只能回答一部分时/);
    assert.match(prompt, /完全没有 evidence 才拒答/);
    assert.match(prompt, /answerLanguage/);
    assert.match(prompt, /不要说明你查了哪些文件/);
});
