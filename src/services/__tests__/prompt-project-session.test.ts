import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT, repoSourceFiles } from '../../../test/helpers/repo-source-files'

import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { setActiveProjectSessionContext } from '../../shared/project-session-context'
import { ipc } from '../ipc-client'
import {
  BUILTIN_PROMPTS,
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

// 生产里每次打开项目都发新租约；测试照做，每条用例的会话互不共用目录缓存。
let opened = 0
let sessionA: ProjectSessionContext
let sessionB: ProjectSessionContext
let replacementSessionA: ProjectSessionContext

function customTemplate(content: string): PromptTemplate {
  return {
    key: 'first_chapter_draft',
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

describe('project custom prompt session ownership', () => {
  it.each([
    ['zh-CN', true],
    ['en-US', false],
  ] as const)('%s project save migrates the untagged file only for Chinese', async (writingLanguage, migratesLegacy) => {
    const legacyPath = `${sessionA.projectPath}/.ai-novel/prompts/first_chapter_draft.json`
    const localizedPath = `${sessionA.projectPath}/.ai-novel/prompts/first_chapter_draft.${writingLanguage}.json`
    const files = new Map<string, string>([[legacyPath, '{invalid json']])
    vi.mocked(ipc.invoke).mockResolvedValue({ templates: [], diagnostics: [] } as never)
    vi.mocked(ipc.invokeWithProjectSession).mockImplementation((async (
      _session: ProjectSessionContext,
      channel: string,
      ...args: unknown[]
    ) => {
      if (channel === 'fs:check-exists') {
        const target = String(args[0])
        return target.endsWith('/.ai-novel/prompts') || files.has(target)
      }
      if (channel === 'fs:list-dir') return [...files.keys()].map(filePath => ({
        name: filePath.slice(filePath.lastIndexOf('/') + 1),
        path: filePath,
        isDir: false,
      }))
      if (channel === 'fs:read-file') return { success: true, content: files.get(String(args[0])) ?? '' }
      if (channel === 'fs:write-file') {
        files.set(String(args[0]), String(args[1]))
        return { success: true }
      }
      throw new Error(`unexpected channel: ${channel}`)
    }) as never)

    await expect(saveProjectCustomPrompt(sessionA, {
      ...customTemplate('saved prompt'),
      writingLanguage,
    })).resolves.toBe(true)

    expect(files.get(localizedPath)).toContain('saved prompt')
    expect(files.get(legacyPath)).toBe(migratesLegacy ? '' : '{invalid json')
    setActiveProjectSessionContext(replacementSessionA)
    const reopened = await promptCatalog.list(replacementSessionA, 'zh-CN')
    if (migratesLegacy) {
      expect(reopened.projectError).toBeUndefined()
    } else {
      expect(String(reopened.projectError)).toContain('「first_chapter_draft.json」')
    }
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
          name: 'first_chapter_draft.json',
          path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.json`,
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
          name: 'first_chapter_draft.json',
          path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.json`,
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
            name: 'first_chapter_draft.json',
            path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.json`,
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
          name: 'first_chapter_draft.json',
          path: `${session.projectPath}/.ai-novel/prompts/first_chapter_draft.json`,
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
