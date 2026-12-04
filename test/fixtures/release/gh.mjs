// GitHub's CLI: records each call, with what a release would upload and the
// pull request's body, and answers as GitHub would. The commit's runs are
// the Android build 41 (ANDROID_RUNS replaces its list), Native's run 70
// (NATIVE_RUNS replaces its list; its iOS job ends as NATIVE_IOS says,
// success by default), the Web build 99 and CI's run 60; its check runs name them all, and so does the head_sha
// listing, unless LISTED_BY names the one source that does ("checks" or
// "listing": the other lags, #60). Each Publish Android dispatch answers with
// the next run from 51, or with DISPATCH_ANSWER when set; `run watch` fails for the runs FAIL_WATCH names, and `run view` says they
// failed; for the runs DROP_WATCH names, the first watch drops its connection
// while `run view` says the run goes on. v<version> is a draft
// release when DRAFT_RELEASE is set, and none otherwise; FAIL_RELEASE names
// the `release` subcommand that fails.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { log } from './log.mjs';

const args = process.argv.slice(2);
const extra = {};
const body = args.indexOf('--body-file');
if (body > 0) extra.body = readFileSync(args[body + 1], 'utf8');
const notes = args.indexOf('--notes-file');
if (notes > 0) {
  extra.notes = readFileSync(args[notes + 1], 'utf8');
  extra.assets = args.slice(notes + 2).map((path) => ({ path, exists: existsSync(path) }));
}
log('gh', extra);
const value = (flag) => args[args.indexOf(flag) + 1];
const dispatches = join(dirname(process.env.RELEASE_LOG), 'publish-dispatches');
const dispatched = () => (existsSync(dispatches) ? Number(readFileSync(dispatches, 'utf8')) : 0);

if (args[0] === 'pr' && args[1] === 'create') console.log('https://github.com/Sabeel-Institute/example/pull/7');
const runs = () => [
  ...JSON.parse(process.env.ANDROID_RUNS ?? JSON.stringify([{ databaseId: 41, status: 'completed', conclusion: 'success', event: 'push' }]))
    .map((build) => ({ ...build, path: '.github/workflows/android.yml' })),
  ...JSON.parse(process.env.NATIVE_RUNS ?? JSON.stringify([{ databaseId: 70, status: 'completed', conclusion: 'success', event: 'push' }]))
    .map((flows) => ({ ...flows, path: '.github/workflows/native.yml' })),
  { databaseId: 99, status: 'completed', conclusion: 'success', event: 'push', path: '.github/workflows/web.yml' },
  { databaseId: 60, status: 'completed', conclusion: 'success', event: 'push', path: '.github/workflows/ci.yml' },
];
if (args[0] === 'api' && args[1] === '--method') {
  writeFileSync(dispatches, String(dispatched() + 1));
  console.log(process.env.DISPATCH_ANSWER ?? String(50 + dispatched()));
} else if (args[0] === 'api') {
  const [, sha] = /\/commits\/(\w+)\/check-runs/.exec(args[1]) ?? /head_sha=(\w+)/.exec(args[1]) ?? [];
  const id = /\/actions\/runs\/(\d+)$/.exec(args[1])?.[1];
  const jobsOf = /\/actions\/runs\/(\d+)\/jobs/.exec(args[1])?.[1];
  if (jobsOf) {
    const ios = process.env.NATIVE_IOS ?? 'success';
    console.log(JSON.stringify({ jobs: [
      { name: 'android', status: 'completed', conclusion: 'success' },
      ...(ios === 'absent' ? [] : [{ name: 'ios', status: 'completed', conclusion: ios }]),
    ] }));
  } else if (args[1].includes('/check-runs')) {
    const listed = process.env.LISTED_BY === 'listing' ? [] : runs();
    console.log(JSON.stringify({ check_runs: listed.map((build) => ({
      app: { slug: 'github-actions' }, details_url: `https://github.com/Sabeel-Institute/example/actions/runs/${build.databaseId}/job/7${build.databaseId}`,
      head_sha: sha,
    })) }));
  } else if (args[1].includes('/actions/runs?head_sha=')) {
    const listed = process.env.LISTED_BY === 'checks' ? [] : runs();
    console.log(JSON.stringify({ workflow_runs: listed.map((build) => ({ id: build.databaseId, head_sha: sha })) }));
  } else if (id) {
    const build = runs().find((known) => known.databaseId === Number(id));
    // Ship runs in the release's checkout, at the commit it releases.
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    console.log(JSON.stringify({ id: build.databaseId, status: build.status, conclusion: build.conclusion, event: build.event,
      path: build.path, head_sha: head, head_branch: 'main' }));
  }
}
if (args[0] === 'run' && args[1] === 'download' && !process.env.NO_BUNDLE) {
  mkdirSync(value('--dir'), { recursive: true });
  writeFileSync(join(value('--dir'), 'app-release.aab'), 'bundle');
}
const named = (name) => (process.env[name] ?? '').split(',').includes(args[2]);
if (args[0] === 'run' && args[1] === 'watch' && named('FAIL_WATCH')) process.exit(1);
if (args[0] === 'run' && args[1] === 'watch' && named('DROP_WATCH')) {
  const dropped = join(dirname(process.env.RELEASE_LOG), `dropped-${args[2]}`);
  if (!existsSync(dropped)) {
    writeFileSync(dropped, '1');
    console.error('failed to get run: net/http: TLS handshake timeout');
    process.exit(1);
  }
}
if (args[0] === 'run' && args[1] === 'view') {
  const state = named('DROP_WATCH') ? { status: 'in_progress', conclusion: '' }
    : named('FAIL_WATCH') ? { status: 'completed', conclusion: 'failure' }
      : { status: 'completed', conclusion: 'success' };
  console.log(JSON.stringify(state));
}
if (args[0] === 'release' && args[1] === process.env.FAIL_RELEASE) process.exit(1);
if (args[0] === 'release' && args[1] === 'view') {
  if (!process.env.DRAFT_RELEASE) process.exit(1);
  console.log(JSON.stringify({ isDraft: true }));
}
