import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLLMStore } from '../../../stores/llm-store'
import { useProjectStore } from '../../../stores/project-store'
import { chapterWriteFormFromPrefill, launchChapterWrite } from '../chapter-write-launch'

const session = { projectId: 'novel', leaseId: 'lease', projectPath: 'C:/novel' }
const invoke = vi.fn()

beforeEach(() => {
  vi.stubGlobal('window', { aiNovelAPI: { invoke } })
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId } as never })
  useLLMStore.setState({ models: [{ id: 'writer', purposes: ['generation'] } as never] })
})

afterEach(() => {
  vi.unstubAllGlobals()
  useProjectStore.setState({ currentProject: null })
  useLLMStore.setState({ models: [] })
})

async function launchMessage() {
  const outcome = await launchChapterWrite({
    session, form: chapterWriteFormFromPrefill({}, 2000), generationModelId: 'writer',
    wordsPerChapter: 2000, ignoreFindingsOnce: false, locale: 'zh-CN',
  })
  return outcome.kind === 'authority-error' && outcome.message
}

it('读取定稿时遇到未知错误，说明没有开始写作', async () => {
  invoke.mockRejectedValueOnce(new Error('boom'))
  expect(await launchMessage()).toBe('没能读取已定稿章节，这次没有开始写作。请再试一次。')
})

it('重复定稿显示具体章号和修复方法', async () => {
  invoke.mockResolvedValueOnce({ status: 'invalid', duplicateChapterNumbers: [2] })
  expect(await launchMessage()).toBe('权威定稿的第 2 章存在重复记录。请先修复或移除冲突定稿，再继续创作。')
})
