import test from 'node:test'
import assert from 'node:assert/strict'

import { findExecutable, parseAgentResult, runProcess } from '../lib/cli.js'

test('parses a Qoder/CodeBuddy result envelope and credits', () => {
  const parsed = parseAgentResult(
    '{"type":"result","subtype":"success","is_error":false,"result":"hello","total_credits":1.83,"duration_ms":4200}',
    '',
  )
  assert.equal(parsed.parsed, true)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.result, 'hello')
  assert.equal(parsed.credits, 1.83)
  assert.equal(parsed.durationMs, 4200)
})

test('parses a result line after noisy stdout', () => {
  const parsed = parseAgentResult(
    'some log line\n{"type":"result","subtype":"success","result":"final"}\n',
    '',
  )
  assert.equal(parsed.ok, true)
  assert.equal(parsed.result, 'final')
})

test('parses a CodeBuddy 2.192 JSON event array', () => {
  const parsed = parseAgentResult(JSON.stringify([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly: OK' }] },
    { type: 'reasoning', content: [], rawContent: [{ type: 'reasoning_text', text: 'thinking' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'OK',
      duration_ms: 2218,
      total_cost_usd: 0,
    },
  ]), '')
  assert.equal(parsed.parsed, true)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.result, 'OK')
  assert.equal(parsed.durationMs, 2218)
})

test('reports JSON error envelopes', () => {
  const parsed = parseAgentResult(
    '{"type":"result","subtype":"error","is_error":true,"result":"Authentication required. Please use /login command"}',
    '',
  )
  assert.equal(parsed.parsed, true)
  assert.equal(parsed.ok, false)
  assert.match(parsed.error, /Authentication required/)
})

test('invalid output is not parsed as a result', () => {
  const parsed = parseAgentResult('plain text only', 'stderr line')
  assert.equal(parsed.parsed, false)
  assert.equal(parsed.ok, false)
})

test('runProcess passes stdin and returns stdout', async () => {
  const node = await findExecutable(process.execPath)
  assert.ok(node)
  const result = await runProcess(node, ['-e', 'process.stdin.pipe(process.stdout)'], {
    input: 'hello over stdin',
    timeoutMs: 5000,
  })
  assert.equal(result.stdout, 'hello over stdin')
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
  assert.equal(result.spawnErrorCode, undefined)
})

test('runProcess enforces timeout and abort', async () => {
  const node = await findExecutable(process.execPath)
  const timed = await runProcess(node, ['-e', 'setTimeout(() => console.log("late"), 5000)'], {
    timeoutMs: 200,
  })
  assert.equal(timed.timedOut, true)
  assert.ok(timed.durationMs < 4000)

  const controller = new AbortController()
  const run = runProcess(node, ['-e', 'setTimeout(() => console.log("late"), 5000)'], {
    timeoutMs: 5000,
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 100)
  const aborted = await run
  assert.equal(aborted.aborted, true)
  assert.ok(aborted.durationMs < 4000)
})

test('findExecutable returns undefined for a missing command', async () => {
  assert.equal(await findExecutable('definitely-not-a-real-token-saver-command'), undefined)
})
