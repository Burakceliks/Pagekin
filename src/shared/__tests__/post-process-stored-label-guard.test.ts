import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const SOURCE = /\.(ts|tsx)$/
const TEST = /(__tests__|\.test\.|\.browser\.)/

function sources(directory: string): string[] {
  return readdirSync(path.join(repository, directory), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && SOURCE.test(entry.name))
    .map(entry => path.relative(repository, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter(file => !TEST.test(file))
}

it('落库的后处理步骤名快照只经 postProcessStepName 读取，别处不能直接拿来显示', () => {
  const readers = [...sources('src'), ...sources('electron')]
    .filter(file => /\.storedLabel\b/.test(readFileSync(path.join(repository, file), 'utf8')))
  expect(readers).toEqual(['src/shared/run-step-names.ts'])
})
