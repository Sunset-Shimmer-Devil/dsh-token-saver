/**
 * Worker backends: local Ollama, Qoder CN CLI, and WorkBuddy/CodeBuddy CLI.
 *
 * All workers are read-only: attached-scope calls disable CLI tools entirely;
 * workspace-scope calls allow only the configured read-only tool names and
 * use the CLI's non-interactive permission mode.
 */

import os from 'node:os'
import { buildLocalSystemPrompt } from './prompt.js'
import {
  findExecutable,
  lastMeaningful,
  parseAgentResult,
  runProcess,
  stripAnsi,
} from './cli.js'
import {
  getBackendConfig,
  getDefaultModel,
  sameModelId,
} from './config.js'

export const LOCAL_SETUP =
  'Start Ollama (ollama serve) and make sure local.models exists, or update local.baseURL in the token-saver config.'
export const QODER_SETUP =
  'Make the Qoder CN CLI available on PATH as qoderclicn (or set qoder.command), and sign in to Qoder CN.'
export const WORKBUDDY_SETUP =
  'Install the official CodeBuddy CLI for WorkBuddy models: npm install -g @tencent-ai/codebuddy-code; then run `codebuddy` in a terminal and complete /login once (choose the Chinese site).'

const LOCAL_PROBE_TTL_MS = 60_000
const LOCAL_PROBE_FAILURE_TTL_MS = 15_000
const QODER_PROBE_TTL_MS = 5 * 60_000
const QODER_PROBE_FAILURE_TTL_MS = 20_000
const WORKBUDDY_PROBE_TTL_MS = 5 * 60_000
const WORKBUDDY_PROBE_FAILURE_TTL_MS = 20_000
const FAILURE_TTL_MS = 5 * 60_000
const AUTH_PATTERN =
  /authentication required|please use \/login|not signed in|not logged in|login required|session expired|token[^\n]{0,20}expired|请先登录|请登录|登录已过期|未登录/i
const QUOTA_PATTERN =
  /insufficient credit|no credit|out of credit|credit exhausted|quota exceeded|quota|rate limit|too many requests|积分不足|额度不足|余额不足|积分已用尽|请求过于频繁/i

export function createRuntime() {
  return {
    cache: new Map(),
    failures: new Map(),
  }
}

export function clearProbeCache(runtime) {
  runtime.cache.clear()
  runtime.failures.clear()
}

function readProbeCache(runtime, key, refresh) {
  if (refresh) return undefined
  const entry = runtime.cache.get(key)
  if (entry === undefined || entry.expiresAt <= Date.now()) return undefined
  return entry.value
}

function writeProbeCache(runtime, key, value, ttlMs) {
  runtime.cache.set(key, { value, expiresAt: Date.now() + ttlMs })
}

export function failureOf(runtime, backend) {
  const failure = runtime.failures.get(backend)
  if (failure === undefined) return undefined
  if (failure.expiresAt <= Date.now()) {
    runtime.failures.delete(backend)
    return undefined
  }
  return failure
}

export function recordFailure(runtime, backend, failure) {
  if (!['auth', 'quota'].includes(failure?.kind)) return
  runtime.failures.set(backend, {
    ...failure,
    expiresAt: Date.now() + FAILURE_TTL_MS,
  })
}

export function clearFailure(runtime, backend) {
  runtime.failures.delete(backend)
}

async function requestJson(url, options = {}) {
  const controller = new AbortController()
  let timedOut = false
  let aborted = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(100, options.timeoutMs ?? 30_000))
  timeout.unref?.()
  const onAbort = () => {
    aborted = true
    controller.abort()
  }
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    })
    const text = await response.text()
    return { ok: response.ok, status: response.status, text, timedOut, aborted }
  } catch (error) {
    return { ok: false, status: 0, error, text: '', timedOut, aborted }
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

function localHeaders(backendConfig) {
  const headers = {}
  if (typeof backendConfig.apiKey === 'string' && backendConfig.apiKey !== '') {
    headers.Authorization = `Bearer ${backendConfig.apiKey}`
  }
  return headers
}

function baseUrl(backendConfig) {
  return String(backendConfig.baseURL ?? '').replace(/\/+$/, '')
}

/** Probe one backend. Cached; pass refresh=true to re-check. */
export async function probeBackend(config, runtime, backend, options = {}) {
  const { refresh = false, signal, cwd = os.tmpdir() } = options
  const backendConfig = getBackendConfig(config, backend)
  if (backendConfig === undefined) {
    return { backend, ready: false, detail: 'unknown backend' }
  }
  if (backendConfig.enabled === false) {
    return { backend, ready: false, detail: 'disabled in configuration' }
  }
  if (backend === 'local') return probeLocal(config, runtime, { refresh, signal })
  if (backend === 'qoder') return probeQoder(config, runtime, { refresh, signal, cwd })
  if (backend === 'workbuddy') return probeWorkbuddy(config, runtime, { refresh, signal })
  return { backend, ready: false, detail: 'unknown backend' }
}

async function probeLocal(config, runtime, { refresh, signal }) {
  const backendConfig = getBackendConfig(config, 'local')
  const cached = readProbeCache(runtime, 'probe:local', refresh)
  if (cached !== undefined) return cached
  const url = `${baseUrl(backendConfig)}/api/tags`
  const result = await requestJson(url, {
    timeoutMs: 5000,
    headers: localHeaders(backendConfig),
    signal,
  })
  let state
  if (result.ok) {
    try {
      const data = JSON.parse(result.text)
      const installed = Array.isArray(data.models)
        ? data.models.map((model) => model?.name ?? model?.model).filter(Boolean)
        : []
      state = {
        backend: 'local',
        ready: true,
        models: installed,
        detail: `${installed.length} model(s) installed at ${baseUrl(backendConfig)}`,
      }
      writeProbeCache(runtime, 'probe:local', state, LOCAL_PROBE_TTL_MS)
      return state
    } catch {
      state = {
        backend: 'local',
        ready: false,
        detail: 'Ollama returned invalid JSON from /api/tags',
        setup: LOCAL_SETUP,
      }
    }
  } else if (result.timedOut) {
    state = {
      backend: 'local',
      ready: false,
      detail: 'Ollama did not answer within 5s',
      setup: LOCAL_SETUP,
    }
  } else if (result.aborted) {
    state = { backend: 'local', ready: false, aborted: true, detail: 'cancelled' }
  } else {
    const reason =
      result.error?.message ??
      (result.status === 0 ? 'cannot connect to Ollama' : `HTTP ${result.status}`)
    state = {
      backend: 'local',
      ready: false,
      detail: `Ollama is not reachable (${reason})`,
      setup: LOCAL_SETUP,
    }
  }
  writeProbeCache(runtime, 'probe:local', state, LOCAL_PROBE_FAILURE_TTL_MS)
  return state
}

function parseModelList(text) {
  return stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== '' &&
        !/^MODEL$/i.test(line) &&
        !/^[-=]+$/.test(line) &&
        line.length <= 120,
    )
}

async function probeQoder(config, runtime, { refresh, signal, cwd }) {
  const backendConfig = getBackendConfig(config, 'qoder')
  const cached = readProbeCache(runtime, 'probe:qoder', refresh)
  if (cached !== undefined) return cached
  const executable = await findExecutable(backendConfig.command)
  if (executable === undefined) {
    const state = {
      backend: 'qoder',
      ready: false,
      detail: `command "${backendConfig.command}" not found`,
      setup: QODER_SETUP,
    }
    writeProbeCache(runtime, 'probe:qoder', state, QODER_PROBE_FAILURE_TTL_MS)
    return state
  }
  const proc = await runProcess(executable, ['--list-models'], {
    cwd,
    timeoutMs: 25_000,
    signal,
  })
  let state
  if (proc.timedOut) {
    state = { backend: 'qoder', ready: false, detail: 'qoderclicn --list-models timed out' }
  } else if (proc.aborted) {
    state = { backend: 'qoder', ready: false, aborted: true, detail: 'cancelled' }
  } else if (proc.spawnErrorCode !== undefined) {
    state = {
      backend: 'qoder',
      ready: false,
      detail: `cannot start qoderclicn (${proc.spawnErrorMessage ?? proc.spawnErrorCode})`,
      setup: QODER_SETUP,
    }
  } else {
    const models = parseModelList(proc.stdout)
    if (proc.code === 0 && models.length > 0) {
      state = { backend: 'qoder', ready: true, models, detail: 'Qoder CN CLI ready' }
    } else {
      const raw =
        lastMeaningful(proc.stderr) ||
        lastMeaningful(proc.stdout) ||
        `qoderclicn exited with code ${proc.code}`
      state = {
        backend: 'qoder',
        ready: false,
        detail: raw,
        setup: AUTH_PATTERN.test(raw) ? QODER_SETUP : undefined,
      }
    }
  }
  writeProbeCache(
    runtime,
    'probe:qoder',
    state,
    state.ready ? QODER_PROBE_TTL_MS : QODER_PROBE_FAILURE_TTL_MS,
  )
  return state
}

async function probeWorkbuddy(config, runtime, { refresh, signal }) {
  const backendConfig = getBackendConfig(config, 'workbuddy')
  const cached = readProbeCache(runtime, 'probe:workbuddy', refresh)
  if (cached !== undefined) return cached
  const executable = await findExecutable(backendConfig.command)
  if (executable === undefined) {
    const state = {
      backend: 'workbuddy',
      ready: false,
      detail: `command "${backendConfig.command}" not found`,
      setup: WORKBUDDY_SETUP,
    }
    writeProbeCache(runtime, 'probe:workbuddy', state, WORKBUDDY_PROBE_FAILURE_TTL_MS)
    return state
  }
  const proc = await runProcess(executable, ['--version'], {
    cwd: os.tmpdir(),
    timeoutMs: 8000,
    signal,
  })
  let state
  if (proc.timedOut) {
    state = { backend: 'workbuddy', ready: false, detail: 'codebuddy --version timed out' }
  } else if (proc.aborted) {
    state = { backend: 'workbuddy', ready: false, aborted: true, detail: 'cancelled' }
  } else if (proc.spawnErrorCode !== undefined) {
    state = {
      backend: 'workbuddy',
      ready: false,
      detail: `cannot start codebuddy (${proc.spawnErrorMessage ?? proc.spawnErrorCode})`,
      setup: WORKBUDDY_SETUP,
    }
  } else if (proc.code !== 0) {
    state = {
      backend: 'workbuddy',
      ready: false,
      detail:
        lastMeaningful(proc.stderr) ||
        lastMeaningful(proc.stdout) ||
        `codebuddy exited with code ${proc.code}`,
      setup: WORKBUDDY_SETUP,
    }
  } else {
    const version = lastMeaningful(proc.stdout) || lastMeaningful(proc.stderr) || 'installed'
    state = {
      backend: 'workbuddy',
      ready: true,
      detail: `CodeBuddy CLI ${version}; login is verified on first use`,
    }
  }
  writeProbeCache(
    runtime,
    'probe:workbuddy',
    state,
    state.ready ? WORKBUDDY_PROBE_TTL_MS : WORKBUDDY_PROBE_FAILURE_TTL_MS,
  )
  return state
}

function failureFromText(text, backend, setupHint, extra = {}) {
  const raw = lastMeaningful(text) || 'worker returned an error'
  if (AUTH_PATTERN.test(raw)) {
    return {
      ok: false,
      code: 'auth',
      message: raw,
      setup: setupHint,
      backend,
      ...extra,
    }
  }
  if (QUOTA_PATTERN.test(raw)) {
    return {
      ok: false,
      code: 'quota',
      message: raw,
      backend,
      ...extra,
    }
  }
  return { ok: false, code: 'error', message: raw, backend, ...extra }
}

function interpretCli({ proc, backend, model, setupHint, extra = {} }) {
  if (proc.aborted) {
    return { ok: false, code: 'aborted', message: 'cancelled', backend, model, ...extra }
  }
  if (proc.timedOut) {
    const seconds = Math.max(1, Math.round(proc.durationMs / 1000))
    return {
      ok: false,
      code: 'timeout',
      message: `${backend} timed out after ${seconds}s`,
      backend,
      model,
      ...extra,
    }
  }
  if (proc.spawnErrorCode !== undefined) {
    return {
      ok: false,
      code: 'setup',
      message: `cannot start ${backend} CLI: ${proc.spawnErrorMessage ?? proc.spawnErrorCode}`,
      setup: setupHint,
      backend,
      model,
      ...extra,
    }
  }
  if (proc.truncated) {
    return {
      ok: false,
      code: 'error',
      message: 'worker output was too large and was truncated',
      backend,
      model,
      ...extra,
    }
  }
  const parsed = parseAgentResult(proc.stdout, proc.stderr)
  if (parsed.parsed) {
    if (parsed.ok) {
      return {
        ok: true,
        backend,
        model,
        text: parsed.result.trim(),
        credits: parsed.credits,
        durationMs: parsed.durationMs ?? proc.durationMs,
        ...extra,
      }
    }
    const raw =
      parsed.error ??
      lastMeaningful(proc.stderr) ??
      (proc.code === 0 ? 'worker returned an empty result' : `worker exited with code ${proc.code}`)
    const result = failureFromText(
      String(raw),
      backend,
      setupHint,
      {
        ...extra,
        model,
        durationMs: parsed.durationMs ?? proc.durationMs,
      },
    )
    if (proc.code !== 0) result.exitCode = proc.code
    return result
  }
  const raw =
    lastMeaningful(proc.stderr) ||
    lastMeaningful(proc.stdout) ||
    (proc.code === 0 ? 'worker returned no output' : `worker exited with code ${proc.code}`)
  const result = failureFromText(String(raw), backend, setupHint, {
    ...extra,
    model,
    durationMs: proc.durationMs,
  })
  if (proc.code !== 0) result.exitCode = proc.code
  return result
}

function localTimeoutMessage(backendConfig) {
  return `local model timed out after ${Math.round(backendConfig.timeoutMs / 1000)}s; raise local.timeoutMs or use a smaller input`
}

export async function runLocal(config, options) {
  const { prompt, modelId, json = false, signal, cwd: _cwd } = options
  const backendConfig = getBackendConfig(config, 'local')
  if (backendConfig.enabled === false) {
    return { ok: false, code: 'setup', message: 'local backend is disabled' }
  }
  const model = modelId || getDefaultModel(config, 'local')
  if (!model) {
    return { ok: false, code: 'setup', message: 'no local model configured' }
  }
  const startedAt = Date.now()
  const body = {
    model,
    stream: false,
    think: backendConfig.think,
    keep_alive: backendConfig.keepAlive,
    messages: [
      { role: 'system', content: buildLocalSystemPrompt() },
      { role: 'user', content: prompt },
    ],
    options: {
      temperature: 0.2,
      num_predict: backendConfig.maxOutputTokens,
    },
  }
  if (json) body.format = 'json'
  const result = await requestJson(`${baseUrl(backendConfig)}/api/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...localHeaders(backendConfig),
    },
    body: JSON.stringify(body),
    timeoutMs: backendConfig.timeoutMs,
    signal,
  })
  if (result.aborted) {
    return { ok: false, code: 'aborted', message: 'cancelled', backend: 'local', model }
  }
  if (result.timedOut) {
    return {
      ok: false,
      code: 'timeout',
      message: localTimeoutMessage(backendConfig),
      backend: 'local',
      model,
      durationMs: Date.now() - startedAt,
    }
  }
  if (!result.ok) {
    if (result.error) {
      return {
        ok: false,
        code: 'setup',
        message: `Ollama is not reachable (${result.error.message})`,
        setup: LOCAL_SETUP,
        backend: 'local',
        model,
        durationMs: Date.now() - startedAt,
      }
    }
    return failureFromText(result.text || `Ollama HTTP ${result.status}`, 'local', LOCAL_SETUP, {
      model,
      durationMs: Date.now() - startedAt,
    })
  }
  let data
  try {
    data = JSON.parse(result.text)
  } catch {
    return {
      ok: false,
      code: 'error',
      message: 'Ollama returned invalid JSON',
      backend: 'local',
      model,
      durationMs: Date.now() - startedAt,
    }
  }
  const text = data?.message?.content ?? data?.response
  if (typeof text !== 'string' || text.trim() === '') {
    const detail = typeof data?.error === 'string' ? data.error : 'Ollama returned an empty message'
    return failureFromText(detail, 'local', LOCAL_SETUP, {
      model,
      durationMs: Date.now() - startedAt,
    })
  }
  return {
    ok: true,
    backend: 'local',
    model,
    text: text.trim(),
    credits: undefined,
    durationMs: Date.now() - startedAt,
  }
}

function cliToolSpec(config, backend, scope) {
  const backendConfig = getBackendConfig(config, backend)
  if (scope !== 'workspace') return ''
  return typeof backendConfig.readOnlyTools === 'string' ? backendConfig.readOnlyTools.trim() : ''
}

export async function runQoder(config, options) {
  const { prompt, modelId, scope = 'attached', cwd, signal } = options
  const backendConfig = getBackendConfig(config, 'qoder')
  if (backendConfig.enabled === false) {
    return { ok: false, code: 'setup', message: 'qoder backend is disabled' }
  }
  const model = modelId || getDefaultModel(config, 'qoder')
  if (!model) return { ok: false, code: 'setup', message: 'no qoder model configured' }
  const executable = await findExecutable(backendConfig.command)
  if (executable === undefined) {
    return {
      ok: false,
      code: 'setup',
      message: `command "${backendConfig.command}" not found`,
      setup: QODER_SETUP,
      backend: 'qoder',
      model,
    }
  }
  const tools = cliToolSpec(config, 'qoder', scope)
  if (scope === 'workspace' && tools === '') {
    return {
      ok: false,
      code: 'setup',
      message: 'qoder.readOnlyTools is empty; workspace scope needs read-only tools (for example Read,Glob,Grep)',
      backend: 'qoder',
      model,
    }
  }
  const args = [
    '-p',
    '--model',
    model,
    '--cwd',
    cwd,
    '--output-format',
    'json',
    '--no-session-persistence',
    '--permission-mode',
    'dontAsk',
    '--tools',
    tools,
  ]
  const proc = await runProcess(executable, args, {
    input: prompt,
    cwd,
    timeoutMs: backendConfig.timeoutMs,
    signal,
  })
  return interpretCli({
    proc,
    backend: 'qoder',
    model,
    setupHint: QODER_SETUP,
    extra: { scope },
  })
}

export async function runWorkbuddy(config, options) {
  const { prompt, modelId, scope = 'attached', cwd, signal } = options
  const backendConfig = getBackendConfig(config, 'workbuddy')
  if (backendConfig.enabled === false) {
    return { ok: false, code: 'setup', message: 'workbuddy backend is disabled' }
  }
  const model = modelId || getDefaultModel(config, 'workbuddy')
  if (!model) return { ok: false, code: 'setup', message: 'no workbuddy model configured' }
  const executable = await findExecutable(backendConfig.command)
  if (executable === undefined) {
    return {
      ok: false,
      code: 'setup',
      message: `command "${backendConfig.command}" not found`,
      setup: WORKBUDDY_SETUP,
      backend: 'workbuddy',
      model,
    }
  }
  const tools = cliToolSpec(config, 'workbuddy', scope)
  if (scope === 'workspace' && tools === '') {
    return {
      ok: false,
      code: 'setup',
      message:
        'workbuddy.readOnlyTools is empty; workspace scope needs read-only tools (for example Read,Glob,Grep)',
      backend: 'workbuddy',
      model,
    }
  }
  const args = [
    '-p',
    '--model',
    model,
    '--output-format',
    'json',
    '--permission-mode',
    'dontAsk',
    '--no-session-persistence',
    '--tools',
    tools,
  ]
  const proc = await runProcess(executable, args, {
    input: prompt,
    cwd,
    timeoutMs: backendConfig.timeoutMs,
    signal,
  })
  return interpretCli({
    proc,
    backend: 'workbuddy',
    model,
    setupHint: WORKBUDDY_SETUP,
    extra: { scope },
  })
}

export function supportedModelNames(config, backend, state) {
  if (!state?.ready) return []
  if (backend === 'local' || backend === 'qoder') return state.models ?? []
  const backendConfig = getBackendConfig(config, backend)
  return backendConfig?.models?.map((model) => model.id) ?? []
}

export function isModelAvailable(config, backend, model, state) {
  if (!state?.ready) return false
  if (backend === 'workbuddy') {
    const backendConfig = getBackendConfig(config, backend)
    const configured = backendConfig?.models?.some((entry) => sameModelId(entry.id, model)) ?? false
    if (configured) return true
    // A model explicitly named in a route may not be in the configured
    // catalog; the local CLI still decides whether it exists.
    return false
  }
  const available = state.models ?? []
  return available.some((name) => sameModelId(name, model))
}
