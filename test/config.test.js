import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CONFIG,
  DEFAULT_LOCAL_MODELS,
  getDefaultModel,
  getModelConfig,
  maxInputChars,
  normalizeConfig,
  sameModelId,
} from '../lib/config.js'

test('empty config yields Extra high defaults and all three backends', () => {
  const config = normalizeConfig({})
  assert.equal(config.enabled, true)
  assert.deepEqual(config.triggerEfforts, ['extra-high'])
  assert.deepEqual(config.triggerModels, [])
  assert.equal(config.extraHigh.enabled, true)
  assert.deepEqual(config.extraHigh.providers, ['deepseek-official', 'deepseek-account', 'deepseek'])
  assert.equal(config.extraHigh.effortId, 'extra-high')
  assert.equal(config.extraHigh.label, 'Extra high')
  assert.equal(config.extraHigh.mapTo, 'max')
  assert.equal(config.local.defaultModel, 'qwen3.5:4b-local')
  assert.equal(config.qoder.command, 'qoderclicn')
  assert.equal(config.workbuddy.command, 'codebuddy')
  assert.equal(config.routes.length, DEFAULT_CONFIG.routes.length)
  assert.deepEqual(config.local.models, DEFAULT_LOCAL_MODELS)
})

test('extraHigh settings normalize aliases and reject unsafe mappings', () => {
  const config = normalizeConfig({
    triggerEfforts: ['Extra high', 'HIGH'],
    extraHigh: {
      providers: [' DeepSeek-Official ', 'deepseek-account', ''],
      effortId: 'Extra High',
      mapTo: 'HIGH',
      label: 'Extra high',
    },
  })
  assert.deepEqual(config.triggerEfforts, ['extra-high', 'high'])
  assert.deepEqual(config.extraHigh.providers, ['deepseek-official', 'deepseek-account'])
  assert.equal(config.extraHigh.effortId, 'extra-high')
  assert.equal(config.extraHigh.mapTo, 'high')
  const equal = normalizeConfig({ extraHigh: { effortId: 'max', mapTo: 'max' } })
  assert.equal(equal.extraHigh.effortId, 'extra-high')
  assert.equal(normalizeConfig({ extraHigh: { mapTo: 'turbo' } }).extraHigh.mapTo, 'max')
  assert.equal(normalizeConfig({ extraHigh: { enabled: false } }).extraHigh.enabled, false)
})

test('partial backend overrides keep other defaults and custom models replace defaults', () => {
  const config = normalizeConfig({
    local: { baseURL: 'http://127.0.0.1:9999', think: true, models: [{ id: 'my-model' }] },
    qoder: { enabled: false },
    routes: [{ kind: 'code', backend: 'LOCAL', model: 'my-model' }],
  })
  assert.equal(config.local.baseURL, 'http://127.0.0.1:9999')
  assert.equal(config.local.think, true)
  assert.equal(config.local.timeoutMs, DEFAULT_CONFIG.local.timeoutMs)
  assert.deepEqual(config.local.models, [
    { id: 'my-model', strengths: [], maxInputChars: 120000 },
  ])
  assert.equal(config.qoder.enabled, false)
  assert.equal(config.qoder.command, 'qoderclicn')
  assert.deepEqual(config.routes, [{ kind: 'code', backend: 'local', model: 'my-model' }])
})

test('invalid routes fall back to defaults and unknown backends are filtered', () => {
  const config = normalizeConfig({
    routes: [
      { kind: 'code', backend: 'bogus', model: 'x' },
      { kind: '', backend: 'local', model: 'x' },
    ],
  })
  assert.equal(config.routes.length, DEFAULT_CONFIG.routes.length)
})

test('model lookup is case-insensitive and defaults work', () => {
  const config = normalizeConfig({})
  assert.equal(getDefaultModel(config, 'local'), 'qwen3.5:4b-local')
  assert.equal(getModelConfig(config, 'qoder', 'qwen4-max')?.id, 'Qwen4-Max')
  assert.equal(getModelConfig(config, 'workbuddy', 'HY4STD')?.id, 'hy4std')
  assert.equal(sameModelId('Qwen4-Max', 'qwen4-max'), true)
  assert.equal(getModelConfig(config, 'local', 'unknown'), undefined)
})

test('maxInputChars uses enabled backends only', () => {
  const defaults = normalizeConfig({})
  assert.equal(maxInputChars(defaults), 120000)
  const localOnly = normalizeConfig({
    qoder: { enabled: false },
    workbuddy: { enabled: false },
  })
  assert.equal(maxInputChars(localOnly), 24000)
})
