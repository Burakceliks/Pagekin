import type { ToolArtifact } from '../../../services/agent/tool-registry'
import { appErrorMessage, failureText, resultFailure } from '../../../i18n/app-errors'
import { note } from '../../../shared/failure'
import { ipc } from '../../../services/ipc-client'
import { useEditorStore } from '../../../stores/editor-store'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useProjectStore } from '../../../stores/project-store'
import {
  sameProjectPathKey,
  sameProjectSessionContext,
} from '../../../shared/project-session-context'
import { alertError } from '../../ui/AlertDialog'
import {
  captureProjectSession,
  isProjectSessionCurrent,
} from '../../project-session-gate'

function artifactText(zhCNText: string, enUSText: string, jaJPText: string): string {
  return useLocaleStore.getState().text(zhCNText, enUSText, jaJPText)
}

function artifactError(
  error: unknown,
  fallbackZhCN = '文件读取失败。',
  fallbackEnUS = 'Could not read the file.',
  fallbackJaJP = 'ファイルを読み込めなかったため、もう一度開いてください。',
): string {
  if (error === undefined || error === null || error === '') {
    return artifactText(fallbackZhCN, fallbackEnUS, fallbackJaJP)
  }
  return appErrorMessage(currentInterfaceLocale(), error)
}

function reportProjectChangedWhileReadingArtifact(): void {
  alertError(
    artifactText(
      '读取期间项目已切换，已丢弃旧项目的文件结果。',
      'The project changed while reading this file, so the stale result was discarded.',
      '読み込み中にプロジェクトが切り替わったため、元のプロジェクトでファイルを開き直してください。',
    ),
    { title: artifactText('项目已切换', 'Project changed', 'プロジェクトが切り替わりました') },
  )
}

export async function openArtifactInEditor(artifact: ToolArtifact): Promise<boolean> {
  const { type, name, path, projectPath, projectSession } = artifact
  if (
    !path
    || (type !== 'file_created' && type !== 'file_modified' && type !== 'tab_opened')
  ) {
    return false
  }

  if (!projectPath || !projectSession) {
    alertError(
      artifactText(
        '该产物缺少来源项目信息，无法安全打开。',
        'The artifact is missing source project information and cannot be opened safely.',
        '生成元のプロジェクトが不明なため、元のプロジェクトでファイルを直接開いてください。',
      ),
      { title: artifactText('无法打开产物', 'Cannot open artifact', '生成物を開けません') },
    )
    return false
  }
  const activeProjectSession = captureProjectSession(useProjectStore.getState().currentProject)
  if (
    !activeProjectSession
    || !sameProjectPathKey(projectPath, projectSession.projectPath)
    || !sameProjectSessionContext(projectSession, activeProjectSession)
  ) {
    alertError(
      artifactText(
        '该产物属于另一个项目。请先切换回来源项目后再打开。',
        'This artifact belongs to another project. Switch back to its source project before opening it.',
        'プロジェクトが切り替わったため、元のプロジェクトに戻って生成物を開いてください。',
      ),
      { title: artifactText('项目已切换', 'Project changed', 'プロジェクトが切り替わりました') },
    )
    return false
  }

  // 只信任工具执行时冻结在产物上的项目身份，绝不借用点击时的当前项目。
  let content: string
  try {
    const result = await ipc.invokeWithProjectSession(
      projectSession,
      'fs:read-file',
      path,
      projectSession.projectPath,
    )
    if (!isProjectSessionCurrent(projectSession)) {
      reportProjectChangedWhileReadingArtifact()
      return false
    }
    if (!result.success) {
      alertError(
        failureText(currentInterfaceLocale(), resultFailure(result), { fallback: note('文件读取失败。', 'Could not read the file.', 'ファイルを読み込めませんでした。') }),
        { title: artifactText('无法打开产物', 'Cannot open artifact', '生成物を開けません') },
      )
      return false
    }
    content = result.content
  } catch (error) {
    if (!isProjectSessionCurrent(projectSession)) {
      reportProjectChangedWhileReadingArtifact()
      return false
    }
    alertError(
      artifactError(error),
      { title: artifactText('无法打开产物', 'Cannot open artifact', '生成物を開けません') },
    )
    return false
  }

  if (!isProjectSessionCurrent(projectSession)) {
    reportProjectChangedWhileReadingArtifact()
    return false
  }
  useEditorStore.getState().openFile({
    id: `artifact-file:${path}`,
    name,
    type: 'chapter',
    filePath: path,
    content,
    savedContent: content,
    projectKey: projectSession.projectPath,
  })
  return true
}
