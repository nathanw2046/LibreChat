import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const script = join(scriptsDir, 'retarget-prs.sh');
const repo = 'LibreChat-AI/LibreChat';
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const branches = `api repos/${repo}/branches?per_page=100 --paginate --slurp`;
const pages = [[{ name: 'main' }], [{ name: 'dev' }]];

function runRetarget(t, prs, overrides = {}, { listing = JSON.stringify(pages), status = 0 } = {}) {
  const scratch = mkdtempSync(join(scriptsDir, '.retarget-prs-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const callsPath = join(scratch, 'calls');
  const fakeGh = join(scratch, 'gh');
  const summary = join(scratch, 'summary');
  writeFileSync(callsPath, '');
  writeFileSync(summary, '');
  writeFileSync(join(scratch, 'branches'), listing);
  writeFileSync(
    fakeGh,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$CALLS_PATH"
case "$1:$2" in
  api:*/pulls/*)
    pull="$FIXTURE_DIR/\${2##*/}.json"
    if [[ -f "$FIXTURE_DIR/after-\${CANARY_AFTER:-}" ]]; then
      jq '.base.ref = "canary"' "$pull"
    elif [[ -f "$FIXTURE_DIR/after-\${CHANGE_AFTER:-}" ]]; then
      jq --arg sha "${other}" '.head.sha = $sha' "$pull"
    else
      cat "$pull"
    fi
    exit "\${PULL_STATUS:-0}" ;;
  "api:repos/$REPO/branches?per_page=100")
    [[ "$#" == 4 && "$3" == --paginate && "$4" == --slurp ]] || exit 2
    touch "$FIXTURE_DIR/after-branches"
    cat "$FIXTURE_DIR/branches"
    exit "\${BRANCH_STATUS:-0}" ;;
  api:*/comments)
    touch "$FIXTURE_DIR/after-comments"
    printf '%s\\n' "\${COMMENTS:-}"
    exit "\${COMMENT_STATUS:-0}" ;;
  'pr:edit')
    jq --arg base "$7" '.base.ref = $base' "$FIXTURE_DIR/$3.json" > "$FIXTURE_DIR/edited"
    mv "$FIXTURE_DIR/edited" "$FIXTURE_DIR/$3.json" ;;
  'pr:comment') cat >/dev/null ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  for (const [number, pull] of Object.entries(prs)) {
    const { base, head = 'topic', source = 'contributor/fork', labels = [], state = 'open' } = pull;
    writeFileSync(
      join(scratch, `${number}.json`),
      JSON.stringify({
        state,
        base: { ref: base },
        head: { ref: head, repo: { full_name: source }, sha },
        labels,
        ...pull.patch,
      }),
    );
  }
  const result = spawnSync('bash', [script, ...Object.keys(prs)], {
    encoding: 'utf8',
    env: {
      HOME: process.env.HOME,
      PATH: `${scratch}:${process.env.PATH}`,
      FIXTURE_DIR: scratch,
      CALLS_PATH: callsPath,
      GITHUB_STEP_SUMMARY: summary,
      REPO: repo,
      ...overrides,
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
  return {
    output: result.stdout + result.stderr,
    calls: readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean),
    summary: readFileSync(summary, 'utf8'),
  };
}

function writes(calls) {
  return calls.filter((call) => call.startsWith('pr edit ') || call.startsWith('pr comment '));
}

test('a numbered manual sweep leaves canary alone while main still retargets to dev', (t) => {
  const { output, calls } = runRetarget(t, {
    101: { base: 'canary' },
    102: { base: 'main' },
  });
  assert.match(output, /#101: skipped/);
  assert.deepEqual(writes(calls), [
    'pr edit 102 --repo LibreChat-AI/LibreChat --base dev',
    'pr comment 102 --repo LibreChat-AI/LibreChat --body-file -',
  ]);
});

test('canary stays protected even if a caller misconfigures the release base', (t) => {
  const { output, calls } = runRetarget(t, { 103: { base: 'canary' } }, { RELEASE_BASE: 'canary' });
  assert.match(output, /#103: skipped/);
  assert.deepEqual(writes(calls), []);
});

test('explanation recovery never posts a dev-target message on a canary PR', (t) => {
  const { output, calls } = runRetarget(
    t,
    { 104: { base: 'canary' } },
    { TARGET_BASE: 'canary', EXPLAIN_MISSING: 'true' },
  );
  assert.match(output, /#104: skipped/);
  assert.deepEqual(writes(calls), []);
});

test('a dry run cannot propose retargeting canary', (t) => {
  const { output, calls } = runRetarget(
    t,
    { 105: { base: 'canary' } },
    { RELEASE_BASE: 'canary', DRY_RUN: 'true' },
  );
  assert.match(output, /would_retarget=0 skipped=1/);
  assert.deepEqual(writes(calls), []);
});

test('only eligible PRs need the branch listing', (t) => {
  const { calls, output } = runRetarget(
    t,
    {
      106: { base: 'main', state: 'closed' },
      107: { base: 'canary' },
      108: { base: 'dev' },
      109: { base: 'main', labels: [{ name: 'target: main' }] },
      110: { base: 'main', source: repo, head: 'dev' },
      111: { base: 'main', source: repo, head: 'release/v2' },
      112: { base: 'main', source: repo, head: 'hotfix/v2' },
    },
    { BRANCH_STATUS: '1' },
  );
  assert.match(output, /retargeted=0 skipped=7 failed=0/);
  assert.equal(calls.length, 7);
  assert.deepEqual(writes(calls), []);
});

test('a sweep checks every page once and still retargets release branches from forks', (t) => {
  const { calls } = runRetarget(t, {
    113: { base: 'main', head: 'release/v2' },
    114: { base: 'main' },
  });
  assert.equal(calls.filter((call) => call === branches).length, 1);
  assert.deepEqual(writes(calls), [
    `pr edit 113 --repo ${repo} --base dev`,
    `pr comment 113 --repo ${repo} --body-file -`,
    `pr edit 114 --repo ${repo} --base dev`,
    `pr comment 114 --repo ${repo} --body-file -`,
  ]);
});

test('a confirmed missing target retains the release branch and reports why', (t) => {
  const { calls, output, summary } = runRetarget(
    t,
    { 115: { base: 'main' } },
    { EXPECTED_HEAD: sha },
    { listing: '[[{"name":"dev-next"}],[{"name":"main"}]]' },
  );
  assert.deepEqual(calls, [`api repos/${repo}/pulls/115`, branches]);
  assert.match(output, /#115: skipped .*target branch 'dev' does not exist, keeping 'main'/);
  assert.match(summary, /Target branch `dev` does not exist\. Kept `main`/);
});

test('dry runs respect the configured branches and do not propose an absent target', (t) => {
  const env = { RELEASE_BASE: 'stable', TARGET_BASE: 'next', DRY_RUN: 'true' };
  const prs = { 116: { base: 'stable' } };
  const absent = runRetarget(t, prs, env, { listing: '[[{"name":"stable"}]]' });
  assert.match(absent.output, /would_retarget=0 skipped=1/);
  assert.deepEqual(writes(absent.calls), []);
  const present = runRetarget(t, prs, env, { listing: '[[{"name":"stable"},{"name":"next"}]]' });
  assert.match(present.output, /would retarget stable -> next/);
  assert.deepEqual(writes(present.calls), []);
});

for (const [reason, listing, code = 0] of [
  ['failed pagination despite valid output', JSON.stringify(pages), 1],
  ['failed pagination after the first page', '[[{"name":"main"}]]', 1],
  ['empty response', ''],
  ['truncated response', '[[{"name":"main"}]'],
  ['error response', '{"message":"Not Found"}'],
  ['multiple responses', '[[{"name":"main"}]] []'],
  ['no pages', '[]'],
  ['empty page', '[[{"name":"main"}],[]]'],
  ['invalid page after the target', '[[{"name":"main"},{"name":"dev"}],null]'],
  ['invalid branch name', '[[{"name":"main"},{"name":null}]]'],
  ['blank branch name', '[[{"name":"main"},{"name":" "}]]'],
  ['missing release', '[[{"name":"other"}]]'],
  ['missing release with target present', '[[{"name":"dev"}]]'],
]) {
  test(`an inconclusive branch lookup fails without edits or comments: ${reason}`, (t) => {
    const { calls, output } = runRetarget(
      t,
      { 117: { base: 'main' } },
      { BRANCH_STATUS: String(code) },
      { listing, status: 1 },
    );
    assert.match(output, /FAILED to verify repository branches/);
    assert.deepEqual(writes(calls), []);
  });
}

test('a matching notification still edits and explains', (t) => {
  const { calls } = runRetarget(t, { 118: { base: 'main' } }, { EXPECTED_HEAD: sha });
  assert.deepEqual(writes(calls), [
    `pr edit 118 --repo ${repo} --base dev`,
    `pr comment 118 --repo ${repo} --body-file -`,
  ]);
});

test('a stale notification cannot edit or recover a missing explanation', (t) => {
  const { calls, output } = runRetarget(
    t,
    { 119: { base: 'main' }, 120: { base: 'dev' } },
    { EXPECTED_HEAD: other, EXPLAIN_MISSING: 'true' },
  );
  assert.match(output, /retargeted=0 skipped=2 failed=0/);
  assert.deepEqual(calls, [`api repos/${repo}/pulls/119`, `api repos/${repo}/pulls/120`]);
});

test('manual sweeps leave a new canary base untouched after branch and comment queries', (t) => {
  const edit = runRetarget(t, { 121: { base: 'main' } }, { CANARY_AFTER: 'branches' });
  assert.deepEqual(writes(edit.calls), []);
  const recover = runRetarget(
    t,
    { 121: { base: 'dev' } },
    { EXPLAIN_MISSING: 'true', CANARY_AFTER: 'comments' },
  );
  assert.deepEqual(writes(recover.calls), []);
});

test('a push during the branch lookup prevents the edit', (t) => {
  const { calls, output } = runRetarget(
    t,
    { 121: { base: 'main' } },
    { EXPECTED_HEAD: sha, CHANGE_AFTER: 'branches' },
  );
  assert.match(output, /head changed/);
  assert.deepEqual(writes(calls), []);
});

test('a push during the comments lookup prevents a stale comment', (t) => {
  const { calls, output } = runRetarget(
    t,
    { 122: { base: 'main' } },
    { EXPECTED_HEAD: sha, CHANGE_AFTER: 'comments' },
  );
  assert.match(output, /head changed/);
  assert.match(output, /retargeted=1 skipped=0 failed=0/);
  assert.deepEqual(writes(calls), [`pr edit 122 --repo ${repo} --base dev`]);
});

test('unreadable or invalid pull request data cannot authorize a write', (t) => {
  const invalid = [
    { state: null },
    { labels: {} },
    { head: { ref: 'topic' } },
    { head: { ref: 'topic', sha: 'invalid' } },
  ];
  for (const patch of invalid) {
    const { calls, output } = runRetarget(
      t,
      { 123: { base: 'main', patch } },
      { EXPECTED_HEAD: sha },
      { status: 1 },
    );
    assert.match(output, /FAILED to read pull request/);
    assert.deepEqual(writes(calls), []);
  }
  for (const env of [{ PULL_STATUS: '1' }, { EXPECTED_HEAD: 'invalid' }, { EXPECTED_HEAD: '' }]) {
    const { calls } = runRetarget(t, { 124: { base: 'main' } }, env, { status: 1 });
    assert.deepEqual(writes(calls), []);
  }
});

test('explanation recovery needs no branch lookup and keeps its duplicate guard', (t) => {
  const prs = { 125: { base: 'dev' } };
  const env = { EXPLAIN_MISSING: 'true', BRANCH_STATUS: '1' };
  const missing = runRetarget(t, prs, env);
  assert.deepEqual(writes(missing.calls), [`pr comment 125 --repo ${repo} --body-file -`]);
  const posted = runRetarget(t, prs, { ...env, COMMENTS: '<!-- librechat:auto-retarget -->' });
  assert.match(posted.output, /explanation already posted/);
  assert.deepEqual(writes(posted.calls), []);
  const failed = runRetarget(t, prs, { ...env, COMMENT_STATUS: '1' }, { status: 1 });
  assert.match(failed.output, /FAILED to read existing comments/);
  assert.deepEqual(writes(failed.calls), []);
});
