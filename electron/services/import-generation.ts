import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { BeginGenerationRequest } from '../../src/shared/generation-owner-contract'
import type { ImportGenerationContext, ImportGenerationSlot } from '../../src/shared/import-generation'
import { GenerationRunRepository, type DurableGenerationRun, type GenerationBudgetReceipt } from '../repositories/generation-run-repository'
import { clickOfRootKey, runIndexOf, type GenerationClick } from '../repositories/generation-run-index'
import { ImportRunRepository } from '../repositories/import-run-repository'
import { parseImportRunChapterBatchCheckpointId, type ImportRunExecutionAuthority } from '../../src/shared/import-run'
import { captureImportGenerationContext, importGenerationSlotKey, importSlotClick, IMPORT_STAGE_OPERATION } from './import-generation-source'
import { rootBudgetExhausted } from '../../src/shared/generation-contract'
import { IMPORT_CARD_RECOVERY_PURPOSE } from '../../src/services/workflows/commands/import-inference-contract'

export function importSlotNonce(slotKey: string, retryOf?: DurableGenerationRun): string {
  return `import:${slotKey}${retryOf ? `:retry:${retryOf.runId}` : ''}`
}

const IMPORT_OPERATIONS: ReadonlySet<string> = new Set(Object.values(IMPORT_STAGE_OPERATION))
/** 批次号固定为 done 的阶段：开树点击的槽位键能用导入号重算。 */
const SINGLE_BATCH_STAGE: Readonly<Record<string, 'global' | 'style'>> = { 'import-global-facts': 'global', 'analyze-writing-style': 'style' }

/** 导入的运行只挂在同一次导入的根下，所以开树点击能证明整棵树属于别的导入；证明不了就算这一次的。 */
function anotherImport(root: GenerationClick | undefined, importRunId: string): boolean {
  const stage = root && SINGLE_BATCH_STAGE[root.operation]
  return !!stage && root.uiActionNonce.startsWith('import:')
    && root.uiActionNonce.slice('import:'.length).split(':')[0] !== importGenerationSlotKey({ runId: importRunId, stage, batchId: 'done' })
}

const chapterRange = (slot: ImportGenerationSlot) => parseImportRunChapterBatchCheckpointId(slot.batchId)!
const overlaps = (left: ImportGenerationSlot, right: ImportGenerationSlot) => {
  const a = chapterRange(left), b = chapterRange(right)
  return a.startChapter <= b.endChapter && b.startChapter <= a.endChapter
}

/** 蓝图清空后会重新分批，这类旧批次不会再提交，不必等它的收据（#974）。 */
function regroupedBlueprintBatch(prior: ImportGenerationSlot, slot: ImportGenerationSlot): boolean {
  if (prior.stage !== 'blueprints' || slot.stage !== 'blueprints') return false
  if (chapterRange(prior).endChapter >= chapterRange(slot).startChapter) return true
  return (ImportRunRepository.get(slot.runId)?.completedBatches.blueprints ?? [])
    .some(batchId => batchId !== prior.batchId && overlaps(prior, { ...slot, batchId }))
}

/** Existing import checkpoints own effects; this class only joins their generation runs. */
export class ImportGeneration {
  constructor(private readonly db: Database.Database, private readonly runs: GenerationRunRepository, private readonly projectId: string) {}
  find(slot: ImportGenerationSlot): DurableGenerationRun | undefined {
    const key = importGenerationSlotKey(slot)
    // 同一次导入的各阶段互相检查前一阶段的效果，绑定被封存后按槽位查不到，所以这一次导入的封存树挡住它的全部阶段。
    if (this.runs.sealedClaims((click, root) => click.projectId === this.projectId && IMPORT_OPERATIONS.has(click.operation)
      && click.uiActionNonce.startsWith('import:') && !anotherImport(root, slot.runId))) throw new Error('GENERATION_LEDGER_UNREADABLE')
    const { hits, unidentified } = runIndexOf(this.db).lookup(click => click.projectId === this.projectId && importSlotClick(slot)(click))
    // 点击号读不出，认不出是不是前驱；不能证明属于别的导入的，只能读绑定判断。
    if (unidentified.some(entry => !this.notThisImport(entry.runId, slot.runId)
      && this.runs.get(entry.runId).binding.sourceManifest?.importSlotKey === key)) throw new Error('GENERATION_IMPORT_SLOT_AMBIGUOUS')
    let previous: DurableGenerationRun | undefined
    for (const entry of hits) {
      const run = this.runs.get(entry.runId)
      if (previous && entry.click!.uiActionNonce !== importSlotNonce(key, previous)) throw new Error('GENERATION_IMPORT_SLOT_AMBIGUOUS')
      previous = run
    }
    return previous
  }
  /** 开树点击（根的 idempotency_key，进门清单里的列）证明这次运行不属于这次导入。 */
  private notThisImport(runId: string, importRunId: string): boolean {
    const root = clickOfRootKey(this.db.prepare('SELECT g.idempotency_key FROM generation_runs r JOIN generation_roots g ON g.root_action_id=r.root_action_id WHERE r.run_id=?').pluck().get(runId))
    return root !== undefined && (!root.uiActionNonce.startsWith('import:') || anotherImport(root, importRunId))
  }
  private rootCanDispatch(rootActionId: string): boolean {
    const budget = this.runs.budget(rootActionId)
    return ['active', 'paused'].includes(budget.root.status) && !budget.blockedCode
      && !rootBudgetExhausted(budget.policy, budget.attempts, budget.activeElapsedMs)
      && budget.attempts.every(attempt => this.readable(attempt.attemptId, budget))
  }
  private readable(attemptId: string, budget: GenerationBudgetReceipt): boolean {
    try { this.runs.receipt(attemptId, budget); return true } catch { return false }
  }
  private attemptIds(run: DurableGenerationRun): string[] {
    return this.db.prepare('SELECT attempt_id FROM generation_attempts WHERE run_id=? ORDER BY rowid').pluck().all(run.runId) as string[]
  }
  /**
   * 空白回复没有可提交的内容，结构化批次会拆开重发，所以它不单独拒收运行；只有空白、没有一份可用输出时才拒收。
   * 补卡批次失败后渲染端不再发请求（主进程也不再接），这最后一次补卡不拒收运行，它那批人列进缺卡提示。
   */
  rejected(run: DurableGenerationRun): boolean {
    const budget = this.runs.budget(run.rootActionId)
    const attemptIds = this.attemptIds(run)
    const outputs = attemptIds.map((attemptId, index): 'usable' | 'blank' | 'rejected' | 'skipped' => {
      let receipt
      try { receipt = this.runs.receipt(attemptId, budget) } catch { return 'rejected' }
      if (index === attemptIds.length - 1 && receipt.result?.finishReason !== 'stop' && this.purpose(attemptId) === IMPORT_CARD_RECOVERY_PURPOSE) return 'skipped'
      const artifact = receipt.artifact
      if (receipt.result?.finishReason !== 'stop') return 'rejected'
      if (!artifact?.text.trim()) return 'blank'
      return this.db.prepare("SELECT 1 FROM generation_artifacts WHERE artifact_id=? AND status<>'discarded'").pluck().get(artifact.artifactId) === 1 ? 'usable' : 'rejected'
    })
    return outputs.includes('rejected') || outputs.includes('blank') && !outputs.includes('usable')
  }
  private purpose(attemptId: string): unknown {
    return this.db.prepare("SELECT json_extract(usage_receipt_json,'$.purpose') FROM generation_attempts WHERE attempt_id=?").pluck().get(attemptId)
  }
  hasAttempts(run: DurableGenerationRun): boolean {
    return this.runs.attemptCount(run.runId) > 0
  }
  retryable(run: DurableGenerationRun): boolean {
    const slot = this.context(run).slot
    if (ImportRunRepository.getEffectReceipt(slot.runId, slot.stage, slot.batchId)) return false
    const budget = this.runs.budget(run.rootActionId)
    if (budget.attempts.some(attempt => ['reserved', 'dispatch-marked'].includes(attempt.status))) return false
    if (this.rejected(run)) return true
    return this.hasAttempts(run) ? budget.root.status === 'cancelled' : !this.rootCanDispatch(run.rootActionId)
  }
  abandonIfRootStopped(run: DurableGenerationRun): void {
    if (this.rootCanDispatch(run.rootActionId)) return
    const artifactIds = this.db.prepare("SELECT artifact_id FROM generation_artifacts WHERE run_id=? AND status<>'discarded'").pluck().all(run.runId) as string[]
    for (const artifactId of artifactIds) this.runs.discardCandidate(artifactId)
  }
  context(run: DurableGenerationRun): ImportGenerationContext {
    const context = run.binding.sourceManifest.importContext as ImportGenerationContext | undefined
    if (!context || importGenerationSlotKey(context.slot) !== run.binding.sourceManifest.importSlotKey) throw new Error('GENERATION_IMPORT_CONTEXT_REQUIRED')
    return structuredClone(context)
  }
  assertMutable(run: DurableGenerationRun): void {
    if (!run.binding.sourceManifest.importSlot) return
    const slot = this.context(run).slot
    if (ImportRunRepository.getEffectReceipt(slot.runId, slot.stage, slot.batchId)) throw new Error('GENERATION_IMPORT_EFFECT_SEALED')
  }
  /** 导入运行要停在这一阶段且仍在进行；作者已请求取消时报取消码，渲染端才能如实显示已取消。 */
  private assertSlotRunning(slot: ImportGenerationSlot): void {
    const state = this.db.prepare('SELECT stage,status,cancel_requested FROM import_runs WHERE id=?').get(slot.runId) as { stage: string; status: string; cancel_requested: number } | undefined
    if (!state || state.stage !== slot.stage || state.status !== 'running') throw new Error('GENERATION_IMPORT_EXECUTION_STALE')
    if (state.cancel_requested) throw new Error('GENERATION_ACTION_CANCELLED')
  }
  assertExecution(run: DurableGenerationRun, execution?: ImportRunExecutionAuthority): void {
    const slot = this.context(run).slot
    if (!execution) throw new Error('GENERATION_IMPORT_EXECUTION_REQUIRED')
    ImportRunRepository.assertExecutionAuthority(slot.runId, execution)
    this.assertSlotRunning(slot)
  }
  admit(selection: BeginGenerationRequest): { existing?: DurableGenerationRun; retryOf?: DurableGenerationRun; parentRootActionId?: string; modelId?: string; chapterCount?: number } | undefined {
    const slot = selection.importSlot
    if (!slot) {
      if (selection.importExecution || ['import-global-facts', 'import-blueprints'].includes(selection.operation)) throw new Error('GENERATION_IMPORT_SLOT_REQUIRED')
      return undefined
    }
    const existing = this.find(slot)
    const operation = IMPORT_STAGE_OPERATION[slot.stage]
    const promptKeys = slot.stage === 'global' ? ['infer_novel_config_with_vectors', 'infer_novel_config'] : slot.stage === 'style' ? ['analyze_writing_style'] : ['infer_single_chapter_blueprint']
    if (selection.operation !== operation || !selection.importExecution || selection.batchId || selection.batchIntent
      || selection.agentWorkflowRegistrationId || selection.continueDirectoryOperationId
      || !isDeepStrictEqual(selection.promptKeys, promptKeys) || !isDeepStrictEqual(selection.skillStages, slot.stage === 'style' ? [] : ['planning'])
      || selection.output !== (slot.stage === 'style' ? 'visible-text' : 'structured-data')) throw new Error('GENERATION_IMPORT_STAGE_INVALID')
    ImportRunRepository.assertExecutionAuthority(slot.runId, selection.importExecution)
    const modelOf = (run: DurableGenerationRun) => (run.binding.sourceManifest.modelReceipt as { modelId: string }).modelId
    if (existing && !this.retryable(existing)) {
      if (selection.modelId !== modelOf(existing)) throw new Error('GENERATION_IMPORT_MODEL_CHANGED')
      return { existing }
    }
    this.assertSlotRunning(slot)
    const { totalChapters } = captureImportGenerationContext(this.db, slot)
    const key = importGenerationSlotKey(slot)
    // 绑定读不出的阶段，开树点击证明不是这次导入就略过；证明不了就报封存码，这次导入停下，不跳过它的效果检查。
    const records = this.runs.recognizedRuns(click => click.projectId === this.projectId && IMPORT_OPERATIONS.has(click.operation) && click.uiActionNonce.startsWith('import:'),
      binding => binding.projectId === this.projectId && IMPORT_OPERATIONS.has(String(binding.sourceManifest?.operation)),
      entry => { if (entry.sealed || this.notThisImport(entry.runId, slot.runId)) return []; throw new Error('GENERATION_LEDGER_UNREADABLE') })
      .filter(run => (run.binding.sourceManifest?.importSlot as { runId?: unknown } | undefined)?.runId === slot.runId)
    for (const run of records) {
      const prior = this.context(run).slot
      if (importGenerationSlotKey(prior) === key) continue
      const receipt = ImportRunRepository.getEffectReceipt(prior.runId, prior.stage, prior.batchId)
      if (receipt?.state !== 'committed' && !regroupedBlueprintBatch(prior, slot)) throw new Error('GENERATION_IMPORT_PREVIOUS_EFFECT_REQUIRED')
    }
    const latest = records.at(-1)
    if (selection.parentRootActionId && selection.parentRootActionId !== latest?.rootActionId) throw new Error('GENERATION_IMPORT_ROOT_CHANGED')
    const parentRootActionId = selection.parentRootActionId
      ?? (latest && this.rootCanDispatch(latest.rootActionId) ? latest.rootActionId : undefined)
    return { retryOf: existing, parentRootActionId, modelId: latest && modelOf(latest),
      chapterCount: parentRootActionId ? undefined : totalChapters }
  }
}
