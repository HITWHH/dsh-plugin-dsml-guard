import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeDsmlCalls } from '../dsml.js'

const TOOLS = ['grep', 'read', 'apply_patch']

test('decodes a complete block with a literal string parameter', () => {
  const text = '<｜DSML｜ calls>\n'
    + '<｜DSML｜ invoke name="grep">\n'
    + '<｜DSML｜ parameter name="pattern" string="true">foo</｜DSML｜ parameter>\n'
    + '</｜DSML｜ invoke>\n'
    + '</｜DSML｜ calls>'
  const result = decodeDsmlCalls(text, TOOLS)
  assert.equal(result.ok, true)
  assert.equal(result.calls.length, 1)
  assert.equal(result.calls[0].name, 'grep')
  assert.ok(result.calls[0].id.startsWith('call_dsml_'))
  assert.ok(result.calls[0].id.endsWith('_0'))
  assert.deepEqual(JSON.parse(result.calls[0].arguments), { pattern: 'foo' })
})

test('decodes string=false parameters as JSON values', () => {
  const text = '<｜DSML｜ calls>\n'
    + '<｜DSML｜ invoke name="grep">\n'
    + '<｜DSML｜ parameter name="limit" string="false">12</｜DSML｜ parameter>\n'
    + '<｜DSML｜ parameter name="flags" string="false">["-n","-i"]</｜DSML｜ parameter>\n'
    + '</｜DSML｜ invoke>\n'
    + '</｜DSML｜ calls>'
  const result = decodeDsmlCalls(text, TOOLS)
  assert.equal(result.ok, true)
  assert.deepEqual(JSON.parse(result.calls[0].arguments), { limit: 12, flags: ['-n', '-i'] })
})

test('decodes multiple invokes with unique ids', () => {
  const text = '<｜DSML｜ calls>\n'
    + '<｜DSML｜ invoke name="grep"><｜DSML｜ parameter name="pattern" string="true">a</｜DSML｜ parameter></｜DSML｜ invoke>\n'
    + '<｜DSML｜ invoke name="read"><｜DSML｜ parameter name="file_path" string="true">b.txt</｜DSML｜ parameter></｜DSML｜ invoke>\n'
    + '</｜DSML｜ calls>'
  const result = decodeDsmlCalls(text, TOOLS)
  assert.equal(result.ok, true)
  assert.deepEqual(result.calls.map(call => call.name), ['grep', 'read'])
  assert.notEqual(result.calls[0].id, result.calls[1].id)
})

test('accepts all documented marker spellings', () => {
  for (const marker of ['｜｜DSML｜｜', '｜DSML｜', '||DSML||', '|DSML|']) {
    const text = `<${marker} calls>\n`
      + `<${marker} invoke name="grep">\n`
      + `<${marker} parameter name="pattern" string="true">x</${marker} parameter>\n`
      + `</${marker} invoke>\n</${marker} calls>`
    assert.equal(decodeDsmlCalls(text, TOOLS).ok, true, marker)
  }
})

test('rejects a tool that is not offered in the request', () => {
  const text = '<｜DSML｜ calls><｜DSML｜ invoke name="secret_tool"></｜DSML｜ invoke></｜DSML｜ calls>'
  assert.equal(decodeDsmlCalls(text, TOOLS).ok, false)
})

test('rejects a parameter without a string attribute', () => {
  const text = '<｜DSML｜ calls><｜DSML｜ invoke name="grep">'
    + '<｜DSML｜ parameter name="pattern">x</｜DSML｜ parameter>'
    + '</｜DSML｜ invoke></｜DSML｜ calls>'
  assert.equal(decodeDsmlCalls(text, TOOLS).ok, false)
})

test('rejects invalid JSON in string=false parameter', () => {
  const text = '<｜DSML｜ calls><｜DSML｜ invoke name="grep">'
    + '<｜DSML｜ parameter name="limit" string="false">{oops</｜DSML｜ parameter>'
    + '</｜DSML｜ invoke></｜DSML｜ calls>'
  assert.equal(decodeDsmlCalls(text, TOOLS).ok, false)
})

test('rejects truncated blocks', () => {
  const text = '<｜DSML｜ calls><｜DSML｜ invoke name="grep">'
    + '<｜DSML｜ parameter name="pattern" string="true">x</｜DSML｜ parameter>'
  assert.equal(decodeDsmlCalls(text, TOOLS).ok, false)
})
