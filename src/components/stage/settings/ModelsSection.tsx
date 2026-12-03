import { useState, type ReactNode } from 'react'
import { ExternalLink, Plus } from 'lucide-react'
import type { ModelProfile } from '../../../shared/ipc-channels'
import { MODEL_STAGES, routeStageModel } from '../../../shared/model-stage-routing'
import { BUILTIN_PRESETS } from '../../../shared/provider-presets'
import { useLayoutStore } from '../../../stores/layout-store'
import { useLLMStore } from '../../../stores/llm-store'
import { useLocaleStore } from '../../../stores/locale-store'
import { openModelProviderResource } from '../../settings/model-provider-resource'
import { leaveSettings, useUnsavedSettings } from '../../settings/unsaved-settings'
import { ModelForm } from '../../settings/ModelForm'
import { useModelSection } from '../../settings/use-model-section'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { EmptyState } from '../../ui/EmptyState'
import { Notice } from '../../ui/Notice'
import ModelProfileList from './ModelProfileList'

export default function ModelsSection({ purposes, header }: { purposes: ModelProfile['purposes']; header: (action: ReactNode) => ReactNode }) {
  const text = useLocaleStore(s => s.text)
  const section = useModelSection(purposes)
  useUnsavedSettings(section.editingDirty)
  const [deleting, setDeleting] = useState<ModelProfile | null>(null)
  const retrieval = section.isEmbeddingSection
  const kind = retrieval ? text('检索模型', 'retrieval model') : text('模型', 'model')
  const embeddingMissing = useLLMStore(s => retrieval && s.loaded && !s.defaultEmbeddingModelId)
  const stagesAssigned = useLLMStore(s => !retrieval && MODEL_STAGES.some(stage => {
    const route = routeStageModel(stage, s)
    return route.source === 'stage' && route.modelId !== s.defaultModelId
  }))
  const signUp = () => void openModelProviderResource('siliconflow-invite', text)
  const add = <Button variant="secondary" onClick={section.add}><Plus size={14} aria-hidden="true" />{text(`添加${kind}`, `Add ${kind}`)}</Button>

  if (section.editingModel) {
    return (
      <>
        {header(null)}
        <ModelForm
          key={section.editingModel.id}
          model={section.editingModel}
          onChange={section.setEditingModel}
          onSave={() => void section.save()}
          onCancel={section.cancelEdit}
          saving={section.saving}
          purposeOptions={purposes}
          presets={BUILTIN_PRESETS}
        />
      </>
    )
  }

  const deletingDefault = deleting !== null && deleting.id === section.defaultId
  return (
    <>
      {header(section.models.length > 0 ? add : null)}
      {retrieval && (embeddingMissing
        ? (
          <Notice
            tone="warn"
            title={text('检索模型是必需配置', 'A retrieval model is required')}
            actions={<Button variant="secondary" onClick={signUp}><ExternalLink size={14} aria-hidden="true" />{text('去 SiliconFlow 免费注册', 'Sign up free at SiliconFlow')}</Button>}
          >
            <p>{text('知识库靠它按意思找回伏笔、人物和前文。不配就借用生成模型，多数生成模型做不了。SiliconFlow 免费提供 BAAI/bge-m3，注册后填入密钥就能用。', 'The knowledge base uses it to recall foreshadowing, characters and earlier chapters by meaning. Without one, it borrows the generation model, and most cannot do this. SiliconFlow offers BAAI/bge-m3 for free: sign up and add your key.')}</p>
            {section.models.length > 0 && <p>{text('已经添加过的话，在下面的「更多」菜单里把它设为默认。', 'If you already added one, make it the default from its “More” menu below.')}</p>}
          </Notice>
        )
        : (
          <Notice
            tone="info"
            title={text('免费的检索模型', 'A free retrieval model')}
            actions={<Button variant="secondary" size="sm" onClick={signUp}><ExternalLink size={14} aria-hidden="true" />{text('去 SiliconFlow 注册', 'Sign up at SiliconFlow')}</Button>}
          >
            {text('SiliconFlow 提供免费的 BAAI/bge-m3，注册后填上密钥就能用。', 'SiliconFlow offers BAAI/bge-m3 for free. Sign up and add your key.')}
          </Notice>
        ))}
      {stagesAssigned && (
        <Notice
          tone="info"
          title={text('部分环节在「分工模型」里另有指定', 'Some stages use their own model')}
          actions={<Button variant="secondary" size="sm" onClick={() => leaveSettings(() => useLayoutStore.setState({ settingsSection: 'stage-models' }))}>{text('去分工模型', 'Go to Models by stage')}</Button>}
        >
          {text('这些环节不用这里的默认模型。', 'Those stages do not use the default set here.')}
        </Notice>
      )}
      {section.models.length === 0
        ? (
          <div className="stage-set-card">
            <EmptyState
              heading={retrieval ? text('还没有检索模型', 'No retrieval model yet') : text('还没有添加模型', 'No models yet')}
              description={retrieval
                ? text('添加一个之后，知识库就能按意思找到相关段落。', 'Add one so the knowledge base can find passages by meaning.')
                : text('写作、审稿、修稿都要用到它。添加的第一个会成为默认模型。', 'Writing, reviews and revisions all need one. The first you add becomes the default.')}
              action={<Button variant="primary" onClick={section.add}><Plus size={14} aria-hidden="true" />{text(`添加${kind}`, `Add ${kind}`)}</Button>}
            />
          </div>
        )
        : (
          <ModelProfileList
            models={section.models}
            defaultId={section.defaultId}
            label={retrieval ? text('检索模型', 'Retrieval models') : text('AI 模型', 'AI models')}
            onEdit={section.edit}
            onSetDefault={modelId => void section.setDefault(modelId)}
            onDelete={setDeleting}
          />
        )}
      <DangerConfirm
        open={deleting !== null}
        onOpenChange={open => { if (!open) setDeleting(null) }}
        title={text(`删除「${deleting ? deleting.name || deleting.modelName : ''}」？`, `Delete “${deleting ? deleting.name || deleting.modelName : ''}”?`)}
        consequence={deletingDefault
          ? text(`它是默认${kind}。删除后要先另选一个默认${kind}，${retrieval ? '知识库才能按意思检索' : '才能继续用 AI 写作、审稿'}。`, `It is the default ${kind}. After deleting it, choose another default before ${retrieval ? 'the knowledge base can search by meaning' : 'AI writing and reviews work again'}.`)
          : text('这个模型的名称、接口地址和密钥会从本机删除。', 'Its name, endpoint and key are removed from this computer.')}
        recoverability={text('删除后无法恢复，需要时重新添加。', 'This cannot be undone. Add it again if you need it.')}
        cancelLabel={text('取消', 'Cancel')}
        confirmLabel={text('删除模型', 'Delete model')}
        onConfirm={() => { if (deleting) void section.remove(deleting.id) }}
      />
    </>
  )
}
