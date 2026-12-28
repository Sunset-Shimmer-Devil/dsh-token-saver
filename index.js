import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

import {
  DEFAULT_EXTRA_HIGH,
  DEFAULT_LOCAL,
  DEFAULT_QODER,
  DEFAULT_WORKBUDDY,
  DEFAULT_ROUTES,
  normalizeConfig,
} from './lib/config.js'
import { createRuntime } from './lib/backends.js'
import {
  formatModels,
  formatStatus,
  helpText,
  runDelegation,
} from './lib/engine.js'
import { installExtraHigh } from './lib/extra-high.js'
import { isActiveSelection } from './lib/trigger.js'

export const name = 'token-saver'
export const inject = ['agents', 'tools', 'workingDirectory', 'llm']

const GUIDANCE_SECTION = 'token-saver:guidance'
const GUIDANCE = [
  'Extra high token saver is active (a DSH-only selector level inserted between High and Max): use token_saver_run for self-contained, token-heavy work that a cheaper worker can finish without your attention (long-file reading/summaries, extraction, translation, drafting, read-only repo research).',
  'Pass file paths in `files` instead of reading them into your context. The worker never sees this chat, so give it a complete task; keep planning, ambiguity resolution, risky decisions and final review yourself.',
  'Omit backend to follow auto routing: local Ollama for short text work, free WorkBuddy models (hy3 / deepseek-v4.1-flash) for general or long text, and Qoder CN daily-credit models (Qwen4-Max etc.) for code and hard reasoning. For repo research, use scope="workspace" with qoder/workbuddy so the worker reads files itself.',
  'Workers are read-only; never send secrets. If a worker reports missing setup, relay its hint once and use another route. Call token_saver_models only when you need the catalog or readiness.',
].join(' ')

const modelSchema = z.object({
  id: z.string().required(),
  strengths: z.array(z.string()).default([]),
  maxInputChars: z.number().default(120000),
})

const localSchema = z.object({
  enabled: z.boolean().default(DEFAULT_LOCAL.enabled),
  baseURL: z.string().default(DEFAULT_LOCAL.baseURL),
  apiKey: z.string().default(DEFAULT_LOCAL.apiKey),
  think: z.boolean().default(DEFAULT_LOCAL.think),
  maxOutputTokens: z.number().default(DEFAULT_LOCAL.maxOutputTokens),
  keepAlive: z.string().default(DEFAULT_LOCAL.keepAlive),
  timeoutMs: z.number().default(DEFAULT_LOCAL.timeoutMs),
  defaultModel: z.string().default(DEFAULT_LOCAL.defaultModel),
  models: z.array(modelSchema).default(DEFAULT_LOCAL.models),
})

const qoderSchema = z.object({
  enabled: z.boolean().default(DEFAULT_QODER.enabled),
  command: z.string().default(DEFAULT_QODER.command),
  defaultModel: z.string().default(DEFAULT_QODER.defaultModel),
  readOnlyTools: z.string().default(DEFAULT_QODER.readOnlyTools),
  timeoutMs: z.number().default(DEFAULT_QODER.timeoutMs),
  models: z.array(modelSchema).default(DEFAULT_QODER.models),
})

const workbuddySchema = z.object({
  enabled: z.boolean().default(DEFAULT_WORKBUDDY.enabled),
  command: z.string().default(DEFAULT_WORKBUDDY.command),
  defaultModel: z.string().default(DEFAULT_WORKBUDDY.defaultModel),
  readOnlyTools: z.string().default(DEFAULT_WORKBUDDY.readOnlyTools),
  timeoutMs: z.number().default(DEFAULT_WORKBUDDY.timeoutMs),
  models: z.array(modelSchema).default(DEFAULT_WORKBUDDY.models),
})

const routeSchema = z.object({
  kind: z.string().required(),
  backend: z.string().required(),
  model: z.string().required(),
})

const extraHighSchema = z.object({
  enabled: z.boolean().default(DEFAULT_EXTRA_HIGH.enabled),
  providers: z.array(z.string()).default(DEFAULT_EXTRA_HIGH.providers),
  effortId: z.string().default(DEFAULT_EXTRA_HIGH.effortId),
  label: z.string().default(DEFAULT_EXTRA_HIGH.label),
  description: z.string().default(DEFAULT_EXTRA_HIGH.description),
  mapTo: z.string().default(DEFAULT_EXTRA_HIGH.mapTo),
})

export const Config = z.object({
  enabled: z.boolean().default(true),
  triggerEfforts: z.array(z.string()).default(['extra-high']),
  triggerModels: z.array(z.string()).default([]),
  extraHigh: extraHighSchema.default(DEFAULT_EXTRA_HIGH),
  maxOutputChars: z.number().default(6000),
  allowOutsideRoot: z.boolean().default(false),
  allowSensitiveFiles: z.boolean().default(false),
  routes: z.array(routeSchema).default(DEFAULT_ROUTES),
  local: localSchema.default(DEFAULT_LOCAL),
  qoder: qoderSchema.default(DEFAULT_QODER),
  workbuddy: workbuddySchema.default(DEFAULT_WORKBUDDY),
})

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const RUN_DESCRIPTION =
  'Offload a token-heavy, self-contained task to a cheaper worker (Extra high mode only). You are the planner; the worker never sees this chat, so put everything it needs in task/files. Use this instead of reading long files, source excerpts, or producing long intermediate text yourself when the worker can finish the job. Workers are read-only. Pass session-relative files or directories in files so they are attached without entering your context; for read-only repo research set scope="workspace" with backend qoder or workbuddy. Omit backend to use the configured route; explicit backend/model overrides it. The result is concise and names the worker (plus Qoder credits when reported). Never send secrets.'

const MODELS_DESCRIPTION =
  'List the token-saver workers, configured models and strengths, readiness, and auto-routing. Use only when you need the catalog or a worker reports missing setup; set refresh=true to re-probe Ollama and Qoder CN.'

function createRunTool(ctx, config, runtime) {
  return defineTool({
  name: 'token_saver_run',
  description: RUN_DESCRIPTION,
  parameters: {
    task: {
      type: 'string',
      required: true,
      description: 'Complete, self-contained instructions: what to produce and any constraints.',
    },
    kind: {
      type: 'string',
      description:
        'Task category for auto routing: summarize, extract, translate, classify, rewrite, write, research, code, reason, or general (default).',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Session-relative files or directories. attached scope embeds their text for the worker; workspace scope uses them as focus hints.',
    },
    scope: {
      type: 'string',
      enum: ['attached', 'workspace'],
      description:
        'attached (default) embeds file text and disables worker tools; workspace lets qoder/workbuddy read the session directory with read-only tools.',
    },
    backend: {
      type: 'string',
      enum: ['auto', 'local', 'qoder', 'workbuddy'],
      description: 'auto (default), local Ollama, Qoder CN, or WorkBuddy via official CodeBuddy CLI.',
    },
    model: {
      type: 'string',
      description: 'Model id from token_saver_models; omit for the backend default or auto routing.',
    },
    json: {
      type: 'boolean',
      description: 'Ask the worker for valid JSON only.',
    },
    max_chars: {
      type: 'integer',
      description: 'Maximum answer characters returned (default: config maxOutputChars).',
    },
  },
  output: textOutput,
  async execute(args, exec) {
    const agent = exec.agent
    let cwd
    try {
      cwd = agent === undefined ? process.cwd() : ctx.workingDirectory.get(agent.session)
    } catch (error) {
      return `[token-saver] cannot determine the session working directory: ${error instanceof Error ? error.message : String(error)}`
    }
    try {
      return await runDelegation(config, runtime, {
        task: args.task,
        kind: args.kind,
        files: args.files,
        scope: args.scope,
        backend: args.backend,
        model: args.model,
        json: args.json === true,
        max_chars: args.max_chars,
        cwd,
        signal: exec.signal,
      })
    } catch (error) {
      return `[token-saver] ${error instanceof Error ? error.message : String(error)}`
    }
  },
  })
}

function createModelsTool(ctx, config, runtime) {
  return defineTool({
  name: 'token_saver_models',
  description: MODELS_DESCRIPTION,
  parameters: {
    refresh: {
      type: 'boolean',
      description: 'Re-probe local Ollama and Qoder CN instead of using cached readiness.',
    },
  },
  output: textOutput,
  async execute(args, exec) {
    let cwd
    try {
      cwd = exec.agent === undefined ? process.cwd() : ctx.workingDirectory.get(exec.agent.session)
    } catch {
      cwd = process.cwd()
    }
    try {
      return await formatStatus(config, runtime, {
        refresh: args.refresh === true,
        signal: exec.signal,
        cwd,
      })
    } catch (error) {
      return `[token-saver] ${error instanceof Error ? error.message : String(error)}`
    }
  },
  })
}

function registerCommands(commandsCtx, pluginCtx, cfg, runtime) {
  if (commandsCtx?.commands?.register === undefined) return
  commandsCtx.commands.register({
    name: 'token-saver',
    description: 'Token saver: status | models | refresh | help',
    input: { hint: '<status|models|refresh|help>' },
    handler: async ({ agent, rawInput }) => {
      const sub = String(rawInput ?? '').trim().split(/\s+/)[0]?.toLowerCase() || 'status'
      try {
        if (sub === 'help') return { kind: 'text', text: helpText(cfg) }
        if (sub === 'models') return { kind: 'text', text: formatModels(cfg) }
        if (sub === 'status' || sub === 'refresh') {
          let cwd = process.cwd()
          let selection
          try {
            if (agent !== undefined) {
              cwd = pluginCtx.workingDirectory.get(agent.session)
              selection = agent.model?.current?.()
            }
          } catch {
            // Keep the fallback cwd and no selection.
          }
          const text = await formatStatus(cfg, runtime, {
            refresh: sub === 'refresh',
            cwd,
            selection,
          })
          return { kind: 'text', text }
        }
        return { kind: 'error', text: 'usage: /token-saver [status|models|refresh|help]' }
      } catch (error) {
        return {
          kind: 'error',
          text: `[token-saver] ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },
  })
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const runtime = createRuntime()

  registerCommandsService(ctx, config, runtime)

  if (config.enabled === false) return

  // Expose a DSH selector level between High and Max for the configured providers.
  // The actual upstream request is mapped to extraHigh.mapTo by lib/extra-high.js.
  let extraHighHandle
  try {
    extraHighHandle = installExtraHigh(ctx.llm, config.extraHigh)
  } catch (error) {
    ctx.logger?.warn?.(
      `token-saver: Extra high selector level is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
    extraHighHandle = {
      active: false,
      providers: [],
      currentProviders: () => [],
      restore() {},
    }
  }

  if (extraHighHandle.active) {
    const notifyModelsUpdated = () => {
      for (const provider of extraHighHandle.currentProviders()) {
        try {
          ctx.emit('llm/models-updated', provider)
        } catch {
          // The UI will pick the catalog up on its next load.
        }
      }
    }
    ctx.effect(() => {
      let timer
      let offAdapters
      try {
        offAdapters = ctx.on('llm/adapters-updated', () => {
          if (timer !== undefined) clearTimeout(timer)
          timer = setTimeout(() => {
            timer = undefined
            notifyModelsUpdated()
          }, 0)
        })
      } catch {
        offAdapters = undefined
      }
      timer = setTimeout(() => {
        timer = undefined
        notifyModelsUpdated()
      }, 50)
      return () => {
        if (timer !== undefined) clearTimeout(timer)
        try {
          offAdapters?.()
        } catch {
          // Already disposed.
        }
      }
    }, 'token-saver-extra-high-refresh')
    ctx.effect(() => () => extraHighHandle.restore(), 'token-saver-extra-high')
  }

  const toolWhen = ({ modelSelection }) => isActiveSelection(config, modelSelection)
  const runTool = createRunTool(ctx, config, runtime)
  const modelsTool = createModelsTool(ctx, config, runtime)

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(runTool, { when: toolWhen }),
      ctx.tools.register(modelsTool, { when: toolWhen }),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {
          // Already disposed.
        }
      }
    }
  }, 'token-saver-tools')

  /** @type {Map<object, { off?: () => void, unavailable?: boolean, release?: () => void }>} */
  const states = new Map()

  const sectionText = GUIDANCE

  const applyGuidance = (agent, active) => {
    let state = states.get(agent)
    if (state === undefined) {
      state = { off: undefined, unavailable: false, release: undefined }
      states.set(agent, state)
      try {
        state.release = agent.ctx.effect(() => () => {
          const off = state.off
          state.off = undefined
          if (off !== undefined) {
            try {
              off()
            } catch {
              // Already disposed.
            }
          }
        }, 'token-saver-guidance')
      } catch {
        state.release = undefined
      }
    }

    if (active) {
      if (state.off === undefined && state.unavailable !== true) {
        try {
          state.off = agent.ctx.systemPrompt.section({
            name: GUIDANCE_SECTION,
            order: 2640,
            text: sectionText,
          })
        } catch (error) {
          state.unavailable = true
          ctx.logger?.warn?.(
            `token-saver: cannot add guidance section: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    } else if (state.off !== undefined) {
      const off = state.off
      state.off = undefined
      try {
        off()
      } catch {
        // Already disposed.
      }
    }
  }

  const selectionOf = (agent) => {
    try {
      return agent.model?.current?.()
    } catch {
      return undefined
    }
  }

  const syncAgent = (agent, selection) => {
    applyGuidance(agent, isActiveSelection(config, selection))
  }

  const disposeAgent = (agent) => {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    const off = state.off
    state.off = undefined
    if (off !== undefined) {
      try {
        off()
      } catch {
        // Already disposed.
      }
    }
    try {
      state.release?.()
    } catch {
      // Already disposed.
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      syncAgent(agent, selectionOf(agent))
    } catch (error) {
      ctx.logger?.warn?.(
        `token-saver: cannot initialize agent guidance: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgent(agent)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    try {
      syncAgent(agent, event.data)
    } catch (error) {
      ctx.logger?.warn?.(
        `token-saver: model switch failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })

  try {
    for (const agent of ctx.agents.list()) {
      try {
        syncAgent(agent, selectionOf(agent))
      } catch {
        // Keep scanning other agents.
      }
    }
  } catch (error) {
    ctx.logger?.warn?.(
      `token-saver: cannot scan agents: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  ctx.effect(() => () => {
    for (const agent of [...states.keys()]) disposeAgent(agent)
  }, 'token-saver-guidance')
}

function registerCommandsService(ctx, config, runtime) {
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (commandsCtx) => {
      registerCommands(commandsCtx, ctx, config, runtime)
    })
  } else if (ctx.get('commands')) {
    registerCommands(ctx, ctx, config, runtime)
  }
}

export { formatModels }
