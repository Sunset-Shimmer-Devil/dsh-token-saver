/**
 * Orchestration: choose routes, prepare material, call workers, format results.
 */

import {
  BACKENDS,
  getBackendConfig,
  getDefaultModel,
  getModelConfig,
  maxInputChars,
  sameModelId,
} from './config.js'
import { buildAttachedPrompt, buildWorkspacePrompt } from './prompt.js'
import { collectAttachments, validateHintPaths } from './files.js'
import {
  LOCAL_SETUP,
  QODER_SETUP,
  WORKBUDDY_SETUP,
  failureOf,
  isModelAvailable,
  probeBackend,
  recordFailure,
  clearFailure,
  runLocal,
  runQoder,
  runWorkbuddy,
} from './backends.js'
import { describeSelection, effortOf, isActiveSelection } from './trigger.js'

const MAX_ATTEMPTS = 8
const DEFAULT_EXPLICIT_MAX_INPUT = 60000

const DEFAULT_DEPS = {
  collectAttachments,
  validateHintPaths,
  probeBackend,
  runLocal,
  runQoder,
  runWorkBuddy: runWorkbuddy,
}

function shortText(text, maxChars = 280) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value
}

function formatCredits(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 100) / 100
  return String(rounded)
}

function formatSuccess({ backend, model, text, durationMs, credits }) {
  const meta = [`${backend}/${model}`, `${(Math.max(1, durationMs) / 1000).toFixed(1)}s`]
  const creditText = formatCredits(credits)
  if (creditText !== undefined) meta.push(`${creditText} credits`)
  return `[token-saver] ${meta.join(' · ')}\n${text}`
}

function formatFailure(attempts, prefixed = true) {
  if (attempts.length === 0) {
    return '[token-saver] no worker was available. Check /token-saver status and the plugin configuration.'
  }
  const lines = attempts.map((attempt) => {
    const worker = `${attempt.backend}/${attempt.model ?? 'default'}`
    return `- ${worker}: ${shortText(attempt.reason ?? 'failed')}`
  })
  const setup = attempts.map((attempt) => attempt.setup).find(Boolean)
  const body = `${lines.join('\n')}${setup ? `\nsetup: ${setup}` : ''}`
  if (attempts.length === 1) {
    return `[token-saver] ${attempts[0].backend}/${attempts[0].model ?? 'default'} failed: ${shortText(attempts[0].reason ?? 'failed')}${setup ? `\nsetup: ${setup}` : ''}`
  }
  return prefixed ? `[token-saver] no worker succeeded:\n${body}` : `[token-saver] ${body}`
}

function cancelledText() {
  return '[token-saver] cancelled.'
}

function candidateKey(candidate) {
  return `${candidate.backend}\u0000${candidate.model.toLowerCase()}`
}

function routesForKind(config, kind) {
  const exact = config.routes.filter((route) => route.kind === kind)
  if (exact.length > 0) return exact
  if (kind !== 'general') return config.routes.filter((route) => route.kind === 'general')
  return []
}

function resolveCandidates(config, kind, backend, requestedModel) {
  if (backend !== 'auto') {
    if (!BACKENDS.includes(backend)) {
      return { error: `Unknown backend "${backend}". Use auto, local, qoder, or workbuddy.` }
    }
    const backendConfig = getBackendConfig(config, backend)
    if (backendConfig === undefined) return { error: `Unknown backend "${backend}".` }
    const model = requestedModel || getDefaultModel(config, backend)
    if (!model) {
      return { error: `No model is configured for backend "${backend}". Add one under ${backend}.models.` }
    }
    return { candidates: [{ backend, model, explicit: true }] }
  }

  let candidates = routesForKind(config, kind)
    .map((route) => {
      const entry = getModelConfig(config, route.backend, route.model)
      if (entry === undefined) return undefined
      return { backend: route.backend, model: entry.id, explicit: false }
    })
    .filter(Boolean)

  if (requestedModel) {
    const matching = candidates.filter((candidate) => sameModelId(candidate.model, requestedModel))
    if (matching.length > 0) {
      candidates = matching
    } else {
      const backendOrder = []
      for (const route of config.routes) {
        if (!backendOrder.includes(route.backend)) backendOrder.push(route.backend)
      }
      const found = []
      for (const candidateBackend of backendOrder) {
        const entry = getModelConfig(config, candidateBackend, requestedModel)
        if (entry !== undefined) {
          found.push({ backend: candidateBackend, model: entry.id, explicit: false })
        }
      }
      if (found.length === 0) {
        return {
          error: `Model "${requestedModel}" is not in the configured worker catalog. Omit model for auto routing or add it under a backend's models.`,
        }
      }
      candidates = found
    }
  }

  const seen = new Set()
  candidates = candidates.filter((candidate) => {
    const key = candidateKey(candidate)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (candidates.length === 0) {
    return { error: `No configured route is available for kind "${kind}".` }
  }
  return { candidates }
}

function resolveMaxChars(config, requested) {
  const cap = Math.min(50000, Math.max(200, Math.floor(Number(config.maxOutputChars) || 6000)))
  const number = Number(requested)
  if (!Number.isFinite(number)) return cap
  return Math.min(cap, Math.max(50, Math.floor(number)))
}

function parseJsonAnswer(text) {
  let value = text.trim()
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fenced) value = fenced[1].trim()
  const candidates = [value]
  const first = value.search(/[\[{]/)
  if (first > 0) {
    const last = Math.max(value.lastIndexOf('}'), value.lastIndexOf(']'))
    if (last > first) candidates.push(value.slice(first, last + 1))
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      return { ok: true, text: JSON.stringify(parsed) }
    } catch {
      // Try the next representation.
    }
  }
  return { ok: false }
}

function scopeFor(request) {
  const scope = typeof request.scope === 'string' ? request.scope.trim().toLowerCase() : 'attached'
  return scope === '' ? 'attached' : scope
}

/**
 * Run one delegation request. Returns a formatted string (the model tool
 * output); callers never get partial worker output.
 */
export async function runDelegation(config, runtime, request, injectedDeps = {}) {
  const deps = { ...DEFAULT_DEPS, ...injectedDeps }
  const startedAt = Date.now()
  const signal = request.signal

  const task = typeof request.task === 'string' ? request.task.trim() : ''
  if (task === '') return '[token-saver] task is required.'

  const kind = (typeof request.kind === 'string' ? request.kind.trim().toLowerCase() : '') || 'general'
  const backend =
    (typeof request.backend === 'string' ? request.backend.trim().toLowerCase() : '') || 'auto'
  const requestedModel =
    typeof request.model === 'string' && request.model.trim() !== ''
      ? request.model.trim()
      : undefined
  const json = request.json === true
  const scope = scopeFor(request)
  if (!['attached', 'workspace'].includes(scope)) {
    return `[token-saver] invalid scope "${scope}". Use attached or workspace.`
  }
  const cwd = typeof request.cwd === 'string' ? request.cwd : ''
  if (cwd === '') return '[token-saver] no session working directory is available.'
  const maxChars = resolveMaxChars(config, request.max_chars)

  const selection = resolveCandidates(config, kind, backend, requestedModel)
  if (selection.error) return `[token-saver] ${selection.error}`
  const candidates = selection.candidates.slice(0, MAX_ATTEMPTS)

  const files = Array.isArray(request.files)
    ? request.files.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : []

  let prompt
  if (scope === 'attached') {
    let collected = { files: [], notes: [], totalChars: 0 }
    try {
      if (files.length > 0) {
        collected = await deps.collectAttachments({
          cwd,
          paths: files,
          maxChars: Math.max(maxInputChars(config), 60000),
          allowOutsideRoot: config.allowOutsideRoot === true,
          allowSensitive: config.allowSensitiveFiles === true,
        })
      }
    } catch (error) {
      return `[token-saver] cannot prepare files: ${error.message}`
    }
    prompt = buildAttachedPrompt({
      task,
      attachments: collected.files,
      notes: collected.notes,
      json,
    })
  } else {
    let hints = []
    try {
      if (files.length > 0) {
        hints = await deps.validateHintPaths({
          cwd,
          paths: files,
          allowOutsideRoot: config.allowOutsideRoot === true,
          allowSensitive: config.allowSensitiveFiles === true,
        })
      }
    } catch (error) {
      return `[token-saver] cannot prepare workspace paths: ${error.message}`
    }
    prompt = buildWorkspacePrompt({ task, hints, json })
    // Local models cannot read the workspace themselves; only attached-scope
    // content can be sent to them.
  }

  const attempts = []
  for (const candidate of candidates) {
    if (signal?.aborted) return cancelledText()

    const backendConfig = getBackendConfig(config, candidate.backend)
    if (backendConfig === undefined) {
      attempts.push({ backend: candidate.backend, model: candidate.model, reason: 'unknown backend' })
      continue
    }
    if (backendConfig.enabled === false) {
      const reason = 'disabled in configuration'
      if (candidate.explicit) {
        return formatFailure([{ ...candidate, reason }])
      }
      attempts.push({ ...candidate, reason })
      continue
    }

    if (scope === 'workspace' && candidate.backend === 'local') {
      const reason = 'local Ollama cannot read the workspace; use attached scope or qoder/workbuddy'
      if (candidate.explicit) return formatFailure([{ ...candidate, reason }])
      attempts.push({ ...candidate, reason })
      continue
    }

    let entry = getModelConfig(config, candidate.backend, candidate.model)
    if (entry === undefined) {
      if (!candidate.explicit) {
        attempts.push({ ...candidate, reason: 'model is not in the configured catalog' })
        continue
      }
      entry = {
        id: candidate.model,
        strengths: [],
        maxInputChars: DEFAULT_EXPLICIT_MAX_INPUT,
      }
    }

    if (prompt.length > entry.maxInputChars) {
      const reason = `input is ${prompt.length} chars, over this model's ${entry.maxInputChars}-char limit`
      if (candidate.explicit) {
        return formatFailure([
          {
            ...candidate,
            model: entry.id,
            reason: `${reason}; pass fewer/smaller files or raise ${candidate.backend}.models[].maxInputChars`,
          },
        ])
      }
      attempts.push({ backend: candidate.backend, model: entry.id, reason })
      continue
    }

    if (!candidate.explicit) {
      const cached = failureOf(runtime, candidate.backend)
      if (cached !== undefined) {
        attempts.push({
          backend: candidate.backend,
          model: entry.id,
          reason: `${cached.kind} failure is cached: ${shortText(cached.message, 160)}`,
          setup: cached.setup,
        })
        continue
      }
    }

    const state = await deps.probeBackend(config, runtime, candidate.backend, {
      refresh: false,
      signal,
      cwd,
    })
    if (signal?.aborted || state?.aborted) return cancelledText()
    if (!state?.ready) {
      const reason = state?.detail ?? 'backend is not ready'
      if (candidate.explicit) {
        return formatFailure([
          { backend: candidate.backend, model: entry.id, reason, setup: state?.setup },
        ])
      }
      attempts.push({
        backend: candidate.backend,
        model: entry.id,
        reason,
        setup: state?.setup,
      })
      continue
    }

    if (candidate.backend !== 'workbuddy' && !isModelAvailable(config, candidate.backend, entry.id, state)) {
      const available = (state.models ?? []).slice(0, 12).join(', ')
      const reason =
        candidate.backend === 'local'
          ? `Ollama does not have model "${entry.id}" installed${available ? ` (installed: ${available})` : ''}`
          : `qoderclicn does not list model "${entry.id}"${available ? ` (listed: ${available})` : ''}`
      if (candidate.explicit) {
        return formatFailure([
          { backend: candidate.backend, model: entry.id, reason, setup: undefined },
        ])
      }
      attempts.push({ backend: candidate.backend, model: entry.id, reason })
      continue
    }

    let result
    try {
      if (candidate.backend === 'local') {
        result = await deps.runLocal(config, {
          prompt,
          modelId: entry.id,
          json,
          signal,
          runtime,
          cwd,
        })
      } else if (candidate.backend === 'qoder') {
        result = await deps.runQoder(config, {
          prompt,
          modelId: entry.id,
          scope,
          cwd,
          signal,
          runtime,
        })
      } else {
        result = await deps.runWorkBuddy(config, {
          prompt,
          modelId: entry.id,
          scope,
          cwd,
          signal,
          runtime,
        })
      }
    } catch (error) {
      result = { ok: false, code: 'error', message: error?.message ?? String(error) }
    }

    if (signal?.aborted || result?.code === 'aborted') return cancelledText()

    if (!result?.ok) {
      if (result?.code === 'auth' || result?.code === 'quota') {
        recordFailure(runtime, candidate.backend, {
          kind: result.code,
          message: result.message,
          setup: result.setup,
        })
      }
      const failure = {
        backend: candidate.backend,
        model: entry.id,
        reason: result?.message ?? 'worker failed',
        setup: result?.setup,
      }
      if (candidate.explicit) return formatFailure([failure])
      attempts.push(failure)
      continue
    }

    let text = String(result.text ?? '').trim()
    if (text === '') {
      const reason = 'worker returned an empty answer'
      if (candidate.explicit) {
        return formatFailure([{ backend: candidate.backend, model: entry.id, reason }])
      }
      attempts.push({ backend: candidate.backend, model: entry.id, reason })
      continue
    }

    if (json) {
      const parsed = parseJsonAnswer(text)
      if (!parsed.ok) {
        const reason = 'worker output was not valid JSON'
        if (candidate.explicit) {
          return formatFailure([{ backend: candidate.backend, model: entry.id, reason }])
        }
        attempts.push({ backend: candidate.backend, model: entry.id, reason })
        continue
      }
      text = parsed.text
    }

    if (text.length > maxChars) {
      if (json) {
        const reason = `JSON answer is ${text.length} chars, over max_chars=${maxChars}; ask for a smaller result or raise max_chars`
        if (candidate.explicit) {
          return formatFailure([{ backend: candidate.backend, model: entry.id, reason }])
        }
        attempts.push({ backend: candidate.backend, model: entry.id, reason })
        continue
      }
      text = `${text.slice(0, maxChars).trimEnd()}\n[truncated to ${maxChars} chars]`
    }

    clearFailure(runtime, candidate.backend)
    const durationMs = Number.isFinite(result.durationMs)
      ? result.durationMs
      : Date.now() - startedAt
    return formatSuccess({
      backend: candidate.backend,
      model: entry.id,
      text,
      durationMs,
      credits: result.credits,
    })
  }

  return formatFailure(attempts)
}

function modelLine(models, state, backend) {
  return models
    .map((model) => {
      const missing =
        Array.isArray(state.models) && (backend === 'local' || backend === 'qoder')
          ? !state.models.some((name) => sameModelId(name, model.id))
          : false
      const strengths = model.strengths.length > 0 ? ` [${model.strengths.join(', ')}]` : ''
      const limit = ` (~${Math.round(model.maxInputChars / 1000)}k chars)`
      return `${model.id}${strengths}${limit}${missing ? (backend === 'local' ? ' (not installed)' : ' (not listed)') : ''}`
    })
    .join('; ')
}

function routeSummary(config) {
  const kinds = []
  for (const route of config.routes) {
    if (!kinds.includes(route.kind)) kinds.push(route.kind)
  }
  return kinds
    .map((kind) => {
      const routes = config.routes
        .filter((route) => route.kind === kind)
        .map((route) => `${route.backend}/${route.model}`)
      return `${kind}: ${routes.join(' → ')}`
    })
    .join('\n')
}

export function formatModels(config) {
  const lines = ['[token-saver] worker catalog']
  for (const backend of BACKENDS) {
    const backendConfig = getBackendConfig(config, backend)
    if (backendConfig === undefined) continue
    const label =
      backend === 'local'
        ? 'local (Ollama, free)'
        : backend === 'qoder'
          ? 'qoder (Qoder CN daily credits)'
          : 'workbuddy (WorkBuddy free models; official CLI login required once)'
    lines.push(`- ${label}: ${backendConfig.enabled === false ? 'disabled' : modelLine(backendConfig.models, {}, backend)}`)
  }
  lines.push('Use backend=auto (default) or an explicit backend/model with token_saver_run.')
  return lines.join('\n')
}

export async function formatStatus(config, runtime, options = {}) {
  const { refresh = false, signal, cwd = process.cwd(), selection } = options
  const lines = [
    `[token-saver] trigger: enabled=${config.enabled}; efforts=${config.triggerEfforts.join(', ') || '(none)'}; models=${config.triggerModels.join(', ') || 'any'}`,
  ]
  if (config.extraHigh?.enabled) {
    lines.push(
      `extra high: "${config.extraHigh.label}" (id=${config.extraHigh.effortId}) before max; upstream=${config.extraHigh.mapTo}; providers=${config.extraHigh.providers.join(', ') || '(none)'}`,
    )
  } else {
    lines.push('extra high: disabled')
  }
  if (selection !== undefined) {
    lines.push(
      `selection: ${describeSelection(selection)} → ${isActiveSelection(config, selection) ? 'active' : 'inactive'} (effort=${effortOf(selection)})`,
    )
  }

  for (const backend of BACKENDS) {
    const backendConfig = getBackendConfig(config, backend)
    const state = await probeBackend(config, runtime, backend, { refresh, signal, cwd })
    const failure = failureOf(runtime, backend)
    const enabled = backendConfig.enabled !== false
    let head
    if (!enabled) head = 'disabled in configuration'
    else if (state?.aborted) head = 'cancelled'
    else if (!state?.ready) head = `not ready — ${shortText(state?.detail ?? 'unknown error', 180)}`
    else if (failure !== undefined) head = `last attempt failed (${failure.kind}) — ${shortText(failure.message, 180)}`
    else if (backend === 'workbuddy') head = 'ready — login is checked on first use'
    else if (backend === 'local') head = `ready — ${state.detail}`
    else head = 'ready'

    lines.push(`- ${backend}: ${head}`)
    if (enabled) {
      const catalog = modelLine(backendConfig.models, state ?? {}, backend)
      if (catalog !== '') lines.push(`  models: ${catalog}`)
    }
    if (!enabled || !state?.ready) {
      const setup = state?.setup ?? failure?.setup
      if (setup) lines.push(`  setup: ${setup}`)
    } else if (failure?.setup) {
      lines.push(`  setup: ${failure.setup}`)
    }
  }

  lines.push('routes:', routeSummary(config))
  return lines.join('\n')
}

export function helpText(config) {
  return [
    '[token-saver] commands: /token-saver [status|models|refresh|help]',
    `Tools: token_saver_run and token_saver_models are visible only when the model selection matches triggerEfforts=${config.triggerEfforts.join(', ') || '(none)'} and triggerModels=${config.triggerModels.join(', ') || 'any'}.`,
    `Extra high: when enabled, the model selector shows "${config.extraHigh.label}" between High and Max for providers=${config.extraHigh.providers.join(', ') || '(none)'}; it maps to upstream ${config.extraHigh.mapTo}.`,
    `Local: Ollama at ${config.local.baseURL} (local models stay on this machine for attached scope).`,
    `Qoder CN: ${QODER_SETUP}`,
    `WorkBuddy: ${WORKBUDDY_SETUP}`,
    `Setup: ${LOCAL_SETUP}`,
    'Change triggers, routes, commands and model catalogs in the token-saver row of the profile cordis.patch.yml; restart or reload the plugin after editing.',
  ].join('\n')
}
