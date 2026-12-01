import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const workflow = readFileSync(resolve(import.meta.dirname, '../../.github/workflows/pr-ci.yml'), 'utf8')

function jobEnv(job: string): Record<string, string> {
  const lines = workflow.split(/\r?\n/)
  const start = lines.indexOf(`  ${job}:`)
  expect(start, `workflow job "${job}"`).toBeGreaterThanOrEqual(0)
  const envLine = lines.findIndex((line, index) => index > start && line === '    env:')
  const nextJob = lines.findIndex((line, index) => index > start && /^ {2}\S/u.test(line))
  expect(envLine, `env block of job "${job}"`).toBeGreaterThan(start)
  if (nextJob !== -1) expect(envLine).toBeLessThan(nextJob)
  const env: Record<string, string> = {}
  for (const line of lines.slice(envLine + 1)) {
    if (/^ {6}#/u.test(line)) continue
    const entry = /^ {6}([A-Za-z_][A-Za-z0-9_]*): '?([^']*)'?$/u.exec(line)
    if (!entry) break
    env[entry[1]] = entry[2]
  }
  return env
}

describe('PR CI Windows job dependency install', () => {
  it('makes pnpm copy package files instead of hard-linking them to the store', () => {
    const inherited = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:npm|pnpm)_config_/iu.test(name))),
      pnpm_config_package_import_method: 'auto',
    }
    const importMethod = (env: NodeJS.ProcessEnv) => {
      const result = spawnSync('pnpm config get package-import-method', {
        cwd: resolve(import.meta.dirname, '../..'),
        encoding: 'utf8',
        env,
        shell: true,
        timeout: 25_000,
      })
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    expect(importMethod(inherited)).toBe('auto')
    expect(importMethod({ ...inherited, ...jobEnv('desktop-tests') })).toBe('copy')
  }, 60_000)
})
