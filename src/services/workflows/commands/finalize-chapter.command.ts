import type { FinalizedCharacterArtifact } from '../../../shared/finalized-character-generation'
import { runFinalizationGeneration } from '../../finalization-generation'
import { routeModelId } from '../../model-routing'
import type { FinalizationGenerationEffect } from '../../../shared/finalization-generation'
import { buildFinalizedContinuityFacts } from '../../../shared/finalized-continuity-facts'
import { WorkflowCancelledError } from '../workflow-cancellation'
export { buildFinalizedContinuityFacts } from '../../../shared/finalized-continuity-facts'
import {
  BaseWorkflowCommand,
  type CommandExecuteParams,
  type WorkflowGenerationRuntimeDependencies,
} from './base-command'
import { useWorkflowStore, type StepCallbacks, type WorkflowContext } from '../../../stores/workflow-store'
import { useProjectStore } from '../../../stores/project-store'
import { resolvePromptTemplate } from '../../prompt-templates'
import { PostProcessPromptBuilder } from '../../prompts/prompt-builder'
import { ipc } from '../../ipc-client'
import { type ActionName, requireIpcSuccess } from '../../ipc-result'
import { commitFinalizationSnapshot, finalizationFailure } from '../../finalization-client'
import { finalizationContentRevision, type FinalizationSnapshot } from '../../finalization-snapshot'
import {
  projectSessionContextFromProject,
  sameProjectSessionContext,
} from '../../../shared/project-session-context'

import {
  runPostProcessPipeline,
  getChapterFinalizeScope,
  type PostProcessStep,
  type PostProcessStatus,
} from '../workflow-utils'
import type { ChapterInfo } from '../chapter-workflow'
import {
  finalizedCharacterOutputContract,
  finalizedCharacterPromptCards,
  type FinalizedCharacterContext,
  type FinalizedSourceIdentity,
} from '../../../shared/finalized-continuity'
import { readWorkflowDraftMeta } from '../workflow-draft-meta'
import {
  requireWorkflowProjectSession,
  workflowUiLocale,
  workflowUiText,
  workflowWritingLanguage,
  workflowMainProcessError,
} from '../workflow-project-session'
import { writingLanguageText } from '../../../shared/writing-language'
import { copyLocale, errorLocaleForRun, localize } from '../../../i18n/core'
import { postProcessStepName } from '../../../shared/run-step-names'
import { authorError } from '../../../i18n/app-errors'
import { authorOwned, note } from '../../../shared/failure'
import { currentInterfaceLocale } from '../../../stores/locale-store'
import type { Locale } from '../../../i18n/types'
import type { FinalizedCharacterGenerationReceipt } from '../../../shared/finalized-character-generation'
import {
  finalizationStepErrorCode,
  FINALIZE_POST_PROCESS_STEP_NAMES,
  type FinalizePostProcessStepKey,
  type ReplacedFinalCleanupStepKey,
} from '../../../shared/finalization-step-error'
import { pluralEn } from '../../../shared/plural-en'

const REPLACED_FINAL_CLEANUP_ACTIONS: Readonly<Record<ReplacedFinalCleanupStepKey, ActionName>> = {
  remove_replaced_knowledge: ['删除旧版本的知识库文档', 'remove the replaced version from the knowledge base', '差し替え前の版のナレッジベース文書の削除'],
  remove_replaced_manuscripts: ['删除旧版本的正文文件', "delete the replaced version's manuscript file", '差し替え前の版の本文ファイルの削除'],
}

export interface FinalizeChapterParams {
  draftPath: string
  draftContent: string
  chapterNumber: number
  chapterInfo: ChapterInfo
  /** 批量任务中任一后处理失败即停止，不再继续后续章节 */
  stopOnPostProcessFailure?: boolean
  /** 标记定稿来源，避免批量任务触发单章的自动打开下一章对话框 */
  eventSource?: 'manual' | 'batch'
  /** 手动定稿由 DraftEditor 在确认时冻结；batch 则在 workflow session 内构造同等快照。 */
  snapshot?: FinalizationSnapshot
}

export interface FinalizePostProcessGeneration {
  finalizedStage?(stepKey: 'chapter_notes' | 'character_cards', context: WorkflowContext): Promise<FinalizationGenerationEffect>
  complete(
    builder: { build: () => string; getSystemRole: () => string },
    callbacks: StepCallbacks,
    output: 'visible-text' | 'structured-data',
    context: WorkflowContext,
  ): Promise<string>
  characterStates?(
    builder: { build: () => string; getSystemRole: () => string },
    callbacks: StepCallbacks,
    context: WorkflowContext,
    prepared: { contextId: string; context: FinalizedCharacterContext },
  ): Promise<FinalizedCharacterGenerationReceipt>
}

// ===== 后处理步骤构建器 =====

/**
 * 构建章节定稿后处理步骤列表
 *
 * 每个步骤都是独立的 PostProcessStep，由 runPostProcessPipeline
 * 统一调度执行、持久化状态、支持单步重试。
 * 导出供 createRepairFinalizeWorkflow 复用。
 *
 * @param project       当前项目信息
 * @param chapterNumber 章节号
 * @param chapterTitle  章节标题
 * @param draftContent  定稿正文内容
 */
export function buildFinalizePostProcessSteps(
  _project: { path: string },
  chapterNumber: number,
  chapterTitle: string,
  draftContent: string,
  generation: FinalizePostProcessGeneration,
  finalizedDraftId?: number,
  chapterEntities: readonly string[] = [],
  uiLocale: Locale = 'zh-CN',
  finalizedSource?: FinalizedSourceIdentity,
  projectionGeneration?: number,
  identityContext?: FinalizedCharacterContext,
  replacesEarlierFinal = false,
): PostProcessStep[] {
  const steps: (PostProcessStep & { key: FinalizePostProcessStepKey })[] = []
  const text = (zhCNText: string, enUSText: string) => localize(uiLocale, zhCNText, enUSText)
  const stepLabel = (key: FinalizePostProcessStepKey) => localize(uiLocale, ...FINALIZE_POST_PROCESS_STEP_NAMES[key])
  let generatedChapterNotes: string | undefined

  // ─── 步骤 1: 导入知识库 ───────────────────────────────────────────
  steps.push({
    key: 'kb_import',
    label: stepLabel('kb_import'),
    critical: true,
    executor: async (callbacks, context) => {
      if (!context) throw authorError(errorLocaleForRun(uiLocale, currentInterfaceLocale()), { note: note('定稿后处理缺少冻结工作流上下文', 'Post-finalization processing is missing the frozen workflow context.', '定稿時のワークフロー情報がないため、後処理を実行できません。') })
      if (context.cancelled) throw new WorkflowCancelledError(workflowUiText(context, '工作流已取消', 'Workflow was cancelled.'))
      const projectSession = requireWorkflowProjectSession(context)
      const writingLanguage = workflowWritingLanguage(context)
      const contentFileName = chapterTitle
        ? writingLanguageText(
            writingLanguage,
            `第${chapterNumber}章 ${chapterTitle}.txt`,
            `Chapter ${chapterNumber} ${chapterTitle}.txt`,
          )
        : `chapter_${chapterNumber}.txt`
      const result = await ipc.invokeWithProjectSession(
        projectSession,
        'kb:import-text',
        draftContent,
        contentFileName,
        _project.path,
      ) as { success: boolean; error?: string; chunkCount?: number; docId?: string }
      const code = result.error ? finalizationStepErrorCode(result.error) : undefined
      if (code) throw new Error(code)
      requireIpcSuccess(result, ['导入知识库', 'import into the knowledge base', 'ナレッジベースへの取り込み'])
      if (finalizedDraftId !== undefined) {
        if (!result.docId) throw authorError(context.interfaceLocale, { note: note('知识库导入成功但缺少文档身份收据', 'The knowledge-base import succeeded but returned no document identity receipt.', 'ナレッジベースへの取り込みは完了しましたが、取り込んだ文書を特定できません。') })
        const linked = await ipc.invokeWithProjectSession(
          projectSession,
          'db:finalization-link-knowledge-document',
          finalizedDraftId,
          result.docId,
          _project.path,
        )
        requireIpcSuccess(linked, ['把已导入的知识库文档关联到定稿章节', 'link the imported knowledge-base document to the finalized chapter', '取り込んだナレッジベース文書と確定章の関連付け'])
      }
      callbacks.log(workflowUiText(
        context,
        `正文章节已导入知识库（${result.chunkCount} 块）`,
        `Manuscript chapter imported into the knowledge base (${result.chunkCount ?? 0} ${pluralEn(result.chunkCount ?? 0, 'chunk')})`,
      ))
    },
  })

  // ─── 步骤 2: 本章剧情要点提取 ─────────────────────────────────────
  steps.push({
      key: 'chapter_notes',
      label: stepLabel('chapter_notes'),
      critical: true,
      executor: async (callbacks, context) => {
        if (!context) throw authorError(errorLocaleForRun(uiLocale, currentInterfaceLocale()), { note: note('定稿后处理缺少冻结工作流上下文', 'Post-finalization processing is missing the frozen workflow context.', '定稿時のワークフロー情報がないため、後処理を実行できません。') })
        if (context.cancelled) throw new WorkflowCancelledError(workflowUiText(context, '工作流已取消', 'Workflow was cancelled.'))
        if (
          finalizedDraftId !== undefined
          && (
            !finalizedSource
            || finalizedSource.draftId !== finalizedDraftId
            || !Number.isSafeInteger(projectionGeneration)
            || projectionGeneration! < 0
          )
        ) {
          throw authorError(context.interfaceLocale, { note: note('定稿连续性投影缺少模型调用前冻结的来源水位', 'The finalized continuity projection is missing the source watermark frozen before the model call.', 'モデルへの送信前に参照した定稿の版を特定できないため、物語の連続性に関する記録を更新できません。') })
        }
        if (generation.finalizedStage) {
          const effect = await generation.finalizedStage('chapter_notes', context)
          if (effect.stepKey !== 'chapter_notes') throw new Error('FINALIZATION_GENERATION_EFFECT_MISMATCH')
          callbacks.log(workflowUiText(context, `已投影连续性事实：${effect.factCount} 条`, `Projected continuity facts: ${effect.factCount}`))
          return
        }
        const projectSession = requireWorkflowProjectSession(context)
        const writingLanguage = workflowWritingLanguage(context)
        const notesTemplate = await resolvePromptTemplate('generate_chapter_notes', projectSession, writingLanguage)
        if (!notesTemplate) throw authorError(context.interfaceLocale, { note: note('未找到章节要点模板', 'Chapter-notes template not found.', '章のプロット要点のテンプレートが見つかりません。') })
        const notesBuilder = new PostProcessPromptBuilder(notesTemplate, writingLanguage)
          .withChapterContent(draftContent)
          .withChapterNumber(chapterNumber)
          .withChapterTitle(chapterTitle)

        generatedChapterNotes ??= await generation.complete(notesBuilder, callbacks, 'visible-text', context)
        const cleanNotes = generatedChapterNotes
        if (context?.cancelled) throw new WorkflowCancelledError(workflowUiText(context, '工作流已取消', 'Workflow was cancelled.'))

        if (finalizedDraftId !== undefined) {
          const facts = buildFinalizedContinuityFacts(
            chapterNumber,
            cleanNotes,
            draftContent,
            chapterEntities,
            identityContext,
          )
          const continuityResult = await ipc.invokeWithProjectSession(
            projectSession,
            'db:continuity-save-finalized',
            {
              draftId: finalizedDraftId,
              chapterNumber,
              chapterNotes: cleanNotes,
              facts,
              projectionGeneration: projectionGeneration!,
              source: finalizedSource!,
            },
            _project.path,
          )
          requireIpcSuccess(continuityResult, ['保存定稿连续性事实', 'save the finalized continuity facts', '確定稿の連続性情報の保存'])
          callbacks.log(workflowUiText(
            context,
            `已投影连续性事实：${facts.length} 条`,
            `Projected continuity facts: ${facts.length}`,
          ))
        }

        // 兼容已有蓝图项目；作者原稿无蓝图时，权威事实仍已由定稿投影保存。
        if (context?.cancelled) throw new WorkflowCancelledError(workflowUiText(context, '工作流已取消', 'Workflow was cancelled.'))
        const result = await ipc.invokeWithProjectSession(
          projectSession,
          'db:blueprint-update-notes',
          chapterNumber,
          cleanNotes,
          _project.path,
        )
        requireIpcSuccess(result, ['写入章节剧情要点', 'write the chapter plot notes', '章のあらすじ要点の書き込み'])
        callbacks.log(
          result.updated === false
            ? workflowUiText(
                context,
                '本章剧情要点提取完成（已保存定稿连续性事实）',
                'Chapter plot-note extraction completed; finalized continuity facts were saved.',
              )
            : workflowUiText(
                context,
                '本章剧情要点提取完成（已写入蓝图）',
                'Chapter plot-note extraction completed and was written to the blueprint.',
              ),
        )
      },
    })

  // Model IDs refer only to the identity snapshot frozen by the original finalization.
  steps.push({
    key: 'character_cards',
    label: stepLabel('character_cards'),
    critical: false,
    executor: async (callbacks, context) => {
      if (!context || context.cancelled) throw new Error('GENERATION_WORKFLOW_CANCELLED')
      if (generation.finalizedStage) {
        const effect = await generation.finalizedStage('character_cards', context)
        if (effect.stepKey !== 'character_cards') throw new Error('FINALIZATION_GENERATION_EFFECT_MISMATCH')
        if (effect.proposalBatchId) context.data.characterProposalBatchId = effect.proposalBatchId
        callbacks.log(text('角色状态主进程回执已确认', 'The main-process character-state receipt was confirmed.'))
        return
      }
      if (finalizedDraftId === undefined || !finalizedSource || !generation.characterStates) throw new Error('FINALIZED_CHARACTER_MAIN_REQUIRED')
      const projectSession = requireWorkflowProjectSession(context)
      const prepared = await ipc.invokeWithProjectSession(projectSession, 'finalized-character:read-context', { draftId: finalizedDraftId })
      if (prepared.context.source.finalizationId !== finalizedSource.finalizationId || prepared.context.source.contentHash !== finalizedSource.contentHash
        || prepared.context.source.chapterNumber !== chapterNumber || prepared.context.content !== draftContent) throw new Error('FINALIZED_CHARACTER_SOURCE_CHANGED')
      const writingLanguage = workflowWritingLanguage(context)
      const template = await resolvePromptTemplate('update_character_cards', projectSession, writingLanguage)
      if (!template) throw new Error('FINALIZED_CHARACTER_TEMPLATE_REQUIRED')
      const cards = finalizedCharacterPromptCards(prepared.context, prepared.originProjectId)
      const base = new PostProcessPromptBuilder(template, writingLanguage)
        .withChapterContent(prepared.context.content).withChapterNumber(chapterNumber).withExistingCardsJson(cards)
      const contract = finalizedCharacterOutputContract(writingLanguage)
      const builder = { build: () => base.build() + '\n\n' + contract, getSystemRole: () => base.getSystemRole() }
      const receipt = await generation.characterStates(builder, callbacks, context, prepared)
      if (receipt.proposalBatchId) context.data.characterProposalBatchId = receipt.proposalBatchId
      callbacks.log(text(
        '角色状态已按身份核验：更新 ' + receipt.applied + ' 个字段，待确认 ' + (receipt.candidates.length + receipt.unresolved.length) + ' 项。',
        'Character identities verified: ' + receipt.applied + ' fields updated; ' + (receipt.candidates.length + receipt.unresolved.length) + ' items await confirmation.',
      ))
    },
  })

  if (replacesEarlierFinal && finalizedDraftId !== undefined) {
    const cleanup = (
      key: ReplacedFinalCleanupStepKey,
      done: [zhCNText: string, enUSText: string],
    ): PostProcessStep & { key: FinalizePostProcessStepKey } => {
      const label = stepLabel(key)
      return {
        key,
        label,
        critical: false,
        executor: async (callbacks, context) => {
          if (!context) throw authorError(errorLocaleForRun(uiLocale, currentInterfaceLocale()), { note: note('定稿后处理缺少冻结工作流上下文', 'Post-finalization processing is missing the frozen workflow context.', '定稿時のワークフロー情報がないため、後処理を実行できません。') })
          if (context.cancelled) throw new WorkflowCancelledError(workflowUiText(context, '工作流已取消', 'Workflow was cancelled.'))
          const result = await ipc.invokeWithProjectSession(
            requireWorkflowProjectSession(context),
            key === 'remove_replaced_knowledge' ? 'chapter:remove-replaced-knowledge' : 'chapter:remove-replaced-manuscripts',
            finalizedDraftId,
            _project.path,
          )
          const code = !result.success && result.stepError ? finalizationStepErrorCode(result.stepError) : undefined
          if (code) throw new Error(code)
          requireIpcSuccess(result, REPLACED_FINAL_CLEANUP_ACTIONS[key])
          callbacks.log(workflowUiText(context, ...done))
        },
      }
    }
    steps.push(
      cleanup('remove_replaced_knowledge', ['已删除被替换的旧版本收进知识库的文档', 'Removed the replaced version from the knowledge base']),
      cleanup('remove_replaced_manuscripts', ['已删除被替换的旧版本的正文文件', "Deleted the replaced version's manuscript file"]),
    )
  }

  return steps
}

type FinalizationStepKey = 'chapter_notes' | 'character_cards'

/** 本流程认识的错误码去掉 IPC 包装后原样记入步骤，界面展示时再换成可读说明。 */
function finalizationGenerationError(error: unknown): unknown {
  const code = error instanceof Error ? finalizationStepErrorCode(error.message) : undefined
  return code ? new Error(code, { cause: error }) : error
}

export interface RunFinalizePostProcessParams {
  project: { path: string }
  chapterNumber: number
  chapterTitle: string
  draftContent: string
  draftId: number
  sourceLabel: string
  finalizedSource: FinalizedSourceIdentity
  stopOnFailure?: boolean
  onStepStart?: (label: string) => void
  onlyFailed?: boolean
  retryInvalidResult?: boolean
  /** 只跑这些步骤；不给时跑全部。 */
  stepKeys?: readonly string[]
  chapterEntities?: readonly string[]
}

/** One post-process run freezes one model and one budget across notes/cards. */
export class RunFinalizePostProcessCommand extends BaseWorkflowCommand<PostProcessStatus> {
  constructor(
    private readonly params: RunFinalizePostProcessParams,
    generationDependencies?: WorkflowGenerationRuntimeDependencies,
  ) {
    super(generationDependencies)
  }

  async execute(params: CommandExecuteParams): Promise<PostProcessStatus> {
    return this.executeWithinGeneration(params)
  }

  private async executeWithinGeneration({ context, callbacks }: CommandExecuteParams): Promise<PostProcessStatus> {
    const projectSession = requireWorkflowProjectSession(context)
    const finalizedSource = await ipc.invokeWithProjectSession(
      projectSession,
      'db:continuity-read-source',
      this.params.draftId,
      this.params.project.path,
    )
    const frozen = finalizedSource.status === 'valid' ? finalizedSource.snapshot : null
    if (
      !frozen
      || frozen.source.draftId !== this.params.finalizedSource.draftId
      || frozen.source.finalizationId !== this.params.finalizedSource.finalizationId
      || frozen.source.chapterNumber !== this.params.finalizedSource.chapterNumber
      || frozen.source.contentHash !== this.params.finalizedSource.contentHash
    ) {
      throw authorError(context.interfaceLocale, { note: note('定稿正文来源收据已失效，后处理未启动', 'The finalized manuscript source receipt is stale, so post-processing was not started.', '参照していた定稿の本文が最新ではないため、後処理を開始しませんでした。') })
    }
    // Capture once before the pipeline's withRetry; a transport retry must keep the same failed result.
    const explicit: Partial<Record<FinalizationStepKey, { retryRunId: string; retryOf?: FinalizedCharacterArtifact }>> = {}
    if (this.params.retryInvalidResult) {
      for (const stepKey of ['chapter_notes', 'character_cards'] as const) {
        if (this.params.stepKeys && !this.params.stepKeys.includes(stepKey)) continue
        const recovery = await ipc.invokeWithProjectSession(projectSession, 'finalization-generation:read', {
          slot: { source: this.params.finalizedSource, stepKey },
        })
        // 章节要点与角色状态共用一个 root，只能看本运行自己的最近一次尝试。
        const latest = recovery?.latestAttempt
        if (!recovery || recovery.effect || !latest || latest.inFlight) continue
        const candidate = (recovery.view.candidates ?? recovery.view.artifacts).at(-1)
        const usable = !latest.failureCode && latest.finishReason === 'stop' && candidate?.status === 'completed' && candidate.compositionEligible
        // 没有可提交结果时，主进程按 retryRunId 另开运行，用作者现在的分工模型重新生成；能提交的角色状态结果只做校验与写入。
        explicit[stepKey] = { retryRunId: recovery.view.handle.runId,
          ...(usable && stepKey === 'character_cards' ? { retryOf: { artifactId: candidate.artifactId, revision: candidate.revision, textHash: candidate.textHash } } : {}) }
      }
    }
    const generation: FinalizePostProcessGeneration = {
      finalizedStage: (stepKey, generationContext) => runFinalizationGeneration({
        session: projectSession, slot: { source: this.params.finalizedSource, stepKey },
        modelId: () => generationContext.generationModelId ?? generationContext.data.finalizationModelId as string | undefined
          ?? routeModelId(stepKey === 'character_cards' ? 'finalized-character-state' : 'finalized-chapter-notes') ?? '',
        ...(generationContext.data.generationBatchId && generationContext.mainGenerationRootHandle
          ? { parentRootActionId: generationContext.mainGenerationRootHandle.rootActionId } : {}),
        ...explicit[stepKey],
        cancelled: () => generationContext.cancelled,
        onHandle: (handle, modelId) => {
          generationContext.mainGenerationRunHandle = Object.freeze({ ...handle })
          // 冻结在 data 而不是 generationModelId：同一运行后面的规划阶段（作者原稿反推）要按规划环节选模型。
          generationContext.data.finalizationModelId ??= modelId
          useWorkflowStore.getState().recordRunGenerationModel(generationContext.runId, modelId)
        },
      }).catch(error => { throw finalizationGenerationError(error) }),
      complete: async () => { throw new Error('FINALIZATION_GENERATION_MAIN_REQUIRED') },
    }
    const chapterDrafts = await ipc.invokeWithProjectSession(
      projectSession,
      'db:draft-list',
      this.params.chapterNumber,
      this.params.project.path,
    )
    const allSteps = buildFinalizePostProcessSteps(
      this.params.project,
      this.params.chapterNumber,
      this.params.chapterTitle,
      frozen.content,
      generation,
      this.params.draftId,
      this.params.chapterEntities,
      workflowUiLocale(context),
      this.params.finalizedSource,
      frozen.projectionGeneration,
      undefined,
      chapterDrafts.some(draft => draft.status === 'superseded'),
    )
    // 旧版本的跑批里可能留着现在已没有的步骤（如 style_analysis），跳过它们，只有一步都跑不了时才报错。
    const { stepKeys, onStepStart } = this.params
    const selected = stepKeys ? allSteps.filter(step => stepKeys.includes(step.key)) : allSteps
    const steps = onStepStart ? selected.map(step => ({
      ...step,
      executor: (...args: Parameters<PostProcessStep['executor']>) => {
        onStepStart(step.label)
        return step.executor(...args)
      },
    })) : selected
    if (steps.length === 0) {
      const keys = authorOwned(stepKeys?.join(context.uiLocale === 'en-US' ? ', ' : '、') ?? '')
      throw authorError(context.interfaceLocale, { note: note('未知的后处理步骤：{keys}', 'Unknown post-processing step: {keys}', '不明な後処理の手順があります（{keys}）。', { keys }) })
    }
    const status = await runPostProcessPipeline(
      this.params.project.path,
      getChapterFinalizeScope(this.params.chapterNumber),
      this.params.sourceLabel,
      steps,
      callbacks,
      {
        stopOnFailure: this.params.stopOnFailure,
        onlyFailed: this.params.onlyFailed,
        rerun: stepKeys,
        finalizedSource: this.params.finalizedSource,
        cancellation: context,
        projectSession,
      },
    )
    if (status.steps.character_cards?.ok) this.notifyRefresh(['characterCards'], this.params.project.path, projectSession)
    return status
  }
}

// ===== 定稿命令 =====

export class FinalizeChapterCommand extends BaseWorkflowCommand<PostProcessStatus> {
  constructor(private params: FinalizeChapterParams) {
    super()
  }

  async execute({ context, callbacks }: CommandExecuteParams): Promise<PostProcessStatus> {
    const uiText = (zhCNText: string, enUSText: string) => workflowUiText(context, zhCNText, enUSText)
    const projectSession = requireWorkflowProjectSession(context)
    const project = useProjectStore.getState().currentProject
    if (!project) throw authorError(context.interfaceLocale, { note: note('未打开项目', 'No project is open.', 'プロジェクトが開かれていません。') })
    if (!sameProjectSessionContext(
      projectSession,
      projectSessionContextFromProject(project),
    )) {
      throw authorError(context.interfaceLocale, { note: note('项目已切换，已停止对原项目的定稿操作', 'The project changed, so finalization of the previous project was stopped.', 'プロジェクトが切り替わったため、元のプロジェクトの定稿を停止しました。') })
    }

    callbacks.log(uiText(
      '\n===== 开始定稿与后处理分析 =====',
      '\n===== Starting finalization and post-processing analysis =====',
    ))

    const snapshot = this.params.snapshot ?? await this.createBatchSnapshot(context, project.path)
    if (snapshot.projectPath !== project.path) {
      throw authorError(context.interfaceLocale, { note: note('定稿快照属于已切换的项目会话', 'The finalization snapshot belongs to a project session that is no longer active.', '定稿用のスナップショットは切り替え前のプロジェクトのものです。') })
    }
    const refinedDraftText = snapshot.content
    if (!refinedDraftText) throw authorError(context.interfaceLocale, { note: note('没有定稿内容', 'There is no content to finalize.', '定稿する本文がありません。') })

    // SQLite 正文、状态和 publication outbox 由主进程在一个事务内提交。这里绝不
    // 再读取旧数据库正文，也不以 renderer 路径写实体稿。
    this.assertNotCancelled(context)
    const commit = await commitFinalizationSnapshot(snapshot)
    if (!commit.committed || !commit.finalizationId || !commit.contentHash || commit.draftId === undefined) {
      throw workflowMainProcessError(context.interfaceLocale, finalizationFailure(commit), '定稿事务未提交', 'The finalization transaction was not committed.', '定稿を確定できませんでした。')
    }

    // 事实已提交就立即通知 reconciliation；即使实体稿或后处理随后失败，也绝不
    // 将数据库定稿回滚为 draft，更不能让旧完成结果覆盖后续编辑。
    const { globalEventBus } = await import('../../../shared/event-bus')
    globalEventBus.emit('FINALIZE_COMPLETE', {
      tabId: snapshot.tabId,
      chapterNumber: snapshot.chapterNumber,
      chapterTitle: snapshot.chapterTitle,
      projectPath: snapshot.projectPath,
      projectSession: snapshot.projectSession,
      draftId: commit.draftId,
      finalizationId: commit.finalizationId,
      contentHash: commit.contentHash,
      contentRevision: commit.contentRevision ?? snapshot.contentRevision,
      snapshotContent: snapshot.content,
      publicationStatus: commit.publicationStatus ?? 'pending',
      source: this.params.eventSource ?? 'manual',
    })
    if (!commit.success) {
      const publicationError = workflowMainProcessError(
        context.interfaceLocale,
        finalizationFailure(commit),
        '定稿已提交、实体稿待发布',
        'Finalization was committed, but manuscript publication is still pending.',
        '定稿は確定しましたが、原稿ファイルへの反映は保留中です。',
      )
      callbacks.log(publicationError.message)
      throw publicationError
    }
    callbacks.log(uiText(
      `定稿内容已提交到 SQLite 并发布实体稿（第${snapshot.chapterNumber}章）`,
      `Finalized content committed to SQLite and published as a manuscript (Chapter ${snapshot.chapterNumber})`,
    ))

    // 3. 通过 PostProcessPipeline 执行后处理（状态持久化 + 支持重试）
    callbacks.log(uiText(
      '正在启动后台大模型推演系统更新全书状态...',
      'Starting background AI post-processing to update the novel state...',
    ))

    const sourceLabel = uiText(
      `第${snapshot.chapterNumber}章定稿`,
      `Chapter ${snapshot.chapterNumber} finalization`,
    )
    const chapterEntities = this.params.chapterInfo.characters.length > 0
      ? this.params.chapterInfo.characters
      : (await ipc.invokeWithProjectSession(
          projectSession,
          'db:blueprint-get',
          snapshot.chapterNumber,
          project.path,
        ))?.characters ?? []
    const postProcessStatus = await new RunFinalizePostProcessCommand({
      project,
      chapterNumber: snapshot.chapterNumber,
      chapterTitle: snapshot.chapterTitle,
      draftContent: refinedDraftText,
      draftId: commit.draftId,
      finalizedSource: {
        draftId: commit.draftId,
        finalizationId: commit.finalizationId,
        chapterNumber: snapshot.chapterNumber,
        contentHash: commit.contentHash,
      },
      sourceLabel,
      stopOnFailure: this.params.stopOnPostProcessFailure,
      chapterEntities,
    }).execute({ step: {}, context, callbacks })
    this.assertNotCancelled(context)

    if (this.params.stopOnPostProcessFailure) {
      const sentenceLocale = copyLocale(context.interfaceLocale)
      const failedLabels = Object.entries(postProcessStatus.steps)
        .filter(([, step]) => !step.ok)
        .map(([key, step]) => postProcessStepName(sentenceLocale, key, step))
      if (failedLabels.length > 0) {
        const labels = authorOwned(failedLabels.join(sentenceLocale === 'en-US' ? ', ' : '、'))
        throw authorError(context.interfaceLocale, { note: note('后处理失败，批量创作已停止：{labels}', 'Post-processing failed, so batch creation was stopped: {labels}', '後処理（{labels}）に失敗したため、一括執筆を停止しました。', { labels }) })
      }
    }

    callbacks.log(uiText(
      `\n第${snapshot.chapterNumber}章创作全流程彻底完成`,
      `\nChapter ${snapshot.chapterNumber} creation workflow fully completed`,
    ))
    this.assertNotCancelled(context)
    return postProcessStatus
  }

  private async createBatchSnapshot(
    context: WorkflowContext,
    projectPath: string,
  ): Promise<FinalizationSnapshot> {
    const projectSession = requireWorkflowProjectSession(context)
    const dbDraft = await readWorkflowDraftMeta(this.params.draftPath, projectPath, projectSession)
    this.assertNotCancelled(context)
    if (!dbDraft) throw authorError(context.interfaceLocale, { note: note('内部状态流转异常：无法定位待定稿草稿', 'Internal state error: the draft to finalize could not be found.', '定稿する草稿が見つかりません。') })
    return Object.freeze({
      tabId: `batch:${context.runId}:${dbDraft.id}`,
      projectPath,
      projectSession: Object.freeze({ ...projectSession }),
      draftId: dbDraft.id,
      chapterNumber: this.params.chapterNumber,
      chapterTitle: this.params.chapterInfo.title,
      content: this.params.draftContent,
      contentRevision: finalizationContentRevision(undefined),
    })
  }
}
