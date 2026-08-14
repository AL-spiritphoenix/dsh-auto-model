/**
 * "Auto" model selection: a standalone router that resolves a virtual `auto`
 * model id to a concrete fast or slow model once per turn, via a classifier
 * call. Ships as a plain-JS bundle so it installs from GitHub without a build
 * step; it uses only shipped core APIs and runs against an unmodified
 * deepseek-harness.
 *
 * The virtual model is advertised by registering its OWN provider route
 * (`deepseek-auto`), whose `listModels()` returns the `auto` entry at runtime.
 * That keeps the entry independent of `llm-deepseek`'s `models` config — which
 * the user's settings document can override — so the option is install-and-go.
 *
 * The plugin rewrites `deepseek-auto/auto` to a concrete `provider/model` on the
 * root `agent/request` waterfall, which runs outside the per-agent
 * `installModelSelection` listener. The rewritten model is what the loop logs
 * in the request header.
 */
import Schema from '@deepseek-ai/schemastery'
import { BlockAssembler, createUserMessage, deepFreeze } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'

export const name = 'auto-model'
export const inject = ['llm']

const AUTO_PROVIDER_ID = 'deepseek-auto'
const DEFAULT_PROVIDER = 'deepseek-official'
const DEFAULT_MODEL = 'auto'
const DEFAULT_PROVIDER_NAME = 'DeepSeek(Auto)'
const DEFAULT_NAME = 'Auto'
const DEFAULT_DESCRIPTION = 'Routes each turn to Flash or Pro by task complexity'
const DEFAULT_FAST_MODEL = 'deepseek-v4-flash'
const DEFAULT_SLOW_MODEL = 'deepseek-v4-pro'
const DEFAULT_CLASSIFIER_MAX_TOKENS = 16
const DEFAULT_CLASSIFIER_TIMEOUT_MS = 10_000
const DEFAULT_CONTEXT_BUDGET_CHARS = 4_000
const CLASSIFIER_TIMEOUT_CODE = 'AUTO_MODEL_TIMEOUT'
const PLUGIN_ID = 'auto-model'

const DEFAULT_CLASSIFIER_PROMPT =
  'Classify the following task as exactly one token: SIMPLE or COMPLEX.\n'
  + 'SIMPLE: a short factual answer, a small single-file edit, a lookup, or a one-line explanation.\n'
  + 'COMPLEX: multi-step reasoning, debugging, planning, multi-file changes, architecture, or long-form generation.\n'
  + 'Reply with only SIMPLE or COMPLEX.'

export const Config = Schema.object({
  provider: Schema.string().default(DEFAULT_PROVIDER),
  model: Schema.string().default(DEFAULT_MODEL),
  providerName: Schema.string().default(DEFAULT_PROVIDER_NAME),
  name: Schema.string().default(DEFAULT_NAME),
  description: Schema.string().default(DEFAULT_DESCRIPTION),
  fastModel: Schema.string().default(DEFAULT_FAST_MODEL),
  slowModel: Schema.string().default(DEFAULT_SLOW_MODEL),
  classifierModel: Schema.string(),
  classifierPrompt: Schema.string().default(DEFAULT_CLASSIFIER_PROMPT),
  classifierMaxTokens: Schema.number().default(DEFAULT_CLASSIFIER_MAX_TOKENS),
  classifierTimeoutMs: Schema.number().default(DEFAULT_CLASSIFIER_TIMEOUT_MS),
  contextBudgetChars: Schema.number().default(DEFAULT_CONTEXT_BUDGET_CHARS),
  onClassifierError: Schema.union(['fast', 'slow']).default('slow'),
})

export function apply(ctx, config) {
  const cfg = resolveConfig(config)

  // Advertise the virtual model through its own provider route. This is the
  // modlens-style pattern: the directory entry is generated at runtime here,
  // never read from `llm-deepseek.models`, so no settings override can hide it.
  ctx.llm.registerAdapter([AUTO_PROVIDER_ID], {
    providerInfo(provider) {
      return { id: provider, name: cfg.providerName }
    },
    providerRetryPolicy() {
      return undefined
    },
    async listModels() {
      return [{
        provider: AUTO_PROVIDER_ID,
        id: cfg.model,
        name: cfg.name,
        description: cfg.description,
      }]
    },
    async resolveModel(_provider, model) {
      return {
        provider: AUTO_PROVIDER_ID,
        id: model,
        name: cfg.name,
        inputModalities: ['text'],
      }
    },
    stream() {
      throw new Error('auto-model: the virtual "auto" model must be routed before dispatch')
    },
  })

  const routing = new WeakMap()
  ctx.on('agent/request', async (payload, next) => {
    const resolved = await next()
    // Route by model id only: `auto` is a virtual id that must never be
    // dispatched, whichever provider carried it (the selector route, or a
    // settings-supplied default such as deepseek-official/auto).
    if (resolved.model !== cfg.model) return resolved

    const agent = payload.agent
    const cached = routing.get(agent)
    if (cached !== undefined && cached.turn === payload.turn) {
      return { ...resolved, provider: cfg.provider, model: cached.model }
    }

    let target
    try {
      target = await classify(ctx, cfg, agent, payload.signal)
    } catch (error) {
      ctx.logger.warn('auto-model: classifier failed; using onClassifierError fallback')
      ctx.logger.warn(error)
      target = cfg.onClassifierError === 'fast' ? cfg.fastModel : cfg.slowModel
    }
    routing.set(agent, { turn: payload.turn, model: target })
    return { ...resolved, provider: cfg.provider, model: target }
  })
}

/** Resolve defaults and reject a degenerate routing configuration at load. */
function resolveConfig(raw) {
  const provider = raw.provider ?? DEFAULT_PROVIDER
  const model = raw.model ?? DEFAULT_MODEL
  const providerName = raw.providerName ?? DEFAULT_PROVIDER_NAME
  const name = raw.name ?? DEFAULT_NAME
  const description = raw.description ?? DEFAULT_DESCRIPTION
  const fastModel = raw.fastModel ?? DEFAULT_FAST_MODEL
  const slowModel = raw.slowModel ?? DEFAULT_SLOW_MODEL
  const classifierModel = raw.classifierModel ?? fastModel
  const classifierMaxTokens = raw.classifierMaxTokens ?? DEFAULT_CLASSIFIER_MAX_TOKENS
  const classifierTimeoutMs = raw.classifierTimeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS
  const contextBudgetChars = raw.contextBudgetChars ?? DEFAULT_CONTEXT_BUDGET_CHARS
  if (provider.length === 0) throw new Error('auto-model: provider must be non-empty')
  if (model.length === 0) throw new Error('auto-model: model must be non-empty')
  if (providerName.length === 0) throw new Error('auto-model: providerName must be non-empty')
  if (name.length === 0) throw new Error('auto-model: name must be non-empty')
  if (fastModel === slowModel) throw new Error('auto-model: fastModel and slowModel must be distinct')
  if (model === fastModel || model === slowModel || model === classifierModel) {
    throw new Error('auto-model: model must differ from fastModel, slowModel, and classifierModel')
  }
  if (classifierMaxTokens <= 0) throw new Error('auto-model: classifierMaxTokens must be positive')
  if (classifierTimeoutMs <= 0) throw new Error('auto-model: classifierTimeoutMs must be positive')
  if (contextBudgetChars <= 0) throw new Error('auto-model: contextBudgetChars must be positive')
  return {
    provider,
    model,
    providerName,
    name,
    description,
    fastModel,
    slowModel,
    classifierModel,
    classifierPrompt: raw.classifierPrompt ?? DEFAULT_CLASSIFIER_PROMPT,
    classifierMaxTokens,
    classifierTimeoutMs,
    contextBudgetChars,
    onClassifierError: raw.onClassifierError ?? 'slow',
  }
}

/** Classify the current task and return the concrete target model. */
async function classify(ctx, cfg, agent, signal) {
  const messages = [createUserMessage({
    content: [{ type: 'text', text: taskText(agent.session.deriveMessages(), cfg.contextBudgetChars) }],
    source: { kind: 'plugin', plugin: PLUGIN_ID },
  })]
  const callDeadline = deadline(signal, cfg.classifierTimeoutMs, CLASSIFIER_TIMEOUT_CODE)
  try {
    callDeadline.signal.throwIfAborted()
    const options = deepFreeze({
      provider: cfg.provider,
      model: cfg.classifierModel,
      system: cfg.classifierPrompt,
      messages,
      maxTokens: cfg.classifierMaxTokens,
      sessionId: agent.session.id,
      signal: callDeadline.signal,
    })
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream(options)) {
      callDeadline.signal.throwIfAborted()
      assembler.push(chunk)
    }
    callDeadline.signal.throwIfAborted()
    const terminalError = finishError(assembler.finish)
    if (terminalError !== undefined) throw terminalError
    const label = assembler.blocks()
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
      .trim()
      .toUpperCase()
    if (label === 'COMPLEX') return cfg.slowModel
    if (label === 'SIMPLE') return cfg.fastModel
    return cfg.onClassifierError === 'fast' ? cfg.fastModel : cfg.slowModel
  } finally {
    callDeadline[Symbol.dispose]()
  }
}

/** Translate terminal finish reasons into a classifier-call failure. */
function finishError(finish) {
  switch (finish.kind) {
    case 'stop':
      return undefined
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message)
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens':
      return new Error('auto-model: classifier output reached classifierMaxTokens')
    case 'tool-calls':
      return new Error('auto-model: classifier unexpectedly requested a tool')
    default:
      return new Error(`auto-model: unsupported finish reason "${String(finish.kind)}"`)
  }
}

/** Extract a bounded text excerpt from derived messages for the classifier. */
function taskText(messages, budget) {
  const parts = []
  let total = 0
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'text') continue
      if (total >= budget) break
      parts.push(block.text)
      total += block.text.length
    }
    if (total >= budget) break
  }
  return parts.join('\n').slice(0, budget)
}
