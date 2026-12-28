/**
 * Adds a DSH-only "Extra high" reasoning level to selected providers.
 *
 * DeepSeek's public API exposes only off/low/high/max, so a true effort
 * between high and max cannot be sent on the wire.  This module inserts an
 * Extra high choice into the model catalog at the DSH layer and maps it to a
 * configured upstream effort (max by default) when a request is prepared.
 *
 * The DSH LLM runtime does not expose a model-catalog contribution hook in
 * 0.2.2-rc.5, so this module wraps the runtime's public service methods.
 * It never reaches into provider-private adapters.  If those service methods
 * change, installExtraHigh throws a descriptive error and the rest of the
 * token-saver plugin continues to work with its configured triggers.
 */

const PATCH_MARKER = Symbol.for('dsh-token-saver.extra-high')

function normalizeProviderSet(settings) {
  return new Set(
    (Array.isArray(settings?.providers) ? settings.providers : [])
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  )
}

function providerAllowed(provider, settings) {
  if (typeof provider !== 'string' || provider.trim() === '') return false
  return normalizeProviderSet(settings).has(provider.trim().toLowerCase())
}

/**
 * Return a copy of the model info with Extra high inserted immediately before
 * max.  Only reasoning models that advertise both high and the configured
 * upstream effort receive the extra option.  The operation is idempotent and
 * never mutates the input.
 *
 * @param {object} modelInfo resolved model info returned by ctx.llm
 * @param {object} settings normalized extraHigh configuration
 * @param {string} provider provider route id
 */
export function addExtraHighEffort(modelInfo, settings, provider) {
  if (!settings?.enabled || !modelInfo || typeof modelInfo !== 'object') return modelInfo
  if (!providerAllowed(provider, settings)) return modelInfo

  const efforts = modelInfo.reasoning?.efforts
  if (!Array.isArray(efforts)) return modelInfo
  const effortId = settings.effortId
  if (efforts.some((effort) => effort?.id === effortId)) return modelInfo

  const hasHigh = efforts.some((effort) => effort?.id === 'high')
  const hasTarget = efforts.some((effort) => effort?.id === settings.mapTo)
  const maxIndex = efforts.findIndex((effort) => effort?.id === 'max')
  if (!hasHigh || !hasTarget || maxIndex < 0 || settings.mapTo === effortId) return modelInfo

  const next = [...efforts]
  next.splice(maxIndex, 0, {
    id: effortId,
    name: settings.label,
    description: settings.description,
  })
  return {
    ...modelInfo,
    reasoning: {
      ...modelInfo.reasoning,
      efforts: next,
    },
  }
}

/**
 * Map an Extra high selection to its configured upstream effort.
 * Non-matching providers and efforts are returned unchanged.
 */
export function mapExtraHighEffort(config, settings) {
  if (!settings?.enabled || !config || typeof config !== 'object') return config
  if (!providerAllowed(config.provider, settings)) return config
  if (config.reasoningEffort !== settings.effortId) return config
  const mapTo = settings.mapTo
  if (typeof mapTo !== 'string' || mapTo === '' || mapTo === settings.effortId) return config
  return { ...config, reasoningEffort: mapTo }
}

function mapEffortAndControls(controls, settings) {
  if (!controls || typeof controls !== 'object') return controls
  if (controls.reasoningEffort !== settings.effortId) return controls
  return { ...controls, reasoningEffort: settings.mapTo }
}

function currentProviders(llm, settings) {
  if (!settings?.enabled) return []
  let providers = []
  try {
    providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  } catch {
    return []
  }
  return providers
    .map((provider) => provider?.id)
    .filter((id, index, all) => typeof id === 'string'
      && all.indexOf(id) === index
      && providerAllowed(id, settings))
}

function patchMethod(target, name, wrapper) {
  const ownDescriptor = Object.getOwnPropertyDescriptor(target, name)
  const original = target[name]
  if (typeof original !== 'function') {
    throw new Error(`token-saver: LLM service method "${name}" is unavailable`)
  }
  Object.defineProperty(target, name, {
    value: wrapper,
    configurable: true,
    enumerable: ownDescriptor?.enumerable ?? false,
    writable: true,
  })
  return {
    original,
    restore() {
      if (target[name] !== wrapper) return
      if (ownDescriptor === undefined) {
        delete target[name]
      } else {
        Object.defineProperty(target, name, ownDescriptor)
      }
    },
  }
}

/**
 * Install the Extra high model-catalog integration.
 *
 * @param {object} llm the DSH LLM service (`ctx.llm`)
 * @param {object} settings normalized extraHigh configuration
 * @returns {{active: boolean, providers: string[], currentProviders: () => string[], restore: () => void}}
 */
export function installExtraHigh(llm, settings) {
  const inactive = {
    active: false,
    providers: [],
    currentProviders: () => [],
    restore() {},
  }
  if (!settings?.enabled) return inactive
  if (!llm || typeof llm !== 'object') {
    throw new Error('token-saver: the DSH LLM service is not available; Extra high cannot be installed')
  }
  if (llm[PATCH_MARKER] !== undefined) {
    throw new Error('token-saver: Extra high is already installed in this DSH process')
  }
  for (const method of ['resolveModelInfo', 'resolveCallConfig', 'prepareCall']) {
    if (typeof llm[method] !== 'function') {
      throw new Error(`token-saver: DSH LLM service lacks ${method}(); Extra high is incompatible with this DSH version`)
    }
  }

  const originalResolveModelInfo = llm.resolveModelInfo
  const originalResolveCallConfig = llm.resolveCallConfig
  const originalPrepareCall = llm.prepareCall
  const originalStream = typeof llm.stream === 'function' ? llm.stream : undefined
  const restorers = []

  try {
    restorers.push(patchMethod(llm, 'resolveModelInfo', async function resolveModelInfo(provider, model, signal) {
      const info = await originalResolveModelInfo.call(llm, provider, model, signal)
      return addExtraHighEffort(info, settings, provider)
    }))

    restorers.push(patchMethod(llm, 'resolveCallConfig', function resolveCallConfig(config, signal) {
      return originalResolveCallConfig.call(llm, mapExtraHighEffort(config, settings), signal)
    }))

    restorers.push(patchMethod(llm, 'prepareCall', function prepareCall(config, signal, configure) {
      const mappedConfig = mapExtraHighEffort(config, settings)
      let mappedConfigure = configure
      if (typeof configure === 'function') {
        mappedConfigure = function configuredExtraHigh(controls, model) {
          const proposed = configure(controls, model)
          return mapEffortAndControls(proposed, settings)
        }
      }
      return originalPrepareCall.call(llm, mappedConfig, signal, mappedConfigure)
    }))

    if (originalStream !== undefined) {
      restorers.push(patchMethod(llm, 'stream', function stream(options) {
        return originalStream.call(llm, mapExtraHighEffort(options, settings))
      }))
    }
  } catch (error) {
    for (const restorer of restorers.reverse()) {
      try {
        restorer.restore()
      } catch {
        // Keep the original install error.
      }
    }
    throw error
  }

  let restored = false
  const handle = {
    active: true,
    providers: currentProviders(llm, settings),
    currentProviders: () => currentProviders(llm, settings),
    restore() {
      if (restored) return
      restored = true
      for (const restorer of restorers.reverse()) {
        try {
          restorer.restore()
        } catch {
          // Continue restoring the other methods.
        }
      }
      if (llm[PATCH_MARKER] === handle) delete llm[PATCH_MARKER]
    },
  }
  llm[PATCH_MARKER] = handle
  return handle
}
