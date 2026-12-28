import test from 'node:test'
import assert from 'node:assert/strict'

import { effortOf, isActiveSelection, modelMatches } from '../lib/trigger.js'

const config = {
  enabled: true,
  triggerEfforts: ['extra-high'],
  triggerModels: [],
}

test('Extra high effort activates; High, Max and low do not', () => {
  assert.equal(isActiveSelection(config, { model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'extra-high' }), true)
  assert.equal(isActiveSelection(config, { model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' }), false)
  assert.equal(isActiveSelection(config, { model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'max' }), false)
  assert.equal(isActiveSelection(config, { model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'low' }), false)
  assert.equal(isActiveSelection(config, { model: 'deepseek-v4.1-flash-1214' }), false)
  assert.equal(effortOf({ reasoningEffort: 'Extra high' }), 'extra-high')
})

test('default effort matches adapter-default selections only when configured', () => {
  assert.equal(effortOf({}), 'default')
  const withDefault = { ...config, triggerEfforts: ['high', 'default'] }
  assert.equal(isActiveSelection(withDefault, { model: 'm' }), true)
  assert.equal(isActiveSelection(withDefault, { model: 'm', reasoningEffort: 'high' }), true)
  assert.equal(isActiveSelection(withDefault, { model: 'm', reasoningEffort: 'off' }), false)
})

test('wildcard effort and model patterns', () => {
  const all = { enabled: true, triggerEfforts: ['*'], triggerModels: [] }
  assert.equal(isActiveSelection(all, { model: 'anything', reasoningEffort: 'off' }), true)
  assert.equal(modelMatches('deepseek-v4.1-flash-1214', ['*1214*']), true)
  assert.equal(modelMatches('deepseek-v4.1-flash-1214', ['deepseek-*']), true)
  assert.equal(modelMatches('DeepSeek-V4-Pro', ['deepseek-v4-pro']), true)
  assert.equal(modelMatches('deepseek-v4.1-flash-1214', ['deepseek-v4-pro']), false)
  assert.equal(modelMatches('m', []), true)
  const only1214 = { ...config, triggerModels: ['*1214*'] }
  assert.equal(isActiveSelection(only1214, { model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'extra-high' }), true)
  assert.equal(isActiveSelection(only1214, { model: 'deepseek-v4-pro', reasoningEffort: 'extra-high' }), false)
})

test('disabled plugin or missing selection never activates', () => {
  assert.equal(isActiveSelection({ ...config, enabled: false }, { model: 'm', reasoningEffort: 'extra-high' }), false)
  assert.equal(isActiveSelection(config, undefined), false)
  assert.equal(isActiveSelection(config, { reasoningEffort: 'extra-high' }), false)
})
