import { waitForCompletionToast } from './shell.mjs'

const PANEL = '.writer-ai-panel'

const panel = page => page.locator(PANEL)

export async function waitForWorkflowDone(page) {
  await panel(page).getByText('整个工作流已全部完成', { exact: true }).waitFor({ state: 'visible', timeout: 90_000 })
  await waitForCompletionToast(page)
}

export async function msFromClickToOpen(page, buttonName, trigger, deadlineMs = 30_000) {
  const header = panel(page).getByText('AI 输出', { exact: true })
  if (await header.isVisible()) throw new Error('运行面板在计时前已经可见')
  await page.evaluate(({ selector, buttonName, deadlineMs }) => {
    let clickedAt = null
    const onClick = event => {
      if (event.target instanceof Element && event.target.closest('button')?.textContent?.trim() === buttonName) clickedAt = performance.now()
    }
    document.addEventListener('click', onClick, { capture: true })
    const opened = () => [...document.querySelectorAll(`${selector} *`)]
      .some(node => node.childElementCount === 0 && node.textContent === 'AI 输出' && node.getClientRects().length > 0)
    window.__driveOpenLatency = new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error(`运行面板在 ${deadlineMs} ms 内未出现`)), deadlineMs)
      const tick = () => {
        if (clickedAt !== null && opened()) {
          document.removeEventListener('click', onClick, { capture: true })
          resolve(Math.round(performance.now() - clickedAt))
        } else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
  }, { selector: PANEL, buttonName, deadlineMs })
  await trigger()
  return page.evaluate(() => window.__driveOpenLatency)
}

export const isOpen = page => panel(page).getByText('AI 输出', { exact: true }).isVisible()

export async function waitUntilClosed(page) {
  await panel(page).getByText('AI 输出', { exact: true }).waitFor({ state: 'hidden' })
}
