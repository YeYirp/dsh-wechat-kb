import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./host.js', import.meta.url), 'utf8')
const eventCode = source.slice(source.indexOf('  function 收到事件('), source.indexOf('  // ---------- Python 那半'))
const refusal = 'Sorry, I could not find anything about that in the knowledge base.'

function harness() {
  const state = {
    Date,
    读配置: () => ({ 默认会话: 's' }),
    会话键: (x) => x,
    记账: () => {},
    空轮: () => ({}),
    摘工具闸: () => {},
    兜底句: '中文兜底',
    取网络句: () => '网络提示',
    唤醒窗口: 600000,
    已发轮: new Set(),
    sent: [],
    rotations: 0,
    提取正文: (x) => x?.content || '',
    摘markdown图: (x) => ({ 文本: x, 图: [] }),
    去掉占位: (x) => (x === '（无回复）' ? '' : x),
    只剩占位: (x) => !x,
    提取图: () => [],
    出站清理: (x) => (x === 'unsafe' ? '中文兜底' : String(x).trim()),
  }
  for (const key of ['主动搭话轮', '轮来源', '待回', '本轮', '本轮兜底', '当前说话人', '上一轮们', '本轮带图', '本轮命中图路径', '唤醒时间', '回给表', '本轮证据', '微信轮']) {
    state[key] = new Map()
  }
  state.取轮兜底 = (key, speaker) => speaker?.refusal || state.本轮兜底.get(key) || state.兜底句
  state.入序 = (...args) => state.sent.push(args)
  state.轮到轮换 = () => { state.rotations += 1 }
  state.待回.set('s', [{ chat: 'test', 号: 1, refusal }])
  state.唤醒时间.set('s', Date.now())
  vm.createContext(state)
  vm.runInContext(eventCode, state)
  const emit = (type, data) => state.收到事件({ id: 's' }, { type, data })
  emit('user/message', { source: { kind: 'wechat' } })
  return { state, emit }
}

for (const [name, content, reason] of [
  ['empty completion', undefined, { kind: 'completed' }],
  ['placeholder', '（无回复）', { kind: 'completed' }],
  ['unsafe answer', 'unsafe', { kind: 'completed' }],
  ['runtime error', undefined, { kind: 'error', error: { code: 'OTHER' } }],
]) {
  test(`target-language refusal for ${name}`, () => {
    const { state, emit } = harness()
    if (content) emit('assistant/message', { turn: 1, message: { content } })
    emit('turn/end', { turn: 1, reason })
    assert.equal(state.sent[0][2], refusal)
    assert.equal(state.本轮兜底.has('s'), false)
  })
}

test('transport error keeps the network message', () => {
  const { state, emit } = harness()
  emit('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT' } } })
  assert.equal(state.sent[0][2], state.取网络句())
})

test('出站不再拼相关视频，参考文件照常拼', () => {
  const { state, emit } = harness()
  state.本轮证据.set('s', {
    videoUrls: ['https://example.com/a.mp4'],
    originalTitles: ['设备手册.pdf'],
    originalLinks: ['https://example.com/manual.pdf'],
  })
  emit('assistant/message', { turn: 1, message: { content: '这是有依据的回答。' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const 出站 = state.sent[0][2]
  assert.match(出站, /这是有依据的回答/)
  assert.doesNotMatch(出站, /相关视频|example\.com\/a\.mp4/)
  assert.match(出站, /参考文件：\n1、设备手册\.pdf\nhttps:\/\/example\.com\/manual\.pdf/)
})

test('命中图与模型自吐的图合并去重后一起发出', () => {
  const { state, emit } = harness()
  // 本轮命中图路径存的是 { 本地图, 选择, 问句 } 对象（见 host.js 里语义配图的调用处）。
  // 语义配图按回答正文挑图，这里让它直接返回命中图里的 a.png。
  state.本轮命中图路径.set('s', {
    本地图: [{ 路径: 'C:\\kb\\uploads\\images\\a.png', 正文: '配图正文' }],
    选择: undefined,
    问句: ['问句'],
  })
  state.语义配图 = () => ['C:\\kb\\uploads\\images\\a.png']
  state.提取图 = () => ['C:\\kb\\uploads\\images\\b.png']
  emit('assistant/message', { turn: 1, message: { content: '答案正文' } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const 出站图 = state.sent[0][3]
  assert.equal([...出站图].join('|'), ['C:\\kb\\uploads\\images\\b.png', 'C:\\kb\\uploads\\images\\a.png'].join('|'))
})

test('模型自己写的预览块和内部标记在出站前清掉', () => {
  const start = source.indexOf('const 清掉预览残留 = (文本) => {')
  const end = source.indexOf('/** 出站前最后一道')
  const 清掉预览残留 = vm.runInNewContext(source.slice(start, end) + '\n清掉预览残留')
  assert.equal(清掉预览残留('正文\n\n预览原件：\n- /api/knowledge/materials/1-a/original'), '正文')
  assert.equal(清掉预览残留('正文\n\n[[KB_USED:1,2]]'), '正文')
  assert.equal(清掉预览残留('正文\n预览原件：这个说法不对\n后面还有正文'), '正文\n预览原件：这个说法不对\n后面还有正文')
})

test('发回微信：强制开场白只加一次、去掉模型自写的 @、群里带艾特', () => {
  const sendCode = source.slice(source.indexOf('  const 发回微信 = ('), source.indexOf('  const 聊天到会话 ='))
  const sent = []
  const prefix = '让每一次连接，都激发新的可能。 您好，我是星动AI助手，很高兴为你解答！\nEvery connection sparks new possibilities. Your HGSTAR AI assistant is here to help!'
  const state = {
    取开场白: () => prefix,
    读配置: () => ({ 总开关: true, 试运行: false }),
    记账: () => {},
    只剩占位: (x) => !x || x === '（无回复）',
    取轮兜底: (key, speaker) => speaker?.refusal || '中文兜底',
    回给表: new Map(),
    像微信id: () => false,
    回给真名: (x) => x,
    新id: () => 'test-id',
    压队列: (x) => sent.push(x),
    掐短: (x) => x,
  }
  vm.createContext(state)
  vm.runInContext(sendCode + '\n globalThis.send = 发回微信', state)
  state.send('s', null, [], { refusal }, 'test')
  state.send('s', '（无回复）', [], { refusal }, 'test')
  state.send('s', prefix + '\n@测试用户 正常回答', [], { 群: true, name: '测试用户' }, 'test')
  assert.deepEqual(sent.slice(0, 2).map((x) => x.text), [prefix + '\n' + refusal, prefix + '\n' + refusal])
  assert.equal(sent[2].text.split(prefix).length - 1, 1)
  assert.ok(!sent[2].text.includes('@测试用户'))
  assert.equal(sent[2].艾特, '测试用户')
})

test('说话人兜底跨轮保留，不被别的语言顶掉', () => {
  const { state, emit } = harness()
  state.当前说话人.set('s', { refusal: 'different language' })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(state.sent[0][2], refusal)
  assert.equal(state.sent[0][4].refusal, refusal)
})
