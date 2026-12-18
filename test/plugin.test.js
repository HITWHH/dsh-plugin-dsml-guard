import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

/** Minimal context that records one event listener. */
function contextWithListener() {
  const listeners = {}
  return {
    listeners,
    on(name, listener) {
      listeners[name] = listener
      return () => { delete listeners[name] }
    },
    logger: { info() {}, warn() {} },
  }
}

/** Config accepted by apply(). */
function configOf(overrides = {}) {
  return {
    enabled: true,
    providers: ['opencode-go'],
    models: ['opencode-go/deepseek-v4.1-flash'],
    responseModels: ['deepseek-v4.1-flash'],
    streamRecoveryEnabled: true,
    streamObserveOnly: false,
    streamTailHold: 16,
    streamDecodeLimit: 2097152,
    streamFailureCode: 'EMPTY_RESPONSE',
    ...overrides,
  }
}

/** Async chunk source. */
async function* sourceOf(chunks) {
  for (const chunk of chunks) yield chunk
}

test('llm/stream listener returns an async iterable, not a generator function', async () => {
  const ctx = contextWithListener()
  apply(ctx, configOf())
  const listener = ctx.listeners['llm/stream']
  assert.equal(typeof listener, 'function')

  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello.' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello.' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const result = listener(
    { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash' },
    () => sourceOf(chunks),
  )
  assert.equal(typeof result[Symbol.asyncIterator], 'function')
  const out = []
  for await (const chunk of result) out.push(chunk)
  assert.deepEqual(out, chunks)
})

test('disabled stream recovery returns the original stream directly', async () => {
  const ctx = contextWithListener()
  apply(ctx, configOf({ streamRecoveryEnabled: false }))
  const chunks = [{ type: 'finish', reason: { kind: 'stop' } }]
  const result = ctx.listeners['llm/stream'](
    { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash' },
    () => sourceOf(chunks),
  )
  const out = []
  for await (const chunk of result) out.push(chunk)
  assert.deepEqual(out, chunks)
})
