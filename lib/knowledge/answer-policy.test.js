import test from 'node:test';
import assert from 'node:assert/strict';
import { enhancedAnswerHints } from './answer-policy.js';
import { buildProjectKnowledgeReviewPrompt } from './prompt.js';
import { KnowledgeSettingsSchema, validateKnowledgeSettings } from './settings.js';

test('legacy settings preserve the previous policy and do not enable structured references', () => {
    assert.equal(KnowledgeSettingsSchema({}).enhancedKnowledgeEnabled, true);
    assert.equal(KnowledgeSettingsSchema({}).localEmbeddingEnabled, true);
    const settings = KnowledgeSettingsSchema({ answerPolicy: 'reference', enhancedKnowledgeEnabled: false });
    assert.match(buildProjectKnowledgeReviewPrompt(settings), /知识库内容与模型补充分开/);
    assert.doesNotMatch(buildProjectKnowledgeReviewPrompt(settings), /候选引用|末尾单列/);
});

test('enhanced prompt overrides reference mode and guards citation data', () => {
    const prompt = buildProjectKnowledgeReviewPrompt(KnowledgeSettingsSchema({ enhancedKnowledgeEnabled: true, answerPolicy: 'reference' }));
    assert.match(prompt, /不得使用模型补充/);
    assert.match(prompt, /末尾单列“参考资料”/);
    assert.doesNotMatch(prompt, /允许使用当前模型知识补充|不要用需要渲染/);
    const hints = enhancedAnswerHints([{ documentTitle: '设备手册', sectionPath: ['维护'], page: 3, relatedImageCount: 2, source: 'C:\\private\\manual.docx', images: ['private.png'] }]);
    assert.match(hints, /"documentTitle":"设备手册"/);
    assert.match(hints, /"relatedImageCount":2/);
    assert.doesNotMatch(hints, /private/);
    const withOriginal = enhancedAnswerHints([{ documentTitle: '手册', originalPreviewUrl: '/api/project-knowledge-review/knowledge/materials/a-1/original' }, { documentTitle: '旧资料', originalPreviewUrl: 'file:///C:/secret.pdf' }]);
    assert.match(withOriginal, /"originalPreviewUrl":"\/api\/project-knowledge-review\/knowledge\/materials\/a-1\/original"/);
    assert.doesNotMatch(withOriginal, /secret|file:\/\//);
});

test('embeddings require external consent and HTTPS; local config stays usable', () => {
    const options = { enhancedKnowledgeEnabled: true, embeddingModel: 'test' };
    const validate = extra => validateKnowledgeSettings(KnowledgeSettingsSchema({ ...options, ...extra }));
    assert.doesNotThrow(() => validate({}));
    assert.throws(() => validate({ embeddingBaseUrl: 'https://example.com/v1' }), /仅允许/);
    assert.throws(() => validate({ embeddingBaseUrl: 'http://example.com/v1', embeddingAllowRemote: true }), /HTTPS/);
    assert.doesNotThrow(() => validate({ embeddingBaseUrl: 'https://example.com/v1', embeddingAllowRemote: true }));
});
