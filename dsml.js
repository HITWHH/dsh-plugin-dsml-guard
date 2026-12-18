/**
 * DSML tool-call decoder for DeepSeek-V4 markup.
 *
 * The syntax follows the DeepSeek-V4 encoding protocol: a `calls` block
 * contains `invoke` tags, which contain `parameter` tags. `string="true"`
 * means the value is literal text; `string="false"` means JSON-encoded data.
 *
 * This module only decodes complete blocks. Anything ambiguous is rejected so
 * the caller can strip the markup and retry the request.
 */

import { randomUUID } from 'node:crypto'

/** All marker spellings seen in gateway leaks, normalized to one token. */
const MARKER = /｜｜DSML｜｜|｜DSML｜|\|\|DSML\|\||\|DSML\|/gu
const CANONICAL = '｜DSML｜'

const CALLS_OPEN = /<\s*｜DSML｜\s*(?:calls|tool_calls)\s*>/u
const CALLS_CLOSE = /<\/\s*｜DSML｜\s*(?:calls|tool_calls)\s*>/u
const INVOKE = /<\s*｜DSML｜\s*invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/\s*｜DSML｜\s*invoke\s*>/gu
const PARAMETER = /<\s*｜DSML｜\s*parameter\s+name="([^"]+)"\s+string="(true|false)"\s*>([\s\S]*?)<\/\s*｜DSML｜\s*parameter\s*>/gu
const ANY_TAG = /<\/?\s*｜DSML｜\s*[^>]*>/gu

/**
 * Decode one complete DSML calls block into structured tool calls.
 *
 * @param text - full text of one stream block.
 * @param offeredTools - tool names declared in the current request.
 * @returns `{ ok: true, calls }` or `{ ok: false, reason }`.
 */
export function decodeDsmlCalls(text, offeredTools = []) {
  if (typeof text !== 'string') return { ok: false, reason: 'no-text' }
  const normalized = text.replace(MARKER, CANONICAL)
  const open = normalized.match(CALLS_OPEN)
  const close = normalized.match(CALLS_CLOSE)
  if (open === null || close === null) return { ok: false, reason: 'no-complete-calls-block' }
  const start = open.index + open[0].length
  const end = close.index
  if (end <= start) return { ok: false, reason: 'empty-calls-block' }
  const body = normalized.slice(start, end)

  // Every tag inside the block must belong to a parsed invoke or parameter.
  const invokes = [...body.matchAll(INVOKE)]
  if (invokes.length === 0) return { ok: false, reason: 'no-invoke' }

  const allowed = new Set(Array.isArray(offeredTools)
    ? offeredTools.filter(name => typeof name === 'string')
    : [])
  const calls = []
  const batchId = randomUUID()

  for (const invoke of invokes) {
    const name = invoke[1]
    if (!allowed.has(name)) return { ok: false, reason: 'tool-not-offered' }
    const inner = invoke[2]
    const parameters = [...inner.matchAll(PARAMETER)]
    // No unresolved DSML tag may remain inside the invoke.
    const consumed = parameters.reduce((length, parameter) => length + parameter[0].length, 0)
    const leftovers = inner.replace(PARAMETER, '')
    if (ANY_TAG.test(leftovers)) return { ok: false, reason: 'unparsed-tag' }
    ANY_TAG.lastIndex = 0
    if (parameters.length === 0 && inner.trim() !== '') return { ok: false, reason: 'unparsed-content' }
    if (consumed === 0 && inner.trim() !== '') return { ok: false, reason: 'unparsed-content' }

    /** @type {Record<string, unknown>} */
    const args = {}
    for (const parameter of parameters) {
      const [, key, stringFlag, raw] = parameter
      if (stringFlag === 'true') {
        args[key] = raw
        continue
      }
      try {
        args[key] = JSON.parse(raw)
      } catch {
        return { ok: false, reason: 'invalid-json-parameter' }
      }
    }
    calls.push({
      // The id prefix lets the Client mark the Conversation turn as converted
      // without adding a new Session event or touching the message history.
      id: `call_dsml_${batchId}_${calls.length}`,
      name,
      arguments: JSON.stringify(args),
    })
  }

  // Anything outside invokes in the calls block must not be a DSML tag.
  const outside = body.replace(INVOKE, '')
  ANY_TAG.lastIndex = 0
  if (ANY_TAG.test(outside)) return { ok: false, reason: 'unparsed-tag' }
  ANY_TAG.lastIndex = 0

  return { ok: true, calls }
}
