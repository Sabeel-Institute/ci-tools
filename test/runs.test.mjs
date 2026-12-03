import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { commitRuns } from '../scripts/lib/runs.mjs';

const REPO = 'Sabeel-Institute/example';
const SHA = 'a'.repeat(40);
const job = (id, slug = 'github-actions') => ({ app: { slug }, details_url: `https://github.com/${REPO}/actions/runs/${id}/job/9${id}` });
const ran = (id, workflow, extra = {}) => ({ id, path: `.github/workflows/${workflow}`, head_sha: SHA, status: 'completed', conclusion: 'success', ...extra });

/** GitHub's answers, by path: the commit's check runs, the head_sha listing, and each run by id. */
function github({ checks = [], listed = [], runs = [] }) {
  const asked = [];
  const api = (path) => {
    asked.push(path);
    if (path === `repos/${REPO}/commits/${SHA}/check-runs?per_page=100`) return { check_runs: checks };
    if (path === `repos/${REPO}/actions/runs?head_sha=${SHA}&per_page=100`) return { workflow_runs: listed.map((id) => ({ id })) };
    const found = runs.find((run) => path === `repos/${REPO}/actions/runs/${run.id}`);
    if (!found) throw new Error(`unexpected ${path}`);
    return found;
  };
  return { api, asked };
}

describe('commitRuns: a commit\'s runs, found without trusting a listing (#60)', () => {
  const runs = [ran(41, 'android.yml'), ran(42, 'android.yml', { status: 'in_progress', conclusion: null }), ran(60, 'ci.yml')];

  it('finds runs only the check runs name, and runs only the listing names', () => {
    expect(commitRuns(github({ checks: [job(41), job(42)], runs }).api, REPO, SHA, 'android.yml').map((run) => run.id)).toEqual([42, 41]);
    expect(commitRuns(github({ listed: [41, 42], runs }).api, REPO, SHA, 'android.yml').map((run) => run.id)).toEqual([42, 41]);
  });

  it('reads each run once, by id, and keeps the named workflow\'s', () => {
    const { api, asked } = github({ checks: [job(41), job(41), job(60)], listed: [41, 60], runs });
    expect(commitRuns(api, REPO, SHA, 'android.yml')).toEqual([runs[0]]);
    expect(asked.filter((path) => /\/actions\/runs\/\d+$/.test(path))).toEqual([`repos/${REPO}/actions/runs/41`, `repos/${REPO}/actions/runs/60`]);
  });

  it("ignores another app's check runs and a run of another commit", () => {
    const other = ran(43, 'android.yml', { head_sha: 'b'.repeat(40) });
    const { api, asked } = github({ checks: [job(77, 'some-app'), job(43)], runs: [...runs, other] });
    expect(commitRuns(api, REPO, SHA, 'android.yml')).toEqual([]);
    expect(asked).not.toContain(`repos/${REPO}/actions/runs/77`);
  });
});

describe('ci-functions require-ci', () => {
  const directories = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  /** require-ci against GitHub answering with `answers` (path fragment → JSON). */
  const requireCi = (ci) => {
    const directory = mkdtempSync(join(tmpdir(), 'require-ci-'));
    directories.push(directory);
    mkdirSync(join(directory, 'bin'));
    const answers = {
      'check-runs': { check_runs: ci ? [job(ci.id)] : [] },
      'head_sha=': { workflow_runs: [] },
      ...(ci ? { [`runs/${ci.id}`]: ci } : {}),
    };
    writeFileSync(join(directory, 'bin', 'gh'), `#!/usr/bin/env node
const answers = ${JSON.stringify(answers)};
const key = Object.keys(answers).find((fragment) => process.argv[3].includes(fragment));
process.stdout.write(JSON.stringify(answers[key]));
`, { mode: 0o700 });
    return spawnSync(process.execPath, [resolve(import.meta.dirname, '../scripts/ci-functions.mjs'), 'require-ci'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(directory, 'bin')}:${process.env.PATH}`, GITHUB_SHA: SHA, GITHUB_REPOSITORY: REPO },
    });
  };

  it('passes a commit whose CI run a check run names while the listing lags', () => {
    const result = requireCi(ran(60, 'ci.yml'));
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`CI passed on ${SHA.slice(0, 7)}`);
  });

  it.each([
    ['failed', ran(60, 'ci.yml', { conclusion: 'failure' }), /CI has not passed on a{7}; deploy only a commit CI has passed/],
    ['is still running', ran(60, 'ci.yml', { status: 'in_progress', conclusion: null }), /CI is still running on a{7} \(run 60\); deploy once it has passed/],
    ['is another workflow', ran(60, 'web.yml'), /No CI run of a{7} was found\. GitHub can take many minutes to list a run/],
    ['is not there', null, /No CI run of a{7} was found\. GitHub can take many minutes to list a run/],
  ])('refuses a commit whose CI run %s', (_, ci, message) => {
    const result = requireCi(ci);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(message);
  });
});
