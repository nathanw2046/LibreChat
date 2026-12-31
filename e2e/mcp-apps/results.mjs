import assert from 'node:assert/strict';

/** Playwright exits successfully when every test is skipped. The dedicated CI lane must not. */
export function assertMCPAppsPhaseResults(report, phase, minimumPassed) {
  assert.ok(
    Array.isArray(report?.suites) && Array.isArray(report.errors),
    `MCP Apps ${phase}: missing Playwright JSON results`,
  );
  assert.equal(report.errors.length, 0, `MCP Apps ${phase}: Playwright reported errors`);

  let passed = 0;
  let dedicated = 0;
  function collect(suites) {
    for (const suite of suites ?? []) {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          if (
            test.expectedStatus === 'passed' &&
            test.results?.some((result) => result.status === 'passed')
          ) {
            passed++;
            // The same profile also runs subagent tests independent of the phase.
            if (spec.file === 'mcp-apps.spec.ts') dedicated++;
          }
        }
      }
      collect(suite.suites);
    }
  }

  collect(report.suites);
  assert.ok(
    dedicated >= minimumPassed,
    `MCP Apps ${phase}: expected at least ${minimumPassed} executed passing tests, got ${dedicated} in mcp-apps.spec.ts`,
  );
  return passed;
}
