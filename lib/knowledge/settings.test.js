import assert from 'node:assert/strict';
import test from 'node:test';
import { isImageRecognitionAvailable, KnowledgeSettingsSchema, MINERU_AGENT_BASE_URL, MINERU_AGENT_MAX_BYTES, MINERU_API_KEY_REF, OCR_API_KEY_REF, validateKnowledgeSettings } from './settings.js';

test('默认设置：本地独立库、OCR 与 MinerU 都开', () => {
    const settings = KnowledgeSettingsSchema({});
    assert.equal(settings.enabled, true);
    assert.equal(settings.ocrEnabled, true);
    assert.equal(settings.ocrApiKeyEnv, OCR_API_KEY_REF);
    assert.equal(settings.mineruEnabled, true);
    assert.equal(settings.mineruApiKeyEnv, MINERU_API_KEY_REF);
    assert.equal(settings.mineruApiKey, '');
    assert.equal(settings.mineruBaseUrl, MINERU_AGENT_BASE_URL);
    assert.equal(settings.mineruMaxBytes, MINERU_AGENT_MAX_BYTES);
    assert.equal(settings.evidenceCount, 3);
    assert.equal(settings.evidenceMaxChars, 320);
    assert.equal('mode' in settings, false);
    assert.equal('ragBaseUrl' in settings, false);
});

test('音频转写相关的设置项已经不存在', () => {
    const settings = KnowledgeSettingsSchema({});
    for (const key of ['asrEnabled', 'asrBaseUrl', 'asrModel', 'asrApiKey', 'asrApiKeyEnv'])
        assert.equal(key in settings, false, `不该再有 ${key}`);
});

test('证据条数和每条字数走数值校验，拒绝小数和越界', () => {
    assert.throws(() => validateKnowledgeSettings({ ...KnowledgeSettingsSchema({}), evidenceCount: 2.5 }), /返回证据条数/);
    assert.throws(() => validateKnowledgeSettings({ ...KnowledgeSettingsSchema({}), evidenceMaxChars: 20 }), /最多字数/);
    assert.throws(() => validateKnowledgeSettings({ ...KnowledgeSettingsSchema({}), projectName: '  ' }), /名称不能为空/);
    assert.throws(() => validateKnowledgeSettings({ ...KnowledgeSettingsSchema({}), localStorePath: '  ' }), /路径不能为空/);
});

test('启用外部媒体服务时拒绝非 HTTP 地址', () => {
    assert.throws(() => validateKnowledgeSettings(KnowledgeSettingsSchema({ ocrEnabled: true, ocrBaseUrl: 'file:///tmp/ocr' })), /OCR Base URL/);
    assert.throws(() => validateKnowledgeSettings(KnowledgeSettingsSchema({ mineruEnabled: true, mineruBaseUrl: 'ftp://mineru.invalid/api' })), /MinerU Base URL/);
    assert.throws(() => validateKnowledgeSettings(KnowledgeSettingsSchema({ ocrEnabled: true, ocrModel: '  ' })), /OCR 模型不能为空/);
});

test('图片识别可用性：两者都显式关闭才算停用', () => {
    assert.equal(isImageRecognitionAvailable(KnowledgeSettingsSchema({})), true);
    assert.equal(isImageRecognitionAvailable({ ocrEnabled: false }), true);
    assert.equal(isImageRecognitionAvailable({ ocrEnabled: false, mineruEnabled: false }), false);
    assert.equal(isImageRecognitionAvailable({ ocrEnabled: true, mineruEnabled: false }), true);
    assert.equal(isImageRecognitionAvailable(undefined), false);
});
