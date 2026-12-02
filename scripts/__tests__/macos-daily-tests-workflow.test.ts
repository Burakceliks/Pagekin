import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const workflowPath = path.resolve(import.meta.dirname, '../../.github/workflows/macos-daily-tests.yml')
const workflow = readFileSync(workflowPath, 'utf8').replaceAll('\r\n', '\n')
const [nodeTests, report] = workflow.split('\n  node-tests:\n')[1].split('\n  report:\n')

function namedStep(job: string, name: string) {
  const start = job.indexOf(`- name: ${name}`)
  expect(start, `Missing workflow step: ${name}`).toBeGreaterThanOrEqual(0)
  return job.slice(start).split('\n      - name:')[0]
}

describe('macOS daily tests workflow', () => {
  it('records runner acquisition before checkout and success after the test suite', () => {
    expect(nodeTests).toMatch(/^ {4}continue-on-error: true$/m)
    expect(nodeTests).toContain('ran: ${{ steps.ran.outputs.value }}')
    expect(nodeTests).toContain('passed: ${{ steps.passed.outputs.value }}')

    const ran = namedStep(nodeTests, 'Mark runner acquired')
    const passed = namedStep(nodeTests, 'Mark tests passed')
    expect(ran).toContain('id: ran')
    expect(passed).toContain('id: passed')
    for (const marker of [ran, passed]) {
      expect(marker).toContain('run: echo "value=true" >> "$GITHUB_OUTPUT"')
      expect(marker).not.toContain('if:')
    }
    expect(nodeTests.indexOf(ran)).toBeLessThan(nodeTests.indexOf(namedStep(nodeTests, 'Check out source')))
    expect(nodeTests.indexOf(passed)).toBeGreaterThan(nodeTests.indexOf(namedStep(nodeTests, 'Run node test suite')))
  })

  it('always reports the two node-tests outputs', () => {
    expect(report).toMatch(/^ {4}needs: node-tests$/m)
    expect(report).toMatch(/^ {4}if: always\(\)$/m)
    const step = namedStep(report, 'Report macOS test result')
    expect(step).toContain('RAN: ${{ needs.node-tests.outputs.ran }}')
    expect(step).toContain('PASSED: ${{ needs.node-tests.outputs.passed }}')
    expect(report).not.toContain('needs.node-tests.result')
  })

  it.each([
    { scenario: 'unassigned runner', ran: '', passed: '', status: 0, warning: true },
    { scenario: 'failed tests', ran: 'true', passed: '', status: 1, warning: false },
    { scenario: 'passed tests', ran: 'true', passed: 'true', status: 0, warning: false },
  ])('reports $scenario', ({ ran, passed, status, warning }) => {
    const step = namedStep(report, 'Report macOS test result')
    const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '')
    const result = spawnSync('bash', ['-e', '-s'], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, RAN: ran, PASSED: passed },
    })
    expect(result.status, result.error?.message ?? result.stderr).toBe(status)
    expect(result.stdout.includes('::warning::')).toBe(warning)
  })
})
