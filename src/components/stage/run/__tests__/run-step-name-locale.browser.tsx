/* eslint-disable react-refresh/only-export-components */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StoreApi } from 'zustand'

import type { InterfaceLocale } from '../../../../i18n/types'
import { createPlanningMaterialWorkflow } from '../../../../services/workflows/planning-material-workflow'
import { diagnosticWorkflowForCall, type LLMCallRecord } from '../../../../services/stats-service'
import { setActiveProjectSessionContext } from '../../../../shared/project-session-context'
import { useLocaleStore } from '../../../../stores/locale-store'
import { useProjectStore } from '../../../../stores/project-store'
import { useWorkflowStore } from '../../../../stores/workflow-store'
import { RunCard } from '../RunCard'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = { projectId: '灯塔', projectPath: 'C:/novels/lighthouse', leaseId: '本次打开' }
const restores = [useProjectStore, useWorkflowStore, useLocaleStore].map(store => {
  const state = (store as StoreApi<unknown>).getState()
  return () => (store as StoreApi<unknown>).setState(state, true)
})
let root: Root, host: HTMLDivElement

function Card() {
  const run = useWorkflowStore(state => state.history[0])
  return run ? <RunCard run={run} /> : null
}

const showIn = (locale: InterfaceLocale) => act(async () => useLocaleStore.setState({ interfaceLocale: locale, locale: locale === 'zh-CN' ? 'zh-CN' : 'en-US' }))
const stepNames = () => [...host.querySelectorAll('.run-step-name')].map(node => node.textContent)

beforeEach(() => {
  useLocaleStore.setState({ locale: 'zh-CN', interfaceLocale: 'zh-CN', initialized: true })
  useProjectStore.setState({ currentProject: { id: session.projectId, path: session.projectPath, sessionLease: session.leaseId, novelConfig: {} } as never })
  useWorkflowStore.setState({ activeRuns: [], history: [], waitingRuns: {}, currentRun: null })
  setActiveProjectSessionContext(session)
  Object.assign(window, { aiNovelAPI: { invoke: vi.fn(async (channel: string) => {
    if (channel === 'skills:list-user') return []
    if (channel === 'fs:check-exists') return false
    throw new Error(`测试未配置桌面调用：${channel}`)
  }), on: () => () => {}, once: vi.fn(), send: vi.fn() } })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount()); host.remove()
  setActiveProjectSessionContext(null); restores.forEach(restore => restore()); vi.restoreAllMocks()
})

async function startInChinese() {
  await useWorkflowStore.getState().startWorkflow(createPlanningMaterialWorkflow({ projectSession: session, materials: [] }))
  await act(async () => root.render(<Card />))
}

it('中文界面建的运行，切到英文界面后运行卡片的步骤名显示英文', async () => {
  await startInChinese()
  expect(stepNames()).toEqual(['写入项目知识库'])
  await showIn('en-US')
  expect(stepNames()).toEqual(['Add to project knowledge'])
})

it('中文界面建的运行，切到日文界面后运行卡片的步骤名显示日文', async () => {
  await startInChinese()
  await showIn('ja-JP')
  expect(stepNames()).toEqual(['プロジェクトのナレッジベースに追加'])
})

it('中文界面建的运行，复制的安全诊断按复制时的语言写步骤名', async () => {
  await startInChinese()
  const run = useWorkflowStore.getState().history[0]
  const step = run.steps[0]
  const call: LLMCallRecord = {
    id: 1, modelId: 'model', modelName: 'Model', purpose: 'planning', promptTokens: 1, completionTokens: 1, totalTokens: 2,
    durationMs: 0, success: true, finishReason: 'stop', createdAt: step.completedAt!,
  }
  expect(diagnosticWorkflowForCall(call, [run], session.projectPath, 'en-US').stepName).toBe('Add to project knowledge')
})
