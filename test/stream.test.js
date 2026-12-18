import test from 'node:test'
import assert from 'node:assert/strict'
import { containsDsmlTag, emptyResponseFinish, filterStream, looksLikeLeakedCall, normalizeAsyncIterable } from '../stream.js'

/** Collect an async iterable into an array. */
async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

/** Build a minimal chunk source from an array. */
async function* sourceOf(chunks) {
  for (const chunk of chunks) yield chunk
}

test('recognizes every documented marker spelling in tag-shaped markup', () => {
  for (const marker of ['｜｜DSML｜｜', '｜DSML｜', '||DSML||', '|DSML|']) {
    assert.equal(containsDsmlTag(`</${marker} invoke>`), true, marker)
  }
})

test('does not treat a bare DSML mention as a tag', () => {
  assert.equal(containsDsmlTag('We discuss DSML in this reply.'), false)
})

test('does not treat a code example mentioning DSML as a leaked call', () => {
  const text = '你好！了解。DSML 一般指 DeepSeek Markup Language，形如：\n\n```text\n<｜DSML｜function_calls>\n```\n'
  assert.equal(looksLikeLeakedCall(text), false)
})

test('passes through an answer that explains DSML with a code example', async () => {
  const finish = { type: 'finish', reason: { kind: 'stop' } }
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '你好！了解。DSML 是工具调用标记格式，例如：\n\n```text\n<｜DSML｜function_calls>\n' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    finish,
  ]
  const out = await collect(filterStream(sourceOf(chunks), { tools: ['web_search'] }))
  assert.deepEqual(out[out.length - 1], finish)
  assert.equal(out.some(chunk => chunk.type === 'text-delta' && chunk.text.includes('DSML')), true)
})

test('passes a clean stream through unchanged', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello world.' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello world.' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  assert.deepEqual(out, chunks)
})

test('drops a tag-only block and emits a retryable finish', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '</｜｜DSML｜｜ invoke>' },
    { type: 'text-delta', index: 0, text: '\n</｜｜DSML｜｜ calls>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'leak' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  assert.equal(out.some(chunk => chunk.type === 'text-delta' && chunk.text.includes('DSML')), false)
  assert.deepEqual(out[out.length - 1], emptyResponseFinish('EMPTY_RESPONSE'))
})

test('keeps prose but strips a trailing tag when no tool call exists', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Let me check the log first. This paragraph is long enough to stream before the trailing markup arrives. ' },
    { type: 'text-delta', index: 0, text: '</｜DSML｜ invoke>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  const text = out.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text.includes('DSML'), false)
  assert.ok(text.includes('Let me check'))
  assert.deepEqual(out[out.length - 1], emptyResponseFinish('EMPTY_RESPONSE'))
})

test('keeps a real tool-call finish while stripping leaked markup', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '</｜DSML｜ calls>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'c1', name: 'grep', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c1', name: 'grep', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  assert.deepEqual(out[out.length - 1].reason, { kind: 'tool-calls' })
  assert.equal(out.some(chunk => chunk.type === 'tool-call-delta' && chunk.name === 'grep'), true)
  assert.equal(out.some(chunk => chunk.type === 'text-delta' && chunk.text.includes('DSML')), false)
})

test('observeOnly passes every chunk through', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '</｜DSML｜ calls>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'leak' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const decisions = []
  const out = await collect(filterStream(sourceOf(chunks), {
    observeOnly: true,
    onDecision: decision => decisions.push(decision),
  }))
  assert.deepEqual(out, chunks)
  assert.equal(decisions[0].contaminated, true)
  assert.equal(decisions[0].emitted, 'observe')
})

test('detects a tag split across text deltas', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '</｜DSML｜ invoke' },
    { type: 'text-delta', index: 0, text: '>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'leak' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  assert.deepEqual(out[out.length - 1], emptyResponseFinish('EMPTY_RESPONSE'))
})

test('normalizes a Promise-wrapped async iterable from next()', async () => {
  const source = await normalizeAsyncIterable(Promise.resolve(sourceOf([{ type: 'finish', reason: { kind: 'stop' } }])))
  const out = await collect(source)
  assert.deepEqual(out, [{ type: 'finish', reason: { kind: 'stop' } }])
})

test('normalizes a synchronous iterable from next()', async () => {
  const source = await normalizeAsyncIterable([{ type: 'finish', reason: { kind: 'stop' } }])
  const out = await collect(source)
  assert.deepEqual(out, [{ type: 'finish', reason: { kind: 'stop' } }])
})

test('never emits an unfinished tag fragment', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello world. </｜DSML｜ pa' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  const text = out.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text.includes('<'), false)
})

test('strips a DSML block delivered as reasoning deltas', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'Let me inspect the file first.\n\n' },
    { type: 'reasoning-delta', index: 0, text: '<｜DSML｜ calls>\n<｜DSML｜ invoke name="read">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'leak' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks)))
  const reasoning = out.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
  assert.equal(reasoning.includes('DSML'), false)
  assert.deepEqual(out[out.length - 1], emptyResponseFinish('EMPTY_RESPONSE'))
})

test('recovers a complete DSML block into structured tool calls', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '<｜DSML｜ calls>\n<｜DSML｜ invoke name="grep">' },
    { type: 'text-delta', index: 0, text: '<｜DSML｜ parameter name="pattern" string="true">foo</｜DSML｜ parameter>' },
    { type: 'text-delta', index: 0, text: '</｜DSML｜ invoke>\n</｜DSML｜ calls>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const decisions = []
  const out = await collect(filterStream(sourceOf(chunks), {
    tools: ['grep'],
    onDecision: decision => decisions.push(decision),
  }))
  const calls = out.filter(chunk => chunk.type === 'tool-call-delta')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'grep')
  assert.deepEqual(JSON.parse(calls[0].argumentsDelta), { pattern: 'foo' })
  assert.deepEqual(out[out.length - 1].reason, { kind: 'tool-calls' })
  assert.equal(decisions[0].emitted, 'recovered')
})

test('retries a complete block whose tool name is not offered', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '<｜DSML｜ calls><｜DSML｜ invoke name="secret"></｜DSML｜ invoke></｜DSML｜ calls>' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await collect(filterStream(sourceOf(chunks), { tools: ['grep'] }))
  assert.deepEqual(out[out.length - 1], emptyResponseFinish('EMPTY_RESPONSE'))
})
