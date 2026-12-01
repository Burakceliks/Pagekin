import { afterEach, expect, it, vi } from 'vitest'

import { shown } from '../../../i18n/__tests__/shown-locale'
import type { WorkflowContext } from '../../../stores/workflow-store'
import { runPostProcessPipeline } from '../workflow-utils'

const projectSession = { projectId: 'project-1', leaseId: 'lease-1', projectPath: 'C:/novel' } as const

const storedRow = (stepKey: string, label: string, ok: boolean) => ({
  stepKey, label, ok, critical: false, completedAt: ok ? '2026-12-01T00:00:00.000Z' : '', errorMsg: '', lastAttemptAt: '', attemptCount: 1,
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('中文运行修复英文界面时落库的后处理：汇总日志里的步骤名按本次运行的语言写', async () => {
  let charactersOk = false
  const invoke = vi.fn(async (channel: string) => {
    switch (channel) {
      case 'db:post-process-get-latest-run':
        return { id: 'run-1', triggerSourceType: 'chapter', triggerSourceId: '2', sourceLabel: 'Chapter 2', allCriticalPassed: false, createdAt: '', updatedAt: '' }
      case 'db:post-process-get-steps':
        return [storedRow('kb_import', 'Import into knowledge base', true), storedRow('character_cards', 'Update character state', charactersOk)]
      case 'db:post-process-mark-step-ok':
        charactersOk = true
        return { success: true }
      default:
        throw new Error(`Unexpected IPC channel: ${channel}`)
    }
  })
  vi.stubGlobal('window', { aiNovelAPI: { invoke, on: vi.fn(), once: vi.fn(), send: vi.fn() } })
  const context: WorkflowContext = {
    runId: 'repair-zh', projectPath: projectSession.projectPath, projectSession, writingLanguage: 'zh-CN',
    uiLocale: 'zh-CN', interfaceLocale: shown('zh-CN'), data: {}, cancelled: false,
  }
  const log = vi.fn()

  await runPostProcessPipeline('C:/novel', 'chapter_2_finalize', '第 2 章', [
    { key: 'kb_import', label: '导入知识库', critical: false, executor: async () => ({ ok: true }) },
    { key: 'character_cards', label: '角色状态更新', critical: false, executor: async () => ({ ok: true }) },
  ], { log, setProgress: vi.fn(), appendText: vi.fn() }, { retryCount: 0, onlyFailed: true, cancellation: context, projectSession })

  const lines = log.mock.calls.map(([line]) => String(line))
  expect(lines).toContain('  成功：导入知识库')
  expect(lines).toContain('  成功：角色状态更新')
  expect(lines.join('\n')).not.toMatch(/Import into knowledge base|Update character state/)
})
