import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SecureFileSystem } from '../../security/windows-safe-file-system'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { listTemporaryDirectory } from '../../../test/helpers/temporary-directory'
import { normalizeProjectPrompts } from '../prompt-file-normalization'

let projectRoot = ''
let promptsDirectory = ''

beforeEach(() => {
  projectRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-prompts-')))
  promptsDirectory = path.join(projectRoot, '.ai-novel', 'prompts')
  fs.mkdirSync(promptsDirectory, { recursive: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(projectRoot, { recursive: true, force: true })
})

function seed(files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(promptsDirectory, name)), { recursive: true })
    fs.writeFileSync(path.join(promptsDirectory, name), content)
  }
}

function snapshot(directory = promptsDirectory, prefix = ''): Record<string, string> {
  const files: Record<string, string> = {}
  for (const entry of listTemporaryDirectory(directory)) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) Object.assign(files, snapshot(absolute, `${prefix}${entry.name}/`))
    else files[`${prefix}${entry.name}`] = fs.readFileSync(absolute, 'utf8')
  }
  return files
}

function recordingFileSystem(options: { failWrite?: string, afterWrite?: (name: string) => void } = {}) {
  const writes: string[] = []
  const calls: string[] = []
  const nameOf = (relativePath: string) => path.relative(promptsDirectory, path.join(projectRoot, relativePath)).split(path.sep).join('/')
  const fileSystem: SecureFileSystem = {
    ...nodeTestSecureFileSystem,
    async listDirectory(capability) {
      calls.push('list')
      return nodeTestSecureFileSystem.listDirectory(capability)
    },
    async writeTextAtomically(capability, content, beforeReplace) {
      const name = nameOf(capability.relativePath)
      writes.push(name)
      if (name === options.failWrite) throw new Error('SECURE_FS_WRITE_FAILED')
      await nodeTestSecureFileSystem.writeTextAtomically(capability, content, beforeReplace)
      options.afterWrite?.(name)
    },
  }
  return { fileSystem, writes, calls }
}

describe('作品提示词规整（主进程打开时）', () => {
  const original = ' { "key": "draft", "content": "作者原文" }\r\n'
  const tagged = { key: 'draft', content: '作者原文', writingLanguage: 'zh-CN' }
  const converted = JSON.stringify(tagged, null, 2)
  const edited = JSON.stringify({ ...tagged, content: 'edited' })

  it.each([
    ['legacy only', original, undefined, converted],
    ['coexisting', original, edited, edited],
    ['missing marker', undefined, original, converted],
    ['interrupted after write', original, converted, converted],
  ] as const)('一次规整到位并且重跑不再写：%s', async (_state, legacy, localized, expected) => {
    seed({ ...(legacy && { 'draft.json': legacy }), ...(localized && { 'draft.zh-CN.json': localized }) })
    await normalizeProjectPrompts(projectRoot, recordingFileSystem().fileSystem)
    const after = snapshot()
    expect(after).toEqual({
      ...(legacy && { 'draft.json': '', '.legacy/draft.json.bak': legacy }),
      'draft.zh-CN.json': expected,
    })
    const rerun = recordingFileSystem()
    await normalizeProjectPrompts(projectRoot, rerun.fileSystem)
    expect(snapshot()).toEqual(after)
    expect(rerun.writes).toEqual([])
  })

  it('没有要规整的文件时不经安全文件层', async () => {
    seed({ 'draft.zh-CN.json': edited, 'draft.json': '' })
    const { fileSystem, calls, writes } = recordingFileSystem()
    await normalizeProjectPrompts(projectRoot, fileSystem)
    expect(calls).toEqual([])
    expect(writes).toEqual([])
  })

  it.each([
    [original, ['draft.json']],
    ['older', ['.legacy/draft.json.1.bak', 'draft.json']],
  ] as const)('相同的备份复用、不同的备份编号', async (previous, expectedWrites) => {
    seed({ 'draft.json': original, 'draft.zh-CN.json': edited, '.legacy/draft.json.bak': previous })
    const { fileSystem, writes } = recordingFileSystem()
    await normalizeProjectPrompts(projectRoot, fileSystem)
    expect(writes).toEqual(expectedWrites)
    expect(snapshot()['.legacy/draft.json.bak']).toBe(previous)
    expect(snapshot()[expectedWrites[0] === 'draft.json' ? '.legacy/draft.json.bak' : '.legacy/draft.json.1.bak']).toBe(original)
  })

  it('写完备份后旧文件被外部改过时保留外部改动', async () => {
    seed({ 'draft.json': original })
    const { fileSystem } = recordingFileSystem({ afterWrite: name => {
      if (name === '.legacy/draft.json.bak') fs.writeFileSync(path.join(promptsDirectory, 'draft.json'), edited)
    } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await normalizeProjectPrompts(projectRoot, fileSystem)
    expect(snapshot()['.legacy/draft.json.bak']).toBe(original)
    expect(snapshot()['draft.json']).toBe(edited)
  })

  it('一组备份失败时保留原文件，其他组照常规整', async () => {
    const next = '{"key":"next","content":"next"}'
    seed({ 'draft.json': original, 'next.json': next })
    const { fileSystem } = recordingFileSystem({ failWrite: '.legacy/next.json.bak' })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await normalizeProjectPrompts(projectRoot, fileSystem)
    const after = snapshot()
    expect(after['next.json']).toBe(next)
    expect(after['draft.json']).toBe('')
    expect(after['.legacy/draft.json.bak']).toBe(original)
  })

  it('有文件读不出时这一轮不规整', async () => {
    seed({ 'draft.json': original, 'other.zh-CN.json': edited })
    const { fileSystem, writes } = recordingFileSystem()
    const failing: SecureFileSystem = { ...fileSystem, readText: async () => { throw new Error('SECURE_FS_READ_FAILED') } }
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await normalizeProjectPrompts(projectRoot, failing)
    expect(writes).toEqual([])
    expect(snapshot()['draft.json']).toBe(original)
  })
})
