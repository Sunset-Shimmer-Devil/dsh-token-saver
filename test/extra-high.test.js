import test from 'node:test'
import assert from 'node:assert/strict'

import {
  addExtraHighEffort,
  installExtraHigh,
  mapExtraHighEffort,
} from '../lib/extra-high.js'

const settings = {
  enabled: true,
  providers: ['deepseek-official', 'deepseek-account'],
  effortId: 'extra-high',
  label: 'Extra high',
  description: 'Extra high mode with token-saving worker delegation.',
  mapTo: 'max',
}

const baseInfo = {
  provider: 'deepseek-official',
  id: 'deepseek-flash',
  name: 'DeepSeek V4.1 Flash',
  reasoning: {
    efforts: [
      { id: 'off', name: 'Off' },
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
    ],
    defaultEffort: 'high',
  },
}

function makeFakeLlm() {
  const streamedEfforts = []
  const baseEfforts = baseInfo.reasoning.efforts.map((effort) => effort.id)
  const validate = (config) => {
    if (config.reasoningEffort !== undefined && !baseEfforts.includes(config.reasoningEffort)) {
      throw new Error(`UNSUPPORTED_REASONING_EFFORT: ${config.reasoningEffort}`)
    }
  }
  const llm = {
    streamedEfforts,
    listProviders() {
      return [{ id: 'deepseek-official' }, { id: 'deepseek-account' }, { id: 'openai' }]
    },
    async resolveModelInfo(provider) {
      return provider === 'openai'
        ? { provider, id: 'gpt', reasoning: { efforts: baseInfo.reasoning.efforts } }
        : { ...baseInfo, provider }
    },
    async resolveCallConfig(config) {
      validate(config)
      return config
    },
    async prepareCall(config, _signal, configure) {
      validate(config)
      let controls = { reasoningEffort: config.reasoningEffort }
      if (typeof configure === 'function') {
        controls = configure(controls, baseInfo)
      }
      const resolved = { ...config, ...controls }
      validate(resolved)
      return {
        model: baseInfo,
        config: resolved,
        stream(options) {
          return { options }
        },
      }
    },
    async *stream(options) {
      validate(options)
      streamedEfforts.push(options.reasoningEffort)
      yield { type: 'finish', reason: 'stop' }
    },
  }
  return llm
}

test('adds Extra high between High and Max without mutating the source model info', () => {
  const enriched = addExtraHighEffort(baseInfo, settings, 'deepseek-official')
  assert.deepEqual(
    enriched.reasoning.efforts.map((effort) => effort.id),
    ['off', 'low', 'high', 'extra-high', 'max'],
  )
  const extra = enriched.reasoning.efforts.find((effort) => effort.id === 'extra-high')
  assert.equal(extra.name, 'Extra high')
  assert.equal(extra.description, settings.description)
  assert.deepEqual(
    baseInfo.reasoning.efforts.map((effort) => effort.id),
    ['off', 'low', 'high', 'max'],
  )
  assert.equal(addExtraHighEffort(enriched, settings, 'deepseek-official'), enriched)
})

test('does not add the level for other providers, disabled config, or models without Max', () => {
  const other = addExtraHighEffort(baseInfo, settings, 'openai')
  assert.equal(other, baseInfo)
  const disabled = addExtraHighEffort(baseInfo, { ...settings, enabled: false }, 'deepseek-official')
  assert.equal(disabled, baseInfo)
  const noMax = {
    ...baseInfo,
    reasoning: {
      ...baseInfo.reasoning,
      efforts: baseInfo.reasoning.efforts.filter((effort) => effort.id !== 'max'),
    },
  }
  assert.equal(addExtraHighEffort(noMax, settings, 'deepseek-official'), noMax)
})

test('maps only Extra high requests to the configured upstream effort', () => {
  const extra = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'extra-high' }
  assert.deepEqual(mapExtraHighEffort(extra, settings), { ...extra, reasoningEffort: 'max' })
  assert.equal(mapExtraHighEffort({ ...extra, reasoningEffort: 'high' }, settings).reasoningEffort, 'high')
  assert.equal(mapExtraHighEffort({ ...extra, provider: 'openai' }, settings).reasoningEffort, 'extra-high')
  assert.equal(
    mapExtraHighEffort(extra, { ...settings, mapTo: 'high' }).reasoningEffort,
    'high',
  )
})

test('installed service exposes the level, validates it, and maps requests before provider I/O', async () => {
  const llm = makeFakeLlm()
  const handle = installExtraHigh(llm, settings)
  assert.equal(handle.active, true)
  assert.deepEqual(handle.providers, ['deepseek-official', 'deepseek-account'])

  const info = await llm.resolveModelInfo('deepseek-official', 'deepseek-flash')
  assert.deepEqual(
    info.reasoning.efforts.map((effort) => effort.id),
    ['off', 'low', 'high', 'extra-high', 'max'],
  )

  const config = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'extra-high' }
  assert.equal((await llm.resolveCallConfig(config)).reasoningEffort, 'max')
  const prepared = await llm.prepareCall(config)
  assert.equal(prepared.config.reasoningEffort, 'max')

  for await (const _chunk of llm.stream(config)) {
    // consume the stream
  }
  assert.deepEqual(llm.streamedEfforts, ['max'])

  await assert.rejects(
    () => llm.resolveCallConfig({ ...config, reasoningEffort: 'impossible' }),
    /UNSUPPORTED_REASONING_EFFORT/,
  )

  handle.restore()
  const restored = await llm.resolveModelInfo('deepseek-official', 'deepseek-flash')
  assert.equal(restored.reasoning.efforts.some((effort) => effort.id === 'extra-high'), false)
  await assert.rejects(
    () => llm.resolveCallConfig(config),
    /UNSUPPORTED_REASONING_EFFORT/,
  )
})

test('does not install twice in the same DSH process', () => {
  const llm = makeFakeLlm()
  const handle = installExtraHigh(llm, settings)
  assert.throws(() => installExtraHigh(llm, settings), /already installed/)
  handle.restore()
  const second = installExtraHigh(llm, settings)
  second.restore()
})
