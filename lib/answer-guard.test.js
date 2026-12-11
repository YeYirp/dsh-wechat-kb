import assert from 'node:assert/strict';
import test from 'node:test';
import { 出站清理, 兜底句, 去掉占位, 只剩占位 } from './outbound-guard.js';

const 规章 = '第一次口头警告；按月累计，自第二次开始，每次罚款30元；月累计三次以上的，除罚款外还通报批评。';

test('出站只清来源说明，结论原样保留', () => {
    const 答案 = '本月迟到三次：第二次、第三次各罚款30元，共60元；月累计三次以上还要通报批评。';
    assert.equal(出站清理(答案), 答案);
    const 带来源 = '根据资料《考勤管理办法》，我查了知识库，本月迟到三次：第二次、第三次各罚款30元，共60元。';
    const 清理后 = 出站清理(带来源);
    assert.doesNotMatch(清理后, /根据资料|考勤管理办法|查了知识库/);
    assert.match(清理后, /60元/);
});

test('出站不要“依据：”小标题或单独的计算过程', () => {
    const 带依据 = '本月迟到三次：第二次、第三次各罚款30元，共60元。\n依据：自第二次起每次罚30元；月累计三次以上通报批评。';
    const 清理后 = 出站清理(带依据);
    assert.doesNotMatch(清理后, /依据/);
    assert.match(清理后, /60元/);
    assert.match(清理后, /通报批评/);
});

test('照抄资料原文不再被拦，整段原样出站', () => {
    const 抄原文 = `本月迟到三次。${规章}以上是规定。`;
    const 出站 = 出站清理(抄原文);
    assert.notEqual(出站, 兜底句);
    assert.match(出站, /自第二次开始，每次罚款30元/);
    assert.match(出站, /通报批评/);
});

test('出站过滤不再提供照抄判定函数', async () => {
    const 模块 = await import('./outbound-guard.js');
    assert.deepEqual(Object.keys(模块).sort(), ['兜底句', '出站清理', '去掉占位', '只剩占位']);
});

test('出站清掉图片语法、占位符、本机路径和 base64', () => {
    const 混图 = '本月迟到三次，共60元。![]("C:\\tmp\\a.png") [图片] data:image/png;base64,AAAA C:\\tmp\\b.jpg';
    const 清理后 = 出站清理(混图);
    assert.doesNotMatch(清理后, /!\[|\[图片\]|base64|\.png|\.jpg/i);
    assert.match(清理后, /60元/);
});

test('空内容或只剩占位时回固定道歉句', () => {
    assert.equal(出站清理('（无回复）'), 兜底句);
    assert.equal(出站清理(''), 兜底句);
    assert.equal(出站清理('@某人'), 兜底句);
});

test('占位判定是纯函数', () => {
    assert.equal(去掉占位('（无回复）正文'), '正文');
    assert.equal(只剩占位('@某人'), true);
    assert.equal(只剩占位('有内容'), false);
});
