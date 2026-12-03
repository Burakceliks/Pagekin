import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSecureFileSystem, type SecureFileSystem } from '../../security/windows-safe-file-system'
import { nodeTestSecureFileSystem } from '../../../test/helpers/node-test-secure-file-system'
import { listTemporaryDirectory } from '../../../test/helpers/temporary-directory'
import { normalizeProjectPrompts } from '../prompt-file-normalization'
import { PROMPT_FILE_READ_CONCURRENCY } from '../../../src/shared/bounded-map'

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
  const nameOf = (relativePath: string) => path.relative(promptsDirectory, path.join(projectRoot, relativePath)).split(path.sep).join('/')
  const fileSystem: SecureFileSystem = {
    ...nodeTestSecureFileSystem,
    async writeTextAtomically(capability, content, beforeReplace) {
      const name = nameOf(capability.relativePath)
      writes.push(name)
      if (name === options.failWrite) throw new Error('SECURE_FS_WRITE_FAILED')
      await nodeTestSecureFileSystem.writeTextAtomically(capability, content, beforeReplace)
      options.afterWrite?.(name)
    },
  }
  return { fileSystem, writes }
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

  it('没有要规整的文件时不写', async () => {
    seed({ 'draft.zh-CN.json': edited, 'draft.json': '' })
    const { fileSystem, writes } = recordingFileSystem()
    await normalizeProjectPrompts(projectRoot, fileSystem)
    expect(writes).toEqual([])
  })

  it('没有提示词目录时不报错、不写', async () => {
    fs.rmSync(promptsDirectory, { recursive: true })
    const logged = vi.spyOn(console, 'error')
    const { fileSystem, writes } = recordingFileSystem()
    await normalizeProjectPrompts(projectRoot, fileSystem)
    expect(logged).not.toHaveBeenCalled()
    expect(writes).toEqual([])
    expect(fs.existsSync(promptsDirectory)).toBe(false)
  })

  it('同时进行的安全层读取不超过上限', async () => {
    seed({ 'draft.json': original, ...Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}.zh-CN.json`, edited])) })
    const { fileSystem } = recordingFileSystem()
    let inFlight = 0
    let peak = 0
    const counting: SecureFileSystem = { ...fileSystem, readText: async (capability, maxBytes) => {
      peak = Math.max(peak, ++inFlight)
      try {
        await new Promise(resolve => setTimeout(resolve, 5))
        return await fileSystem.readText(capability, maxBytes)
      } finally {
        inFlight--
      }
    } }
    await normalizeProjectPrompts(projectRoot, counting)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(PROMPT_FILE_READ_CONCURRENCY)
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

  it('清空旧文件提交前被外部改过时保留外部改动', async () => {
    seed({ 'draft.json': original })
    const { fileSystem } = recordingFileSystem()
    const racing: SecureFileSystem = { ...fileSystem, writeTextAtomically: async (capability, content, beforeReplace) => {
      if (capability.relativePath.endsWith('draft.json') && content === '') fs.writeFileSync(path.join(promptsDirectory, 'draft.json'), edited)
      return fileSystem.writeTextAtomically(capability, content, beforeReplace)
    } }
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await normalizeProjectPrompts(projectRoot, racing)
    expect(snapshot()['.legacy/draft.json.bak']).toBe(original)
    expect(snapshot()['draft.json']).toBe(edited)
  })

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('旧文件离开原位前一刻的外部编辑不会被清掉', async () => {
    seed({ 'draft.json': original, 'draft.zh-CN.json': edited })
    const externalEdit = '{"key":"draft","content":"外部编辑"}'
    const editDraft = (capability: { relativePath: string }) => {
      if (capability.relativePath.split(/[\\/]/).at(-1) === 'draft.json') fs.writeFileSync(path.join(promptsDirectory, 'draft.json'), externalEdit)
    }
    const helper = createSecureFileSystem()
    const racing: SecureFileSystem = {
      ...helper,
      writeTextAtomically: (capability, content, beforeReplace) => helper.writeTextAtomically(capability, content, async () => {
        await beforeReplace?.()
        editDraft(capability)
      }),
      renameWithoutReplacing: async (capability, targetRelativePath) => {
        editDraft(capability)
        await helper.renameWithoutReplacing(capability, targetRelativePath)
      },
    }
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await normalizeProjectPrompts(projectRoot, racing)
    expect(Object.values(snapshot())).toContain(externalEdit)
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

  it('提示词目录是链接时不读链接指向的作品外文件', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-prompts-'))
    try {
      fs.writeFileSync(path.join(outside, 'draft.json'), original)
      fs.rmSync(promptsDirectory, { recursive: true })
      fs.symlinkSync(outside, promptsDirectory, 'junction')
      const reads = vi.spyOn(fs, 'readFileSync')
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { fileSystem, writes } = recordingFileSystem()
      await normalizeProjectPrompts(projectRoot, fileSystem)
      expect(reads.mock.calls.map(([file]) => String(file)).filter(file => file.includes('draft.json'))).toEqual([])
      expect(writes).toEqual([])
    } finally {
      fs.unlinkSync(promptsDirectory)
      fs.rmSync(outside, { recursive: true, force: true })
    }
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
