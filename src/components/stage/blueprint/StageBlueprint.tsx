import { isBlueprintRecoveryEmpty } from '../../run/run-recovery'
import { useEffect, useMemo, useState } from 'react'
import { BookOpen, ListChecks, MoreHorizontal, ScanSearch, Sparkles } from 'lucide-react'
import { blueprintWritePrefill } from '../../../services/workflows/chapter-write-launch'
import type { DirectoryWorkflowParams } from '../../../services/workflows/directory-workflow'
import { useLocaleStore } from '../../../stores/locale-store'
import { useStageStore } from '../../../stores/navigation/stage-store'
import { useChapterBlueprints } from '../../editor/use-chapter-blueprints'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { EmptyState } from '../../ui/EmptyState'
import { Menu } from '../../ui/Menu'
import { Notice } from '../../ui/Notice'
import { InkDialog } from '../InkDialog'
import { useStageView } from '../use-stage-work'
import WriteChapterPopover from '../write/WriteChapterPopover'
import BlueprintContinuityNotices from './BlueprintContinuityNotices'
import { useBlueprintContinuityNotice } from './use-blueprint-continuity-notice'
import { useBlueprintAiCheck } from './use-blueprint-ai-check'
import { BlueprintAiSummary } from './BlueprintAiCheckParts'
import BatchWriteDialog from './BatchWriteDialog'
import BlueprintCard from './BlueprintCard'
import BlueprintPlanList from './BlueprintPlanList'
import GapNotice, { type GapTrash } from './GapNotice'
import { useChapterTrash, type ChapterTrash } from '../trash/use-chapter-trash'
import GenerateBlueprintsDialog from './GenerateBlueprintsDialog'
import { pluralEn } from '../../../shared/plural-en'
import type { ChapterGap } from '../../../shared/chapter-sequence'

function trashedInGap(gap: ChapterGap, trash: ChapterTrash | null): GapTrash {
  if (!trash) return 'unknown'
  for (let chapterNumber = gap.from; chapterNumber <= gap.to; chapterNumber++) {
    const entry = trash.byChapter.get(chapterNumber)
    if (entry) return entry
  }
  return trash.stale ? 'unknown' : null
}

type Ask =
  | { kind: 'overwrite' | 'warning'; message?: string; resolve: (ok: boolean) => void }
  | { kind: 'delete'; chapterNumber: number }
  | { kind: 'clear' | 'legacy' }

export default function StageBlueprint({ projectKey, initialChapterNumber, selectRequest }: {
  projectKey: string
  initialChapterNumber?: number
  selectRequest?: number
}) {
  const text = useLocaleStore(s => s.text)
  const continuity = useBlueprintContinuityNotice()
  const plan = useChapterBlueprints({ projectKey, initialChapterNumber, selectRequest, onSaved: (session, saved) => void continuity.check(session, saved), onExternalRefresh: continuity.clear })
  const ai = useBlueprintAiCheck(projectKey, plan.blueprints)
  const trash = useChapterTrash()
  const { chapters } = useStageView()
  const rows = useMemo(() => new Map(chapters.map(row => [row.number, row])), [chapters])
  const writeRequest = useStageStore(s => s.writeRequest)
  const [generateOpen, setGenerateOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [ask, setAsk] = useState<Ask | null>(null)

  const next = plan.nextWritableBlueprint
  const count = plan.blueprints.length
  const selected = plan.selected
  const deleting = ask?.kind === 'delete' ? ask.chapterNumber : null
  const writable = useMemo(() => new Set(plan.writableChapters), [plan.writableChapters])
  const firstUnexplainedGap = plan.chapterGaps.find(gap => gap.cause === 'unexplained')

  const { clearExempted } = continuity
  const clearAiExempted = ai.clearExempted
  useEffect(() => { clearExempted(); clearAiExempted() }, [clearExempted, clearAiExempted, selected?.chapterNumber])

  useEffect(() => {
    if (plan.loading || !writeRequest || writable.has(writeRequest.chapterNumber)) return
    useStageStore.setState({ writeRequest: null })
  }, [plan.loading, writeRequest, writable])

  const confirmWith = (kind: 'overwrite' | 'warning', message?: string) =>
    new Promise<boolean>(resolve => setAsk({ kind, message, resolve }))

  const settle = (ok: boolean) => {
    if (ask && 'resolve' in ask) ask.resolve(ok)
    setAsk(null)
  }

  const generate = async (params: DirectoryWorkflowParams) => {
    setGenerateOpen(false)
    try {
      const started = params.mode === 'full' && count > 0 && !(await confirmWith('overwrite'))
        ? false
        : await plan.generateBlueprints(params, message => confirmWith('warning', message))
      if (!started) setGenerateOpen(true)
      return started
    } catch (error) {
      setGenerateOpen(true)
      throw error
    }
  }

  if (plan.loading && !plan.projectDataReady) {
    return <div className="stage-bp-loading" role="status">{text('正在读取章节蓝图…', 'Loading chapter blueprints…')}</div>
  }

  if (!plan.projectMatches) {
    return (
      <EmptyState
        icon={<BookOpen aria-hidden />}
        heading={text('这个标签属于另一部作品', 'This tab belongs to another book')}
        description={text('切回原来的作品后继续编辑蓝图。', 'Switch back to that book to keep editing its blueprints.')}
        action={null}
      />
    )
  }

  const generateButton = (
    <Button
      variant={next ? 'secondary' : 'primary'}
      disabled={!plan.projectDataReady || Boolean(plan.authorityError)}
      onClick={() => setGenerateOpen(true)}
    >
      <Sparkles size={15} aria-hidden />{text('AI 生成蓝图', 'Generate blueprints')}
    </Button>
  )

  return (
    <div className="stage-bp" aria-busy={plan.loading}>
      <header className="stage-bp-head">
        <div className="stage-bp-heading">
          <div className="stage-bp-kicker">
            <span className="stage-bp-numeral" aria-hidden="true">iii</span>
            <span className="stage-bp-eyebrow">{text('第三步 · 蓝图', 'Step three · Blueprint')}</span>
          </div>
          <h1 className="stage-bp-h1">{text('逐章规划', 'Chapter by chapter')}</h1>
        </div>
        <div className="stage-bp-actions">
          <Menu
            label={text('更多蓝图操作', 'More blueprint actions')}
            icon={<MoreHorizontal size={16} aria-hidden />}
            align="end"
            groups={[
              { id: 'edit', items: [
                { id: 'add', label: text('新建章节', 'New chapter'), onSelect: plan.addChapter,
                  disabled: !plan.projectDataReady || plan.nextWriteChapter === null || Boolean(plan.authorityError) },
                { id: 'save-all', label: text('保存全部', 'Save all'), onSelect: () => void plan.saveAll(), disabled: !plan.dirty || plan.saving },
                { id: 'reload', label: text('重新加载蓝图', 'Reload blueprints'), onSelect: () => void plan.reload() },
              ] },
              { id: 'danger', tone: 'danger', label: text('危险', 'Danger'), items: [
                { id: 'clear', label: text('清空全部蓝图…', 'Clear all blueprints…'), onSelect: () => setAsk({ kind: 'clear' }),
                  disabled: plan.saving || count === 0 || !plan.projectDataReady },
              ] },
            ]}
          />
          {count > 0 && (ai.hasTimeline ? plan.dirty : true) && (
            <span className="stage-bp-ai-note">{ai.hasTimeline
              ? text('先保存蓝图，再做 AI 检查', 'Save your blueprints before an AI check')
              : text('先定稿一章，才有可对照的人物时间线', 'Finalize a chapter first to build the character timeline')}</span>
          )}
          {count > 0 && (
            <Button variant="secondary" disabled={!plan.projectDataReady || !ai.hasTimeline || plan.dirty || ai.status.kind === 'running'} onClick={() => void ai.run()}>
              <ScanSearch size={15} aria-hidden />{ai.status.kind === 'running' ? text('检查中…', 'Checking…') : text('AI 检查', 'AI check')}
            </Button>
          )}
          {count > 0 && generateButton}
          {next && (
            <Button variant="secondary" onClick={() => setBatchOpen(true)}>
              <ListChecks size={15} aria-hidden />{text('批量创作', 'Batch write')}
            </Button>
          )}
          {next && (
            <WriteChapterPopover
              key={next.chapterNumber}
              chapterNumber={next.chapterNumber}
              blueprint={blueprintWritePrefill(next)}
              label={text(`写第 ${next.chapterNumber} 章`, `Write chapter ${next.chapterNumber}`)}
            />
          )}
        </div>
      </header>

      {plan.planningRecovery && (
        <Notice
          tone="info"
          title={text('有一份蓝图恢复稿', 'A blueprint recovery draft is available')}
          actions={<Button variant="secondary" size="sm" onClick={plan.openPlanningRecovery}>{text('编辑恢复稿', 'Edit recovery draft')}</Button>}
        >
          {isBlueprintRecoveryEmpty(plan.planningRecovery)
            ? text('上次生成蓝图时中断，未能恢复出内容。保存恢复稿才会替换现有蓝图，也可以在恢复稿里重新生成缺的章节。',
              'The last blueprint generation stopped before any content was preserved. Saving the recovery draft replaces the current blueprints; you can also generate the missing chapters from it.')
            : text('上次生成蓝图时中断，恢复出了一部分。保存恢复稿才会替换现有蓝图，也可以在恢复稿里接着生成缺的章节。',
              'The last blueprint generation stopped partway. Saving the recovery draft replaces the current blueprints; you can also generate the missing chapters from it.')}
        </Notice>
      )}

      {plan.chapterGaps.map(gap => (
        <GapNotice
          key={gap.from}
          gap={gap}
          blueprint={plan.blueprints.find(blueprint => blueprint.chapterNumber === gap.from) ?? null}
          unsaved={plan.unsavedChapterNumbers.has(gap.from)}
          trashed={trashedInGap(gap, trash)}
          onWrite={plan.writeChapter}
          onAddBlueprint={plan.addGapBlueprint}
          clearAction={gap === firstUnexplainedGap && (
            <Button variant="text" size="sm" disabled={plan.recoveringLegacyImportedText} onClick={() => setAsk({ kind: 'legacy' })}>
              {plan.recoveringLegacyImportedText ? text('清除中…', 'Clearing…') : text('清除误导入正文…', 'Clear imported text…')}
            </Button>
          )}
        />
      ))}

      {plan.projectDataReady && plan.authorityError && (
        <Notice tone="warn" title={text('暂时无法确定下一章', 'The next chapter cannot be determined')}>{plan.authorityError}</Notice>
      )}

      <BlueprintAiSummary ai={ai} onSelectChapter={chapter => plan.setSelectedIdx(plan.blueprints.findIndex(blueprint => blueprint.chapterNumber === chapter))} />

      {selected && <BlueprintContinuityNotices chapterNumber={selected.chapterNumber} notice={continuity} ai={ai} />}

      {count === 0 ? (
        <div className="stage-bp-empty">
          <EmptyState
            icon={<BookOpen aria-hidden />}
            heading={text('还没有章节蓝图', 'No chapter blueprints yet')}
            description={text('按情节大纲让 AI 逐章规划；也可以在「更多蓝图操作」里自己新建第一章。',
              'Let AI plan each chapter from the plot outline, or add the first chapter yourself from “More blueprint actions”.')}
            action={generateButton}
          />
        </div>
      ) : (
        <div className="stage-bp-body">
          <BlueprintPlanList
            blueprints={plan.blueprints}
            rows={rows}
            selectedIdx={plan.selectedIdx}
            writableChapters={writable}
            onSelect={plan.setSelectedIdx}
          />
          {selected && (
            <BlueprintCard
              blueprint={selected}
              row={rows.get(selected.chapterNumber)}
              saving={plan.saving}
              onField={plan.updateField}
              onSave={() => void plan.saveOne()}
              onDelete={() => setAsk({ kind: 'delete', chapterNumber: selected.chapterNumber })}
            />
          )}
        </div>
      )}

      <GenerateBlueprintsDialog
        isOpen={generateOpen}
        onClose={() => setGenerateOpen(false)}
        existingCount={count}
        onConfirm={generate}
      />
      <BatchWriteDialog
        isOpen={batchOpen}
        startChapterNumber={next?.chapterNumber ?? null}
        onClose={() => setBatchOpen(false)}
      />

      <DangerConfirm
        open={ask?.kind === 'overwrite'}
        onOpenChange={open => { if (!open) settle(false) }}
        title={text('覆盖已有蓝图？', 'Overwrite existing blueprints?')}
        consequence={text(`将从第 1 章起重新生成，已有的 ${count} 章蓝图会被新蓝图替换。草稿与正文不受影响。`,
          `Generation restarts from chapter 1 and replaces the ${count} existing ${pluralEn(count, 'blueprint')}. Drafts and manuscript chapters are not affected.`)}
        recoverability={text('被替换的蓝图无法恢复。只想补空缺时，选「保留，只补空缺」。', 'Replaced blueprints cannot be recovered. To fill gaps only, keep existing blueprints instead.')}
        confirmLabel={text('覆盖并生成', 'Overwrite and generate')}
        cancelLabel={text('取消', 'Cancel')}
        onConfirm={() => settle(true)}
      />
      <InkDialog
        open={ask?.kind === 'warning'}
        onOpenChange={open => { if (!open) settle(false) }}
        title={text('架构还不完整', 'The architecture is incomplete')}
        description={<span className="stage-bp-prewrap">{ask?.kind === 'warning' ? ask.message : ''}</span>}
        footer={(
          <>
            <Button variant="secondary" onClick={() => settle(false)}>{text('取消', 'Cancel')}</Button>
            <Button variant="primary" onClick={() => settle(true)}>{text('继续生成', 'Continue')}</Button>
          </>
        )}
      />
      <DangerConfirm
        open={ask?.kind === 'clear'}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text('清空全部蓝图？', 'Clear all blueprints?')}
        consequence={text(`将删除全部 ${count} 章蓝图。草稿与正文章节会保留。`, `The ${count} chapter ${pluralEn(count, 'blueprint')} will be deleted. Drafts and manuscript chapters remain.`)}
        recoverability={text('清空后无法恢复。想留底请先在设置的「项目备份」里导出存档。', 'This cannot be undone. Export an archive from Project backup in Settings first if you may need them.')}
        confirmLabel={text('清空全部', 'Clear all')}
        cancelLabel={text('取消', 'Cancel')}
        onConfirm={() => void plan.clearAll()}
      />
      <DangerConfirm
        open={deleting !== null}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text(`删除第 ${deleting ?? ''} 章蓝图？`, `Delete the chapter ${deleting ?? ''} blueprint?`)}
        consequence={text('只删除这一章的蓝图，草稿与正文保留。', 'Only this chapter’s blueprint is deleted. Drafts and manuscript text remain.')}
        recoverability={text('删除后无法恢复。', 'This cannot be undone.')}
        confirmLabel={text('删除此章', 'Delete chapter')}
        cancelLabel={text('取消', 'Cancel')}
        onConfirm={() => { if (deleting !== null) void plan.deleteChapter(deleting) }}
      />
      <DangerConfirm
        open={ask?.kind === 'legacy'}
        onOpenChange={open => { if (!open) setAsk(null) }}
        title={text('清除误导入正文？', 'Clear incorrectly imported text?')}
        consequence={text('会清空全书所有章节的正文，包括回收站里的，不只是缺的那一章。角色、架构、蓝图和知识库保留。只是删了某一章的话，请取消，从回收站恢复它。',
          'This clears the text of every chapter, including the trash, not just the missing one. Characters, architecture, blueprints and the knowledge base are kept. If you only deleted a chapter, cancel and restore it from the trash.')}
        recoverability={text('清除后无法恢复。', 'This cannot be undone.')}
        confirmLabel={text('清除误导入正文', 'Clear imported text')}
        cancelLabel={text('取消', 'Cancel')}
        onConfirm={() => void plan.clearLegacyImportedText()}
      />
    </div>
  )
}
