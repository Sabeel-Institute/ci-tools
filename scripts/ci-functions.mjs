import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../lib/config.mjs';
import { emulatorProject, ports } from '../lib/ports.mjs';
import { LISTING_LAG, commitRuns } from './lib/runs.mjs';

/**
 * The guards around a functions deploy, the same from a terminal as from
 * .github/workflows/functions-deploy.yml:
 *
 *   sabeel-ci ci-functions require-ci        # CI passed on this commit
 *   sabeel-ci ci-functions plan              # build; refuse to delete a live function
 *   sabeel-ci ci-functions verify --since T  # after a deploy: callables, probe, error logs
 *   sabeel-ci ci-functions health            # every callable answers (no credentials)
 *   sabeel-ci ci-functions warm              # every callable on the local emulators, once
 *
 * The project is FIREBASE_PROJECT_ID, or for `health` the default in
 * .firebaserc. Google calls go through gcloud's active credentials: the
 * workflow's federated identity in CI, your own account here.
 * `verify` calls probeQueries when the bundle has it, with PROBE_TOKEN.
 */

const run = (program, args, options = {}) => execFileSync(program, args, { stdio: 'inherit', ...options });
const output = (program, args, options = {}) =>
  execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options }).trim();

const KINDS = [
  ['callableTrigger', 'callable'],
  ['httpsTrigger', 'https'],
  ['eventTrigger', 'event'],
  ['scheduleTrigger', 'schedule'],
  ['blockingTrigger', 'blocking'],
  ['taskQueueTrigger', 'task'],
];

/**
 * Whether anyone may call the function, so that a deploy grants it `allUsers`.
 * Callables and blocking functions always (Identity Platform calls the
 * latter); an HTTP function unless it names its invokers without `public`.
 * Events, schedules and task queues are called by Google's own accounts.
 */
function isPublic(kind, endpoint) {
  if (kind === 'callable' || kind === 'blocking') return true;
  if (kind !== 'https') return false;
  const invoker = endpoint.httpsTrigger?.invoker;
  return !invoker?.length || invoker.includes('public');
}

/** The functions a built bundle registers, from its exports' `__endpoint`s. */
export function sourceEndpoints(exported) {
  const endpoints = Object.entries(exported)
    .filter(([, value]) => value?.__endpoint)
    .map(([name, { __endpoint: endpoint }]) => {
      const kind = KINDS.find(([key]) => endpoint[key])?.[1] ?? 'other';
      return { name, region: endpoint.region?.[0] ?? 'us-central1', kind, public: isPublic(kind, endpoint) };
    });
  if (!endpoints.length) throw new Error('The backend bundle registers no functions');
  return endpoints;
}

/** Live functions the source no longer has: what `firebase deploy --force` would delete. */
export function deletions(deployedNames, endpoints) {
  const inSource = new Set(endpoints.map((endpoint) => endpoint.name));
  return deployedNames.filter((name) => !inSource.has(name)).sort();
}

/**
 * New functions anyone may call (`isPublic`) that the project does not run
 * yet. A deploy gives such a function its public invoker (`allUsers`) only as
 * it creates it, and the institute's organization, which holds every Sabeel
 * project, refuses that binding (domain-restricted sharing), so each answers
 * Cloud Run's HTML 403 until it is bound by hand. A later deploy never tries
 * again.
 */
export function newPublicFunctions(deployedNames, endpoints) {
  return endpoints.filter((endpoint) => endpoint.public && !deployedNames.includes(endpoint.name));
}

/**
 * The commands that bind those invokers, for someone who may change the
 * project's organization policy (roles/orgpolicy.policyAdmin): lift the policy
 * on this project alone, bind, and delete the override. Deleting restores the
 * inherited policy exactly only when the project had no policy of its own,
 * which the first command shows (an etag and nothing else).
 */
export function invokerSteps(id, functions) {
  return [
    `gcloud resource-manager org-policies describe iam.allowedPolicyMemberDomains --project=${id}`,
    "printf 'constraint: constraints/iam.allowedPolicyMemberDomains\\nlistPolicy:\\n  allValues: ALLOW\\n' > allow.yaml",
    `gcloud resource-manager org-policies set-policy allow.yaml --project=${id}`,
    ...functions.map(({ name, region }) => `gcloud run services add-iam-policy-binding ${name.toLowerCase()} `
      + `--member=allUsers --role=roles/run.invoker --region=${region} --project=${id}`),
    `gcloud resource-manager org-policies delete iam.allowedPolicyMemberDomains --project=${id}`,
  ];
}

/**
 * Whether a callable's own code answered. A Firebase JSON error (sign in
 * required, a missing argument) or a result means it ran; Cloud Run's HTML 403,
 * a callable whose invoker binding is missing, never reaches the code.
 */
export function callableAnswered(contentType, body) {
  if (!/application\/json/.test(contentType ?? '')) return false;
  try {
    const parsed = JSON.parse(body);
    return typeof parsed?.error?.status === 'string' || 'result' in (parsed ?? {});
  } catch {
    return false;
  }
}

/** probeQueries answers one line per query shape, each `OK …` when it is servable. */
export function probeHealthy(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((line) => line.startsWith('OK'));
}

/**
 * Error entries that count against a deploy. Requests from scanners that GET
 * every new revision's URL are answered "Invalid request, unable to process" by
 * the callable wrapper and logged as errors after every deploy; nothing of ours
 * sends a GET to a callable.
 */
export function deployErrors(entries) {
  return entries.filter((entry) => !String(entry.textPayload ?? '').includes('Invalid request, unable to process'));
}

function project() {
  const id = process.env.FIREBASE_PROJECT_ID;
  if (!id || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(id)) throw new Error('Set FIREBASE_PROJECT_ID to the project to deploy');
  return id;
}

/**
 * The bundle's endpoints. `build` false reads the bundle the emulators already
 * built: rebuilding it under running emulators makes them reload every
 * function, which throws away the workers `warm` has just started.
 */
function loadEndpoints({ build = true } = {}) {
  if (build) run('npm', ['run', 'build'], { cwd: 'functions' });
  const listed = output(process.execPath, ['-e',
    'const m = require("./lib/index.js"); console.log(JSON.stringify(Object.fromEntries(Object.entries(m)'
    + '.filter(([, v]) => v && v.__endpoint).map(([n, v]) => [n, { __endpoint: v.__endpoint }]))))'],
  { cwd: 'functions', env: { ...process.env, GCLOUD_PROJECT: 'demo-sabeel-ci', FIREBASE_CONFIG: '{"projectId":"demo-sabeel-ci"}' } });
  return sourceEndpoints(JSON.parse(listed.split('\n').at(-1)));
}

function requireCi() {
  const sha = process.env.GITHUB_SHA ?? output('git', ['rev-parse', 'HEAD']);
  const repository = process.env.GITHUB_REPOSITORY ?? output('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']);
  const runs = commitRuns((path) => JSON.parse(output('gh', ['api', path])), repository, sha, 'ci.yml');
  if (!runs.some((check) => check.conclusion === 'success')) {
    const going = runs.find((check) => check.status !== 'completed');
    throw new Error(going ? `CI is still running on ${sha.slice(0, 7)} (run ${going.id}); deploy once it has passed`
      : runs.length ? `CI has not passed on ${sha.slice(0, 7)}; deploy only a commit CI has passed`
        : `No CI run of ${sha.slice(0, 7)} was found. ${LISTING_LAG}; deploy only a commit CI has passed`);
  }
  console.log(`CI passed on ${sha.slice(0, 7)}`);
}

function plan() {
  const id = project();
  const endpoints = loadEndpoints();
  const deployed = output('gcloud', ['functions', 'list', '--project', id, '--format=value(name)'])
    .split('\n').filter(Boolean).map((name) => name.split('/').at(-1));
  const removed = deletions(deployed, endpoints);
  if (removed.length) {
    throw new Error(`The source no longer has ${removed.join(', ')}, which ${id} still runs. `
      + 'This workflow never deletes a function: delete it by hand (firebase functions:delete) once nothing calls it.');
  }
  const added = endpoints.filter((endpoint) => !deployed.includes(endpoint.name)).map((endpoint) => endpoint.name);
  console.log(`${endpoints.length} functions in the bundle, ${deployed.length} live in ${id}; none would be deleted`);
  if (added.length) console.log(`New functions, created by this deploy: ${added.join(', ')}`);
  const unbound = newPublicFunctions(deployed, endpoints);
  if (unbound.length) {
    const names = unbound.map((endpoint) => endpoint.name).join(', ');
    const steps = invokerSteps(id, unbound);
    const said = `${names} will answer 403 after this deploy: the organization refuses the public invoker a deploy `
      + 'gives a new function, so verify will fail until it is bound by hand, right after the deploy and before any '
      + 'client that calls it ships. An organization policy admin runs (retrying the binding for about a minute):';
    console.log(`\n${said}\n${steps.map((step) => `  ${step}`).join('\n')}\n`);
    if (process.env.GITHUB_ACTIONS) {
      console.log(`::warning title=New public function::${names} needs its invoker bound by hand after the deploy; the steps are in this step's log and the run summary`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### New public function: ${names}\n\n${said}\n\n\`\`\`sh\n${steps.join('\n')}\n\`\`\`\n`);
    }
  }
}

async function call(url, init, { attempts = 4, timeout = 60_000 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) }).catch((error) => ({ error }));
    const retry = response.error || response.status === 429 || response.status >= 500;
    if (!retry || attempt === attempts) return response;
    await new Promise((done) => setTimeout(done, attempt * 5_000));
  }
}

/** Every callable, called with no arguments at the address `url` gives it: each must answer for itself. */
async function probeCallables(endpoints, url, options) {
  const problems = [];
  const callables = endpoints.filter((endpoint) => endpoint.kind === 'callable');
  for (let i = 0; i < callables.length; i += 6) {
    await Promise.all(callables.slice(i, i + 6).map(async (endpoint) => {
      const { name } = endpoint;
      const response = await call(url(endpoint),
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"data":{}}' }, options);
      const body = response.error ? '' : await response.text();
      if (response.error || !callableAnswered(response.headers.get('content-type'), body)) {
        // Cloud Run's own 403 never reached the code: the invoker binding is
        // missing, which is what a new function has here (newPublicFunctions).
        const unbound = response.status === 403 ? '; its public invoker is missing, see ci-tools\' README, "A new function answers 403"' : '';
        problems.push(`${name} did not answer for itself (${response.error?.message ?? `${response.status} ${body.replace(/\s+/g, ' ').slice(0, 80)}`})${unbound}`);
      }
    }));
  }
  console.log(`${callables.length - problems.length} of ${callables.length} callables answered for themselves`);
  return problems;
}

/**
 * Production, between deploys. Google updates a running function's runtime
 * underneath it (automatic base-image updates), so a function can stop
 * starting with nothing deployed: on 2026-10-22 a Node 22 runtime update left
 * every function of all three apps unable to start for about 90 minutes, and
 * the first to notice was a person who could not sign in. Health runs this
 * every half hour so that a failed run, which GitHub emails, says so first.
 */
async function health() {
  const id = JSON.parse(readFileSync('.firebaserc', 'utf8')).projects?.default;
  if (!id) throw new Error('.firebaserc names no default project');
  const problems = await probeCallables(loadEndpoints(), production(id));
  if (problems.length) throw new Error(`${id}'s functions are failing:\n- ${problems.join('\n- ')}`);
}

const production = (id) => ({ name, region }) => `https://${region}-${id}.cloudfunctions.net/${name}`;

/**
 * Every callable on the local emulators, once, before the native flows. The
 * Functions emulator starts a function's worker on its first call, and on a
 * busy CI Mac that took longer than a flow waits: LMS's iPhone run sat on
 * "Sending the link…" for over 30 s on 2026-10-22. A worker stays up once
 * started, so the flows meet functions that answer at once. Each is allowed
 * the emulator's own 120 s to load (FUNCTIONS_DISCOVERY_TIMEOUT). It reads the
 * bundle the emulators run rather than building it again (loadEndpoints).
 */
async function warm() {
  const settings = config();
  const port = ports(settings).functions;
  const project = emulatorProject(settings);
  const started = Date.now();
  const problems = await probeCallables(loadEndpoints({ build: false }),
    ({ name, region }) => `http://127.0.0.1:${port}/${project}/${region}/${name}`, { attempts: 2, timeout: 120_000 });
  if (problems.length) throw new Error(`The emulated functions did not all start:\n- ${problems.join('\n- ')}`);
  console.log(`Warmed in ${Math.round((Date.now() - started) / 1000)} s`);
}

async function verify() {
  const id = project();
  const since = process.argv[process.argv.indexOf('--since') + 1];
  if (!process.argv.includes('--since') || Number.isNaN(Date.parse(since))) throw new Error('verify needs --since <ISO time the deploy started>');
  const endpoints = loadEndpoints();
  const problems = await probeCallables(endpoints, production(id));

  const probe = endpoints.find((endpoint) => endpoint.name === 'probeQueries');
  if (probe) {
    const token = process.env.PROBE_TOKEN;
    if (!token) problems.push('probeQueries is deployed but PROBE_TOKEN is not set');
    else {
      const response = await call(`https://${probe.region}-${id}.cloudfunctions.net/probeQueries?token=${encodeURIComponent(token)}`, {});
      const text = response.error ? '' : await response.text();
      if (response.error || response.status !== 200 || !probeHealthy(text)) {
        problems.push(`probeQueries reported a problem:\n${text.split('\n').filter((line) => !line.startsWith('OK')).join('\n')}`);
      } else console.log(`probeQueries: all ${text.split('\n').filter(Boolean).length} query shapes OK`);
    }
  }

  // Logs reach Cloud Logging seconds after the request that wrote them.
  await new Promise((done) => setTimeout(done, 30_000));
  const filter = `severity>=ERROR AND timestamp>="${new Date(since).toISOString()}"`
    + ' AND (resource.type="cloud_run_revision" OR resource.type="cloud_function")'
    + ' AND NOT logName:"cloudaudit.googleapis.com"';
  const entries = deployErrors(JSON.parse(output('gcloud', ['logging', 'read', filter, '--project', id,
    '--limit', '50', '--format=json'])));
  for (const entry of entries) {
    const service = entry.resource?.labels?.service_name ?? entry.resource?.labels?.function_name ?? '?';
    const message = String(entry.textPayload ?? entry.jsonPayload?.message ?? '').split('\n')[0];
    problems.push(`error logged by ${service} at ${entry.timestamp}: ${message.slice(0, 160)}`);
  }
  if (!entries.length) console.log('No errors logged by the functions since the deploy started');

  if (problems.length) throw new Error(`After the deploy:\n- ${problems.join('\n- ')}`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const task = process.argv[2];
  if (task === 'require-ci') requireCi();
  else if (task === 'plan') plan();
  else if (task === 'verify') await verify();
  else if (task === 'health') await health();
  else if (task === 'warm') await warm();
  else throw new Error('Unknown functions task: use require-ci, plan, verify, health or warm');
}
