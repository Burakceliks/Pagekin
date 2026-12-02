import { beforeEach, expect, it, vi } from 'vitest'
import { getPendingRevisions, getReviewsForVersion } from '../draft-index'
import { ipc } from '../ipc-client'

vi.mock('../ipc-client', () => ({ ipc: { invoke: vi.fn() } }))

const invoke = vi.mocked(ipc.invoke)
const drafts = [{ id: 10, version: 1 }, { id: 11, version: 2 }]

beforeEach(() => {
  invoke.mockReset()
})

it('按章号和版本找到草稿，再用草稿 id 读取待合并修订', async () => {
  invoke.mockResolvedValueOnce(drafts).mockResolvedValueOnce([
    { id: 21, baseDraftId: 11, revisionIndex: 1, revisionType: 'refine', status: 'pending' },
  ])

  const revisions = await getPendingRevisions(3, 2, 'C:/书')

  expect(invoke.mock.calls).toEqual([['db:draft-list', 3, 'C:/书'], ['db:revision-get-pending', 11, 'C:/书']])
  expect(revisions).toEqual([{ id: 21, baseDraftId: 11, revisionIndex: 1, revisionType: 'refine', type: 'refine', status: 'pending' }])
})

it('按章号和版本找到草稿，再用草稿 id 读取审稿并按序号升序返回', async () => {
  invoke.mockResolvedValueOnce(drafts).mockResolvedValueOnce([
    { id: 32, baseDraftId: 11, reviewIndex: 2 }, { id: 31, baseDraftId: 11, reviewIndex: 1 },
  ])

  const reviews = await getReviewsForVersion(3, 2, 'C:/书')

  expect(invoke.mock.calls).toEqual([['db:draft-list', 3, 'C:/书'], ['db:review-list', 11, 'C:/书']])
  expect(reviews).toEqual([{ id: 31, baseDraftId: 11, reviewIndex: 1 }, { id: 32, baseDraftId: 11, reviewIndex: 2 }])
})
