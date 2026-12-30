// applyWechat 闭包的行为契约测试。
//
// 收到事件深度耦合 30 个共享可变状态，无法整体导入；沿用 host-fallback.test.js 的做法：
// 从 host.js 切出源码，在 vm 上下文里注入 mock 状态后执行。
// 这些测试的作用是给「拆闭包」提供安全网——重构后行为一旦改变，这里会立刻变红。

import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const source = readFileSync(new URL('./host.js', import.meta.url), 'utf8')
const eventCode = source.slice(
  source.indexOf('  function 收到事件('),
  source.indexOf('  // ---------- Python 那半'),
)
const 兜底句 = '对不起，当前网络波动，请稍后再试'

/** 切出模块级纯函数（重构后已从闭包外提）的真实实现。 */
function 取出模块函数(名字) {
  const 起点 = source.indexOf(`const ${名字} = `)
  assert.ok(起点 > 0, `host.js 里找不到模块级 ${名字}`)
  let 深度 = 0, 进过括号 = false, 终点 = source.length
  for (let i = 起点; i < source.length; i++) {
    const c = source[i]
    if (c === '{') { 深度++; 进过括号 = true }
    else if (c === '}') 深度--
    if (进过括号 && 深度 === 0) { 终点 = i + 1; break }
  }
  const 沙箱 = { existsSync, randomUUID, URL, decodeURIComponent, Set, Map, Array, String, Math, Date, JSON }
  vm.createContext(沙箱)
  return vm.runInContext(`${source.slice(起点, 终点)}\n${名字}`, 沙箱)
}

/**
 * 搭一个最小宿主环境。
 * @param {object} 覆盖 要替换的 mock 或初始状态
 */
function harness(覆盖 = {}) {
  const 日志 = []
  const sent = []
  const 工具闸 = []
  const state = {
    Date,
    Math,
    Set,
    Map,
    Array,
    String,
    JSON,
    读配置: () => ({ 默认会话: 's', 绑定: [] }),
    会话键: (x) => x,
    记账: (t) => 日志.push(String(t)),
    空轮: () => ({ 轮号: -1, 文本: '', 图: [], 来源: '' }),
    摘工具闸: (k) => 工具闸.push(k),
    兜底句,
    取网络句: () => '网络提示',
    唤醒窗口: 600000,
    已发轮: new Set(),
    提取正文: (x) => x?.content || '',
    摘markdown图: (x) => ({ 文本: x, 图: [] }),
    去掉占位: (x) => (x === '（无回复）' ? '' : x),
    只剩占位: (x) => !x || x === '（无回复）',
    提取图: () => [],
    出站清理: (x) => String(x).trim(),
    语义配图: () => [],
    匹配回答图: () => [],
    轮到轮换: () => { state.轮换次数 = (state.轮换次数 || 0) + 1 },
    入序: (...args) => sent.push(args),
    ...覆盖,
  }
  for (const key of ['主动搭话轮', '轮来源', '待回', '本轮', '本轮兜底', '当前说话人', '上一轮们', '本轮带图', '本轮命中图路径', '唤醒时间', '回给表', '本轮证据', '微信轮']) {
    state[key] = new Map()
  }
  state.取轮兜底 = (key, speaker) => speaker?.refusal || state.本轮兜底.get(key) || 兜底句
  state.唤醒时间.set('s', Date.now())
  vm.createContext(state)
  vm.runInContext(eventCode, state)
  const emit = (type, data) => state.收到事件({ id: 's' }, { type, data })
  return { state, emit, 日志, sent, 工具闸 }
}

const 微信轮 = () => harness()

/** vm 上下文里的数组与测试 realm 的数组原型不同，deepEqual 会判不等；先拍平再比。 */
const 同值 = (实际, 期望) => assert.equal(JSON.stringify(实际 ?? null), JSON.stringify(期望))

// ---------- 绑定判定 ----------

test('未绑定的会话直接忽略所有事件', () => {
  const { state, emit, sent } = harness({ 读配置: () => ({ 默认会话: '别的会话', 绑定: [] }) })
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '回答' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(sent, [])
  assert.equal(state.上一轮们.has('s'), false)
})

test('绑定列表里的会话按已绑定处理', () => {
  const { emit, sent } = harness({ 读配置: () => ({ 默认会话: '', 绑定: [{ 会话: 's' }] }) })
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '回答正文' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(sent.length, 1)
})

// ---------- user/message：来源判定 ----------

test('speak-up 来源记入主动搭话轮', () => {
  const { state, emit } = 微信轮()
  emit('user/message', { source: { kind: 'speak-up' } })
  assert.equal(state.主动搭话轮.get('s'), true)
})

test('一轮由第一条用户消息定来源，后续不覆盖', () => {
  const { state, emit } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('user/message', { source: { kind: 'web' } })
  assert.equal(state.轮来源.get('s'), 'wechat')
})

test('wechat 来源从待回队列取一条并设本轮与兜底', () => {
  const { state, emit } = 微信轮()
  state.待回.set('s', [
    { chat: '张三', 号: 1, refusal: '英文拒答' },
    { chat: '李四', 号: 2 },
  ])
  emit('user/message', { source: { kind: 'wechat' } })
  assert.equal(state.本轮.get('s').chat, '张三')
  assert.equal(state.本轮兜底.get('s'), '英文拒答')
  assert.equal(state.待回.get('s').length, 1)
  assert.equal(state.待回.get('s')[0].chat, '李四')
})

test('非 wechat 来源不动待回队列', () => {
  const { state, emit } = 微信轮()
  state.待回.set('s', [{ chat: '张三', 号: 1 }])
  emit('user/message', { source: { kind: 'web' } })
  assert.equal(state.待回.get('s').length, 1)
  assert.equal(state.本轮.has('s'), false)
})

test('不带 source 的注入消息不冲掉已有来源', () => {
  const { state, emit } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('user/message', { runtimeContext: true })
  assert.equal(state.轮来源.get('s'), 'wechat')
})

// ---------- assistant/message ----------

test('被打断时清空上一轮与来源', () => {
  const { state, emit } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '半句' } })
  emit('assistant/message', { turn: 1, interrupted: true, message: { content: '' } })
  assert.deepEqual(state.上一轮们.get('s'), state.空轮())
  assert.equal(state.轮来源.has('s'), false)
})

test('占位内容换成轮兜底句', () => {
  const { state, emit } = 微信轮()
  state.本轮兜底.set('s', '英文拒答')
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '（无回复）' } })
  assert.equal(state.上一轮们.get('s').文本, '英文拒答')
})

test('同轮多条消息拼接文本，不后条盖前条', () => {
  const { state, emit } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '第一句' } })
  emit('assistant/message', { turn: 1, message: { content: '第二句' } })
  assert.equal(state.上一轮们.get('s').文本, '第一句\n第二句')
})

test('同轮多条消息拼接图片', () => {
  const { state, emit } = harness()
  emit('user/message', { source: { kind: 'wechat' } })
  state.提取图 = () => ['a.png']
  emit('assistant/message', { turn: 1, message: { content: '一' } })
  state.提取图 = () => ['b.png']
  emit('assistant/message', { turn: 1, message: { content: '二' } })
  同值(state.上一轮们.get('s').图, ['a.png', 'b.png'])
})

test('不同轮的消息不拼接', () => {
  const { state, emit } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '第一轮' } })
  emit('assistant/message', { turn: 2, message: { content: '第二轮' } })
  assert.equal(state.上一轮们.get('s').文本, '第二轮')
})

test('本轮带图为真时不提取模型自吐的图', () => {
  const { state, emit } = harness({ 提取图: () => ['模型图.png'] })
  state.本轮带图.set('s', true)
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '正文' } })
  同值(state.上一轮们.get('s').图, [])
})

// ---------- turn/end：是否发回微信 ----------

test('非微信来源的轮不往微信发', () => {
  const { emit, sent } = harness()
  emit('user/message', { source: { kind: 'web' } })
  emit('assistant/message', { turn: 1, message: { content: '回答' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(sent, [])
})

test('完全没有来源信息时退回唤醒窗口判定', () => {
  const { state, emit, sent } = 微信轮()
  state.轮来源.delete('s')
  state.唤醒时间.set('s', Date.now())
  emit('assistant/message', { turn: 1, message: { content: '回答' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(sent.length, 1)
})

test('唤醒窗口已过且无来源时不发', () => {
  const { state, emit, sent } = 微信轮()
  state.轮来源.delete('s')
  state.唤醒时间.set('s', Date.now() - 700000)
  emit('assistant/message', { turn: 1, message: { content: '回答' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(sent, [])
})

test('完成且有内容时发回微信并记入已发轮', () => {
  const { state, emit, sent } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '回答正文' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0][2], '回答正文')
  assert.equal(state.已发轮.has('s:1'), true)
})

test('同一轮标重复 turn/end 只发一次', () => {
  const { emit, sent } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '回答正文' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(sent.length, 1)
})

test('完成但模型没给内容时回固定道歉句', () => {
  const { emit, sent, 日志 } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0][2], 兜底句)
  assert.ok(日志.some((t) => t.includes('模型没给内容')))
})

test('模型这轮报错时回固定句并轮换会话', () => {
  const { state, emit, sent } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'OTHER' } } })
  assert.equal(sent[0][2], 兜底句)
  assert.equal(state.轮换次数, 1)
})

test('TRANSPORT 失败改回网络波动句（仍按 error 轮换会话）', () => {
  const { state, emit, sent } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT' } } })
  assert.equal(sent[0][2], '网络提示')
  assert.equal(state.轮换次数, 1)
})

test('被中断的轮也要把号走掉，标记为跳过', () => {
  const { emit, sent } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0][2], '')
  assert.equal(sent[0][6], true)
})

test('主动搭话轮按规矩不发微信，只记账', () => {
  const { emit, sent, 日志 } = 微信轮()
  emit('user/message', { source: { kind: 'speak-up' } })
  emit('assistant/message', { turn: 1, message: { content: '自己说的话' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(sent, [])
  assert.ok(日志.some((t) => t.includes('自己搭话的一轮')))
})

// ---------- turn/end：出站内容 ----------

test('参考文件按序号拼在末尾并去重', () => {
  const { state, emit, sent } = 微信轮()
  state.本轮证据.set('s', {
    originalTitles: ['手册A.pdf', '手册B.pdf', '手册A.pdf'],
    originalLinks: ['https://x/a', 'https://x/b', 'https://x/a'],
  })
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '正文' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.match(sent[0][2], /参考文件：\n1、手册A\.pdf\nhttps:\/\/x\/a\n2、手册B\.pdf\nhttps:\/\/x\/b/)
})

test('缺标题或缺链接的条目不进参考文件', () => {
  const { state, emit, sent } = 微信轮()
  state.本轮证据.set('s', {
    originalTitles: ['有标题.pdf', '', '无链接'],
    originalLinks: ['https://x/a', 'https://x/b', ''],
  })
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '正文' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.match(sent[0][2], /1、有标题\.pdf/)
  assert.doesNotMatch(sent[0][2], /无链接/)
})

test('出站清理后只剩兜底句时不配图', () => {
  const { state, emit, sent } = harness({ 出站清理: () => 兜底句, 语义配图: () => ['不该出现.png'] })
  state.本轮命中图路径.set('s', { 本地图: [{ 路径: 'x.png' }], 问句: ['问'] })
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '含来源说明' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  同值(sent[0][3], [])
})

// ---------- turn/end：收尾清理 ----------

test('轮次结束后清空所有轮次状态并抬起工具闸', () => {
  const { state, emit, 工具闸 } = 微信轮()
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '回答' } })
  state.本轮证据.set('s', {})
  state.本轮带图.set('s', true)
  state.本轮命中图路径.set('s', { 本地图: [] })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (const key of ['唤醒时间', '轮来源', '当前说话人', '本轮', '本轮证据', '本轮兜底', '本轮带图', '本轮命中图路径', '微信轮']) {
    assert.equal(state[key].has('s'), false, `${key} 应该被清掉`)
  }
  assert.deepEqual(state.上一轮们.get('s'), state.空轮())
  assert.deepEqual(工具闸, ['s'])
})

test('已发轮超过 300 条时裁剪到最近 300 条', () => {
  const { state, emit } = 微信轮()
  for (let i = 0; i < 305; i++) state.已发轮.add(`旧:${i}`)
  emit('user/message', { source: { kind: 'wechat' } })
  emit('assistant/message', { turn: 1, message: { content: '回答' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(state.已发轮.size, 300)
  assert.equal(state.已发轮.has('旧:0'), false)
  assert.equal(state.已发轮.has('s:1'), true)
})

// ---------- 外提的模块级纯函数（真实实现） ----------

test('提取正文：字符串与数组两种形态都取文本', () => {
  const 提取正文 = 取出模块函数('提取正文')
  assert.equal(提取正文({ content: '直接字符串' }), '直接字符串')
  assert.equal(提取正文({ content: [{ type: 'text', text: '甲' }, { type: 'image' }, { type: 'text', text: '乙' }] }), '甲乙')
  assert.equal(提取正文(null), '')
})

test('摘markdown图：站内与本机图摘出，http 远端图保留原文', () => {
  const 摘markdown图 = 取出模块函数('摘markdown图')
  const r = 摘markdown图('前![a](http://127.0.0.1:8080/x.png)后')
  同值(r.图, ['http://127.0.0.1:8080/x.png'])
  assert.equal(r.文本, '前后')
  const 远 = 摘markdown图('![b](https://example.com/y.png)')
  同值(远.图, [])
})

test('像微信id 与 比版本：边界判定', () => {
  const 像微信id = 取出模块函数('像微信id')
  assert.equal(像微信id('123@chatroom'), true)
  assert.equal(像微信id('wxid_abc'), true)
  assert.equal(像微信id('张三'), false)
  const 比版本 = 取出模块函数('比版本')
  assert.equal(比版本('v1.3.2', '1.3.1'), 1)
  assert.equal(比版本('1.2.0', '1.10.0'), -1)
  assert.equal(比版本('1.3.2', 'v1.3.2'), 0)
})

test('像标识图：扁小 logo 排除，正常配图不误判', () => {
  const 像标识图 = 取出模块函数('像标识图')
  assert.equal(像标识图({ 宽: 183, 高: 62 }, 3039), true)
  assert.equal(像标识图({ 宽: 395, 高: 369 }, 22210), false)
  assert.equal(像标识图({ 宽: 800, 高: 100 }, 50000), false)
  assert.equal(像标识图(null, 3039), false)
})
