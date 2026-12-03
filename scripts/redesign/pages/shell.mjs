const SHELL_READY = '[data-shell-presentation="stage"]'
const STARTUP_NOTICE = '[role="status"].fixed.inset-x-0.top-10'

export async function waitForShell(page, timeout) {
  await page.locator(SHELL_READY).first().waitFor({ state: 'visible', timeout })
}

export async function dismissStartupNotice(page) {
  const acknowledge = page.locator(STARTUP_NOTICE).getByRole('button', { name: '知道了', exact: true })
  if (await acknowledge.isVisible()) await acknowledge.click()
}

const completionToastIgnore = page =>
  page.getByRole('button', { name: '打开查看', exact: true }).locator('xpath=following-sibling::button[1]')

export async function waitForCompletionToast(page) {
  await completionToastIgnore(page).first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {})
}

export async function dismissCompletionToasts(page) {
  await page.waitForFunction(() => {
    const open = document.documentElement.lang === 'zh-CN' ? '打开查看' : 'Open'
    const buttons = [...document.querySelectorAll('.pi-toast button + button')]
      .filter(button => button.previousElementSibling.textContent.trim() === open)
    for (const button of buttons) {
      if (button.closest('.pi-toast:not([data-exiting])')) button.click()
    }
    return buttons.length === 0
  })
}

export function firstInteractiveControl(page) {
  return page.getByRole('button', { name: '新建作品', exact: true })
}

export async function requestWindowClose(app) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
}
