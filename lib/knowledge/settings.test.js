import assert from 'node:assert/strict';
import test from 'node:test';
import { ASR_API_KEY_REF, isImageRecognitionAvailable, KnowledgeSettingsSchema, MINERU_AGENT_BASE_URL, MINERU_AGENT_MAX_BYTES, MINERU_API_KEY_REF, OCR_API_KEY_REF, validateKnowledgeSettings } from './settings.js';
test('知识复习设置默认启用 OCR、关闭 ASR，其余保持独立本地库', () => {
    const settings = KnowledgeSettingsSchema({});
    assert.equal(settings.enabled, true);
    assert.equal(settings.answerPolicy, 'reference');
    assert.equal(settings.ocrEnabled, true);
    assert.equal(settings.asrEnabled, false);
    assert.equal(settings.ocrApiKeyEnv, OCR_API_KEY_REF);
    assert.equal(settings.asrApiKeyEnv, ASR_API_KEY_REF);
    assert.equal(settings.mineruEnabled, true);
    assert.equal(settings.mineruApiKeyEnv, MINERU_API_KEY_REF);
    assert.equal(settings.mineruApiKey, '');
    assert.equal(settings.mineruBaseUrl, MINERU_AGENT_BASE_URL);
    assert.equal(settings.mineruMaxBytes, MINERU_AGENT_MAX_BYTES);
    assert.equal(settings.evidenceCount, 3);
    assert.equal(settings.evidenceMaxChars, 320);
    assert.equal('mode' in settings, false);
    assert.equal('ragBaseUrl' in settings, false);
    assert.equal('projectCapabilityEnv' in settings, false);
});
test('证据条数和每条字数走数值校验，拒绝小数和越界', () => {
    assert.throws(() => validateKnowledgeSettings({ ...KnowledgeSettingsSchema({}), evidenceCount: 2.5 }), /返回证据条数/);
    assert.throws(() => validateKnowledgeSettings({ ...KnowledgeSettingsSchema({}), evidenceMaxChars: 20 }), /最多字数/);
});
test('启用外部媒体服务时拒绝非 HTTP URL 和 URL 用户信息', () => {
    const fileSettings = KnowledgeSettingsSchema({ ocrEnabled: true, ocrBaseUrl: 'file:///tmp/ocr' });
    assert.throws(() => validateKnowledgeSettings(fileSettings), /OCR Base URL/);
    const mineruSettings = KnowledgeSettingsSchema({ mineruEnabled: true, mineruBaseUrl: 'ftp://mineru.invalid/api' });
    assert.throws(() => validateKnowledgeSettings(mineruSettings), /MinerU Base URL/);
    const credentialSettings = KnowledgeSettingsSchema({ asrEnabled: true, asrBaseUrl: 'https://user:pass@example.com/v1' });
    assert.throws(() => validateKnowledgeSettings(credentialSettings), /ASR Base URL/);
});
test('图片识别可用性：默认 MinerU + OCR 都开，旧配置缺字段按默认开启，两者显式关闭才停用', () => {
    assert.equal(isImageRecognitionAvailable(KnowledgeSettingsSchema({})), true);
    assert.equal(isImageRecognitionAvailable({ ocrEnabled: false }), true, '旧配置没有 mineruEnabled 字段时按默认开启处理');
    assert.equal(isImageRecognitionAvailable({ ocrEnabled: false, mineruEnabled: false }), false);
    assert.equal(isImageRecognitionAvailable({ ocrEnabled: true, mineruEnabled: false }), true);
    assert.equal(isImageRecognitionAvailable(undefined), false);
});
