import test from 'node:test'
import assert from 'node:assert/strict'

let definition
globalThis.window = {
  __ModuleLoader__: {
    load(value) {
      definition = value
    },
  },
}
await import('../client.js')

const React = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
}

function mountClient() {
  const module = definition.factory(name => {
    if (name === 'react') return React
    throw new Error(`unexpected module: ${name}`)
  })
  const captured = { conversationDefinition: undefined, slot: undefined, renderer: undefined }
  const dictionaries = {}
  const ctx = {
    effect(fn) {
      fn()
    },
    locale: {
      register(namespace, values) {
        dictionaries[namespace] = values
      },
      bind(namespace) {
        return key => dictionaries[namespace].zh[key] ?? key
      },
    },
    uiConversation: {
      events: {
        register(value) {
          captured.conversationDefinition = value
          return () => {}
        },
      },
    },
    slots: {
      inject(_name, callback) {
        callback()
      },
      register(options, component) {
        captured.slot = options
        captured.renderer = component
      },
    },
  }
  module.apply(ctx)
  return { module, captured, dictionaries }
}

const callEvent = callId => ({ type: 'tool/call', seq: 42, data: { callId, name: 'read', arguments: '{}' } })

test('registers an inline Chat node renderer for converted DSML blocks', () => {
  const { captured } = mountClient()
  assert.equal(captured.slot.name, 'conversation.chat.node')
  assert.equal(captured.slot.key, 'dsml-converted')
  assert.equal(captured.conversationDefinition.kind, 'dsml-converted')
  assert.equal(captured.conversationDefinition.target, 'chat')
})

test('the definition matches only the first synthesized call of a conversion', () => {
  const { captured } = mountClient()
  const definition = captured.conversationDefinition
  assert.deepEqual(definition.match(callEvent('call_dsml_abc_0')), { id: 'call_dsml_abc_0', role: 'start' })
  assert.equal(definition.match(callEvent('call_dsml_abc_1')), null)
  assert.equal(definition.match(callEvent('call_ordinary')), null)
  assert.equal(definition.match({ type: 'assistant/message' }), null)
})

test('the conversion node is anchored at the tool/call event', () => {
  const { captured } = mountClient()
  const definition = captured.conversationDefinition
  const context = {
    key: 'ctx-1',
    id: 'call_dsml_abc_0',
    state: {},
    start: {
      event: { type: 'tool/call', seq: 42, data: { callId: 'call_dsml_abc_0' } },
      location: { kind: 'step', step: { turn: 2, step: 3 } },
    },
  }
  const node = definition.buildViewNode(context)
  assert.equal(node.kind, 'dsml-converted')
  assert.equal(node.target, 'chat')
  assert.equal(node.anchorSeq, 42)
  assert.equal(node.visibility, 'visible')
  assert.deepEqual(node.location, context.start.location)
})

test('the renderer displays the localized DSML converted marker', () => {
  const { captured, dictionaries } = mountClient()
  assert.ok(dictionaries.dsmlGuard.zh.converted === 'DSML已转换')
  const element = captured.renderer({})
  assert.equal(JSON.stringify(element).includes('DSML已转换'), true)
})
