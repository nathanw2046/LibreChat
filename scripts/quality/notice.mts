import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendFileSync, readFileSync } from 'node:fs';

import type { API } from './comment.mts';
import { client, pages } from './comment.mts';

interface Notice {
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  repository: { id: number };
  head_repository: { id: number; owner: { login: string } } | null;
  head_branch: string | null;
  head_sha: string;
  pull_requests: { number: number }[];
}

interface Pull {
  number: number;
  state: string;
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { ref: string; repo: { id: number } };
}

/** Only GitHub metadata and current PRs are inputs. A notification carries no trusted payload. */
export async function resolveNotice(api: API, repository: number, run: Notice) {
  if (
    run.path !== '.github/workflows/pr-notice.yml' ||
    run.event !== 'pull_request' ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    !Number.isSafeInteger(repository) ||
    repository <= 0 ||
    run.repository.id !== repository ||
    !run.head_repository ||
    !run.head_branch ||
    !/^[a-f0-9]{40}$/u.test(run.head_sha)
  ) {
    throw new Error('Invalid PR notice source');
  }

  const source = run.head_repository;
  const current = (pull: Pull) =>
    pull.state === 'open' &&
    pull.base.repo.id === repository &&
    pull.head.repo?.id === source.id &&
    pull.head.ref === run.head_branch &&
    pull.head.sha === run.head_sha;
  // GitHub can omit pull_requests on runs from forks. Do not infer a number
  // from the run title, or select between different PRs with the same head.
  let candidates = run.pull_requests;
  if (!candidates.length) {
    const head = encodeURIComponent(`${source.owner.login}:${run.head_branch}`);
    candidates = (await pages<Pull>(api, `pulls?state=open&head=${head}`)).filter(current);
  }
  if (!candidates.length) return;
  if (candidates.length !== 1) throw new Error('Ambiguous PR notice');
  const pr = candidates[0].number;
  if (!Number.isSafeInteger(pr) || pr <= 0) throw new Error('Invalid PR number');
  const pull = await api.request<Pull>('GET', `pulls/${pr}`);
  if (pull.number === pr && current(pull)) return pull;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const { workflow_run } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8'));
  const pull = await resolveNotice(client(env), Number(env.GITHUB_REPOSITORY_ID), workflow_run);
  if (pull) {
    appendFileSync(env.GITHUB_OUTPUT!, `pr=${pull.number}\nmain=${pull.base.ref === 'main'}\n`);
  } else {
    console.log('No open PR still matches this notification');
  }
}
