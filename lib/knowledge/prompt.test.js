import assert from 'node:assert/strict';
import test from 'node:test';
import { buildProjectKnowledgeReviewPrompt, PROJECT_KNOWLEDGE_REVIEW_PROMPT_ORDER } from './prompt.js';

test('提示词固定要求先检索、没证据就拒答，并给出入库方法', () => {
    const prompt = buildProjectKnowledgeReviewPrompt({ projectName: '测试知识库', answerPolicy: 'strict', ocrEnabled: false, mineruEnabled: false });
    assert.match(prompt, /project_knowledge_search/);
    assert.match(prompt, /project_knowledge_overview/);
    assert.match(prompt, /project_knowledge_add_text/);
    assert.match(prompt, /project_knowledge_import_file/);
    assert.match(prompt, /没有在知识库中找到相关的内容/);
    assert.match(prompt, /(?:不会|不要声称).*外部项目/);
    assert.match(prompt, /图片 OCR 未启用/);
});

test('提示词不再提相关视频', () => {
    const prompt = buildProjectKnowledgeReviewPrompt({ projectName: '测试知识库', answerPolicy: 'strict', ocrEnabled: true });
    assert.doesNotMatch(prompt, /相关视频/);
    assert.match(prompt, /公开直链图片用 project_knowledge_import_image_ocr/);
});

test('增强模式默认走严格那套规则', () => {
    const prompt = buildProjectKnowledgeReviewPrompt({ projectName: '测试知识库', enhancedKnowledgeEnabled: true, ocrEnabled: true });
    assert.match(prompt, /不得使用模型补充/);
    assert.match(prompt, /末尾单列“参考资料”/);
});

test('关掉增强模式时，提示词按回答策略切换', () => {
    const 参考 = buildProjectKnowledgeReviewPrompt({ projectName: '测试知识库', enhancedKnowledgeEnabled: false, answerPolicy: 'reference', ocrEnabled: true });
    assert.match(参考, /知识库仅供参考/);
    assert.match(参考, /模型补充/);
    const 严格 = buildProjectKnowledgeReviewPrompt({ projectName: '测试知识库', enhancedKnowledgeEnabled: false, answerPolicy: 'strict', ocrEnabled: true });
    assert.match(严格, /严格知识库/);
});

test('提示词注册顺序固定', () => {
    assert.equal(PROJECT_KNOWLEDGE_REVIEW_PROMPT_ORDER, 25);
});
