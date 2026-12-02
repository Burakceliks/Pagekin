import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT, repoSourceFiles } from '../../../test/helpers/repo-source-files'

import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import { ipcPromptPersistence } from '../prompt-catalog'
import { ipc } from '../ipc-client'
import {
  BUILTIN_PROMPTS,
  deleteProjectCustomPrompt,
  EDITABLE_PROMPT_KEYS,
  getPromptVariableDescription,
  PROMPT_VARIABLE_DESCRIPTIONS_EN,
  promptCatalog,
  resolvePromptTemplate,
  saveProjectCustomPrompt,
  type PromptTemplate,
} from '../prompt-templates'

vi.mock('../ipc-client', () => ({
  ipc: {
    invoke: vi.fn(),
    invokeWithProjectSession: vi.fn(),
  },
}))

let opened = 0
let sessionA: ProjectSessionContext
let sessionB: ProjectSessionContext
let replacementSessionA: ProjectSessionContext

function customTemplate(content: string): PromptTemplate {
  return {
    key: 'first_chapter_draft',
    writingLanguage: 'zh-CN',
    name: '第一章草稿',
    description: '项目覆盖',
    variables: {},
    content,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}


const draftContent = async (session: ProjectSessionContext) => (
  await resolvePromptTemplate('first_chapter_draft', session, 'zh-CN')
)?.content

beforeEach(() => {
  vi.clearAllMocks()
  opened += 1
  sessionA = { projectId: 'project-a', leaseId: `lease-a-${opened}`, projectPath: 'C:/novels/project-a' }
  sessionB = { projectId: 'project-b', leaseId: `lease-b-${opened}`, projectPath: 'C:/novels/project-b' }
  replacementSessionA = { ...sessionA, leaseId: `lease-a-reopened-${opened}` }
  setActiveProjectSessionContext(sessionA)
})

afterEach(() => {
  setActiveProjectSessionContext(null)
})

function mockPromptFiles(initial: Record<string, string>, failWrite?: string, afterWrite?: (name: string) => void) {
  const dir = `${sessionA.projectPath}/.ai-novel/prompts`
  const files = new Map(Object.entries(initial))
  const directories = new Set([''])
  if ([...files.keys()].some(name => name.startsWith('.legacy/'))) directories.add('.legacy')
  const writes: string[] = []
  vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (
    _session: ProjectSessionContext, channel: string, target: string, content: string,
  ) => {
    const name = target.slice(dir.length + 1)
    if (channel === 'fs:check-exists') return files.has(name) || directories.has(name)
    if (channel === 'fs:list-dir') return [...files.keys(), ...directories].filter(file => file && !file.includes('/'))
      .map(file => ({ name: file, path: `${dir}/${file}`, isDir: directories.has(file) }))
    if (channel === 'fs:read-file') return { success: files.has(name), content: files.get(name) }
    if (channel === 'fs:mkdir') directories.add(name)
    else if (channel === 'fs:write-file') {
      writes.push(name)
      if (name === failWrite) return { success: false, failure: { code: 'FS_WRITE_FAILED' } }
      files.set(name, content)
      afterWrite?.(name)
    } else throw new Error(`unexpected channel: ${channel}`)
    return { success: true }
  }) as never)
  return { files, writes }
}

describe('project prompt file normalization', () => {
  const original = ' { "key": "draft", "content": "作者原文" }\r\n'
  const tagged = { key: 'draft', content: '作者原文', writingLanguage: 'zh-CN' }
  const converted = JSON.stringify(tagged, null, 2)
  const edited = JSON.stringify({ ...tagged, content: 'edited' })
  it.each([
    ['legacy only', original, undefined, converted],
    ['coexisting', original, edited, edited],
    ['missing marker', undefined, original, converted],
    ['interrupted after write', original, converted, converted],
  ] as const)('normalizes and loads %s on the first pass', async (_state, legacy, localized, expected) => {
    const { files, writes } = mockPromptFiles({
      ...(legacy && { 'draft.json': legacy }),
      ...(localized && { 'draft.zh-CN.json': localized }),
    })
    const receipt = { templates: [JSON.parse(expected)], diagnostics: [] }
    await expect(ipcPromptPersistence.loadProject(sessionA)).resolves.toEqual(receipt)
    const snapshot = Object.fromEntries(files)
    expect(snapshot).toEqual({
      ...(legacy && { 'draft.json': '', '.legacy/draft.json.bak': legacy }),
      'draft.zh-CN.json': expected,
    })
    writes.length = 0
    await expect(ipcPromptPersistence.loadProject(sessionA)).resolves.toEqual(receipt)
    expect(Object.fromEntries(files)).toEqual(snapshot)
    expect(writes).toEqual([])
  })

  it.each([
    [original, ['draft.json']],
    ['older', ['.legacy/draft.json.1.bak', 'draft.json']],
  ] as const)('reuses identical backups and numbers different ones', async (previous, expectedWrites) => {
    const { files, writes } = mockPromptFiles({ 'draft.json': original, 'draft.zh-CN.json': edited, '.legacy/draft.json.bak': previous })
    await ipcPromptPersistence.loadProject(sessionA)
    expect(writes).toEqual(expectedWrites)
    expect(files.get('.legacy/draft.json.bak')).toBe(previous)
    expect(files.get(expectedWrites[0] === 'draft.json' ? '.legacy/draft.json.bak' : '.legacy/draft.json.1.bak')).toBe(original)
  })

  it('keeps external edits made after writing the project backup', async () => {
    const { files } = mockPromptFiles({ 'draft.json': original }, undefined, name => {
      if (name === '.legacy/draft.json.bak') files.set('draft.json', edited)
    })
    await ipcPromptPersistence.loadProject(sessionA)
    expect(files.get('.legacy/draft.json.bak')).toBe(original)
    expect(files.get('draft.json')).toBe(edited)
  })

  it('keeps the original and loads other prompts if the backup write fails', async () => {
    const next = '{"key":"next","content":"next"}'
    const { files, writes } = mockPromptFiles({ 'draft.json': '{damaged', 'next.json': next }, '.legacy/next.json.bak')
    const receipt = await ipcPromptPersistence.loadProject(sessionA)
    expect(files.get('next.json')).toBe(next)
    expect(writes).not.toContain('next.json')
    expect(receipt.templates.map(prompt => prompt.key)).toEqual(['next'])
    expect(receipt.diagnostics).toMatchObject([{ key: 'draft' }])
  })
})

describe('project custom prompt session ownership', () => {
  it.each(['zh-CN', 'en-US'] as const)('%s project save backs up only its own damaged legacy prompt', async writingLanguage => {
    const legacyPath = 'first_chapter_draft.json'
    const localizedPath = `first_chapter_draft.${writingLanguage}.json`
    const original = '  {作者原文\r\n'
    const { files } = mockPromptFiles({ [legacyPath]: original })
    await expect(saveProjectCustomPrompt(sessionA, {
      ...customTemplate('saved prompt'),
      writingLanguage,
    })).resolves.toBe(true)

    expect(files.get(localizedPath)).toContain('saved prompt')
    expect(files.get(legacyPath)).toBe(writingLanguage === 'zh-CN' ? '' : original)
    expect(files.get(`.legacy/${legacyPath}.bak`)).toBe(writingLanguage === 'zh-CN' ? original : undefined)
    setActiveProjectSessionContext(replacementSessionA)
    const reopened = await promptCatalog.list(replacementSessionA, 'zh-CN')
    if (writingLanguage === 'zh-CN') {
      expect(reopened.projectError).toBeUndefined()
    } else {
      expect(String(reopened.projectError)).toContain('「first_chapter_draft.json」')
    }
  })

  it.each(['zh-CN', 'en-US'] as const)('%s project reset handles a damaged legacy prompt without a localized file', async writingLanguage => {
    const name = 'first_chapter_draft.json'
    const original = '  {作者原文\r\n'
    const { files } = mockPromptFiles({ [name]: original })
    await expect(deleteProjectCustomPrompt(sessionA, 'first_chapter_draft', writingLanguage)).resolves.toBe(true)
    expect(files.get(name)).toBe(writingLanguage === 'zh-CN' ? '' : original)
    expect(files.get(`.legacy/${name}.bak`)).toBe(writingLanguage === 'zh-CN' ? original : undefined)
  })

  it('keeps the Chinese project override across a reopen when deletion cannot back up the original', async () => {
    const name = 'first_chapter_draft.json'
    const localized = 'first_chapter_draft.zh-CN.json'
    const override = JSON.stringify(customTemplate('current prompt'))
    const { files } = mockPromptFiles({ [name]: JSON.stringify(customTemplate('old prompt')), [localized]: override }, `.legacy/${name}.bak`)
    await expect(deleteProjectCustomPrompt(sessionA, 'first_chapter_draft', 'zh-CN')).resolves.toBe(false)
    expect(files.get(localized)).toBe(override)
    setActiveProjectSessionContext(replacementSessionA)
    await expect(draftContent(replacementSessionA)).resolves.toBe('current prompt')
  })

  it('keeps the Chinese project override when the original changes while deletion backs it up', async () => {
    const name = 'first_chapter_draft.json'
    const localized = 'first_chapter_draft.zh-CN.json'
    const override = JSON.stringify(customTemplate('current prompt'))
    let armed = false
    const { files } = mockPromptFiles({ [localized]: override }, undefined, written => {
      if (armed && written === `.legacy/${name}.bak`) files.set(name, JSON.stringify(customTemplate('external edit')))
    })
    await expect(draftContent(sessionA)).resolves.toBe('current prompt')
    files.set(name, JSON.stringify(customTemplate('old prompt')))
    armed = true
    await expect(deleteProjectCustomPrompt(sessionA, 'first_chapter_draft', 'zh-CN')).resolves.toBe(false)
    expect(files.get(localized)).toBe(override)
    setActiveProjectSessionContext(replacementSessionA)
    await expect(draftContent(replacementSessionA)).resolves.toBe('current prompt')
  })

  it('saves the Chinese project override and keeps the damaged original when backup fails', async () => {
    const name = 'first_chapter_draft.json'
    const { files } = mockPromptFiles({ [name]: '{作者原文' }, `.legacy/${name}.bak`)
    const template = customTemplate('saved prompt')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(saveProjectCustomPrompt(sessionA, template)).resolves.toBe(true)
    expect(logged).toHaveBeenCalledWith(expect.any(String), `${sessionA.projectPath}/.ai-novel/prompts/${name}`, expect.anything())
    logged.mockRestore()
    expect(JSON.parse(files.get('first_chapter_draft.zh-CN.json')!)).toEqual(template)
    expect(files.get(name)).toBe('{作者原文')
    setActiveProjectSessionContext(replacementSessionA)
    expect((await promptCatalog.list(replacementSessionA)).projectError).toBeUndefined()
    await expect(draftContent(replacementSessionA)).resolves.toBe('saved prompt')
  })

  it('does not let a delayed project A load overwrite the completed project B cache', async () => {
    const delayedARead = deferred<{ success: boolean; content: string }>()
    const aReadStarted = deferred<void>()

    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (
      session: ProjectSessionContext,
      channel: string,
    ) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') {
        return [{
          name: 'first_chapter_draft.zh-CN.json',
          path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.zh-CN.json`,
          isDir: false,
          size: 1,
          modifiedAt: '',
        }]
      }
      if (channel === 'fs:read-file' && session.projectId === sessionA.projectId) {
        aReadStarted.resolve()
        return delayedARead.promise
      }
      if (channel === 'fs:read-file') {
        return { success: true, content: JSON.stringify(customTemplate('project B override')) }
      }
      throw new Error(`unexpected channel: ${channel}`)
    }) as never)

    const loadA = promptCatalog.list(sessionA)
    await aReadStarted.promise

    setActiveProjectSessionContext(sessionB)
    await expect(draftContent(sessionB)).resolves.toBe('project B override')

    delayedARead.resolve({ success: true, content: JSON.stringify(customTemplate('project A override')) })
    const lateA = await loadA
    expect(lateA.projectError).toBeDefined()
    expect(lateA.prompts.find(({ template }) => template.key === 'first_chapter_draft')?.template.content).not.toBe('project A override')

    await expect(draftContent(sessionB)).resolves.toBe('project B override')
    await expect(draftContent(sessionA)).rejects.toThrow()
  })

  it('fails closed when the same project path is reopened with a new lease', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (
      session: ProjectSessionContext,
      channel: string,
    ) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') {
        return [{
          name: 'first_chapter_draft.zh-CN.json',
          path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.zh-CN.json`,
          isDir: false,
          size: 1,
          modifiedAt: '',
        }]
      }
      if (channel === 'fs:read-file') {
        return {
          success: true,
          content: JSON.stringify(customTemplate(`override for ${session.leaseId}`)),
        }
      }
      throw new Error(`unexpected channel: ${channel}`)
    }) as never)

    await expect(draftContent(sessionA)).resolves.toBe(`override for ${sessionA.leaseId}`)

    setActiveProjectSessionContext(replacementSessionA)
    await expect(draftContent(sessionA)).rejects.toThrow()
    await expect(draftContent(replacementSessionA)).resolves.toBe(`override for ${replacementSessionA.leaseId}`)
  })

  it('isolates one damaged project prompt while publishing the remaining valid overrides', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (
      session: ProjectSessionContext,
      channel: string,
      ...args: unknown[]
    ) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') {
        return [
          {
            name: 'first_chapter_draft.zh-CN.json',
            path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.zh-CN.json`,
            isDir: false,
            size: 1,
            modifiedAt: '',
          },
          {
            name: 'next_chapter_draft.json',
            path: `${session.projectPath}/.ai-novel/prompts/next_chapter_draft.json`,
            isDir: false,
            size: 1,
            modifiedAt: '',
          },
        ]
      }
      if (channel === 'fs:read-file' && String(args[0]).includes('first_chapter')) {
        return { success: true, content: JSON.stringify(customTemplate('partial override')) }
      }
      if (channel === 'fs:read-file') {
        return { success: false, content: '', error: 'injected read failure' }
      }
      throw new Error(`unexpected channel: ${channel}`)
    }) as never)

    const listing = await promptCatalog.list(sessionA)
    expect(String(listing.projectError)).toContain('next_chapter_draft.json')
    expect(listing.prompts.find(({ template }) => template.key === 'first_chapter_draft')?.template.content).toBe('partial override')
    await expect(draftContent(sessionA)).resolves.toBe('partial override')
    expect(ipc.invokeWithProjectSession).toHaveBeenCalledWith(
      sessionA,
      'fs:check-exists',
      `${sessionA.projectPath}/.ai-novel/prompts`,
      sessionA.projectPath,
    )
    expect(vi.mocked(ipc.invokeWithProjectSession).mock.calls.every(([owner]) => (
      (owner as ProjectSessionContext).projectId === sessionA.projectId
      && (owner as ProjectSessionContext).leaseId === sessionA.leaseId
      && (owner as ProjectSessionContext).projectPath === sessionA.projectPath
    ))).toBe(true)
  })

  it('does not expose an old owner override to a workflow after its lease becomes stale', async () => {
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (
      session: ProjectSessionContext,
      channel: string,
    ) => {
      if (channel === 'fs:check-exists') return true
      if (channel === 'fs:list-dir') {
        return [{
          name: 'first_chapter_draft.zh-CN.json',
          path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.zh-CN.json`,
          isDir: false,
          size: 1,
          modifiedAt: '',
        }]
      }
      if (channel === 'fs:read-file') {
        return { success: true, content: JSON.stringify(customTemplate('old workflow override')) }
      }
      throw new Error(`unexpected channel: ${channel}`)
    }) as never)

    await expect(draftContent(sessionA)).resolves.toBe('old workflow override')

    setActiveProjectSessionContext(replacementSessionA)

    await expect(draftContent(sessionA)).rejects.toThrow()
  })

  it('requires every workflow prompt lookup to await catalog hydration with its frozen project session', () => {
    const sourceFiles = repoSourceFiles('src/services/workflows').filter((file) => !file.includes('/__tests__/') && file.endsWith('.ts'))
    const unsafeLookups = sourceFiles.flatMap((file) => {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')
      const workflowSessions = [...source.matchAll(/\bconst\s+(\w+)\s*=\s*requireWorkflowProjectSession\(context\)/g)]
        .map((match) => match[1])
      return [...source.matchAll(/resolvePromptTemplate\(([^)]*)\)/g)]
        .filter((match) => !match[1].includes('projectSession') && !workflowSessions.includes(match[1].split(',')[1]?.trim() ?? ''))
        .map((match) => `${file}:${source.slice(0, match.index).split('\n').length}`)
    })

    expect(unsafeLookups).toEqual([])
    expect(sourceFiles.some((file) => (
      readFileSync(file, 'utf8').includes('await resolvePromptTemplate(')
    ))).toBe(true)
  })

  it('provides audited English descriptions for every variable shown by editable prompts', () => {
    const editableTemplates = BUILTIN_PROMPTS.filter((template) => EDITABLE_PROMPT_KEYS.includes(template.key))

    for (const template of editableTemplates) {
      for (const variableName of Object.keys(template.variables)) {
        expect(PROMPT_VARIABLE_DESCRIPTIONS_EN, `${template.key}.${variableName}`).toHaveProperty(variableName)
        expect(getPromptVariableDescription(template, variableName, 'en-US')).toMatch(/[A-Za-z]/)
        expect(getPromptVariableDescription(template, variableName, 'en-US')).not.toMatch(/\p{Script=Han}/u)
        expect(getPromptVariableDescription(template, variableName, 'zh-CN'))
          .toBe(template.variables[variableName])
      }
    }

    expect(getPromptVariableDescription(
      BUILTIN_PROMPTS.find((template) => template.key === 'generate_global_config')!,
      'user_idea',
      'en-US',
    )).toBe('Idea or premise provided by the author')
    expect(getPromptVariableDescription(
      BUILTIN_PROMPTS.find((template) => template.key === 'next_chapter_draft')!,
      'filtered_context',
      'en-US',
    )).toBe('Knowledge-base search results')
    expect(getPromptVariableDescription(
      BUILTIN_PROMPTS.find((template) => template.key === 'consistency_check')!,
      'review_focus',
      'en-US',
    )).toBe('Review areas requested by the author (optional)')
  })
})
