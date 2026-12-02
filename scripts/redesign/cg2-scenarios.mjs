import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as stage from './pages/stage.mjs'
import { seedStageSample } from './scenarios.mjs'

const GUIDANCE = '实机核对：项目指导保存后重开仍在。'

const row = (page, name) => page.getByRole('button', { name: new RegExp(`^${name}\\s`) })
const guidance = page => page.getByRole('textbox', { name: '补充创作指导' })

async function openPromptTemplates(page) {
  await stage.openSettings(page)
  await page.getByRole('button', { name: '提示词模板' }).click()
  await row(page, '故事前提').waitFor({ state: 'visible' })
}

export const CG2_SCENARIOS = {
  'cg2-prompt-settings-roundtrip': { model: false, setup: seedStageSample, run: async ({ page, shoot, samplePath }) => {
    await openPromptTemplates(page)
    await row(page, '故事前提').click()
    await guidance(page).fill(GUIDANCE)
    await page.getByRole('button', { name: '保存到项目' }).click()
    await row(page, '故事前提').getByText('项目', { exact: true }).waitFor({ state: 'visible' })
    await page.getByText('已保存到当前项目').waitFor({ state: 'visible' })
    assert.equal(await guidance(page).inputValue(), GUIDANCE, '保存后编辑框仍是刚保存的指导')
    await shoot('cg2-prompt-settings-saved')

    await row(page, '世界观构建').click()
    assert.equal(await guidance(page).inputValue(), '', '切到另一条内置条目，指导框为空')
    await row(page, '世界观构建').getByText('内置', { exact: true }).waitFor({ state: 'visible' })
    await row(page, '故事前提').click()
    assert.equal(await guidance(page).inputValue(), GUIDANCE, '切回来仍是刚保存的项目指导')

    await page.getByRole('button', { name: '返回作品' }).click()
    await openPromptTemplates(page)
    await row(page, '故事前提').getByText('项目', { exact: true }).waitFor({ state: 'visible' })
    await row(page, '故事前提').click()
    assert.equal(await guidance(page).inputValue(), GUIDANCE, '离开设置再重开，读到的仍是项目指导')
    await guidance(page).scrollIntoViewIfNeeded()
    await shoot('cg2-prompt-settings-roundtrip')

    const saved = JSON.parse(await readFile(join(samplePath, '.ai-novel', 'prompts', 'premise.zh-CN.json'), 'utf8'))
    assert.equal(saved.taskGuidance, GUIDANCE, '项目提示词文件写入了同一份指导')
    return { badge: '项目', guidance: await guidance(page).inputValue(), file: saved.taskGuidance }
  }, after: async ({ page }) => {
    await page.getByRole('button', { name: '返回作品' }).click()
  } },
}
