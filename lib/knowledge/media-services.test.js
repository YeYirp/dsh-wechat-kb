import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { recognizeImageBytes } from './media-services.js';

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

async function withFetch(stub, run) {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    try {
        await run();
    }
    finally {
        globalThis.fetch = original;
    }
}

const mineru配置 = {
    mineruEnabled: true,
    mineruBaseUrl: 'https://mineru.net/api',
    mineruMaxBytes: 1024 * 1024,
    mineruTimeoutMs: 1000,
    allowLegacyOcr: true,
};

const 原有OCR配置 = {
    baseUrl: 'http://127.0.0.1:8326/v1',
    model: 'vision',
    apiKey: 'key',
    timeoutMs: 1000,
};

test('MinerU 官方通道成功时优先用它的 Markdown', async () => {
    const urls = [];
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        urls.push(url);
        if (url === 'https://mineru.net/api/v1/agent/parse/file')
            return jsonResponse(200, { code: 0, data: { task_id: 'task-1', file_url: 'https://oss.example/upload' } });
        if (url === 'https://oss.example/upload')
            return textResponse(200, '');
        if (url === 'https://mineru.net/api/v1/agent/parse/task-1')
            return jsonResponse(200, { code: 0, data: { state: 'done', markdown_url: 'https://cdn.example/full.md' } });
        if (url === 'https://cdn.example/full.md')
            return textResponse(200, '# 标题\n\nMinerU 正文');
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        const text = await recognizeImageBytes(mineru配置, Buffer.from('image'), 'image/png', 'receipt.png');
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
        const text = await recognizeImageBytes({ ...mineru配置, ...原有OCR配置 }, Buffer.from('image'), 'image/png', 'receipt.png');
        assert.equal(text, '旧 OCR 结果');
        assert.equal(mineruCalled, true);
        assert.equal(legacyCalled, true);
    });
});

test('图片超过 MinerU 上限时不调用 MinerU，直接用原有 OCR', async () => {
    let mineruCalled = false;
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url.includes('/agent/parse/'))
            mineruCalled = true;
        if (url === 'http://127.0.0.1:8326/v1/chat/completions')
            return jsonResponse(200, { choices: [{ message: { content: '大图回退' } }] });
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        const text = await recognizeImageBytes({ ...mineru配置, ...原有OCR配置, mineruMaxBytes: 1024 }, Buffer.alloc(2048), 'image/png', 'large.png');
        assert.equal(text, '大图回退');
        assert.equal(mineruCalled, false);
    });
});

test('内嵌图按真实字节以 .jpg 上传给 MinerU', async () => {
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
        const text = await recognizeImageBytes(mineru配置, Buffer.from('jpeg-bytes'), 'image/jpeg', 'image1.png');
        assert.equal(text, '内嵌图文字');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].file_name, 'image1.jpg');
    });
});

test('原有 OCR 关掉时，MinerU 失败必须直接报错，不能静默成功', async () => {
    await withFetch(async (rawUrl) => {
        const url = String(rawUrl);
        if (url === 'https://mineru.net/api/v1/agent/parse/file')
            return jsonResponse(200, { code: -1, msg: 'unavailable' });
        throw new Error(`unexpected fetch ${url}`);
    }, async () => {
        await assert.rejects(() => recognizeImageBytes({ ...mineru配置, allowLegacyOcr: false }, Buffer.from('image'), 'image/png', 'receipt.png'));
    });
});

test('OCR 提示词不再要求模型对无字图回固定标记', async () => {
    const source = await readFile(new URL('./media-services.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /NO_TEXT/);
    assert.match(source, /只输出识别文本，不要解释/);
});
