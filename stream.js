/**
 * Stream-level DSML markup filter for the recovery guard.
 *
 * Complete DSML calls blocks are decoded into structured tool-call chunks.
 * Ambiguous or truncated markup is stripped, and the terminal finish becomes
 * a retryable EMPTY_RESPONSE so the agent loop re-runs the step.
 */

import { decodeDsmlCalls } from './dsml.js'

/** Marker spellings observed in gateway leaks. */
const MARKERS = ['｜｜DSML｜｜', '｜DSML｜', '||DSML||', '|DSML|']

/** DSML tag: `<[/]MARKER kind ...>` with a known control kind. */
const TAG = new RegExp(
  `<\\s*\\/?\\s*(?:${MARKERS.map(marker => marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`
  + '\\s*(?:calls|invoke|parameter)\\b[^>]*>',
  'u',
)

/** Tail held back so a tag split across deltas cannot escape. */
export const DEFAULT_TAIL_HOLD = 16

/** Default cap for the in-memory copy used to decode one block. */
export const DEFAULT_DECODE_LIMIT = 65536

/**
 * Compute how much of one accumulated text block is safe to emit.
 * A trailing `<` or an unfinished `<...` fragment is held back even when it
 * extends past the fixed tail window.
 *
 * @param text - accumulated text of one block.
 * @param tailHold - minimum characters held at the end.
 * @returns the number of leading characters safe to emit.
 */
function safePrefixLength(text, tailHold) {
  let keep = text.length - tailHold
  if (keep <= 0) return 0
  const lastOpen = text.lastIndexOf('<')
  if (lastOpen < 0) return keep
  const fragment = text.slice(lastOpen)
  if (lastOpen >= keep || !fragment.includes('>')) return lastOpen
  return keep
}

/**
 * Whether text ends with a tag-like fragment that never closed.
 * @param text - accumulated block text.
 * @returns whether an unfinished `<...` remains.
 */
function hasUnfinishedTagFragment(text) {
  const lastOpen = text.lastIndexOf('<')
  return lastOpen >= 0 && !text.slice(lastOpen).includes('>')
}

/**
 * Whether one text fragment contains a DSML control tag.
 *
 * A bare mention of DSML is not enough: the marker must be inside a
 * tag-shaped construct with a known control kind.
 *
 * @param text - accumulated text of one text block.
 * @returns whether a leaked control tag is present.
 */
export function containsDsmlTag(text) {
  return typeof text === 'string' && TAG.test(text)
}

/**
 * Whether text shows a tool-call-shaped DSML leak, not merely a mention.
 * Code fences and inline code are removed first: explanations and examples
 * legitimately contain DSML tag names and must pass through untouched.
 *
 * @param text - accumulated block text.
 * @returns whether the text has a structural leak signature.
 */
export function looksLikeLeakedCall(text) {
  if (typeof text !== 'string' || text === '') return false
  const prose = text
    .replace(/```[\s\S]*?```/gu, '')
    .replace(/`[^`\n]*`/gu, '')
    .replace(/<\s*\/?\s*(?:｜｜DSML｜｜|｜DSML｜|\|\|DSML\|\||\|DSML\|)\s*function_calls\b[^>]*>/gu, '')
  if (!containsDsmlTag(prose)) return false
  const tags = [...prose.matchAll(/<\s*(\/?)\s*｜DSML｜\s*(calls|tool_calls|invoke|parameter)\b[^>]*>/gu)]
    .map(match => ({ closing: match[1] === '/', kind: match[2] }))
  const hasCalls = tags.some(tag => !tag.closing && (tag.kind === 'calls' || tag.kind === 'tool_calls'))
  const hasEndClose = tags.some(tag => tag.closing && (tag.kind === 'calls' || tag.kind === 'tool_calls'))
  const hasInvoke = tags.some(tag => tag.kind === 'invoke')
  const hasParameter = tags.some(tag => tag.kind === 'parameter')
  // Complete block: opener + invoke/parameter. Truncated tail: closing tags
  // at the end with no opener at all.
  return (hasCalls && (hasInvoke || hasParameter)) || (!hasCalls && hasEndClose && (hasInvoke || hasParameter))
}

/**
 * Whether text contains any DSML tag outside code examples, including an
 * unfinished fragment. Used for suppressing text before a final decision.
 * @param text - accumulated block text.
 * @returns whether any structural DSML fragment is present.
 */
function hasDsmlFragment(text) {
  if (typeof text !== 'string' || text === '') return false
  const prose = text
    .replace(/```[\s\S]*?```/gu, '')
    .replace(/`[^`\n]*`/gu, '')
    .replace(/<\s*\/?\s*(?:｜｜DSML｜｜|｜DSML｜|\|\|DSML\|\||\|DSML\|)\s*function_calls\b[^>]*>/gu, '')
    // A tag split across chunks is not evidence until it closes.
    .replace(/<\s*\/?\s*(?:｜｜DSML｜｜|｜DSML｜|\|\|DSML\|\||\|DSML\|)[^>]*$/gu, '')
  return containsDsmlTag(prose)
    || /<\s*\/?\s*｜DSML｜\s*[^>]*$/u.test(prose)
}

/**
 * Whether a calls-block opener exists outside code examples.
 * @param text - accumulated block text.
 * @returns whether a structural calls block was opened.
 */
function hasCallsOpener(text) {
  if (typeof text !== 'string') return false
  const prose = text
    .replace(/```[\s\S]*?```/gu, '')
    .replace(/`[^`\n]*`/gu, '')
    .replace(/<\s*\/?\s*(?:｜｜DSML｜｜|｜DSML｜|\|\|DSML\|\||\|DSML\|)\s*function_calls\b[^>]*>/gu, '')
  return /<\s*｜DSML｜\s*(?:calls|tool_calls)\b/u.test(prose)
}

/**
 * Build the retryable terminal finish used when a leaked block had no tool call.
 * @param code - configured failure code.
 * @returns a `finish` StreamChunk that routes to `agent/request-error`.
 */
export function emptyResponseFinish(code = 'EMPTY_RESPONSE') {
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: typeof code === 'string' && code !== '' ? code : 'EMPTY_RESPONSE',
        message: 'DSML control markup leaked into text; the response was discarded before commit',
      },
    },
  }
}

/**
 * Normalize whatever a waterfall `next()` produced into an async iterable.
 * Some compositions hand back a Promise or a synchronous iterable; both are
 * valid inputs for `for await`, but neither can be used with bare `yield*`.
 *
 * @param input - value returned by `next()`.
 * @returns an async iterable over the same chunks.
 */
export async function normalizeAsyncIterable(input) {
  const resolved = input !== null && typeof input === 'object' && typeof input.then === 'function'
    ? await input
    : input
  if (resolved !== null && typeof resolved === 'object' && typeof resolved[Symbol.asyncIterator] === 'function') {
    return resolved
  }
  if (resolved !== null && typeof resolved === 'object' && typeof resolved[Symbol.iterator] === 'function') {
    return async function* fromSync() {
      yield* resolved
    }()
  }
  throw new TypeError('dsml-guard: llm/stream next() did not return an iterable')
}

/**
 * Filter one model stream.
 *
 * Normal text is emitted as soon as it is safe: every text delta keeps only a
 * short tail buffered so a tag split across deltas cannot escape. Once a tag
 * is seen, that text block's remaining deltas and its block-end are dropped.
 * If the response also carries a structured tool call, the original finish is
 * kept; otherwise a retryable EMPTY_RESPONSE finish is emitted.
 *
 * @param source - the adapter's async chunk iterable.
 * @param options - filter settings.
 * @param options.tailHold - characters held back at the end of each text block.
 * @param options.observeOnly - pass every chunk through, only report decisions.
 * @param options.failureCode - code used for the retryable terminal failure.
 * @param options.tools - tool names declared in the current request.
 * @param options.decodeLimit - maximum characters kept for decoding one block.
 * @param options.onDecision - called once with the final decision.
 * @returns the filtered async chunk iterable.
 */
export async function* filterStream(source, options = {}) {
  const tailHold = Number.isInteger(options.tailHold) && options.tailHold >= 16
    ? options.tailHold
    : DEFAULT_TAIL_HOLD
  const observeOnly = options.observeOnly === true
  const onDecision = typeof options.onDecision === 'function' ? options.onDecision : () => {}
  const failureCode = options.failureCode
  const offeredTools = Array.isArray(options.tools) ? options.tools : []
  const decodeLimit = Number.isInteger(options.decodeLimit) && options.decodeLimit >= 1024
    ? options.decodeLimit
    : DEFAULT_DECODE_LIMIT

  /** @type {Map<number, { buffer: string, full: string, overflow: boolean, deltaType: string, contaminated: boolean, done: boolean }>} */
  const blocks = new Map()
  let terminal = undefined
  let sawToolCall = false
  let maxIndex = -1

  /** Read or create the state for one block index. */
  function stateOf(index) {
    let state = blocks.get(index)
    if (state === undefined) {
      state = { buffer: '', full: '', overflow: false, deltaType: 'text-delta', contaminated: false, done: false }
      blocks.set(index, state)
    }
    return state
  }

  for await (const chunk of source) {
    if (typeof chunk.index === 'number') maxIndex = Math.max(maxIndex, chunk.index)
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const state = stateOf(chunk.index)
      if (!state.done) {
        state.deltaType = chunk.type
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        state.buffer += text
        if (state.full.length + text.length <= decodeLimit) state.full += text
        else state.overflow = true
        // Check the whole block, not just the retained tail: a tag is only
        // trustworthy once the full block is known. This avoids treating a
        // harmless fragment as a leak while it is still streaming.
        if (looksLikeLeakedCall(state.full) || hasDsmlFragment(state.buffer)) state.contaminated = true
        if (observeOnly) {
          yield chunk
        } else if (!state.contaminated) {
          const keep = safePrefixLength(state.buffer, tailHold)
          if (keep > 0) {
            yield { ...chunk, text: state.buffer.slice(0, keep) }
            state.buffer = state.buffer.slice(keep)
          }
        }
      } else if (observeOnly) {
        yield chunk
      }
      continue
    }

    if (chunk.type === 'block-end') {
      const state = stateOf(chunk.index)
      if (hasCallsOpener(state.full) && hasUnfinishedTagFragment(state.buffer)) state.contaminated = true
      if (observeOnly) {
        yield chunk
      } else if (!state.contaminated) {
        const keep = safePrefixLength(state.buffer, 0)
        if (keep > 0) yield { type: state.deltaType, index: chunk.index, text: state.buffer.slice(0, keep) }
        state.buffer = ''
        yield chunk
      }
      state.done = true
      continue
    }

    if (chunk.type === 'finish') {
      terminal = chunk
      continue
    }

    if (chunk.type === 'tool-call-delta') sawToolCall = true
    yield chunk
  }

  // Flush any text block whose adapter omitted block-end.
  for (const [index, state] of blocks) {
    if (hasCallsOpener(state.full) && hasUnfinishedTagFragment(state.buffer)) state.contaminated = true
    if (!observeOnly && !state.done && !state.contaminated && state.buffer !== '') {
      const keep = safePrefixLength(state.buffer, 0)
      if (keep > 0) yield { type: state.deltaType, index, text: state.buffer.slice(0, keep) }
    }
    state.buffer = ''
  }

  const contaminated = [...blocks.values()].some(state => state.contaminated)
  if (!contaminated) {
    onDecision({ contaminated: false, emitted: 'passthrough', toolCall: sawToolCall, recovered: 0 })
    if (terminal !== undefined) yield terminal
    return
  }

  const toolCalls = sawToolCall || terminal?.reason?.kind === 'tool-calls'
  if (observeOnly) {
    onDecision({ contaminated: true, emitted: 'observe', toolCall: toolCalls, recovered: 0 })
    if (terminal !== undefined) yield terminal
    return
  }

  if (toolCalls) {
    // A real structured call already exists: strip markup, never duplicate.
    onDecision({ contaminated: true, emitted: 'strip', toolCall: true, recovered: 0 })
    if (terminal !== undefined) yield terminal
    return
  }

  const candidates = [...blocks.values()].filter(state => state.contaminated)
  const decoded = candidates.length === 1 && !candidates[0].overflow
    ? decodeDsmlCalls(candidates[0].full, offeredTools)
    : { ok: false, reason: 'multiple-or-oversized-blocks' }

  if (decoded.ok) {
    for (const call of decoded.calls) {
      const index = ++maxIndex
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
      yield { type: 'block-end', index, block: { type: 'tool-call', ...call } }
    }
    onDecision({ contaminated: true, emitted: 'recovered', toolCall: true, recovered: decoded.calls.length })
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
    return
  }

  onDecision({ contaminated: true, emitted: 'retry', toolCall: false, recovered: 0, reason: decoded.reason })
  yield emptyResponseFinish(failureCode)
}
