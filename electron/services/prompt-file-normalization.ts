import fs from 'node:fs'
import path from 'node:path'
import { planPromptNormalization } from '../../src/shared/prompt-file-normalization'
import { writeJsonFile } from '../utils/config-utils'
import { retryWhileWindowsFileBusy } from '../utils/windows-file-busy-retry'

export function backupLegacyPrompt(promptsDirectory: string, name: string): void {
  const file = path.join(promptsDirectory, name)
  if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').trim()) return
  const legacyDirectory = path.join(promptsDirectory, '.legacy')
  fs.mkdirSync(legacyDirectory, { recursive: true })
  let backup = path.join(legacyDirectory, `${name}.bak`)
  for (let n = 1; fs.existsSync(backup); n++) {
    backup = path.join(legacyDirectory, `${name}.${n}.bak`)
  }
  retryWhileWindowsFileBusy(() => fs.renameSync(file, backup))
}

export function normalizeGlobalPrompts(promptsDirectory: string): void {
  try {
    if (!fs.existsSync(promptsDirectory)) return
    const files = fs.readdirSync(promptsDirectory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(({ name }) => ({ name, content: fs.readFileSync(path.join(promptsDirectory, name), 'utf8') }))
    for (const group of planPromptNormalization(files)) {
      try {
        for (const step of group) {
          if (step.kind === 'write') {
            writeJsonFile(path.join(promptsDirectory, step.name), step.value)
          } else {
            backupLegacyPrompt(promptsDirectory, step.name)
          }
        }
      } catch {
        console.error('[prompts] 规整提示词失败:', path.join(promptsDirectory, group[0].name))
      }
    }
  } catch {
    console.error('[prompts] 规整提示词失败:', promptsDirectory)
  }
}
