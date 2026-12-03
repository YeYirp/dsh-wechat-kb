import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { KnowledgeSettingsSchema, MINERU_API_KEY_REF } from './settings.js';

async function mediaHarness(settings, stored) {
    const source = await readFile(new URL('./index.js', import.meta.url), 'utf8');
    const functions = source.slice(source.indexOf('async function importMediaOptions('), source.indexOf('function messageOf('));
    const calls = [];
    const ctx = { get(name) {
        assert.equal(name, 'credentials');
        return { async resolve(ref) { calls.push(['resolve', ref]); return stored ? { value: stored } : undefined; } };
    } };
    const context = {
        MINERU_API_KEY_REF, credentialRef: (ref) => ref,
        isImageRecognitionAvailable: (value) => value.ocrEnabled !== false || value.mineruEnabled !== false,
        recognizeDocumentBytes: (...args) => { calls.push(['document', ...args]); return 'document result'; },
        recognizeImageBytes: (...args) => { calls.push(['image', ...args]); return 'image result'; },
        transcribeAudioBytes: (...args) => { calls.push(['audio', ...args]); return 'audio result'; },
    };
    const options = await runInNewContext(`${functions}; importMediaOptions`, context)(ctx, settings);
    return { options, calls };
}

test('MinerU document config resolves credentials and preserves image OCR and ASR callbacks', async () => {
    const token = randomUUID();
    const settings = KnowledgeSettingsSchema({ asrEnabled: true });
    const { options, calls } = await mediaHarness(settings, token);
    assert.equal(typeof options.recognizeDocument, 'function');
    assert.equal(typeof options.recognizeImage, 'function');
    assert.equal(typeof options.transcribeAudio, 'function');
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

test('Missing MinerU credential keeps local document path and image OCR; disabled MinerU never resolves', async () => {
    const missing = await mediaHarness(KnowledgeSettingsSchema({}), undefined);
    assert.equal(missing.options.recognizeDocument, undefined);
    assert.equal(typeof missing.options.recognizeImage, 'function');
    const disabled = await mediaHarness(KnowledgeSettingsSchema({ mineruEnabled: false }), randomUUID());
    assert.equal(disabled.options.recognizeDocument, undefined);
    assert.equal(disabled.calls.length, 0);
});

test('Literal MinerU secret works without credential storage and OCR/ASR literal resolvers remain independent', async () => {
    const settings = KnowledgeSettingsSchema({ mineruApiKey: randomUUID(), ocrApiKey: randomUUID(), asrApiKey: randomUUID(), asrEnabled: true });
    const { options, calls } = await mediaHarness(settings);
    await options.recognizeImage(Buffer.from('fixture'), 'image/png', 'sample.png');
    const config = calls.find(([kind]) => kind === 'image')[1];
    assert.equal(await config.mineruApiKey(), settings.mineruApiKey);
    assert.equal(await config.apiKey(), settings.ocrApiKey);
    await options.transcribeAudio(Buffer.from('fixture'), 'audio/wav', 'sample.wav');
    assert.equal(calls.find(([kind]) => kind === 'audio')[1].apiKey, settings.asrApiKey);
    assert.equal(calls.some(([kind]) => kind === 'resolve'), false);
});

test('Shipped merged UI shares masked credential controls for MinerU, OCR and ASR', async () => {
    const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    assert.match(source, /value\.ocrApiKeyEnv, value\.asrApiKeyEnv, value\.mineruApiKeyEnv/);
    assert.match(source, /onSaveKey: \(\) => void saveCredential\("mineru"\)/);
    assert.match(source, /onClearKey: \(\) => void clearCredential\("mineru"\)/);
    assert.match(source, /api\.credentials\.set\(\{ ref, value \}\)/);
    const control = source.slice(source.indexOf('function CredentialControl('), source.indexOf('function messageOf(error)', source.indexOf('function CredentialControl(')));
    assert.match(control, /type: keyVisible \? "text" : "password"/);
    assert.match(control, /autoComplete: "new-password"/);
    assert.match(control, /props\.credential\?\.configured/);
    assert.match(source, /function ServiceCard\(props\)[\s\S]*?jsx\)\(CredentialControl, \{ \.\.\.props \}\)/);
});
