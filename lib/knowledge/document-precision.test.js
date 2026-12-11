import assert from 'node:assert/strict';
import test from 'node:test';
import { extractTextFromBuffer } from './file-import.js';

test('整件精准解析直接返回文本，不再对同一份文件做图片 OCR', async () => {
    let 图片识别次数 = 0;
    const result = await extractTextFromBuffer(Buffer.from('fixture'), 'test.pdf', {
        recognizeDocument: async () => '精确表格：厚度 10mm，气压 8bar',
        recognizeImage: async () => { 图片识别次数 += 1; return 'unused'; },
    });
    assert.equal(result.kind, 'pdf');
    assert.equal(result.parser, 'mineru-precision');
    assert.match(result.text, /10mm/);
    assert.equal(图片识别次数, 0);
});

test('文本文件即使配了精准解析也走本地解析', async () => {
    const result = await extractTextFromBuffer(Buffer.from('本地资料'), 'test.txt', {
        recognizeDocument: async () => { throw new Error('不该调用'); },
    });
    assert.equal(result.text, '本地资料');
    assert.equal(result.parser, undefined);
});

test('精准解析失败时退回本地解析与图片 OCR', async () => {
    let 图片识别次数 = 0;
    const result = await extractTextFromBuffer(Buffer.from('# 标题\n\n本地正文'), 'test.md', {
        recognizeDocument: async () => { throw new Error('精准解析不可用'); },
        recognizeImage: async () => { 图片识别次数 += 1; return 'unused'; },
    });
    assert.match(result.text, /本地正文/);
    assert.equal(图片识别次数, 0);
});
