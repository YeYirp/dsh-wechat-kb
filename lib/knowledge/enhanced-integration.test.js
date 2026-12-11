import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLocalDocument, getLocalDocument, localKnowledgeOverview } from './local-store.js';

const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');

let knowledgeService = null;
try {
    knowledgeService = await import('./index.js');
}
catch {
    knowledgeService = null; // 当前安装没有把 @deepseek-ai/dsh-tools 暴露给插件目录
}

test('工具清单只保留六个，且没有音频转写工具', () => {
    const 注册的工具 = [...source.matchAll(/name: '(project_knowledge_[a-z_]+)'/g)].map((match) => match[1]);
    assert.deepEqual(注册的工具.sort(), [
        'project_knowledge_add_text',
        'project_knowledge_import_file',
        'project_knowledge_import_image_ocr',
        'project_knowledge_overview',
        'project_knowledge_search',
        'project_knowledge_update_summary',
    ]);
    assert.equal(source.includes('import_audio_asr'), false);
});

test('检索工具在增强模式下写死严格策略，没证据就拒答', () => {
    assert.match(source, /answerPolicy: 'strict', knowledgeBaseMatched: true, modelSupplementAllowed: false/);
    assert.match(source, /answerStatus: 'REFUSED'/);
    assert.doesNotMatch(source, /不要连续照抄资料原文/);
});

test('微信与工具共用同一个检索入口，且不接收聊天上下文', () => {
    assert.match(source, /export async function searchKnowledgeQuestion\(question, options = \{\}\)/);
    assert.match(source, /Both UI tool and WeChat call this adapter; no chat context is accepted/);
});

test('增强模式复用已有资料、约束工具回答，并且不改动库文件', { skip: knowledgeService ? false : '缺少 @deepseek-ai/dsh-tools，跳过需要宿主依赖的集成断言' }, async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'kb-enhanced-'));
    try {
        const localStorePath = join(temporary, 'knowledge.json');
        const original = '# BCS100 复位\n\nBCS100 无法复位时，检查复位按钮和连接线路，然后重新按下复位按钮。';
        const existing = await addLocalDocument(localStorePath, 'BCS100 维护手册', original, '旧资料');
        await addLocalDocument(localStorePath, 'ZX739 自动校准', '# ZX739 自动校准\n\n> [视频已排除]', '旧标题壳');
        const before = await readFile(localStorePath, 'utf8');

        const tools = new Map();
        const settings = { enabled: true, enhancedKnowledgeEnabled: true, localEmbeddingEnabled: false, evidenceCount: 3, evidenceMaxChars: 320, ocrEnabled: false, localStorePath };
        const ctx = {
            tools: { register(tool) { tools.set(tool.name, tool); } },
            systemPrompt: { section() {} },
            on() {},
            emit() {},
            inject() {},
            get() {},
            logger() { return { warn() {} }; },
        };
        knowledgeService.apply(ctx, settings);

        const tool = tools.get('project_knowledge_search');
        const question = 'BCS100 无法复位怎么处理？';
        const answered = JSON.parse(await tool.execute({ question }));
        assert.equal(answered.answerStatus, 'ANSWERED');
        assert.equal(answered.answerPolicy, 'strict');
        assert.equal(answered.modelSupplementAllowed, false);
        assert.match(answered.answer, /参考资料/);
        assert.match(answered.evidences[0].snippet, /复位按钮/);
        assert.deepEqual(answered.evidences, (await knowledgeService.searchKnowledgeQuestion(question)).evidences);

        const shell = JSON.parse(await tool.execute({ question: 'ZX739 自动校准怎么操作？' }));
        assert.equal(shell.answerStatus, 'REFUSED');

        assert.equal((await localKnowledgeOverview(localStorePath)).documentCount, 2);
        assert.equal((await getLocalDocument(localStorePath, existing.id)).content, original);
        assert.equal(await readFile(localStorePath, 'utf8'), before);
    }
    finally {
        await rm(temporary, { recursive: true, force: true });
    }
});
