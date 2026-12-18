/**
 * DSML 恢复守卫 — Host-only mitigation for gateway-leaked DSML markup.
 *
 * The plugin wraps `llm/stream` for target routes. It removes text chunks that
 * contain leaked DSML control tags before they enter the session log, and
 * replaces a terminal stop with a retryable EMPTY_RESPONSE when the response
 * carries no structured tool call. It never parses or executes the markup.
 */

import z from '@deepseek-ai/schemastery'
import { filterStream, normalizeAsyncIterable } from './stream.js'

export const name = 'dsml-guard'

export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('Master switch. When false the plugin leaves every model request untouched.'),
  providers: z.array(z.string()).default(['opencode-go'])
    .description('Exact provider ids in scope. Leave empty to disable provider filtering (not recommended).'),
  models: z.array(z.string()).default(['opencode-go/deepseek-v4.1-flash'])
    .description('Exact provider/model routes in scope, e.g. opencode-go/deepseek-v4.1-flash.'),
  responseModels: z.array(z.string()).default(['deepseek-v4.1-flash'])
    .description('Exact adapter responseModel ids accepted when the route is in `providers`. Never matches by substring.'),
  streamRecoveryEnabled: z.boolean().default(true)
    .description('Enable the llm/stream markup filter. It strips leaked DSML text and retries a clean request when no structured tool call exists.'),
  streamObserveOnly: z.boolean().default(false)
    .description('Only log stream-level detections without changing any chunk.'),
  streamTailHold: z.number().min(16).max(128).step(1).default(16)
    .description('Characters held back at the end of each text block so split tags cannot escape.'),
  streamDecodeLimit: z.number().min(1024).max(4194304).step(1).default(2097152)
    .description('Maximum characters kept per block while deciding whether a complete DSML call can be decoded.'),
  streamFailureCode: z.string().default('EMPTY_RESPONSE')
    .description('Retryable failure code emitted when a contaminated response has no tool call.'),
})

/**
 * Read a config field that may be a plain value or a volatile reference.
 * @param value - the configured value.
 * @param fallback - value used when the field is unusable.
 * @returns the current plain value.
 */
function current(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      const plain = value.get()
      return plain === undefined || plain === null ? fallback : plain
    } catch {
      return fallback
    }
  }
  return value === undefined || value === null ? fallback : value
}

/**
 * Normalize a configured string list.
 * @param raw - configured array.
 * @returns trimmed non-empty strings.
 */
function stringSet(raw) {
  const values = current(raw, [])
  if (!Array.isArray(values)) return new Set()
  return new Set(values.filter(value => typeof value === 'string' && value.trim() !== '').map(value => value.trim()))
}

/**
 * Read the replayed responseModel when the adapter supplies one.
 * @param source - assistant message source.
 * @returns the exact responseModel string, or undefined.
 */
function responseModelOf(source) {
  const replay = source?.replayState
  const candidates = [replay?.response, replay?.blocks?.[0]?.response]
  for (const candidate of candidates) {
    if (candidate !== null && typeof candidate === 'object' && typeof candidate.responseModel === 'string') {
      return candidate.responseModel
    }
  }
  return undefined
}

/**
 * Whether one route is in scope. Matching is exact; no substring matching.
 * @param source - object carrying provider and model.
 * @param providers - configured provider set.
 * @param models - configured full-route set.
 * @param responseModels - configured responseModel set.
 * @returns whether the route is in scope.
 */
function inScope(source, providers, models, responseModels) {
  const provider = typeof source?.provider === 'string' ? source.provider : ''
  const model = typeof source?.model === 'string' ? source.model : ''
  if (providers.size === 0) return true
  if (!providers.has(provider)) return false
  if (models.has(model)) return true
  const responseModel = responseModelOf(source)
  return responseModel !== undefined && responseModels.has(responseModel)
}

export function apply(ctx, config) {
  ctx.on('llm/stream', (options, next) => {
    if (current(config.enabled, true) !== true) return next()
    if (current(config.streamRecoveryEnabled, true) !== true) return next()
    const providers = stringSet(config.providers)
    const models = stringSet(config.models)
    const responseModels = stringSet(config.responseModels)
    const provider = typeof options?.provider === 'string' ? options.provider : ''
    const model = typeof options?.model === 'string' ? options.model : ''
    if (!inScope({ provider, model }, providers, models, responseModels)) return next()

    return (async function* filtered() {
      const source = await normalizeAsyncIterable(next())
      try {
        yield* filterStream(source, {
          tailHold: current(config.streamTailHold, 16),
          decodeLimit: current(config.streamDecodeLimit, 65536),
          tools: options?.tools?.map(tool => tool?.name).filter(name => typeof name === 'string'),
          observeOnly: current(config.streamObserveOnly, false) === true,
          failureCode: current(config.streamFailureCode, 'EMPTY_RESPONSE'),
          onDecision: decision => {
            ctx.logger.info(`dsml-guard: stream ${decision.emitted} (contaminated=${decision.contaminated}, toolCall=${decision.toolCall}) for ${provider}/${model}`)
          },
        })
      } catch (error) {
        // The guard must never break a model request.
        ctx.logger.warn(`dsml-guard: stream filter failed, passing through: ${String(error)}`)
        for await (const chunk of source) yield chunk
      }
    })()
  })
}
