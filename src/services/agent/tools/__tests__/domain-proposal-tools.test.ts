import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore } from '../../../../stores/project-store'
import { createAgentExecutionContext } from '../project-context'
import { buildNovelConfigProposal, proposeNovelConfigTool } from '../propose-novel-config.tool'
import {
  buildChapterBlueprintProposal,
  proposeChapterBlueprintTool,
} from '../propose-chapter-blueprint.tool'
import { builtinTools } from '..'
import { toolRegistry } from '../../tool-registry'
import { startHostedAgentTurn } from '../../__tests__/agent-generation.fixture'

const invoke = vi.fn()
vi.mock('../../../ipc-client', () => ({
  ipc: { invokeWithProjectSession: (...args: unknown[]) => invoke(...args) },
}))

const project = {
  id: 'project-A', sessionLease: 'lease-A', name: 'A', path: 'C:\\novels\\A',
  novelConfig: {
    genre: '奇幻', subGenre: '', targetAudience: '青年', totalChapters: 10, wordsPerChapter: 3000,
    plotStructure: 'three_act', narrativePOV: 'third_limited', coreOutline: '旧大纲', worldSetting: '',
    goldenFinger: '', protagonistProfile: '', globalGuidance: '',
  },
  characterStates: '', createdAt: '', updatedAt: '',
}

const blueprint = {
  chapterNumber: 2, title: '旧标题', role: '发展', purpose: '推进调查', keyEvents: '找到线索',
  characters: ['林舟'], suspenseHook: '谁在说谎', userGuidance: '', notes: '', notesUpdatedAt: '',
}

beforeEach(() => {
  invoke.mockReset()
  useProjectStore.setState({ currentProject: project as never })
})

afterEach(() => {
  toolRegistry.unregister(proposeNovelConfigTool.name)
  toolRegistry.unregister(proposeChapterBlueprintTool.name)
  useProjectStore.setState({ currentProject: null })
  vi.unstubAllGlobals()
})

const session = { projectId: project.id, leaseId: project.sessionLease, projectPath: project.path }
function routeIpcToHost(domain: (channel: string, ...args: unknown[]) => Promise<unknown>) {
  invoke.mockImplementation((_session, channel: string, ...args: unknown[]) => (
    globalThis.window as unknown as { aiNovelAPI: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> } }
  ).aiNovelAPI.invoke(channel, ...args))
  return { session, passthrough: vi.fn(domain) }
}
const channels = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map(([channel]) => channel)

describe('explicit Agent domain proposals', () => {
  it('exposes exactly the two explicit project-fact proposal tools', () => {
    const factMutationTools = builtinTools.filter(tool => (
      tool.name.includes('config') || tool.name.includes('blueprint')
    ) && !tool.isReadOnly)
    expect(factMutationTools.map(tool => tool.name)).toEqual([
      'propose_novel_config',
      'propose_chapter_blueprint',
    ])
  })

  it('does not execute a model proposal when the user rejects the existing confirmation gate', async () => {
    toolRegistry.register(proposeNovelConfigTool)
    const callbacks = {
      onTextChunk: vi.fn(), onToolCallStart: vi.fn(), onToolCallComplete: vi.fn(),
      onToolCallConfirmRequired: vi.fn(async () => false), onDone: vi.fn(), onError: vi.fn(),
    }
    const options = routeIpcToHost(async channel => { throw new Error(`unexpected channel ${channel}`) })
    const { run, fixture } = await startHostedAgentTurn(['propose_novel_config\n{"changes":{"genre":"科幻"}}', '已取消。'], callbacks, options)
    await run
    expect(callbacks.onToolCallConfirmRequired).toHaveBeenCalledOnce()
    expect(options.passthrough).not.toHaveBeenCalled()
    expect(fixture.domainEffects.size).toBe(0)
    expect(fixture.recovery.rounds[0].actions[0].status).toBe('declined')
  })

  it('runs selected config-impact blueprint proposals through separate existing confirmations', async () => {
    toolRegistry.register(proposeNovelConfigTool)
    toolRegistry.register(proposeChapterBlueprintTool)
    const options = routeIpcToHost(async channel => {
      if (channel === 'db:blueprint-get') return blueprint
      throw new Error(`unexpected channel ${channel}`)
    })
    const confirmation = vi.fn()
      .mockResolvedValueOnce({
        confirmed: true,
        blueprintProposals: [{
          name: 'propose_chapter_blueprint',
          arguments: { chapter_number: 2, changes: { purpose: '埋下蓝钥匙线索' } },
        }],
      })
      .mockResolvedValueOnce(true)
    const callbacks = {
      onTextChunk: vi.fn(), onToolCallStart: vi.fn(), onToolCallComplete: vi.fn(),
      onToolCallConfirmRequired: confirmation, onDone: vi.fn(), onError: vi.fn(),
    }

    const { run, fixture } = await startHostedAgentTurn(
      ['propose_novel_config\n{"changes":{"coreOutline":"蓝钥匙来自旧案"}}', '配置与所选蓝图均已提交。'], callbacks as never, options)
    await run

    expect(confirmation).toHaveBeenCalledTimes(2)
    expect(confirmation.mock.calls[0][0]).toMatchObject({ toolName: 'propose_novel_config' })
    expect(confirmation.mock.calls[1][0]).toMatchObject({
      toolName: 'propose_chapter_blueprint',
      arguments: { chapter_number: 2, changes: { purpose: '埋下蓝钥匙线索' } },
    })
    expect(channels(options.passthrough)).toEqual(['db:blueprint-get'])
    expect(fixture.domainEffects.size).toBe(2)
    expect(useProjectStore.getState().currentProject?.novelConfig.coreOutline).toBe('蓝钥匙来自旧案')
    expect(callbacks.onDone).toHaveBeenCalledWith(
      '配置与所选蓝图均已提交。',
      [
        expect.objectContaining({ toolName: 'propose_novel_config', status: 'completed' }),
        expect.objectContaining({ toolName: 'propose_chapter_blueprint', status: 'completed' }),
      ],
      [],
    )
  })

  it('reports the real selected-blueprint failure instead of marking it successful', async () => {
    toolRegistry.register(proposeNovelConfigTool)
    toolRegistry.register(proposeChapterBlueprintTool)
    const options = routeIpcToHost(async channel => {
      if (channel === 'db:blueprint-get') return null
      throw new Error(`unexpected channel ${channel}`)
    })
    const confirmation = vi.fn()
      .mockResolvedValueOnce({
        confirmed: true,
        blueprintProposals: [{
          name: 'propose_chapter_blueprint',
          arguments: { chapter_number: 2, changes: { purpose: '埋下蓝钥匙线索' } },
        }],
      })
      .mockResolvedValueOnce(true)
    const callbacks = {
      onTextChunk: vi.fn(), onToolCallStart: vi.fn(), onToolCallComplete: vi.fn(),
      onToolCallConfirmRequired: confirmation, onDone: vi.fn(), onError: vi.fn(),
    }

    const { run, fixture } = await startHostedAgentTurn(
      ['propose_novel_config\n{"changes":{"coreOutline":"蓝钥匙来自旧案"}}', '蓝图更新失败。'], callbacks as never, options)
    await run

    expect(callbacks.onDone).toHaveBeenCalledWith(
      '蓝图更新失败。',
      [
        expect.objectContaining({ toolName: 'propose_novel_config', status: 'completed' }),
        expect.objectContaining({
          toolName: 'propose_chapter_blueprint', status: 'failed', error: '工具执行失败，请重试。',
        }),
      ],
      [],
    )
    expect(fixture.domainEffects.size).toBe(1)
    expect(fixture.recovery.rounds[0].actions[1].status).toBe('failed')
  })

  it('commits an approved novel-config proposal through the existing project adapter', async () => {
    invoke.mockResolvedValue({ success: true })

    const result = await proposeNovelConfigTool.execute({ changes: { genre: '科幻', totalChapters: 12 } }, createAgentExecutionContext())

    expect(result).toMatchObject({ success: true })
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-A', leaseId: 'lease-A' }),
      'project:update-config', 'project-A',
      expect.objectContaining({ novelConfig: expect.objectContaining({ genre: '科幻', totalChapters: 12 }) }),
      project.path,
    )
  })

  it('accepts the narrativePov field emitted by read_project_state and stores the canonical config field', async () => {
    invoke.mockResolvedValue({ success: true })

    const result = await proposeNovelConfigTool.execute({
      changes: { narrativePov: 'first_person' },
    }, createAgentExecutionContext())

    expect(result).toMatchObject({ success: true })
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-A', leaseId: 'lease-A' }),
      'project:update-config', 'project-A',
      expect.objectContaining({ novelConfig: expect.objectContaining({ narrativePOV: 'first_person' }) }),
      project.path,
    )
  })

  it.each([
    ['简体中文', 'zh-CN'],
    ['English', 'en-US'],
  ])('normalizes the common language label %s before storing config', async (label, canonical) => {
    invoke.mockResolvedValue({ success: true })

    const result = await proposeNovelConfigTool.execute({
      changes: { writingLanguage: label },
    }, createAgentExecutionContext())

    expect(result).toMatchObject({ success: true })
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-A', leaseId: 'lease-A' }),
      'project:update-config', 'project-A',
      expect.objectContaining({ novelConfig: expect.objectContaining({ writingLanguage: canonical }) }),
      project.path,
    )
  })

  it('reports the received and allowed values for an unsupported config enum', async () => {
    const result = await proposeNovelConfigTool.execute({
      changes: { writingLanguage: 'Esperanto' },
    }, createAgentExecutionContext())

    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('Esperanto')
    expect(result.error).toContain('zh-CN')
    expect(result.error).toContain('en-US')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('rejects unknown config fields without writing', async () => {
    const result = await proposeNovelConfigTool.execute({ changes: { apiKey: 'lure' } }, createAgentExecutionContext())
    expect(result).toMatchObject({ success: false })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('reports a failed config write without changing renderer facts', async () => {
    invoke.mockResolvedValue({ success: false, error: 'PROJECT_SESSION_STALE', failure: { code: 'PROJECT_SESSION_STALE' } })
    const result = await proposeNovelConfigTool.execute({ changes: { genre: '科幻' } }, createAgentExecutionContext())
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('项目已切换或重新打开') })
    expect(useProjectStore.getState().currentProject?.novelConfig.genre).toBe('奇幻')
  })

  it('merges an approved chapter-blueprint proposal into the existing target only', async () => {
    invoke
      .mockResolvedValueOnce(blueprint)
      .mockResolvedValueOnce({ success: true })

    const result = await proposeChapterBlueprintTool.execute({
      chapter_number: 2,
      changes: { title: '新标题', characters: ['林舟', '顾遥'] },
    }, createAgentExecutionContext())

    expect(result).toMatchObject({ success: true })
    expect(invoke).toHaveBeenNthCalledWith(2,
      expect.objectContaining({ projectId: 'project-A', leaseId: 'lease-A' }),
      'db:blueprint-upsert',
      { ...blueprint, title: '新标题', characters: ['林舟', '顾遥'] },
      project.path,
    )
  })

  it.each(['作者微操指导', '用户指引'])(
    'normalizes the product blueprint field alias %s to userGuidance',
    async (field) => {
      const guidance = '加强第二章结尾的压迫感'
      const proposal = buildChapterBlueprintProposal({
        chapter_number: 2,
        changes: { [field]: guidance },
      }, blueprint)

      expect(proposal).toMatchObject({
        valid: true,
        changes: { userGuidance: guidance },
        diffs: [{ field: 'userGuidance', current: '', proposed: guidance }],
      })

      invoke
        .mockResolvedValueOnce(blueprint)
        .mockResolvedValueOnce({ success: true })
      const result = await proposeChapterBlueprintTool.execute({
        chapter_number: 2,
        changes: { [field]: guidance },
      }, createAgentExecutionContext())

      expect(proposeChapterBlueprintTool.requiresConfirmation).toBe(true)
      expect(result).toMatchObject({ success: true })
      expect(invoke).toHaveBeenNthCalledWith(2,
        expect.objectContaining({ projectId: 'project-A', leaseId: 'lease-A' }),
        'db:blueprint-upsert',
        { ...blueprint, userGuidance: guidance },
        project.path,
      )
    },
  )

  it('rejects missing targets, unknown fields, and stale sessions without writing', async () => {
    invoke.mockResolvedValue(null)
    const context = createAgentExecutionContext()
    await expect(proposeChapterBlueprintTool.execute({ chapter_number: 99, changes: { title: '不存在' } }, context))
      .resolves.toMatchObject({ success: false })
    expect(invoke).toHaveBeenCalledTimes(1)

    invoke.mockReset()
    await expect(proposeChapterBlueprintTool.execute({ chapter_number: 2, changes: { filePath: 'lure' } }, context))
      .resolves.toMatchObject({ success: false })
    expect(invoke).not.toHaveBeenCalled()

    useProjectStore.setState({ currentProject: { ...project, id: 'project-B', sessionLease: 'lease-B', path: 'C:\\novels\\B' } as never })
    await expect(proposeNovelConfigTool.execute({ changes: { genre: '悬疑' } }, context)).rejects.toThrow('项目已切换')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('does not upsert a blueprint when the project switches after the read', async () => {
    invoke.mockImplementationOnce(async () => {
      useProjectStore.setState({ currentProject: { ...project, id: 'project-B', sessionLease: 'lease-B', path: 'C:\\novels\\B' } as never })
      return blueprint
    })
    await expect(proposeChapterBlueprintTool.execute(
      { chapter_number: 2, changes: { title: '新标题' } },
      createAgentExecutionContext(),
    )).rejects.toThrow('项目已切换')
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})

it.each([{narrativePOV:['first_person']},{totalChapters:2**53},{narrativePOV:'first_person',narrativePov:'third_limited'}])('rejects invalid config changes before approval: %j',changes=>{
 expect(buildNovelConfigProposal({changes},project.novelConfig as never).valid).toBe(false)
 expect(buildNovelConfigProposal({changes:{narrativePov:'first_person'}},project.novelConfig as never).valid).toBe(true)
})
it('rejects conflicting blueprint aliases before approval',()=>{
 expect(buildChapterBlueprintProposal({chapter_number:2,changes:{作者微操指导:'一',userGuidance:'二'}},blueprint).valid).toBe(false)
 expect(buildChapterBlueprintProposal({chapter_number:2,changes:{作者微操指导:'一'}},blueprint).valid).toBe(true)
})
