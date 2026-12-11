import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('./settings-bridge.js', import.meta.url), 'utf8');

let bridge = null;
try {
    bridge = await import('./settings-bridge.js');
}
catch {
    bridge = null; // 当前安装没有把 @deepseek-ai/dsh-credentials 暴露给插件目录
}

test('请求体与上传上限是 320KB 和 500MB', () => {
    assert.match(source, /MAX_BODY_BYTES = 320 \* KIB/);
    assert.match(source, /MAX_UPLOAD_BYTES = 500 \* MIB/);
    assert.equal(source.includes('64 * KIB'), false);
    assert.equal(source.includes('64 * MIB'), false);
});

test('设置接口只允许改白名单里的字段，且不再有音频转写字段', () => {
    assert.match(source, /const ALLOWED_FIELDS = new Set\(\[/);
    for (const field of ['asrEnabled', 'asrBaseUrl', 'asrModel', 'asrApiKeyEnv', 'asrApiKey'])
        assert.equal(source.includes(field), false, `不该再有 ${field}`);
    for (const field of ['enabled', 'localStorePath', 'evidenceCount', 'ocrBaseUrl', 'mineruBaseUrl'])
        assert.ok(source.includes(`'${field}'`), `白名单缺少 ${field}`);
});

test('写入接口只接受 application/json，上传走独立的字节上限', () => {
    assert.match(source, /function requireJsonContentType\(req\)/);
    assert.match(source, /写入接口只接受 application\/json/);
    assert.match(source, /readBody\(req, MAX_UPLOAD_BYTES\)/);
    assert.match(source, /readBody\(req, MAX_BODY_BYTES\)/);
});

test('资料列表不把原件路径直接吐给前端', () => {
    assert.match(source, /const \{ originalFile, \.\.\.publicItem \} = item/);
    assert.match(source, /originalPreviewUrl/);
});

test('只认本机回环地址，且拒绝跨站请求', { skip: bridge ? false : '缺少 @deepseek-ai/dsh-credentials，跳过运行时断言' }, () => {
    const request = (address, site) => ({ socket: { remoteAddress: address }, headers: site ? { 'sec-fetch-site': site } : {} });
    assert.equal(bridge.isTrustedLocalRequest(request('127.0.0.1')), true);
    assert.equal(bridge.isTrustedLocalRequest(request('::1')), true);
    assert.equal(bridge.isTrustedLocalRequest(request('::ffff:127.0.0.1')), true);
    assert.equal(bridge.isTrustedLocalRequest(request('192.168.1.10')), false);
    assert.equal(bridge.isTrustedLocalRequest(request('127.0.0.1', 'cross-site')), false);
    assert.equal(bridge.isTrustedLocalRequest(request('127.0.0.1', 'same-origin')), true);
});
