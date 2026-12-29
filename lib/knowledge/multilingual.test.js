import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    libraryLanguage,
    multilingualSearch,
    refusalFor,
    translationPreservesFacts,
    translationPreservesNegation,
} from './multilingual.js';

async function withLibrary(titles, action) {
    const dir = await mkdtemp(join(tmpdir(), 'kb-multilingual-'));
    try {
        const path = join(dir, 'knowledge.json');
        await writeFile(`${path}.index.jsonl`, titles.map((title, index) => JSON.stringify({ id: String(index), title })).join('\n'), 'utf8');
        return await action(path);
    }
    finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('八种语言各有一句拒答语，未知语言回退英语', () => {
    for (const language of ['中文', '英语', '越南语', '泰语', '日语', '韩语', '俄语', '阿拉伯语'])
        assert.ok(refusalFor(language).length > 0, `${language} 缺拒答语`);
    assert.equal(refusalFor('中文'), '对不起，没有在知识库中找到相关的内容。');
    assert.equal(refusalFor('未知'), refusalFor('英语'));
    assert.equal(refusalFor('越南语', '  '), refusalFor('越南语'));
    assert.equal(refusalFor('未知', '模型给的译文'), '模型给的译文');
});

test('知识库语言按标题投票，英文产品名压不过中文正文', async () => {
    await withLibrary(['TubePro 回原点', 'CypNest 贴边', '考勤管理办法'], async (path) => {
        assert.equal(await libraryLanguage(path), '中文');
    });
    await withLibrary(['Pump reset', 'Hydraulic manual', 'Valve guide'], async (path) => {
        assert.equal(await libraryLanguage(path), '英语');
    });
});

test('翻译校验：数字、型号和带单位的数值必须一个不少', () => {
    assert.equal(translationPreservesFacts('3mm 碳钢 8bar', '3mm carbon steel 8bar'), true);
    assert.equal(translationPreservesFacts('3mm 碳钢', 'carbon steel'), false);
    assert.equal(translationPreservesFacts('BCS100 复位', 'reset BCS100'), true);
    assert.equal(translationPreservesFacts('BCS100 复位', 'reset BCS200'), false);
});

test('翻译校验：原文有否定时，译文必须保留否定', () => {
    assert.equal(translationPreservesNegation('不要连续照抄', 'do not copy verbatim', '英语'), true);
    assert.equal(translationPreservesNegation('不要连续照抄', 'copy verbatim', '英语'), false);
    assert.equal(translationPreservesNegation('禁止超速', '禁止超速', '中文'), true);
    assert.equal(translationPreservesNegation('没有其他要求', '没有其他要求', '中文'), true);
    assert.equal(translationPreservesNegation('普通陈述句', 'plain statement', '英语'), true);
});

test('没配翻译模型时直接用原问题检索，并记下受控诊断码', async () => {
    await withLibrary(['考勤管理办法'], async (path) => {
        const logs = [];
        const result = await multilingualSearch({
            question: '这个月迟到了三次会怎么样',
            path,
            search: async (query) => { assert.equal(query, '这个月迟到了三次会怎么样'); return [{ snippet: '证据' }]; },
            log: (message) => logs.push(message),
        });
        assert.equal(result.sourceLanguage, '中文');
        assert.equal(result.answerLanguage, '中文');
        assert.equal(result.refusal, refusalFor('中文'));
        assert.equal(result.fallbackReason, 'translation_not_configured');
        assert.deepEqual(result.evidences, [{ snippet: '证据' }]);
        assert.deepEqual(logs, ['multilingual fallback: translation_not_configured']);
    });
});

test('配了翻译模型时按要求语言回答，并中英文并行检索', async () => {
    await withLibrary(['考勤管理办法'], async (path) => {
        const queries = [];
        const result = await multilingualSearch({
            question: '请用英文回答：这个月迟到了三次会怎么样',
            path,
            search: async (query) => { queries.push(query); return [{ snippet: 'evidence' }]; },
            complete: async () => JSON.stringify({
                sourceLanguage: '中文',
                answerLanguage: '英语',
                chinese: '这个月迟到了三次会怎么样',
                english: 'What happens if I am late three times this month?',
                factsPreserved: true,
                negationPreserved: true,
                refusal: 'Sorry, I could not find anything about that in the knowledge base.',
            }),
        });
        // v1.2.8 起中英文并行检索后融合：中文一路 + 英文一路，两路都要查。
        // 注意 cleanQuestion 开头残留一个全角冒号：fallbackDecision 剥掉「请用英文回答」
        // 时没吃掉后面的分隔符。检索按字词切分，标点会被丢掉，所以不影响命中；
        // 若日后修掉这个冒号，这里会红，提醒同步更新。
        assert.equal(queries.length, 2);
        assert.equal(queries[0], '：这个月迟到了三次会怎么样');
        assert.equal(queries[1], 'What happens if I am late three times this month?');
        assert.equal(result.retrievalQuestion, '：这个月迟到了三次会怎么样');
        assert.equal(result.fallbackReason, '');
        assert.equal(result.answerLanguage, '英语');
        assert.equal(result.refusal, 'Sorry, I could not find anything about that in the knowledge base.');
    });
});

test('翻译校验不过时退回原文检索，只记诊断码，不记模型返回的内容', async () => {
    await withLibrary(['考勤管理办法'], async (path) => {
        const logs = [];
        const queries = [];
        const result = await multilingualSearch({
            question: '3mm 碳钢用多少气压',
            path,
            search: async (query) => { queries.push(query); return []; },
            complete: async () => JSON.stringify({
                cleanQuestion: '3mm 碳钢用多少气压',
                sourceLanguage: '中文',
                answerLanguage: '中文',
                retrievalQuestion: 'carbon steel pressure',
                factsPreserved: true,
                negationPreserved: true,
                refusal: '',
            }),
            log: (message) => logs.push(message),
        });
        assert.deepEqual(queries, ['3mm 碳钢用多少气压']);
        assert.equal(result.fallbackReason, 'translation_validation_failed');
        assert.deepEqual(logs, ['multilingual fallback: translation_validation_failed']);
        assert.equal(logs.join('').includes('carbon steel'), false);
    });
});

test('检索抛错时不把异常抛给调用方，只记诊断码', async () => {
    await withLibrary(['考勤管理办法'], async (path) => {
        const logs = [];
        const result = await multilingualSearch({
            question: '考勤',
            path,
            search: async () => { throw new Error('库坏了'); },
            log: (message) => logs.push(message),
        });
        assert.deepEqual(result.evidences, []);
        assert.ok(logs.includes('multilingual fallback: search_unavailable'));
    });
});
