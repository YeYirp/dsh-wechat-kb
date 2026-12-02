import assert from 'node:assert/strict';
import test from 'node:test';
import { recognizeImageBytes, recognizeImageUrl } from './media-services.js';

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() {
            return JSON.stringify(body);
        },
    };
}

function textResponse(status, text) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() {
            return text;
        },
    };
}

function withFetch(stub, fn) {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    return fn().finally(() => {
        globalThis.fetch = original;
    });
}

test('MinerU 官方 Agent API 成功时优先返回 Markdown 文本', async () => {
    const urls = [];
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        urls.push(url);
        if (url === 'https://mineru.net/api/v1/agent/parse/file') {
            return jsonResponse(200, { code: 0, data: { task_id: 'task-1', file_url: 'https://oss.example/upload' } });
        }
        if (url === 'https://oss.example/upload')
            return textResponse(200, '');
        if (url === 'https://mineru.net/api/v1/agent/parse/task-1') {
            return jsonResponse(200, { code: 0, data: { state: 'done', markdown_url: 'https://cdn.example/full.md' } });
        }
        if (url === 'https://cdn.example/full.md')
            return textResponse(200, '# 标题\n\nMinerU 正文');
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        const text = await recognizeImageBytes({
            mineruEnabled: true,
            mineruBaseUrl: 'https://mineru.net/api',
            mineruMaxBytes: 1024 * 1024,
            mineruTimeoutMs: 1000,
            allowLegacyOcr: true,
        }, Buffer.from('image'), 'image/png', 'receipt.png');
        assert.equal(text, '# 标题\n\nMinerU 正文');
        assert.match(urls.join('\n'), /\/api\/v1\/agent\/parse\/file/);
    });
});

test('MinerU 失败时回退原有 OCR', async () => {
    let mineruCalled = false;
    let legacyCalled = false;
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url === 'https://mineru.net/api/v1/agent/parse/file') {
            mineruCalled = true;
            return jsonResponse(200, { code: -1, msg: 'network unavailable' });
        }
        if (url === 'http://127.0.0.1:8326/v1/chat/completions') {
            legacyCalled = true;
            return jsonResponse(200, { choices: [{ message: { content: '旧 OCR 结果' } }] });
        }
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        const text = await recognizeImageBytes({
            mineruEnabled: true,
            mineruBaseUrl: 'https://mineru.net/api',
            mineruMaxBytes: 1024 * 1024,
            mineruTimeoutMs: 1000,
            allowLegacyOcr: true,
            baseUrl: 'http://127.0.0.1:8326/v1',
            model: 'vision',
            apiKey: 'key',
            timeoutMs: 1000,
        }, Buffer.from('image'), 'image/png', 'receipt.png');
        assert.equal(text, '旧 OCR 结果');
        assert.equal(mineruCalled, true);
        assert.equal(legacyCalled, true);
    });
});

test('图片超过 MinerU 限制时不调用 MinerU，直接用原有 OCR', async () => {
    let mineruCalled = false;
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url.includes('/agent/parse/'))
            mineruCalled = true;
        if (url === 'http://127.0.0.1:8326/v1/chat/completions')
            return jsonResponse(200, { choices: [{ message: { content: '大图回退' } }] });
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        const text = await recognizeImageBytes({
            mineruEnabled: true,
            mineruBaseUrl: 'https://mineru.net/api',
            mineruMaxBytes: 1024,
            mineruTimeoutMs: 1000,
            allowLegacyOcr: true,
            baseUrl: 'http://127.0.0.1:8326/v1',
            model: 'vision',
            apiKey: 'key',
            timeoutMs: 1000,
        }, Buffer.alloc(2048), 'image/png', 'large.png');
        assert.equal(text, '大图回退');
        assert.equal(mineruCalled, false);
    });
});

test('压缩成 JPEG 的 PNG 内嵌图按真实字节以 .jpg 上传给 MinerU', async () => {
    const requests = [];
    await withFetch(async (rawUrl, options) => {
        const url = String(rawUrl);
        if (url === 'https://mineru.net/api/v1/agent/parse/file') {
            requests.push(JSON.parse(options.body));
            return jsonResponse(200, { code: 0, data: { task_id: 'task-2', file_url: 'https://oss.example/upload' } });
        }
        if (url === 'https://oss.example/upload')
            return textResponse(200, '');
        if (url === 'https://mineru.net/api/v1/agent/parse/task-2')
            return jsonResponse(200, { code: 0, data: { state: 'done', markdown_url: 'https://cdn.example/full.md' } });
        if (url === 'https://cdn.example/full.md')
            return textResponse(200, '内嵌图文字');
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        const text = await recognizeImageBytes({
            mineruEnabled: true,
            mineruBaseUrl: 'https://mineru.net/api',
            mineruMaxBytes: 1024 * 1024,
            mineruTimeoutMs: 1000,
            allowLegacyOcr: true,
        }, Buffer.from('jpeg-bytes'), 'image/jpeg', 'image1.png');
        assert.equal(text, '内嵌图文字');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].file_name, 'image1.jpg');
    });
});

test('URL 指向 PDF 等文档时不交给 MinerU，直接走原有 OCR 的内容校验', async () => {
    const called = [];
    await withFetch(async (rawUrl) => {
        called.push(String(rawUrl));
        throw new Error(`unexpected fetch ${rawUrl}`);
    }, async () => {
        await assert.rejects(() => recognizeImageUrl({
            mineruEnabled: true,
            mineruBaseUrl: 'https://mineru.net/api',
            mineruTimeoutMs: 1000,
            allowLegacyOcr: false,
            baseUrl: 'http://127.0.0.1:8326/v1',
            model: 'vision',
            timeoutMs: 1000,
        }, 'https://example.com/report.pdf'), /MinerU 不支持该图片 URL 的文件类型/);
        assert.deepEqual(called, []);
    });
});

test('并行图片请求最多两个 MinerU 工作流在途，排队图片最终仍用 MinerU', async () => {
    let active = 0;
    let peak = 0;
    let submitted = 0;
    const config = { mineruEnabled: true, mineruBaseUrl: 'https://mineru.net/api', mineruTimeoutMs: 5000, allowLegacyOcr: false };
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url.endsWith('/parse/file')) {
            active += 1;
            peak = Math.max(peak, active);
            submitted += 1;
            return jsonResponse(200, { code: 0, data: { task_id: String(submitted), file_url: 'https://8.8.8.8/upload' } });
        }
        if (url.endsWith('/upload')) return textResponse(200, '');
        if (url.includes('/parse/')) return jsonResponse(200, { code: 0, data: { state: 'done', markdown_url: 'https://8.8.8.8/result' } });
        if (url.endsWith('/result')) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            active -= 1;
            return textResponse(200, 'MinerU');
        }
        throw new Error('unexpected route');
    }, async () => {
        const results = await Promise.all(Array.from({ length: 6 }, () => recognizeImageBytes(config, Buffer.from('image'), 'image/png', 'image.png')));
        assert.deepEqual(results, Array(6).fill('MinerU'));
        assert.equal(peak, 2);
        assert.equal(submitted, 6);
    });
});

test('单文件永久错误只回退自己，下一文件继续使用 MinerU 且配置不变', async () => {
    const config = Object.freeze({ mineruEnabled: true, mineruBaseUrl: 'https://mineru.net/api', mineruTimeoutMs: 5000,
        allowLegacyOcr: true, baseUrl: 'https://legacy.test/v1', model: 'vision', timeoutMs: 1000 });
    let submissions = 0;
    let legacyCalls = 0;
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url.endsWith('/parse/file')) {
            submissions += 1;
            return submissions === 1 ? jsonResponse(401, { code: -1, msg: 'unauthorized' })
                : jsonResponse(200, { code: 0, data: { task_id: 'recovery', file_url: 'https://8.8.8.8/upload' } });
        }
        if (url === 'https://legacy.test/v1/chat/completions') {
            legacyCalls += 1;
            return jsonResponse(200, { choices: [{ message: { content: 'fallback' } }] });
        }
        if (url.endsWith('/upload')) return textResponse(200, '');
        if (url.endsWith('/parse/recovery')) return jsonResponse(200, { code: 0, data: { state: 'done', markdown_url: 'https://8.8.8.8/result' } });
        if (url.endsWith('/result')) return textResponse(200, 'MinerU recovered');
        throw new Error('unexpected route');
    }, async () => {
        assert.equal(await recognizeImageBytes(config, Buffer.from('one'), 'image/png', 'one.png'), 'fallback');
        assert.equal(await recognizeImageBytes(config, Buffer.from('two'), 'image/png', 'two.png'), 'MinerU recovered');
        assert.equal(submissions, 2);
        assert.equal(legacyCalls, 1);
        assert.equal(config.mineruEnabled, true);
    });
});

test('原有 OCR 关闭时 MinerU 失败不静默成功，直接报错', async () => {
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url === 'https://mineru.net/api/v1/agent/parse/file')
            return jsonResponse(429, { code: -1, msg: 'too many requests' });
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        await assert.rejects(() => recognizeImageBytes({
            mineruEnabled: true,
            mineruBaseUrl: 'https://mineru.net/api',
            mineruMaxBytes: 1024 * 1024,
            mineruTimeoutMs: 1000,
            allowLegacyOcr: false,
            baseUrl: 'http://127.0.0.1:8326/v1',
            model: 'vision',
            timeoutMs: 1000,
        }, Buffer.from('image'), 'image/png', 'receipt.png'), /MinerU 图片解析失败，且未开启原有 OCR 回退/);
    });
});
