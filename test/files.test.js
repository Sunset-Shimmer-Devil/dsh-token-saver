import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { collectAttachments, isSensitiveName, validateHintPaths } from '../lib/files.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'token-saver-files-'))
  await writeFile(path.join(root, 'a.txt'), 'alpha')
  await writeFile(path.join(root, 'b.md'), '# beta\n')
  await writeFile(path.join(root, '.env'), 'SECRET=1\n')
  await writeFile(path.join(root, 'binary.bin'), Buffer.from([1, 0, 2, 3]))
  await mkdir(path.join(root, 'sub'))
  await writeFile(path.join(root, 'sub', 'c.txt'), 'gamma')
  await mkdir(path.join(root, 'node_modules'))
  await writeFile(path.join(root, 'node_modules', 'skip.js'), 'module.exports = 1')
  return root
}

test('collects text files recursively, skipping sensitive, binary and ignored dirs', async () => {
  const root = await fixture()
  try {
    const collected = await collectAttachments({ cwd: root, paths: ['.'], maxChars: 10000 })
    assert.deepEqual(
      collected.files.map((file) => file.path.replaceAll('\\', '/')).sort(),
      ['a.txt', 'b.md', 'sub/c.txt'],
    )
    assert.equal(collected.files.find((file) => file.path === 'a.txt').content, 'alpha')
    assert.match(collected.notes.join('\n'), /sensitive/i)
    assert.match(collected.notes.join('\n'), /binary/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('explicit sensitive, binary, missing and outside-root files are rejected', async () => {
  const root = await fixture()
  const outside = await mkdtemp(path.join(os.tmpdir(), 'token-saver-outside-'))
  try {
    await writeFile(path.join(outside, 'outside.txt'), 'outside')
    await assert.rejects(
      collectAttachments({ cwd: root, paths: ['.env'], maxChars: 1000 }),
      /sensitive/i,
    )
    await assert.rejects(
      collectAttachments({ cwd: root, paths: ['binary.bin'], maxChars: 1000 }),
      /Binary file/i,
    )
    await assert.rejects(
      collectAttachments({ cwd: root, paths: ['missing.txt'], maxChars: 1000 }),
      /not found/i,
    )
    await assert.rejects(
      collectAttachments({ cwd: root, paths: [path.join(outside, 'outside.txt')], maxChars: 1000 }),
      /outside the session working directory/i,
    )
    const allowed = await collectAttachments({
      cwd: root,
      paths: [path.join(outside, 'outside.txt')],
      maxChars: 1000,
      allowOutsideRoot: true,
    })
    assert.equal(allowed.files[0].content, 'outside')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('character budget rejects oversized attachments', async () => {
  const root = await fixture()
  try {
    await assert.rejects(
      collectAttachments({ cwd: root, paths: ['a.txt', 'b.md', 'sub/c.txt'], maxChars: 5 }),
      /too large/i,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace hints validate paths without reading content and block secrets/outside', async () => {
  const root = await fixture()
  try {
    const hints = await validateHintPaths({ cwd: root, paths: ['sub/c.txt', 'a.txt'] })
    assert.deepEqual(hints, ['sub/c.txt', 'a.txt'])
    await assert.rejects(validateHintPaths({ cwd: root, paths: ['.env'] }), /sensitive/i)
    await assert.rejects(validateHintPaths({ cwd: root, paths: ['missing.txt'] }), /not found/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sensitive filename classification', () => {
  assert.equal(isSensitiveName('.env'), true)
  assert.equal(isSensitiveName('.env.local'), true)
  assert.equal(isSensitiveName('id_rsa'), true)
  assert.equal(isSensitiveName('server.pem'), true)
  assert.equal(isSensitiveName('auth.json'), true)
  assert.equal(isSensitiveName('secrets.yaml'), true)
  assert.equal(isSensitiveName('normal.txt'), false)
  assert.equal(isSensitiveName('keyboard.js'), false)
})
