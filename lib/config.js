/**
 * Configuration defaults and normalization for dsh-token-saver.
 *
 * This module is intentionally free of DSH imports so it can be unit-tested
 * with plain `node --test`.
 */

export const BACKENDS = ['local', 'qoder', 'workbuddy']

export const DEFAULT_LOCAL_MODELS = [
  {
    id: 'qwen3.5:4b-local',
    strengths: ['general', 'summarize', 'translate', 'extract', 'code'],
    maxInputChars: 24000,
  },
  {
    id: 'deepseek-r1:8b-local',
    strengths: ['reason', 'math'],
    maxInputChars: 12000,
  },
]

export const DEFAULT_QODER_MODELS = [
  { id: 'Qwen4-Max', strengths: ['code', 'general', 'chinese'], maxInputChars: 120000 },
  { id: 'Qwen3.8-Max', strengths: ['reason', 'writing'], maxInputChars: 120000 },
  { id: 'Qwen3.8-Flash', strengths: ['fast', 'general', 'summarize'], maxInputChars: 120000 },
  { id: 'DeepSeek-V4-Pro', strengths: ['reason', 'analysis'], maxInputChars: 120000 },
  { id: 'GLM-5.4', strengths: ['code', 'tools'], maxInputChars: 120000 },
  { id: 'Kimi-K3.1-Pro', strengths: ['long-context', 'writing'], maxInputChars: 120000 },
]

export const DEFAULT_WORKBUDDY_MODELS = [
  // 2026-12-28: CodeBuddy CLI 2.192.0 + personal_free_user. hy4std works at
  // zero cost; hy3 is rejected (not allowed for this user type), and several
  // other advertised model ids require a different entitlement.
  {
    id: 'hy4std',
    strengths: ['general', 'writing', 'chinese', 'reading', 'long-context'],
    maxInputChars: 120000,
  },
]

export const DEFAULT_LOCAL = {
  enabled: true,
  baseURL: 'http://127.0.0.1:11434',
  apiKey: '',
  think: false,
  maxOutputTokens: 1200,
  keepAlive: '10m',
  timeoutMs: 900000,
  defaultModel: 'qwen3.5:4b-local',
  models: DEFAULT_LOCAL_MODELS,
}

export const DEFAULT_QODER = {
  enabled: true,
  command: 'qoderclicn',
  defaultModel: 'Qwen4-Max',
  readOnlyTools: 'Read,Glob,Grep',
  timeoutMs: 600000,
  models: DEFAULT_QODER_MODELS,
}

export const DEFAULT_WORKBUDDY = {
  enabled: true,
  command: 'codebuddy',
  defaultModel: 'hy4std',
  readOnlyTools: 'Read,Glob,Grep',
  timeoutMs: 600000,
  models: DEFAULT_WORKBUDDY_MODELS,
}

export const DEFAULT_ROUTES = [
  { kind: 'summarize', backend: 'local', model: 'qwen3.5:4b-local' },
  { kind: 'summarize', backend: 'workbuddy', model: 'hy4std' },
  { kind: 'summarize', backend: 'qoder', model: 'Qwen3.8-Flash' },

  { kind: 'extract', backend: 'local', model: 'qwen3.5:4b-local' },
  { kind: 'extract', backend: 'workbuddy', model: 'hy4std' },
  { kind: 'extract', backend: 'qoder', model: 'Qwen3.8-Flash' },

  { kind: 'translate', backend: 'local', model: 'qwen3.5:4b-local' },
  { kind: 'translate', backend: 'workbuddy', model: 'hy4std' },

  { kind: 'classify', backend: 'local', model: 'qwen3.5:4b-local' },
  { kind: 'classify', backend: 'qoder', model: 'Qwen3.8-Flash' },

  { kind: 'rewrite', backend: 'local', model: 'qwen3.5:4b-local' },
  { kind: 'rewrite', backend: 'workbuddy', model: 'hy4std' },

  { kind: 'write', backend: 'workbuddy', model: 'hy4std' },
  { kind: 'write', backend: 'qoder', model: 'Qwen3.8-Max' },
  { kind: 'write', backend: 'local', model: 'qwen3.5:4b-local' },

  { kind: 'general', backend: 'workbuddy', model: 'hy4std' },
  { kind: 'general', backend: 'qoder', model: 'Qwen4-Max' },
  { kind: 'general', backend: 'local', model: 'qwen3.5:4b-local' },

  { kind: 'code', backend: 'qoder', model: 'Qwen4-Max' },
  { kind: 'code', backend: 'workbuddy', model: 'hy4std' },

  { kind: 'research', backend: 'qoder', model: 'Qwen4-Max' },
  { kind: 'research', backend: 'workbuddy', model: 'hy4std' },

  { kind: 'reason', backend: 'qoder', model: 'Qwen3.8-Max' },
  { kind: 'reason', backend: 'workbuddy', model: 'hy4std' },
  { kind: 'reason', backend: 'local', model: 'deepseek-r1:8b-local' },
]

export const EFFORT_TARGETS = ['off', 'low', 'medium', 'high', 'max']

export const DEFAULT_EXTRA_HIGH = {
  enabled: true,
  providers: ['deepseek-official', 'deepseek-account', 'deepseek'],
  effortId: 'extra-high',
  label: 'Extra high',
  description: 'Extra high mode with token-saving worker delegation.',
  mapTo: 'max',
}

export const DEFAULT_CONFIG = {
  enabled: true,
  // The token saver has its own dedicated selector position between High and Max.
  // Select "Extra high" in the model menu; High and Max stay untouched.
  triggerEfforts: ['extra-high'],
  triggerModels: [],
  extraHigh: DEFAULT_EXTRA_HIGH,
  maxOutputChars: 6000,
  allowOutsideRoot: false,
  allowSensitiveFiles: false,
  routes: DEFAULT_ROUTES,
  local: DEFAULT_LOCAL,
  qoder: DEFAULT_QODER,
  workbuddy: DEFAULT_WORKBUDDY,
}

const clone = (value) => structuredClone(value)

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function cleanString(value, fallback) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed === '' ? fallback : trimmed
}

function cleanStringList(value, fallback) {
  if (!Array.isArray(value)) return clone(fallback)
  return value
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

function normalizeModels(rawModels, fallback) {
  if (!Array.isArray(rawModels)) return clone(fallback)
  const result = []
  const seen = new Set()
  for (const raw of rawModels) {
    if (!isObject(raw)) continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      id,
      strengths: cleanStringList(raw.strengths, []),
      maxInputChars: Math.floor(
        clampNumber(raw.maxInputChars, 120000, 1000, 1_000_000),
      ),
    })
  }
  // An explicit empty list is respected (it disables auto routes for that
  // backend); only a missing/invalid value falls back to defaults.
  return result
}

function normalizeRoutes(rawRoutes, fallback) {
  if (!Array.isArray(rawRoutes)) return clone(fallback)
  const result = []
  const seen = new Set()
  for (const raw of rawRoutes) {
    if (!isObject(raw)) continue
    const kind = cleanString(raw.kind, '').toLowerCase()
    const backend = cleanString(raw.backend, '').toLowerCase()
    const model = cleanString(raw.model, '')
    if (kind === '' || !BACKENDS.includes(backend) || model === '') continue
    const key = `${kind}\u0000${backend}\u0000${model.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ kind, backend, model })
  }
  return result.length > 0 ? result : clone(fallback)
}

function normalizeExtraHigh(raw) {
  const source = isObject(raw) ? raw : {}
  const providers = source.providers === undefined
    ? clone(DEFAULT_EXTRA_HIGH.providers)
    : cleanStringList(source.providers, []).map((provider) => provider.toLowerCase())
  let mapTo = cleanString(source.mapTo, DEFAULT_EXTRA_HIGH.mapTo).toLowerCase()
  if (!EFFORT_TARGETS.includes(mapTo)) mapTo = DEFAULT_EXTRA_HIGH.mapTo
  let effortId = cleanString(source.effortId, DEFAULT_EXTRA_HIGH.effortId)
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
  if (effortId === mapTo) effortId = DEFAULT_EXTRA_HIGH.effortId
  return {
    enabled:
      source.enabled === undefined ? DEFAULT_EXTRA_HIGH.enabled : Boolean(source.enabled),
    providers,
    effortId,
    label: cleanString(source.label, DEFAULT_EXTRA_HIGH.label),
    description: cleanString(source.description, DEFAULT_EXTRA_HIGH.description),
    mapTo,
  }
}

function normalizeBackend(raw, defaults) {
  const source = isObject(raw) ? raw : {}
  const merged = { ...clone(defaults), ...source }
  merged.enabled = source.enabled === undefined ? defaults.enabled : Boolean(source.enabled)
  merged.command = cleanString(source.command, defaults.command)
  merged.baseURL = cleanString(source.baseURL, defaults.baseURL)
  merged.apiKey = cleanString(source.apiKey, defaults.apiKey)
  merged.think =
    source.think === undefined ? defaults.think : Boolean(source.think)
  merged.maxOutputTokens = Math.floor(
    clampNumber(source.maxOutputTokens, defaults.maxOutputTokens, 64, 32768),
  )
  merged.keepAlive = cleanString(source.keepAlive, defaults.keepAlive)
  merged.timeoutMs = Math.floor(
    clampNumber(source.timeoutMs, defaults.timeoutMs, 1000, 1_800_000),
  )
  merged.defaultModel = cleanString(source.defaultModel, defaults.defaultModel)
  merged.readOnlyTools =
    source.readOnlyTools === undefined
      ? defaults.readOnlyTools
      : typeof source.readOnlyTools === 'string'
        ? source.readOnlyTools.trim()
        : defaults.readOnlyTools
  merged.models = normalizeModels(source.models, defaults.models)
  return merged
}

export function normalizeConfig(raw) {
  const source = isObject(raw) ? raw : {}
  const config = {
    enabled: source.enabled === undefined ? DEFAULT_CONFIG.enabled : Boolean(source.enabled),
    triggerEfforts:
      source.triggerEfforts === undefined
        ? clone(DEFAULT_CONFIG.triggerEfforts)
        : cleanStringList(source.triggerEfforts, []).map((item) =>
          item.toLowerCase().replace(/[\s_]+/g, '-'),
        ),
    triggerModels: cleanStringList(source.triggerModels, []),
    extraHigh: normalizeExtraHigh(source.extraHigh),
    maxOutputChars: Math.floor(
      clampNumber(source.maxOutputChars, DEFAULT_CONFIG.maxOutputChars, 200, 50000),
    ),
    allowOutsideRoot:
      source.allowOutsideRoot === undefined
        ? DEFAULT_CONFIG.allowOutsideRoot
        : Boolean(source.allowOutsideRoot),
    allowSensitiveFiles:
      source.allowSensitiveFiles === undefined
        ? DEFAULT_CONFIG.allowSensitiveFiles
        : Boolean(source.allowSensitiveFiles),
    routes: normalizeRoutes(source.routes, DEFAULT_ROUTES),
    local: normalizeBackend(source.local, DEFAULT_LOCAL),
    qoder: normalizeBackend(source.qoder, DEFAULT_QODER),
    workbuddy: normalizeBackend(source.workbuddy, DEFAULT_WORKBUDDY),
  }
  return config
}

export function isBackend(value) {
  return BACKENDS.includes(value)
}

export function getBackendConfig(config, backend) {
  if (!isBackend(backend)) return undefined
  return config?.[backend]
}

export function sameModelId(left, right) {
  return String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase()
}

export function getModelConfig(config, backend, modelId) {
  const backendConfig = getBackendConfig(config, backend)
  if (backendConfig === undefined || typeof modelId !== 'string') return undefined
  return backendConfig.models.find((model) => sameModelId(model.id, modelId))
}

export function getDefaultModel(config, backend) {
  const backendConfig = getBackendConfig(config, backend)
  if (backendConfig === undefined) return undefined
  if (typeof backendConfig.defaultModel === 'string' && backendConfig.defaultModel !== '') {
    return backendConfig.defaultModel
  }
  return backendConfig.models[0]?.id
}

export function maxInputChars(config) {
  let maximum = 0
  for (const backend of BACKENDS) {
    const backendConfig = getBackendConfig(config, backend)
    if (backendConfig === undefined || backendConfig.enabled === false) continue
    for (const model of backendConfig.models) {
      if (typeof model.maxInputChars === 'number' && model.maxInputChars > maximum) {
        maximum = model.maxInputChars
      }
    }
  }
  return maximum || 120000
}
