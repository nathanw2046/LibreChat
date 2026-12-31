import yaml from 'js-yaml';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import type { API } from './comment.mts';
import { resolveNotice } from './notice.mts';

const repository = { id: 7 };
const source = { id: 9, owner: { login: 'contributor' } };
const sha = 'b'.repeat(40);
const run = {
  path: '.github/workflows/pr-notice.yml',
  event: 'pull_request',
  status: 'completed',
  conclusion: 'success',
  repository,
  head_repository: source,
  head_branch: 'topic/changes',
  head_sha: sha,
  pull_requests: [{ number: 12 }],
};
const pull = {
  number: 12,
  state: 'open',
  base: { ref: 'main', repo: repository },
  head: { sha, ref: run.head_branch, repo: source },
};

function github(fresh = pull, candidates = [pull]): API {
  return {
    async request<T>(method: string, path: string): Promise<T> {
      assert.equal(method, 'GET');
      if (path === 'pulls/12') return fresh as T;
      assert.equal(path, 'pulls?state=open&head=contributor%3Atopic%2Fchanges&per_page=100&page=1');
      return candidates as T;
    },
  };
}

test('matches a current PR from GitHub metadata including a fork with no association', async () => {
  const local = { ...source, id: repository.id };
  const sameRepo = { ...pull, head: { ...pull.head, repo: local } };
  assert.equal(
    await resolveNotice(github(sameRepo), 7, { ...run, head_repository: local }),
    sameRepo,
  );
  const fork = { ...run, pull_requests: [], display_title: 'Quality PR #99 request 123' };
  assert.equal(await resolveNotice(github(), 7, fork), pull);
  assert.equal(await resolveNotice(github(pull, []), 7, fork), undefined);
  await assert.rejects(
    resolveNotice(github(pull, [pull, { ...pull, number: 13 }]), 7, fork),
    /Ambiguous/,
  );
});

test('rejects an unrelated run, invalid association or an ambiguous origin', async () => {
  for (const patch of [
    { repository: { id: 8 } },
    { path: '.github/workflows/change-quality.yml' },
    { event: 'push' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { head_repository: null },
    { head_sha: '' },
    { pull_requests: [{ number: 0 }] },
    { pull_requests: [{ number: 12 }, { number: 13 }] },
  ]) {
    await assert.rejects(resolveNotice(github(), 7, { ...run, ...patch }), /Invalid|Ambiguous/);
  }
});

test('rechecks the live PR after lookup and propagates API errors', async () => {
  for (const patch of [
    { state: 'closed' },
    { number: 77 },
    { base: { ...pull.base, repo: { id: 18 } } },
    { head: { ...pull.head, sha: 'c'.repeat(40) } },
    { head: { ...pull.head, ref: 'other' } },
    { head: { ...pull.head, repo: { ...source, id: 15 } } },
  ]) {
    const api = github({ ...pull, ...patch });
    assert.equal(await resolveNotice(api, 7, run), undefined);
    assert.equal(await resolveNotice(api, 7, { ...run, pull_requests: [] }), undefined);
  }
  const unavailable = {
    request: async () => {
      throw new Error('unavailable');
    },
  };
  await assert.rejects(resolveNotice(unavailable, 7, run), /unavailable/);
});

test('the notice and both trusted consumers use the same workflow and default-branch code', () => {
  const load = (file: string) =>
    yaml.load(
      readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8'),
    ) as {
      name: string;
      on: Record<string, { workflows: string[]; types: string[] }>;
      permissions: Record<string, string>;
      jobs: Record<
        string,
        {
          if?: string;
          permissions?: Record<string, string>;
          outputs?: Record<string, string>;
          steps: {
            id?: string;
            uses?: string;
            run?: string;
            with?: Record<string, unknown>;
            env?: Record<string, string>;
          }[];
        }
      >;
    };
  const notice = load('pr-notice');
  assert.deepEqual(notice.on, { pull_request: { types: ['opened', 'reopened', 'synchronize'] } });
  assert.deepEqual(notice.permissions, {});
  assert.deepEqual(Object.keys(notice.jobs), ['notify']);
  assert.equal(notice.jobs.notify.permissions, undefined);
  assert.deepEqual(notice.jobs.notify.steps, [{ run: "echo 'PR updated'" }]);
  const retarget = load('pr-retarget-dev');
  const quality = load('quality-decision');
  for (const workflow of [retarget, quality]) {
    assert.equal(workflow.on.pull_request_target, undefined);
    assert.ok(workflow.on.workflow_run.workflows.includes(notice.name));
    assert.ok(workflow.on.workflow_run.types.includes('completed'));
    const resolve = workflow.jobs.resolve;
    assert.deepEqual(resolve.permissions ?? workflow.permissions, {
      contents: 'read',
      'pull-requests': 'read',
    });
    assert.match(resolve.outputs!.pr, /steps\.notice\.outputs\.pr/);
    assert.equal(
      resolve.steps.find((s) => s.id === 'notice')?.run,
      'node scripts/quality/notice.mts',
    );
    for (const job of Object.values(workflow.jobs)) {
      const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
      assert.equal(checkout?.with?.ref, '${{ github.workflow_sha }}');
      assert.equal(checkout?.with?.['persist-credentials'], false);
    }
  }
  assert.ok(quality.on.workflow_run.workflows.includes('Change Quality'));
  assert.ok(quality.on.workflow_run.types.includes('in_progress'));
  assert.equal(
    retarget.jobs['on-open'].if,
    "needs.resolve.outputs.main == 'true' && needs.resolve.outputs.pr != ''",
  );
  assert.equal(
    retarget.jobs['on-open'].steps.at(-1)?.env?.EXPECTED_HEAD,
    '${{ github.event.workflow_run.head_sha }}',
  );
  assert.match(retarget.jobs.sweep.if!, /workflow_dispatch.*default_branch/);
});

test('a real notification refreshes the matching head to pending without reading a report', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-notice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const event = join(dir, 'event.json');
  const output = join(dir, 'output');
  const stub = join(dir, 'stub.mjs');
  writeFileSync(event, JSON.stringify({ workflow_run: run }));
  writeFileSync(
    stub,
    `
    globalThis.fetch = async (url, { method, body }) => {
      const path = new URL(url).pathname;
      if (method === 'GET' && path === '/repos/org/repo/pulls/12') return Response.json(${JSON.stringify(pull)});
      if (method === 'GET' && path === '/repos/org/repo/issues/12/comments') return Response.json([]);
      if (method === 'POST' && path === '/repos/org/repo/statuses/${sha}') {
        console.log(JSON.parse(body).state);
        return Response.json({});
      }
      throw new Error('Unexpected API request ' + method + ' ' + path);
    };
  `,
  );
  const invoke = (file: string, args: string[], pr = '') => {
    const result = spawnSync(
      process.execPath,
      ['--import', stub, `scripts/quality/${file}.mts`, ...args],
      {
        cwd: new URL('../../', import.meta.url),
        encoding: 'utf8',
        env: {
          GITHUB_REPOSITORY: 'org/repo',
          GITHUB_REPOSITORY_ID: '7',
          GITHUB_EVENT_NAME: 'workflow_run',
          GITHUB_EVENT_PATH: event,
          GITHUB_OUTPUT: output,
          QUALITY_PR: pr,
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  invoke('notice', []);
  assert.equal(readFileSync(output, 'utf8'), 'pr=12\nmain=true\n');
  assert.equal(invoke('comment', ['publish'], '12'), 'pending\n');
});
