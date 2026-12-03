import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, searchKnowledgeQuestion } from './index.js';
import { addLocalDocument, localKnowledgeOverview, getLocalDocument } from './local-store.js';

test('enhanced mode reuses existing documents, constrains tool answers, and restores legacy mode', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'kb-enhanced-'));
    try {
        const localStorePath = join(temporary, 'knowledge.json');
        const original = '# BCS100 复位\n\nBCS100 无法复位时，检查复位按钮和连接线路，然后重新按下复位按钮。';
        const existing = await addLocalDocument(localStorePath, 'BCS100 维护手册', original, '旧资料');
        await addLocalDocument(localStorePath, 'ZX739 自动校准', '# ZX739 自动校准\n\n> [视频已排除]', '旧标题壳');
        const before = await readFile(localStorePath, 'utf8');
        const tools = new Map();
        const settings = { enabled: true, enhancedKnowledgeEnabled: false, localEmbeddingEnabled: false, answerPolicy: 'reference', evidenceCount: 3, evidenceMaxChars: 320, ocrEnabled: false, localStorePath };
        const ctx = { tools: { register(tool) { tools.set(tool.name, tool); } }, systemPrompt: { section() {} }, on() {}, emit() {}, inject() {}, get() {}, logger() { return { warn() {} }; } };
        apply(ctx, settings);
        const tool = tools.get('project_knowledge_search');
        const question = 'BCS100 无法复位怎么处理？';
        const legacy = JSON.parse(await tool.execute({ question }));
        assert.equal(legacy.answerPolicy, 'reference');
        settings.enhancedKnowledgeEnabled = true;
        const enhanced = JSON.parse(await tool.execute({ question }));
        assert.equal(enhanced.answerStatus, 'ANSWERED');
        assert.equal(enhanced.modelSupplementAllowed, false);
        assert.match(enhanced.answer, /参考资料/);
        assert.match(enhanced.evidences[0].snippet, /复位按钮/);
        assert.deepEqual(enhanced.evidences, (await searchKnowledgeQuestion(question)).evidences);
        const shell = JSON.parse(await tool.execute({ question: 'ZX739 自动校准怎么操作？' }));
        assert.equal(shell.answerStatus, 'REFUSED');
        settings.enhancedKnowledgeEnabled = false;
        assert.deepEqual(JSON.parse(await tool.execute({ question })), legacy);
        assert.equal((await localKnowledgeOverview(localStorePath)).documentCount, 2);
        assert.equal((await getLocalDocument(localStorePath, existing.id)).content, original);
        assert.equal(await readFile(localStorePath, 'utf8'), before);
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
});
