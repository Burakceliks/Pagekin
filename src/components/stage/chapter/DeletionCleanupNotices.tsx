import { failureText, resultFailure } from '../../../i18n/app-errors'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { useIncompleteDeletions } from '../../panels/sidebar/use-incomplete-deletions'
import { Button } from '../../ui/Button'
import { Notice } from '../../ui/Notice'

export default function DeletionCleanupNotices({ projectKey, chapterNumber }: { projectKey: string; chapterNumber: number }) {
  const text = useLocaleStore(s => s.text)
  const deletions = useIncompleteDeletions(projectKey)
  return deletions.operations.filter(operation => operation.chapterNumber === chapterNumber).map(operation => {
    const manual = operation.legacyKnowledgeAuthorization === 'required'
    return (
      <Notice
        key={operation.operationId}
        tone="warn"
        title={manual ? text('删除正文后要先检查知识库', 'The deleted manuscript needs a manual knowledge check') : text('删除正文后的清理没有完成', 'Cleanup after deleting the manuscript is unfinished')}
        actions={(
          <Button variant="secondary" size="sm" onClick={() => void (manual ? deletions.confirmLegacyDeletion(operation) : deletions.retryDeletion(operation))}>
            {manual ? text('确认人工核对并继续', 'Confirm and continue') : text('重试清理', 'Retry cleanup')}
          </Button>
        )}
      >
        {[...new Set([operation.manuscriptStatus === 'failed' ? operation.manuscriptError : '', operation.knowledgeStatus === 'failed' ? operation.knowledgeError : '']
          .filter(Boolean).map(reason => failureText(currentInterfaceLocale(), resultFailure({ error: reason }))))].join(text('；', '; ')) || null}
      </Notice>
    )
  })
}
