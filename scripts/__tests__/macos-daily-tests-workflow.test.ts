import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'

const workflowPath = path.resolve(import.meta.dirname, '../../.github/workflows/macos-daily-tests.yml')
const workflow = readFileSync(workflowPath, 'utf8').replaceAll('\r\n', '\n')
const [nodeTests, report] = workflow.split('\n  node-tests:\n')[1].split('\n  report:\n')

function namedStep(job: string, name: string) {
  const start = job.indexOf(`- name: ${name}`)
  expect(start, `Missing workflow step: ${name}`).toBeGreaterThanOrEqual(0)
  return job.slice(start).split('\n      - name:')[0]
}

describe('macOS daily tests workflow', () => {
  it('records success after the test suite', () => {
    expect(nodeTests).toMatch(/^ {4}continue-on-error: true$/m)
    expect(nodeTests).toContain('passed: ${{ steps.passed.outputs.value }}')

    const passed = namedStep(nodeTests, 'Mark tests passed')
    expect(passed).toContain('id: passed')
    expect(passed).toContain('run: echo "value=true" >> "$GITHUB_OUTPUT"')
    expect(passed).not.toContain('if:')
    expect(nodeTests.indexOf(passed)).toBeGreaterThan(nodeTests.indexOf(namedStep(nodeTests, 'Run node test suite')))
  })

  it('always reports with the passed output and read access to workflow jobs', () => {
    expect(report).toMatch(/^ {4}needs: node-tests$/m)
    expect(report).toMatch(/^ {4}if: always\(\)$/m)
    expect(report).toMatch(/^ {4}permissions:\n {6}actions: read$/m)
    const step = namedStep(report, 'Report macOS test result')
    expect(step).toContain('GH_TOKEN: ${{ github.token }}')
    expect(step).toContain('PASSED: ${{ needs.node-tests.outputs.passed }}')
    expect(report).not.toContain('needs.node-tests.result')
  })

  it.each([
    { scenario: 'passed tests', passed: 'true', runnerId: '', ghStatus: 0, status: 0, warning: false },
    { scenario: 'unassigned runner', passed: '', runnerId: '0', ghStatus: 0, status: 0, warning: true },
    { scenario: 'assigned runner without a pass', passed: '', runnerId: '1000013847', ghStatus: 0, status: 1, warning: false },
    { scenario: 'gh failure', passed: '', runnerId: '0', ghStatus: 1, status: 1, warning: false },
    { scenario: 'missing job', passed: '', runnerId: '', ghStatus: 0, status: 1, warning: false },
  ])('reports $scenario', ({ passed, runnerId, ghStatus, status, warning }) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'macos-daily-tests-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(path.join(dir, 'gh'), [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "$@" > gh-args',
      'echo "$RUNNER_ID"',
      'exit "$GH_STATUS"',
    ].join('\n'), { mode: 0o755 })

    const step = namedStep(report, 'Report macOS test result')
    const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '')
    const result = spawnSync('bash', ['-e', '-s'], {
      cwd: dir,
      input: `export PATH="$PWD:$PATH"\n${script}`,
      encoding: 'utf8',
      env: {
        ...process.env,
        PASSED: passed,
        RUNNER_ID: runnerId,
        GH_STATUS: String(ghStatus),
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '2',
      },
    })
    expect(result.status, result.error?.message ?? result.stderr).toBe(status)
    expect(result.stdout.includes('::warning::')).toBe(warning)
    const argsPath = path.join(dir, 'gh-args')
    if (passed === 'true') {
      expect(existsSync(argsPath)).toBe(false)
    } else {
      expect(readFileSync(argsPath, 'utf8').trimEnd().split('\n')).toEqual([
        'api', 'repos/owner/repo/actions/runs/123/attempts/2/jobs', '--jq',
        expect.stringMatching(/macOS node tests.*runner_id/),
      ])
    }
  })
})
