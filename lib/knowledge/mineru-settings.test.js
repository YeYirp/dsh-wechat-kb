import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { KnowledgeSettingsSchema, MINERU_API_KEY_REF } from './settings.js';

async function mediaHarness(settings, stored) {
    const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');
    const functions = source.slice(source.indexOf('async function importMediaOptions('), source.indexOf('function messageOf('));
    const calls = [];
    const ctx = {
        get(name) {
            assert.equal(name, 'credentials');
            return { async resolve(ref) { calls.push(['resolve', ref]); return stored ? { value: stored } : undefined; } };
        },
    };
    const context = {
        MINERU_API_KEY_REF,
        credentialRef: (ref) => ref,
        isImageRecognitionAvailable: (value) => value.ocrEnabled !== false || value.mineruEnabled !== false,
        loadMedia: async () => ({
            recognizeDocumentBytes: (...args) => { calls.push(['document', ...args]); return 'document result'; },
            recognizeImageBytes: (...args) => { calls.push(['image', ...args]); return 'image result'; },
        }),
    };
    const options = await runInNewContext(`${functions}; importMediaOptions`, context)(ctx, settings);
    return { options, calls };
}

test('MinerU 文档通道解析凭据，并把图片 OCR 回调一起交给导入层', async () => {
    const token = randomUUID();
    const settings = KnowledgeSettingsSchema({});
    const { options, calls } = await mediaHarness(settings, token);
    assert.equal(typeof options.recognizeDocument, 'function');
    assert.equal(typeof options.recognizeImage, 'function');
    const bytes = Buffer.from('document fixture');
    assert.equal(await options.recognizeDocument(bytes, 'application/pdf', 'sample.pdf'), 'document result');
    const config = calls.find(([kind]) => kind === 'document')[1];
    assert.equal(config.mineruApiKey, token);
    assert.equal(config.mineruBaseUrl, settings.mineruBaseUrl);
    assert.equal(config.allowLegacyOcr, true);
    await options.recognizeImage(bytes, 'image/png', 'sample.png');
    const imageConfig = calls.find(([kind]) => kind === 'image')[1];
    assert.equal(await imageConfig.mineruApiKey(), token);
    assert.equal(await imageConfig.apiKey(), token);
    assert.ok(calls.some(([kind, ref]) => kind === 'resolve' && ref === MINERU_API_KEY_REF));
});

test('没有 MinerU 凭据时保留本地解析和图片 OCR；关掉 MinerU 时不去解析凭据', async () => {
    const missing = await mediaHarness(KnowledgeSettingsSchema({}), undefined);
    assert.equal(missing.options.recognizeDocument, undefined);
    assert.equal(typeof missing.options.recognizeImage, 'function');
    const disabled = await mediaHarness(KnowledgeSettingsSchema({ mineruEnabled: false }), randomUUID());
    assert.equal(disabled.options.recognizeDocument, undefined);
    assert.equal(disabled.calls.length, 0);
});

test('字面量密钥不依赖凭据库，OCR 与 MinerU 的解析各走各的', async () => {
    const settings = KnowledgeSettingsSchema({ mineruApiKey: randomUUID(), ocrApiKey: randomUUID() });
    const { options, calls } = await mediaHarness(settings);
    await options.recognizeImage(Buffer.from('fixture'), 'image/png', 'sample.png');
    const config = calls.find(([kind]) => kind === 'image')[1];
    assert.equal(await config.mineruApiKey(), settings.mineruApiKey);
    assert.equal(await config.apiKey(), settings.ocrApiKey);
    assert.equal(calls.some(([kind]) => kind === 'resolve'), false);
});

test('导入选项里不再有音频转写回调', async () => {
    const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /transcribeAudio|import_audio_asr/);
});

test('设置页的 MinerU 与 OCR 共用同一套脱敏凭据控件', async () => {
    const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    assert.match(source, /value\.ocrApiKeyEnv, value\.mineruApiKeyEnv/);
    assert.match(source, /onSaveKey: \(\) => void saveCredential\("mineru"\)/);
    assert.match(source, /onClearKey: \(\) => void clearCredential\("mineru"\)/);
    assert.match(source, /api\.credentials\.set\(\{ ref, value \}\)/);
    const control = source.slice(source.indexOf('function CredentialControl('), source.indexOf('function messageOf(error)', source.indexOf('function CredentialControl(')));
    assert.match(control, /type: keyVisible \? "text" : "password"/);
    assert.match(control, /autoComplete: "new-password"/);
    assert.match(control, /props\.credential\?\.configured/);
    assert.match(source, /function ServiceCard\(props\)[\s\S]*?jsxRuntime\.jsx\(CredentialControl, \{ \.\.\.props \}\)/);
});

test('设置页已经没有主人、外人和回答策略以外的旧入口残留', async () => {
    const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /主人权限/);
    assert.equal(source.includes("'主人'"), false);
    assert.equal(source.includes('外人只能聊天'), false);
});
