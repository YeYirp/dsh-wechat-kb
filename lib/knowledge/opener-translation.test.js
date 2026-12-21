import assert from 'node:assert/strict';
import test from 'node:test';
import { openerTranslationPreservesFormat, translateOpenerText } from './opener-translation.js';

test('配置的中文开场白用于中文回复时原样返回，不调用翻译', async () => {
    let calls = 0;
    const text = '🌍 你好，我是机器人✨\n──────────';
    assert.equal(await translateOpenerText(text, '中文', async () => { calls++; return '错误'; }), text);
    assert.equal(calls, 0);
});

test('配置开场白按回复语种翻译，保留表情、换行和分隔线', async () => {
    const source = '🌍 让每一次连接，都激发新的可能。 您好，我是星动AI助手，很高兴为你解答！✨\n──────────';
    const expected = '🌍 Every connection sparks new possibilities. Hello, I am your HGSTAR AI assistant, happy to help!✨\n──────────';
    let instruction = '';
    const translated = await translateOpenerText(source, '英语', async ([system, user]) => { instruction = system.content; assert.equal(user.content, source); return expected; });
    assert.equal(translated, expected);
    assert.match(instruction, /into 英语/);
    assert.match(instruction, /Preserve every emoji/);
});

test('设置里的短开场白翻译成对应语言', async () => {
    const replies = { 英语: "Hello, I'm robot", 泰语: 'สวัสดี ฉันคือหุ่นยนต์', 印地语: 'नमस्ते, मैं रोबोट हूँ', 土耳其语: 'Merhaba, ben robotum' };
    for (const [language, reply] of Object.entries(replies)) {
        assert.equal(await translateOpenerText('你好，我是机器人', language, async () => reply), reply);
    }
});

test('译文格式被改坏时重试，仍不合格就报错交给调用方回退原文', async () => {
    const source = '你好，我是机器人✨\n──────────';
    let calls = 0;
    const fixed = await translateOpenerText(source, '英语', async () => (++calls === 1 ? "Hello, I'm robot" : "Hello, I'm robot✨\n──────────"));
    assert.equal(calls, 2);
    assert.equal(fixed, "Hello, I'm robot✨\n──────────");
    await assert.rejects(() => translateOpenerText(source, '英语', async () => "Hello, I'm robot"), /opener_translation_failed/);
});

test('格式校验检查表情、分隔线和换行数', () => {
    const source = '🌍 你好✨\n──────────';
    assert.equal(openerTranslationPreservesFormat(source, '🌍 Hello✨\n──────────'), true);
    assert.equal(openerTranslationPreservesFormat(source, 'Hello\n──────────'), false);
    assert.equal(openerTranslationPreservesFormat(source, '🌍 Hello✨\n----------'), false);
    assert.equal(openerTranslationPreservesFormat(source, '🌍 Hello ✨\n──────────'), true);
});
