/**
 * Child-process and CLI-output helpers.
 *
 * Everything here is free of DSH imports. Commands are always executed without
 * a shell; prompts are passed over stdin where supported.
 */

import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function expandHome(value) {
  const text = String(value ?? '')
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

export async function findExecutable(command) {
  const expanded = expandHome(command).trim()
  if (expanded === '') return undefined

  const candidates = []
  if (expanded.includes('/') || expanded.includes('\\')) {
    candidates.push(path.resolve(expanded))
  } else {
    const pathValue = process.env.PATH ?? ''
    for (const directory of pathValue.split(path.delimiter)) {
      if (directory === '') continue
      candidates.push(path.join(directory, expanded))
    }
  }

  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Keep looking.
    }
  }
  return undefined
}

function killProcess(child, signal) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform !== 'win32' && child.pid !== undefined) {
      process.kill(-child.pid, signal)
    } else {
      child.kill(signal)
    }
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Already gone.
    }
  }
}

/**
 * Run a process without a shell.
 *
 * @returns {Promise<{
 *   code: number|null, signal: string|null, stdout: string, stderr: string,
 *   timedOut: boolean, aborted: boolean, truncated: boolean,
 *   durationMs: number, spawnErrorCode?: string, spawnErrorMessage?: string
 * }>}
 */
export function runProcess(executable, args, options = {}) {
  const {
    input = '',
    cwd,
    env = {},
    timeoutMs = 600000,
    signal,
    maxStdoutBytes = 16 * 1024 * 1024,
    maxStderrBytes = 512 * 1024,
  } = options

  return new Promise((resolve) => {
    const startedAt = Date.now()
    let settled = false
    let child
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let timedOut = false
    let aborted = false
    let timer
    let killTimer
    let hardTimer
    const stdoutChunks = []
    const stderrChunks = []
    const abortListener = () => {
      aborted = true
      terminate()
    }

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (hardTimer !== undefined) clearTimeout(hardTimer)
      if (signal !== undefined) signal.removeEventListener('abort', abortListener)
    }

    const finish = (extra = {}) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        code: extra.code ?? null,
        signal: extra.signal ?? null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        aborted,
        truncated,
        durationMs: Date.now() - startedAt,
        spawnErrorCode: extra.spawnError?.code,
        spawnErrorMessage: extra.spawnError?.message,
      })
    }

    const terminate = () => {
      killProcess(child, 'SIGTERM')
      if (killTimer === undefined) {
        killTimer = setTimeout(() => killProcess(child, 'SIGKILL'), 2000)
        killTimer.unref?.()
      }
      if (hardTimer === undefined) {
        hardTimer = setTimeout(() => finish({ code: null, signal: 'SIGKILL' }), 6000)
        hardTimer.unref?.()
      }
    }

    if (signal?.aborted) {
      aborted = true
      finish({ code: null, signal: null })
      return
    }

    try {
      child = spawn(executable, args, {
        cwd,
        env: { ...process.env, NO_COLOR: '1', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      finish({ spawnError: error })
      return
    }

    child.on('error', (error) => finish({ spawnError: error }))
    child.on('close', (code, closeSignal) => finish({ code, signal: closeSignal }))

    child.stdout?.on('data', (chunk) => {
      if (truncated) return
      if (stdoutBytes + chunk.length > maxStdoutBytes) {
        const room = Math.max(0, maxStdoutBytes - stdoutBytes)
        if (room > 0) stdoutChunks.push(chunk.subarray(0, room))
        stdoutBytes = maxStdoutBytes
        truncated = true
        terminate()
        return
      }
      stdoutBytes += chunk.length
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (chunk) => {
      if (stderrBytes >= maxStderrBytes) return
      const room = Math.max(0, maxStderrBytes - stderrBytes)
      const slice = chunk.subarray(0, room)
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

    if (signal !== undefined) signal.addEventListener('abort', abortListener, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, Math.max(100, timeoutMs))
    timer.unref?.()

    if (child.stdin !== undefined) {
      child.stdin.on('error', () => {})
      if (input === undefined || input === null) child.stdin.end()
      else child.stdin.end(String(input))
    }
  })
}

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\([A-Za-z0-9]/g, '')
}

export function lastMeaningful(text, maxChars = 700) {
  const clean = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (clean.length === 0) return ''
  const joined = clean.slice(-3).join(' | ')
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
}

function tryJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/**
 * Parse the JSON result emitted by Qoder CN CLI / CodeBuddy CLI.
 * Returns `parsed: false` when stdout has no recognizable result envelope.
 */
export function parseAgentResult(stdout, stderr) {
  const clean = stripAnsi(stdout).trim()
  let parsed
  if (clean !== '') {
    const whole = tryJson(clean)
    if (whole.ok && whole.value && typeof whole.value === 'object' && !Array.isArray(whole.value)) parsed = whole.value
    if (parsed === undefined) {
      const lines = clean.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (!lines[index].startsWith('{') && !lines[index].startsWith('[')) continue
        const candidate = tryJson(lines[index])
        if (!candidate.ok) continue
        const value = candidate.value
        if (Array.isArray(value)) continue
        if (value && typeof value === 'object' && (value.type === 'result' || 'result' in value)) {
          parsed = value
          break
        }
      }
    }
  }

  if (parsed === undefined) {
    // CodeBuddy Code 2.192 emits a JSON event array: user message, reasoning,
    // assistant message(s), then a terminal result object.  Qoder's older
    // envelope is a single object; both forms are accepted here.
    const whole = tryJson(clean)
    if (whole.ok && Array.isArray(whole.value)) {
      for (let index = whole.value.length - 1; index >= 0; index -= 1) {
        const value = whole.value[index]
        if (value && typeof value === 'object' && !Array.isArray(value)
          && (value.type === 'result' || 'result' in value)) {
          parsed = value
          break
        }
      }
    }
  }

  if (parsed === undefined || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      parsed: false,
      ok: false,
      result: undefined,
      error: undefined,
      credits: undefined,
      durationMs: undefined,
      raw: undefined,
    }
  }

  const resultText = typeof parsed.result === 'string' ? parsed.result : undefined
  const subtypeError =
    typeof parsed.subtype === 'string' && parsed.subtype.toLowerCase().includes('error')
  const isError = parsed.is_error === true || parsed.type === 'error' || subtypeError
  const errorObject = parsed.error
  const errorText =
    (typeof errorObject === 'string' ? errorObject : errorObject?.message) ||
    (typeof parsed.message === 'string' ? parsed.message : undefined) ||
    (typeof parsed.result === 'string' ? parsed.result : undefined)

  const creditCandidates = [
    parsed.total_credits,
    parsed.credits,
    parsed.cost_credits,
    parsed.usage?.total_credits,
  ]
  let credits
  for (const candidate of creditCandidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      credits = candidate
      break
    }
  }
  const durationMs =
    typeof parsed.duration_ms === 'number' && Number.isFinite(parsed.duration_ms)
      ? parsed.duration_ms
      : undefined

  return {
    parsed: true,
    ok: !isError && typeof resultText === 'string' && resultText.trim() !== '',
    result: resultText,
    error: isError || typeof resultText !== 'string' ? errorText : undefined,
    credits,
    durationMs,
    raw: parsed,
  }
}
