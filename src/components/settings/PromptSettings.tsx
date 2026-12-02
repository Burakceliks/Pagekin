import { useState, useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, ChevronRight, Globe, FolderOpen, RotateCcw, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react'
import {
  BUILTIN_PROMPTS,
  EDITABLE_PROMPT_KEYS,
  getBuiltinPromptTemplate,
  getPromptVariableDescription,
  promptCatalog,
  saveCustomPrompt,
  saveProjectCustomPrompt,
  deleteCustomPrompt,
  deleteProjectCustomPrompt,
  type PromptTemplate,
} from '../../services/prompt-templates'
import type { PromptSource, ResolvedPrompt } from '../../services/prompt-catalog'
import { resolveWritingLanguage, type WritingLanguage } from '../../shared/writing-language'
import { useProjectStore } from '../../stores/project-store'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { captureProjectSession, isProjectSessionCurrent } from '../project-session-gate'
import { Button } from '../ui/Button'
import { cn } from '../../lib/utils'
import { useLocaleStore } from '../../stores/locale-store'
import { leaveSettings, useUnsavedSettings } from './unsaved-settings'

const SOURCE_CONFIG = {
  builtin: { label: '内置', labelEn: 'Built-in', color: 'var(--color-text-muted)', bg: 'var(--color-hover)' },
  global: { label: '全局', labelEn: 'Global', color: 'var(--color-info)', bg: 'color-mix(in srgb, var(--color-info) 10%, transparent)' },
  project: { label: '项目', labelEn: 'Project', color: 'var(--color-success-text)', bg: 'color-mix(in srgb, var(--color-success) 10%, transparent)' },
} as const

type PromptDraft = { systemRole: string; taskGuidance: string }
type SaveNotice = { type: 'success' | 'error'; msg: string }
type PromptEdits = {
  scope: string
  expanded: string | null
  drafts: ReadonlyMap<string, PromptDraft>
  notice: SaveNotice | null
}

const sameDraft = (a: PromptDraft, b: PromptDraft) => a.systemRole === b.systemRole && a.taskGuidance === b.taskGuidance

const PROMPT_META_EN: Record<string, { name: string; description: string }> = {
  planning_material_character_extraction: { name: 'Planning material character extraction', description: 'Extract character candidates from explicit author material' },
  assistant_writing_identity: { name: 'AI writing assistant identity', description: 'Define the creative role and working guidance for the writing assistant' },
  edit_selected_text: { name: 'Selected-text editing', description: 'Refine, expand, or rewrite selected story prose' },
  generate_novel_config_field: { name: 'Single configuration field', description: 'Complete one novel setting from existing author facts' },
  generate_global_config: { name: 'Full configuration', description: 'Generate a complete novel configuration from a short idea' },
  premise: { name: 'Story premise', description: 'Distill the central hook and chain of conflicts' },
  character_dynamics: { name: 'Character map', description: 'Build character arcs, relationships, and conflicts' },
  world_building: { name: 'World building', description: 'Build a world matrix that naturally creates conflict' },
  synopsis: { name: 'Plot synopsis', description: 'Combine the architecture into a structured plot outline' },
  chapter_blueprint: { name: 'Chapter blueprint', description: 'Plan the complete sequence of chapter-level events' },
  chapter_blueprint_chunk: { name: 'Blueprint segment', description: 'Plan a selected range of chapter-level events' },
  first_chapter_draft: { name: 'First chapter draft', description: 'Generate the complete first chapter' },
  next_chapter_draft: { name: 'Next chapter draft', description: 'Generate the next chapter from context and its blueprint' },
  refine_chapter: { name: 'Chapter revision', description: 'Improve a draft for clarity, craft, and impact' },
  consistency_check: { name: 'Consistency review', description: 'Check a chapter for continuity and consistency issues' },
  analyze_writing_style: { name: 'Style analysis', description: 'Extract an actionable style profile from sample text' },
  refine_from_review: { name: 'Review-driven revision', description: 'Revise a draft using findings from a review report' },
  generate_chapter_notes: { name: 'Chapter notes', description: 'Extract continuity notes from a completed chapter' },
  update_character_cards: { name: 'Character state update', description: 'Update character records from chapter facts' },
  infer_novel_config: { name: 'Infer novel configuration', description: 'Infer a configuration from imported prose' },
  extract_initial_characters: { name: 'Extract initial characters', description: 'Extract initial character records from imported material' },
  infer_single_chapter_blueprint: { name: 'Infer chapter blueprint', description: 'Infer a chapter blueprint from existing prose' },
  infer_novel_config_with_vectors: { name: 'Infer configuration from samples', description: 'Infer a configuration from retrieved source excerpts' },
}

export default function PromptSettings() {
  const text = useLocaleStore(s => s.text)
  const project = useProjectStore((s) => s.currentProject)
  const projectId = project?.id ?? null
  const projectPath = project?.path ?? null
  const projectLease = project?.sessionLease ?? null
  const projectSession = projectId && projectPath && projectLease
    ? captureProjectSession({ id: projectId, path: projectPath, sessionLease: projectLease })
    : null
  const projectWritingLanguage = resolveWritingLanguage(project?.novelConfig.writingLanguage)
  const [languageSelection, setLanguageSelection] = useState<{
    projectId: string | null
    writingLanguage: WritingLanguage
  }>({ projectId: projectId ?? null, writingLanguage: projectWritingLanguage })
  const editingLanguage = languageSelection.projectId === (projectId ?? null)
    ? languageSelection.writingLanguage
    : projectWritingLanguage
  const scope = `${projectSession?.projectId ?? 'no-project'}:${projectSession?.leaseId ?? 'no-lease'}:${editingLanguage}`
  const [edits, setEdits] = useState<PromptEdits>({ scope, expanded: null, drafts: new Map(), notice: null })
  if (edits.scope !== scope) setEdits({ scope, expanded: edits.expanded, drafts: new Map(), notice: null })
  const settledDrafts = useRef<PromptDraft[]>([])
  const [globalLoadError, setGlobalLoadError] = useState<string | null>(null)
  const [projectLoadError, setProjectLoadError] = useState<{
    projectId: string
    leaseId: string
    message: string
  } | null>(null)

  const [reloads, setReloads] = useState(0)
  const [view, setView] = useState<{
    projectId: string | null
    leaseId: string | null
    writingLanguage: WritingLanguage
    prompts: ReadonlyMap<string, ResolvedPrompt>
  } | null>(null)

  useLayoutEffect(() => {
    const session = projectId && projectPath && projectLease
      ? captureProjectSession({ id: projectId, path: projectPath, sessionLease: projectLease })
      : null
    let disposed = false
    void promptCatalog.list(session ?? undefined, editingLanguage).then((listing) => {
      if (disposed || (session && !isProjectSessionCurrent(session))) return
      flushSync(() => {
        setGlobalLoadError(listing.globalError === undefined
          ? null
          : text('全局提示词加载失败，创作流程已停止使用未确认的配置', 'Global prompts could not be loaded; generation will not use an unverified configuration'))
        setProjectLoadError(session && listing.projectError !== undefined
          ? {
              projectId: session.projectId,
              leaseId: session.leaseId,
              message: text('项目提示词加载失败，创作流程已停止使用未确认的配置', 'Project prompts could not be loaded; generation will not use an unverified configuration'),
            }
          : null)
        setView({
          projectId,
          leaseId: projectLease,
          writingLanguage: editingLanguage,
          prompts: new Map(listing.prompts.map((resolved) => [resolved.template.key, resolved])),
        })
        const settled = settledDrafts.current
        settledDrafts.current = []
        if (settled.length > 0) {
          setEdits((prev) => {
            const kept = [...prev.drafts].filter(([, draft]) => !settled.includes(draft))
            return kept.length === prev.drafts.size ? prev : { ...prev, drafts: new Map(kept) }
          })
        }
      })
    })
    return () => { disposed = true }
  }, [editingLanguage, projectId, projectLease, projectPath, reloads, text])

  const prompts = view?.projectId === projectId && view.leaseId === projectLease && view.writingLanguage === editingLanguage
    ? view.prompts
    : null

  const editableTemplates = BUILTIN_PROMPTS
    .filter((template) => EDITABLE_PROMPT_KEYS.includes(template.key))
    .map((template) => getBuiltinPromptTemplate(template.key, editingLanguage) ?? template)

  const rows = editableTemplates.map((builtinTemplate) => {
    const resolved = prompts?.get(builtinTemplate.key)
    const source = resolved?.source
    const currentTemplate = resolved && resolved.source !== 'builtin' ? resolved.template : builtinTemplate
    const effective: PromptDraft = {
      systemRole: currentTemplate.systemRole ?? '',
      taskGuidance: currentTemplate.taskGuidance ?? (source === 'builtin' ? '' : currentTemplate.content),
    }
    return { builtinTemplate, source, effective, draft: edits.drafts.get(builtinTemplate.key) ?? null }
  })

  useUnsavedSettings(rows.some(({ draft, effective }) => draft !== null && !sameDraft(draft, effective)))

  const handleToggle = (key: string) => {
    setEdits((prev) => ({ ...prev, expanded: prev.expanded === key ? null : key, notice: null }))
  }

  const settle = (submitted: PromptDraft | null) => {
    if (submitted) settledDrafts.current.push(submitted)
    setReloads((count) => count + 1)
  }

  return (
    <div className="space-y-2">
      {globalLoadError && (
        <div className="px-3 py-2 rounded-lg text-xs bg-red-500/10 text-[var(--color-error-text)] border border-red-500/20">
          <AlertTriangle size={13} className="inline mr-1" />
          {globalLoadError}
        </div>
      )}
      {projectLoadError
        && projectLoadError.projectId === projectSession?.projectId
        && projectLoadError.leaseId === projectSession.leaseId && (
        <div className="px-3 py-2 rounded-lg text-xs bg-red-500/10 text-[var(--color-error-text)] border border-red-500/20">
          <AlertTriangle size={13} className="inline mr-1" />
          {projectLoadError.message}
        </div>
      )}
      <div
        className="flex items-start gap-2 px-3 py-2.5 rounded-lg text-xs mb-4"
        style={{ backgroundColor: 'var(--color-hover)', color: 'var(--color-text-muted)' }}
      >
        <span className="flex-shrink-0 mt-0.5" style={{ color: 'var(--color-text-muted)' }}>{text('提示', 'Note')}</span>
        <span>
          {text('自定义提示词仅修改 AI 的创作指导策略，输出格式约束（如 JSON schema）会自动追加，不受自定义影响。支持两级覆盖：全局（所有小说生效）和项目（仅当前小说生效）。', 'Custom prompts change AI writing guidance only. Output constraints such as JSON schemas are appended automatically. Overrides can be global for all novels or project-specific.')}
        </span>
      </div>

      <label className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg border border-[var(--color-border)]">
        <span>
          <span className="block text-xs font-medium text-[var(--color-text)]">
            {text('编辑的写作语言', 'Writing language to edit')}
          </span>
          <span className="block text-[0.68rem] text-[var(--color-text-muted)]">
            {text('中英文覆盖独立保存，不会互相串用。', 'Chinese and English overrides are stored independently.')}
          </span>
        </span>
        <select
          value={editingLanguage}
          onChange={(event) => {
            const writingLanguage = event.target.value as WritingLanguage
            leaveSettings(() => setLanguageSelection({ projectId: projectId ?? null, writingLanguage }))
          }}
          className="rounded-md px-2.5 py-1.5 text-xs bg-[var(--color-panel)] text-[var(--color-text)] border border-[var(--color-border)]"
          aria-label={text('编辑的写作语言', 'Writing language to edit')}
        >
          <option value="zh-CN">{text('简体中文', 'Chinese (Simplified)')}</option>
          <option value="en-US">English</option>
        </select>
      </label>

      {rows.map(({ builtinTemplate, source, effective, draft }) => {
        const key = builtinTemplate.key
        const isExpanded = edits.expanded === key
        const notify = (notice: SaveNotice | null) => {
          setEdits((prev) => (prev.scope === scope && prev.expanded === key ? { ...prev, notice } : prev))
          if (notice) setTimeout(() => setEdits((prev) => (prev.notice === notice ? { ...prev, notice: null } : prev)), 3000)
        }

        return (
          <TemplateItem
            key={`${scope}:${key}`}
            builtinTemplate={builtinTemplate}
            source={source}
            effective={effective}
            draft={draft}
            isExpanded={isExpanded}
            saveResult={isExpanded ? edits.notice : null}
            onEdit={(change) => setEdits((prev) => (prev.scope === scope
              ? { ...prev, drafts: new Map(prev.drafts).set(key, { ...(prev.drafts.get(key) ?? effective), ...change }) }
              : prev))}
            setSaveResult={notify}
            onToggle={() => handleToggle(key)}
            projectSession={projectSession}
            writingLanguage={editingLanguage}
            onSaved={settle}
          />
        )
      })}
    </div>
  )
}

function TemplateItem({
  builtinTemplate,
  source,
  effective,
  draft,
  isExpanded,
  saveResult,
  onEdit: edit,
  setSaveResult,
  onToggle,
  projectSession,
  writingLanguage,
  onSaved,
}: {
  builtinTemplate: PromptTemplate
  source: PromptSource | undefined
  effective: PromptDraft
  draft: PromptDraft | null
  isExpanded: boolean
  saveResult: SaveNotice | null
  onEdit: (change: Partial<PromptDraft>) => void
  setSaveResult: (notice: SaveNotice | null) => void
  onToggle: () => void
  projectSession: ProjectSessionContext | null
  writingLanguage: WritingLanguage
  onSaved: (submitted: PromptDraft | null) => void
}) {
  const text = useLocaleStore(s => s.text)
  const [saving, setSaving] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const editRole = draft?.systemRole ?? effective.systemRole
  const editGuidance = draft?.taskGuidance ?? effective.taskGuidance

  const sourceConf = source && SOURCE_CONFIG[source]

  const insertVariable = (varName: string) => {
    const textarea = textareaRef.current
    if (!textarea) return
    const start = textarea.selectionStart
    const end = textarea.selectionEnd
    const text = `{{${varName}}}`
    const newContent = editGuidance.slice(0, start) + text + editGuidance.slice(end)
    edit({ taskGuidance: newContent })
    requestAnimationFrame(() => {
      textarea.focus()
      textarea.setSelectionRange(start + text.length, start + text.length)
    })
  }

  const handleSaveGlobal = async () => {
    const submitted = draft
    setSaving(true)
    setSaveResult(null)
    const template: PromptTemplate = {
      ...builtinTemplate,
      writingLanguage,
      systemRole: editRole,
      taskGuidance: editGuidance,
    }
    delete (template as Partial<PromptTemplate>).systemSuffix
    const ok = await saveCustomPrompt(template)
    setSaving(false)
    setSaveResult(ok ? { type: 'success', msg: text('已保存到全局配置', 'Saved to global settings') } : { type: 'error', msg: text('保存失败', 'Save failed') })
    if (ok) onSaved(submitted)
  }

  const handleSaveProject = async () => {
    if (!projectSession || !isProjectSessionCurrent(projectSession)) return
    const operationSession = projectSession
    const submitted = draft
    setSaving(true)
    setSaveResult(null)
    const template: PromptTemplate = {
      ...builtinTemplate,
      writingLanguage,
      systemRole: editRole,
      taskGuidance: editGuidance,
    }
    delete (template as Partial<PromptTemplate>).systemSuffix
    const ok = await saveProjectCustomPrompt(operationSession, template)
    if (!isProjectSessionCurrent(operationSession)) return
    setSaving(false)
    setSaveResult(ok ? { type: 'success', msg: text('已保存到当前项目', 'Saved to this project') } : { type: 'error', msg: text('保存失败', 'Save failed') })
    if (ok) onSaved(submitted)
  }

  const handleReset = async () => {
    const operationSession = projectSession
    const submitted = draft
    setSaving(true)
    setSaveResult(null)
    if (operationSession) {
      if (!isProjectSessionCurrent(operationSession)) return
      const projectDeleted = await deleteProjectCustomPrompt(operationSession, builtinTemplate.key, writingLanguage)
      if (!isProjectSessionCurrent(operationSession)) return
      if (!projectDeleted) {
        setSaving(false)
        setSaveResult({ type: 'error', msg: text('恢复默认失败', 'Could not restore the default') })
        return
      }
    }
    const globalDeleted = await deleteCustomPrompt(builtinTemplate.key, writingLanguage)
    if (operationSession && !isProjectSessionCurrent(operationSession)) return
    if (!globalDeleted) {
      setSaving(false)
      setSaveResult({ type: 'error', msg: text('恢复默认失败', 'Could not restore the default') })
      if (operationSession) onSaved(null)
      return
    }
    setSaving(false)
    setSaveResult({ type: 'success', msg: text('已恢复为内置默认', 'Restored built-in default') })
    onSaved(submitted)
  }

  return (
    <div
      className="rounded-xl overflow-hidden transition-colors"
      style={{
        border: `1px solid ${isExpanded ? 'var(--color-accent)' : 'var(--color-border)'}`,
        backgroundColor: 'var(--color-panel)',
      }}
    >
      <button
        className="w-full flex items-center gap-2.5 px-4 py-3 text-left transition-colors hover:bg-[var(--color-hover)] outline-none focus:outline-none"
        onClick={onToggle}
      >
        {isExpanded ? (
          <ChevronDown size={14} style={{ color: 'var(--color-text-muted)', flexShrink: 0 }} />
        ) : (
          <ChevronRight size={14} style={{ color: 'var(--color-text-muted)', flexShrink: 0 }} />
        )}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
              {text(builtinTemplate.name, PROMPT_META_EN[builtinTemplate.key]?.name ?? builtinTemplate.name)}
            </span>
            {sourceConf && (
              <span
                className="text-[0.65rem] px-1.5 py-0.5 rounded-full font-medium flex-shrink-0"
                style={{ color: sourceConf.color, backgroundColor: sourceConf.bg }}
              >
                {text(sourceConf.label, sourceConf.labelEn)}
              </span>
            )}
          </div>
          <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--color-text-muted)' }}>
            {text(builtinTemplate.description, PROMPT_META_EN[builtinTemplate.key]?.description ?? builtinTemplate.description)}
          </p>
        </div>
      </button>

      {isExpanded && source && (
        <div className="px-4 pb-4 space-y-3" style={{ borderTop: '1px solid var(--color-border)' }}>
          <div className="pt-3">
            <p className="text-[0.68rem] font-medium mb-1.5" style={{ color: 'var(--color-text-muted)' }}>
              {text('可用变量（点击插入到光标位置）', 'Available variables (click to insert)')}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(builtinTemplate.variables).map(([varName, desc]) => {
                const englishDescription = getPromptVariableDescription(builtinTemplate, varName, 'en-US')
                return (
                  <button
                    key={varName}
                    onClick={() => insertVariable(varName)}
                    title={text(desc, englishDescription)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[0.68rem] transition-colors hover:bg-[var(--color-accent)] hover:text-white outline-none focus:outline-none"
                    style={{
                      backgroundColor: 'var(--color-hover)',
                      color: 'var(--color-text-secondary)',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <code className="font-mono">{`{{${varName}}}`}</code>
                    <span className="opacity-60 max-w-[120px] truncate">{text(desc, englishDescription)}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <label className="block">
            <span className="block text-[0.68rem] font-medium mb-1.5 text-[var(--color-text-muted)]">
              {text('创作角色定位', 'Creative role')}
            </span>
            <textarea
              value={editRole}
              onChange={(event) => edit({ systemRole: event.target.value })}
              className="w-full rounded-lg px-3 py-2.5 text-xs resize-y outline-none focus:border-[var(--color-accent)]"
              style={{
                backgroundColor: 'var(--color-editor-bg)',
                color: 'var(--color-text)',
                border: '1px solid var(--color-border)',
                minHeight: '84px',
                lineHeight: 1.6,
              }}
              spellCheck={false}
            />
          </label>

          <div>
            <p className="text-[0.68rem] font-medium mb-1.5 text-[var(--color-text-muted)]">
              {text('补充创作指导', 'Additional creative guidance')}
            </p>
            <textarea
              ref={textareaRef}
              aria-label={text('补充创作指导', 'Additional creative guidance')}
              value={editGuidance}
              onChange={(e) => edit({ taskGuidance: e.target.value })}
              placeholder={text('例如：优先通过角色行动体现冲突，避免概括式说明。', 'For example: reveal conflict through character action instead of summary.')}
              className="w-full rounded-lg px-3 py-2.5 text-xs font-mono resize-y outline-none focus:outline-none"
              style={{
                backgroundColor: 'var(--color-editor-bg)',
                color: 'var(--color-text)',
                border: '1px solid var(--color-border)',
                minHeight: '140px',
                maxHeight: '500px',
                lineHeight: 1.6,
                transition: 'border-color 0.15s ease',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--color-accent)' }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--color-border)' }}
              spellCheck={false}
            />
          </div>


          <div className="flex items-center gap-2 pt-1">
            <Button
              variant="secondary"
              size="sm"
              onClick={handleSaveGlobal}
              disabled={saving}
              title={text('保存到全局配置（所有小说生效）', 'Save globally for all novels')}
            >
              <Globe size={12} />
              {text('保存到全局', 'Save globally')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleSaveProject}
              disabled={saving || !projectSession}
              title={projectSession ? text('保存到当前项目（仅此小说生效）', 'Save for this project only') : text('请先打开一个项目', 'Open a project first')}
            >
              <FolderOpen size={12} />
              {text('保存到项目', 'Save to project')}
            </Button>
            <Button
              variant="text"
              size="sm"
              onClick={handleReset}
              disabled={saving || source === 'builtin'}
              title={text('恢复为内置默认版本', 'Restore built-in default')}
            >
              <RotateCcw size={12} />
              {text('恢复默认', 'Restore default')}
            </Button>
          </div>

          {saveResult && (
            <div
              className={cn(
                'text-xs px-3 py-1.5 rounded-lg',
                saveResult.type === 'success'
                  ? 'bg-green-500/10 text-[var(--color-success-text)] border border-green-500/20'
                  : 'bg-red-500/10 text-[var(--color-error-text)] border border-red-500/20'
              )}
            >
              {saveResult.type === 'success'
                ? <CheckCircle2 size={13} className="inline mr-1" />
                : <XCircle size={13} className="inline mr-1" />}
              {saveResult.msg}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
