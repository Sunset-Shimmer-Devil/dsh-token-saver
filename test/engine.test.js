import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeConfig } from '../lib/config.js'
import { createRuntime, failureOf } from '../lib/backends.js'
import { runDelegation } from '../lib/engine.js'

function makeConfig(overrides = {}) {
  return normalizeConfig({
    routes: [
      { kind: 'general', backend: 'local', model: 'qwen3.5:4b-local' },
      { kind: 'general', backend: 'qoder', model: 'Qwen3.8-Flash' },
    ],
    ...overrides,
  })
}

function makeDeps(overrides = {}) {
  const calls = { local: [], qoder: [], workbuddy: [], probe: [], hints: [], collect: [] }
  const deps = {
    collectAttachments: async (options) => {
      calls.collect.push(options)
      return { files: [], notes: [], totalChars: 0 }
    },
    validateHintPaths: async (options) => {
      calls.hints.push(options)
      return options.paths
    },
    probeBackend: async (_config, _runtime, backend, _options) => {
      calls.probe.push(backend)
      if (backend === 'local') {
        return { backend, ready: true, models: ['qwen3.5:4b-local', 'deepseek-r1:8b-local'] }
      }
      if (backend === 'qoder') {
        return { backend, ready: true, models: ['Qwen4-Max', 'Qwen3.8-Flash', 'Qwen3.8-Max'] }
      }
      if (backend === 'workbuddy') return { backend, ready: true }
      return { backend, ready: false, detail: 'unknown' }
    },
    runLocal: async (_config, options) => {
      calls.local.push(options)
      return {
        ok: true,
        backend: 'local',
        model: options.modelId,
        text: 'local answer',
        durationMs: 1200,
      }
    },
    runQoder: async (_config, options) => {
      calls.qoder.push(options)
      return {
        ok: true,
        backend: 'qoder',
        model: options.modelId,
        text: 'qoder answer',
        durationMs: 800,
        credits: 1.5,
      }
    },
    runWorkBuddy: async (_config, options) => {
      calls.workbuddy.push(options)
      return {
        ok: true,
        backend: 'workbuddy',
        model: options.modelId,
        text: 'workbuddy answer',
        durationMs: 600,
      }
    },
    ...overrides,
  }
  return { deps, calls }
}

const cwd = process.cwd()

test('auto routing runs the first ready route and formats duration/worker', async () => {
  const config = makeConfig()
  const { deps, calls } = makeDeps()
  const text = await runDelegation(config, createRuntime(), { task: 'Summarize this', cwd }, deps)
  assert.match(text, /^\[token-saver\] local\/qwen3\.5:4b-local · 1\.2s\nlocal answer$/)
  assert.equal(calls.local.length, 1)
  assert.equal(calls.qoder.length, 0)
})

test('auto routing falls through a failed worker', async () => {
  const config = makeConfig()
  const { deps, calls } = makeDeps({
    runLocal: async (_config, options) => {
      calls.local.push(options)
      return { ok: false, code: 'error', message: 'local exploded' }
    },
  })
  const text = await runDelegation(config, createRuntime(), { task: 'Do it', cwd }, deps)
  assert.match(text, /qoder\/Qwen3\.8-Flash/)
  assert.match(text, /qoder answer/)
  assert.match(text, /1\.5 credits/)
  assert.equal(calls.local.length, 1)
  assert.equal(calls.qoder.length, 1)
})

test('auth failure is cached and skipped on later auto calls', async () => {
  const runtime = createRuntime()
  const config = makeConfig()
  const { deps, calls } = makeDeps({
    runLocal: async (_config, options) => {
      calls.local.push(options)
      return {
        ok: false,
        code: 'auth',
        message: 'Authentication required',
        setup: 'login first',
      }
    },
  })
  const first = await runDelegation(config, runtime, { task: 'First', cwd }, deps)
  const second = await runDelegation(config, runtime, { task: 'Second', cwd }, deps)
  assert.match(first, /qoder answer/)
  assert.match(second, /qoder answer/)
  assert.equal(calls.local.length, 1)
  assert.equal(calls.qoder.length, 2)
  assert.equal(failureOf(runtime, 'local')?.kind, 'auth')
})

test('non-auth failures are not cached', async () => {
  const runtime = createRuntime()
  const config = makeConfig()
  const { deps, calls } = makeDeps({
    runLocal: async (_config, options) => {
      calls.local.push(options)
      return { ok: false, code: 'error', message: 'boom' }
    },
  })
  await runDelegation(config, runtime, { task: 'one', cwd }, deps)
  await runDelegation(config, runtime, { task: 'two', cwd }, deps)
  assert.equal(calls.local.length, 2)
  assert.equal(failureOf(runtime, 'local'), undefined)
})

test('explicit local backend with workspace scope is rejected without running', async () => {
  const config = makeConfig()
  const { deps, calls } = makeDeps()
  const text = await runDelegation(
    config,
    createRuntime(),
    { task: 'Read the repo', cwd, scope: 'workspace', backend: 'local' },
    deps,
  )
  assert.match(text, /cannot read the workspace/)
  assert.equal(calls.local.length, 0)
  assert.equal(calls.probe.length, 0)
})

test('invalid JSON falls through to the next worker and is canonicalized', async () => {
  const config = makeConfig()
  const { deps, calls } = makeDeps({
    runLocal: async (_config, options) => {
      calls.local.push(options)
      return { ok: true, backend: 'local', model: options.modelId, text: 'not-json', durationMs: 100 }
    },
    runQoder: async (_config, options) => {
      calls.qoder.push(options)
      return {
        ok: true,
        backend: 'qoder',
        model: options.modelId,
        text: '{"answer": "ok", "n": 1}',
        durationMs: 100,
      }
    },
  })
  const text = await runDelegation(
    config,
    createRuntime(),
    { task: 'Give JSON', cwd, json: true },
    deps,
  )
  assert.match(text, /\{"answer":"ok","n":1\}/)
  assert.equal(calls.local.length, 1)
  assert.equal(calls.qoder.length, 1)
})

test('text answers are truncated to max_chars with a marker', async () => {
  const config = makeConfig()
  const { deps } = makeDeps({
    runLocal: async (_config, options) => ({
      ok: true,
      backend: 'local',
      model: options.modelId,
      text: 'x'.repeat(500),
      durationMs: 100,
    }),
  })
  const text = await runDelegation(
    config,
    createRuntime(),
    { task: 'Long', cwd, max_chars: 100 },
    deps,
  )
  assert.match(text, /\[truncated to 100 chars\]/)
  assert.ok(text.includes(`\n${'x'.repeat(100)}\n[truncated to 100 chars]`))
})

test('workspace scope passes read-only scope and focus hints to Qoder', async () => {
  const config = makeConfig({
    routes: [{ kind: 'research', backend: 'qoder', model: 'Qwen4-Max' }],
  })
  const { deps, calls } = makeDeps()
  const text = await runDelegation(
    config,
    createRuntime(),
    { task: 'Review this repo', kind: 'research', cwd, scope: 'workspace', files: ['src/a.js'] },
    deps,
  )
  assert.match(text, /qoder answer/)
  assert.equal(calls.hints.length, 1)
  assert.equal(calls.collect.length, 0)
  assert.equal(calls.qoder[0].scope, 'workspace')
  assert.match(calls.qoder[0].prompt, /FOCUS PATHS:\n- src\/a\.js/)
  assert.match(calls.qoder[0].prompt, /READ-ONLY workspace research/)
})

test('WorkBuddy auth failure falls through to Qoder and is cached', async () => {
  const runtime = createRuntime()
  const config = makeConfig({
    routes: [
      { kind: 'general', backend: 'workbuddy', model: 'hy4std' },
      { kind: 'general', backend: 'qoder', model: 'Qwen4-Max' },
    ],
  })
  const { deps, calls } = makeDeps({
    runWorkBuddy: async (_config, options) => {
      calls.workbuddy.push(options)
      return { ok: false, code: 'auth', message: 'Authentication required. Please use /login', setup: 'run codebuddy login' }
    },
  })
  const first = await runDelegation(config, runtime, { task: 'one', cwd }, deps)
  const second = await runDelegation(config, runtime, { task: 'two', cwd }, deps)
  assert.match(first, /qoder answer/)
  assert.match(second, /qoder answer/)
  assert.equal(calls.workbuddy.length, 1)
  assert.equal(calls.qoder.length, 2)
  assert.equal(failureOf(runtime, 'workbuddy')?.kind, 'auth')
})

test('explicit auto+model resolves the backend from configured catalogs', async () => {
  const config = makeConfig()
  const { deps, calls } = makeDeps()
  const text = await runDelegation(
    config,
    createRuntime(),
    { task: 'Hard question', cwd, backend: 'auto', model: 'Qwen3.8-Max' },
    deps,
  )
  assert.match(text, /qoder\/Qwen3\.8-Max/)
  assert.equal(calls.qoder.length, 1)
  assert.equal(calls.local.length, 0)
})

test('input larger than a model limit skips that model in auto routing', async () => {
  const config = makeConfig()
  const { deps, calls } = makeDeps()
  const text = await runDelegation(
    config,
    createRuntime(),
    { task: 'a'.repeat(30000), cwd },
    deps,
  )
  assert.match(text, /qoder answer/)
  assert.equal(calls.local.length, 0)
  assert.equal(calls.qoder.length, 1)
})

test('multiple failures are summarized with setup hint', async () => {
  const config = makeConfig({
    routes: [
      { kind: 'general', backend: 'local', model: 'qwen3.5:4b-local' },
      { kind: 'general', backend: 'qoder', model: 'Qwen3.8-Flash' },
    ],
  })
  const { deps } = makeDeps({
    runLocal: async () => ({
      ok: false,
      code: 'auth',
      message: 'Authentication required',
      setup: 'local-only setup',
    }),
    runQoder: async () => ({ ok: false, code: 'error', message: 'qoder exploded' }),
  })
  const text = await runDelegation(config, createRuntime(), { task: 'Try', cwd }, deps)
  assert.match(text, /no worker succeeded/)
  assert.match(text, /local\/qwen3\.5:4b-local/)
  assert.match(text, /qoder\/Qwen3\.8-Flash: qoder exploded/)
  assert.match(text, /setup: local-only setup/)
})
