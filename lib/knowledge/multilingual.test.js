import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryLanguage, multilingualSearch, translationPreservesFacts, refusalFor } from './multilingual.js';
import { apply, searchKnowledgeQuestion } from './index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addLocalDocument } from './local-store.js';

function model(cleanQuestion, sourceLanguage, answerLanguage, retrievalQuestion, extra = {}) {
    return async () => JSON.stringify({ cleanQuestion, sourceLanguage, answerLanguage, retrievalQuestion, factsPreserved: true, negationPreserved: true, refusal: '', ...extra });
}
async function run(question, complete, extra = {}) {
    const queries = [];
    const logs = [];
    const result = await multilingualSearch({ question, path: 'mock', complete,
        getLibraryLanguage: async () => '中文', search: async (q) => { queries.push(q); return []; }, log: (x) => logs.push(x), ...extra });
    return { result, queries, logs };
}

test('explicit output language never bypasses input translation', async () => {
    const { result, queries } = await run('How to reset? answer in Chinese', model('How to reset?', '英语', '中文', '如何复位？'));
    assert.equal(result.sourceLanguage, '英语');
    assert.equal(result.answerLanguage, '中文');
    assert.deepEqual(queries, ['如何复位？']);
});

test('model parser supports Vietnamese, Arabic and non-English language requests', async () => {
    for (const [question, source, target, clean, query] of [
        ['Tốc độ cắt thép là bao nhiêu?', '越南语', '越南语', 'Tốc độ cắt thép là bao nhiêu?', '钢材切割速度多少？'],
        ['ما هي إعدادات CypCut؟', '阿拉伯语', '阿拉伯语', 'ما هي إعدادات CypCut؟', 'CypCut如何设置？'],
        ['How to reset? trả lời bằng tiếng việt', '英语', '越南语', 'How to reset?', '如何复位？'],
    ]) {
        const { result, queries } = await run(question, model(clean, source, target, query));
        assert.equal(result.answerLanguage, target);
        assert.deepEqual(queries, [query]);
        assert.equal(result.refusal, refusalFor(target));
    }
});

test('translation preserves model, numeric values, units and negation', async () => {
    const question = 'BCS100 does not reset at 30kW and 16mm';
    const good = await run(question, model(question, '英语', '英语', 'BCS100在30kW和16mm时不复位'));
    assert.equal(good.result.fallbackReason, '');
    for (const [translation, flags] of [
        ['BCS100在20kW和16mm时不复位', {}],
        ['BCS100在30kW和16mm时复位', { negationPreserved: false }],
        ['BCS100在30kW和16mm时复位', {}],
        ['BCS100在30kW和16mm时不复位，请设置到100Hz', {}],
        ['在30kW和16mm时不复位', {}],
    ]) {
        const { result, queries, logs } = await run(question, model(question, '英语', '英语', translation, flags));
        assert.deepEqual(queries, [question]);
        assert.equal(result.fallbackReason, 'translation_validation_failed');
        assert.equal(logs.length, 1);
    }
    assert.equal(translationPreservesFacts('30kW', '30000W'), false);
    assert.equal(translationPreservesFacts('12', '120'), false);
    assert.equal(translationPreservesFacts('BCS100', 'XBCS100'), false);
    assert.equal(translationPreservesFacts('BCS100', 'BCS100X'), false);
    assert.equal(translationPreservesFacts('at 30 kW', '在30kW时'), true);
});

test('network/malformed response fails closed to original query without logging provider secrets', async () => {
    for (const complete of [async () => { throw new Error('secret provider response'); }, async () => '{bad json', async () => '{}']) {
        const { result, queries, logs } = await run('How to reset? answer in Chinese', complete);
        assert.deepEqual(queries, ['How to reset?']);
        assert.equal(result.answerLanguage, '中文');
        assert.ok(result.fallbackReason);
        assert.doesNotMatch(logs.join(''), /secret/);
    }
});

test('no translation configuration retains old Vietnamese and Arabic language detection', async () => {
    for (const [q, language] of [['Tốc độ cắt thép là bao nhiêu?', '越南语'], ['كم مرة تأخرت؟', '阿拉伯语']]) {
        const { result, queries } = await run(q, undefined);
        assert.equal(result.answerLanguage, language);
        assert.deepEqual(queries, [q]);
    }
});

test('index language votes per title and caches by path and file signature', async () => {
    let generation = 1;
    let reads = 0;
    let titles = ['CypNest-贴边', 'TubePro-回原点', 'TubesT-关闭渲染'];
    const io = {
        stat: async () => ({ size: 10000, mtimeMs: generation, ctimeMs: generation }),
        open: async () => ({ read: async (buffer) => {
            reads++;
            const bytes = Buffer.from(titles.map((title) => JSON.stringify({ title })).join('\n'));
            bytes.copy(buffer);
            return { bytesRead: bytes.length };
        }, close: async () => {} }),
    };
    assert.equal(await libraryLanguage('mock-votes', io), '中文');
    assert.equal(await libraryLanguage('mock-votes', io), '中文');
    assert.equal(reads, 1);
    generation++;
    titles = ['Reset settings', 'Configure power'];
    assert.equal(await libraryLanguage('mock-votes', io), '英语');
    assert.equal(await libraryLanguage('mock-other-path', io), '英语');
    assert.equal(reads, 3);
});

test('tool and WeChat adapter share translation and target language using mock ctx', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-multilingual-test-'));
    const originalFetch = globalThis.fetch;
    try {
        const path = join(directory, 'knowledge.json');
        await addLocalDocument(path, 'BCS100-复位', 'BCS100无法复位时，检查复位按钮和连接线路。', 'fixture');
        const tools = new Map();
        const settings = { enabled: true, enhancedKnowledgeEnabled: false, answerPolicy: 'strict', localStorePath: path, evidenceCount: 3, evidenceMaxChars: 320,
            ocrEnabled: true, ocrBaseUrl: 'https://mock.invalid/v1', ocrModel: 'mock', ocrApiKey: 'test-only', requestTimeoutMs: 1000 };
        const ctx = { tools: { register(tool) { tools.set(tool.name, tool); } }, systemPrompt: { section() {} },
            on() {}, emit() {}, inject() {}, get() {}, logger() { return { warn() {} }; } };
        apply(ctx, settings);
        globalThis.fetch = async (_url, options) => {
            const request = JSON.parse(options.body);
            assert.match(request.messages[0].content, /negation/);
            return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: await model('BCS100 will not reset', '英语', '越南语', 'BCS100无法复位')() } }] }) };
        };
        const question = 'BCS100 will not reset, trả lời bằng tiếng việt';
        const adapter = await searchKnowledgeQuestion(question);
        const tool = tools.get('project_knowledge_search');
        assert.ok(tool);
        const output = JSON.parse(await tool.execute({ question }));
        assert.equal(output.answerLanguage, '越南语');
        assert.equal(output.answerStatus, 'ANSWERED');
        assert.deepEqual(output.evidences, adapter.evidences);
        assert.ok(adapter.evidences.length);
        globalThis.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: await model('weather tomorrow', '英语', '越南语', '明天天气')() } }] }) });
        const miss = JSON.parse(await tool.execute({ question: 'weather tomorrow' }));
        assert.equal(miss.answerStatus, 'REFUSED');
        assert.equal(miss.answerLanguage, '越南语');
        assert.equal(miss.message, refusalFor('越南语'));
        settings.ocrEnabled = false;
        globalThis.fetch = async () => { throw new Error('OCR disabled must not request'); };
        const disabledOcr = await searchKnowledgeQuestion('BCS100无法复位');
        assert.equal(disabledOcr.fallbackReason, 'translation_not_configured');
        assert.ok(disabledOcr.evidences.length);
    } finally {
        globalThis.fetch = originalFetch;
        // directory is the exact mkdtemp result owned by this test.
        await rm(directory, { recursive: true, force: true });
    }
});

test('pipeline accepts question only and never invents power from unrelated context', async () => {
    const { queries } = await run('16mm steel', model('16mm steel', '英语', '英语', '16mm钢材'));
    assert.deepEqual(queries, ['16mm钢材']);
    assert.doesNotMatch(queries[0], /30000|30kW/);
});
