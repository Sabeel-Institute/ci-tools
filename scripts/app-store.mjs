import { createHash, createPrivateKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { buildNumber, versionProblems } from '../lib/version.mjs';
import { appStoreToken } from './testflight-check.mjs';

/**
 * Take a version TestFlight already has to App Store review.
 *
 *   sabeel-ci app-store inspect <X.Y.Z>                     # reads only
 *   sabeel-ci app-store prepare <X.Y.Z> --whats-new <file>
 *   sabeel-ci app-store attach <X.Y.Z> <file>
 *   sabeel-ci app-store submit <X.Y.Z>
 *
 * The build is the one the release's TestFlight upload made, build number
 * `buildNumber(version)`, for app.json's bundle identifier.
 *
 *  - inspect prints the build's processing state, the app's versions and the
 *    review details of the live one and of this one.
 *  - prepare makes this version (or updates it): its build, released by
 *    Apple as soon as review passes, and "What's New" in every language from
 *    the file. A version with no review details gets the live version's:
 *    the contact, the review account and the notes. The build must have
 *    finished processing.
 *  - attach uploads a file, such as a walkthrough video, to the version's
 *    review details, and waits for Apple to take it.
 *  - submit sends the prepared version to review.
 *
 * Nothing it prints names the review account's password or the contact's
 * phone and email. It authenticates with the App Store Connect key ASC_KEY_ID
 * and ASC_ISSUER_ID name, from the environment or else
 * app/.env.sentry-build-plugin, read from ASC_KEY_PATH or
 * ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8: the key the iOS
 * build uses (`build-ios`), which needs the App Manager role to submit.
 */

const API = 'https://api.appstoreconnect.apple.com';
const USAGE = 'usage: sabeel-ci app-store inspect|submit <X.Y.Z>\n'
  + '       sabeel-ci app-store prepare <X.Y.Z> --whats-new <file>\n'
  + '       sabeel-ci app-store attach <X.Y.Z> <file>';
export const REVIEW_FIELDS = ['contactFirstName', 'contactLastName', 'contactPhone', 'contactEmail',
  'demoAccountName', 'demoAccountPassword', 'demoAccountRequired', 'notes'];
const PRIVATE = new Set(['contactPhone', 'contactEmail', 'demoAccountPassword']);

/** The command line as `{ step, version, file }`; throws the usage, or what is wrong, on anything else. */
export function parseArguments(args) {
  const [step, version, ...rest] = args;
  const shapes = { inspect: 0, submit: 0, prepare: 2, attach: 1 };
  if (!(step in shapes) || rest.length !== shapes[step] || (step === 'prepare' && rest[0] !== '--whats-new')) throw new Error(USAGE);
  const problems = versionProblems(version);
  if (problems.length) throw new Error(`${version}: ${problems.join('; ')}\n${USAGE}`);
  const file = rest.at(-1);
  if (file !== undefined && !existsSync(file)) throw new Error(`no file ${file}`);
  return { step, version, file };
}

/** The key's ids and private key, from the environment or app/.env.sentry-build-plugin. */
export function credentials(env = process.env, root = '.') {
  const fromFile = existsSync(`${root}/app/.env.sentry-build-plugin`)
    ? parseEnv(readFileSync(`${root}/app/.env.sentry-build-plugin`, 'utf8')) : {};
  const keyId = env.ASC_KEY_ID || fromFile.ASC_KEY_ID;
  const issuer = env.ASC_ISSUER_ID || fromFile.ASC_ISSUER_ID;
  if (!keyId || !issuer) throw new Error('ASC_KEY_ID and ASC_ISSUER_ID must be set, in the environment or app/.env.sentry-build-plugin');
  const path = env.ASC_KEY_PATH || `${homedir()}/.appstoreconnect/private_keys/AuthKey_${keyId}.p8`;
  try {
    return { keyId, issuer, key: createPrivateKey(readFileSync(path)) };
  } catch (error) {
    throw new Error(`cannot read the App Store Connect key ${path}: ${error.message}`);
  }
}

/**
 * App Store Connect as `request(method, path, body)`: the parsed answer, null
 * for a 404, and an error naming the call for any other failure. A token
 * lives 10 minutes, so each call signs a fresh one. Reads are retried through
 * App Store Connect's bad hours; writes are not, since one may have landed.
 */
export function appStoreClient(credential, { fetch = globalThis.fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  return async (method, path, body) => {
    for (let attempt = 1; ; attempt++) {
      let failure;
      try {
        const response = await fetch(`${API}${path}`, {
          method,
          headers: { authorization: `Bearer ${appStoreToken(credential)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
        if (response.status === 404) return null;
        const text = await response.text();
        if (response.ok) return text ? JSON.parse(text) : {};
        failure = `${method} ${path}: HTTP ${response.status}\n${text.slice(0, 1500)}`;
        if (method !== 'GET' || (response.status < 500 && response.status !== 429)) throw new Error(failure);
      } catch (error) {
        if (failure && error.message === failure) throw error;
        if (method !== 'GET') throw error;
        failure = `${method} ${path} did not answer (${error.cause?.code ?? error.name})`;
      }
      if (attempt === 4) throw new Error(`${failure}\nfour times; run it again later`);
      await sleep(attempt * 15_000);
    }
  };
}

/** What the step needs to know: the app, the build and the versions. */
export async function lookUp(request, bundleId, version) {
  const apps = await request('GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`);
  const app = apps?.data?.find((candidate) => candidate.attributes.bundleId === bundleId);
  if (!app) throw new Error(`App Store Connect has no app with bundle id ${bundleId}`);
  const number = buildNumber(version);
  const builds = await request('GET', `/v1/builds?filter[app]=${app.id}&filter[version]=${number}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}&limit=1`);
  const build = builds?.data?.[0] ? { id: builds.data[0].id, number, state: builds.data[0].attributes.processingState } : { number, state: 'not uploaded' };
  const versions = (await request('GET', `/v1/apps/${app.id}/appStoreVersions?limit=20`))?.data ?? [];
  const live = versions.find((candidate) => candidate.attributes.appStoreState === 'READY_FOR_SALE');
  const target = versions.find((candidate) => candidate.attributes.versionString === version);
  return { app: app.id, build, versions, live, target };
}

export const reviewDetail = async (request, versionId) => (await request('GET', `/v1/appStoreVersions/${versionId}/appStoreReviewDetail`))?.data ?? null;

/** Review details fit to print: the private fields only as set or not, the notes as a length. */
export function describeReview(detail, attachments = []) {
  if (!detail) return 'none';
  const shown = REVIEW_FIELDS.filter((field) => field !== 'notes').map((field) => {
    const value = detail.attributes[field];
    return `${field}=${PRIVATE.has(field) ? (value ? '<set>' : '<none>') : JSON.stringify(value ?? null)}`;
  });
  shown.push(`notes=${(detail.attributes.notes ?? '').length} characters`, `attachments=${JSON.stringify(attachments)}`);
  return shown.join(', ');
}

async function attachments(request, detail) {
  if (!detail) return [];
  return ((await request('GET', `/v1/appStoreReviewDetails/${detail.id}/appStoreReviewAttachments`))?.data ?? [])
    .map((attachment) => attachment.attributes.fileName);
}

export async function inspect(request, state, log = console.log) {
  log(`build ${state.build.number}: ${state.build.state}`);
  for (const candidate of state.versions) {
    const { versionString, appStoreState, releaseType } = candidate.attributes;
    log(`version ${versionString}: ${appStoreState}${releaseType ? `, ${releaseType}` : ''}`);
  }
  for (const [name, candidate] of [['live', state.live], ['this version', state.target]]) {
    if (!candidate) continue;
    const detail = await reviewDetail(request, candidate.id);
    log(`${name}'s review details: ${describeReview(detail, await attachments(request, detail))}`);
  }
}

export async function prepare(request, state, version, whatsNew, log = console.log) {
  if (state.build.state !== 'VALID') throw new Error(`build ${state.build.number} is ${state.build.state}; prepare once it is VALID (inspect shows it)`);
  if (!whatsNew) throw new Error("the What's New file is empty");
  if (whatsNew.length > 4000) throw new Error(`What's New is ${whatsNew.length} characters; Apple takes 4000`);
  let target = state.target;
  const build = { build: { data: { type: 'builds', id: state.build.id } } };
  if (!target) {
    target = (await request('POST', '/v1/appStoreVersions', { data: {
      type: 'appStoreVersions',
      attributes: { platform: 'IOS', versionString: version, releaseType: 'AFTER_APPROVAL' },
      relationships: { app: { data: { type: 'apps', id: state.app } }, ...build },
    } })).data;
    log(`made version ${version}, with build ${state.build.number}, released when review passes`);
  } else {
    if (target.attributes.appStoreState !== 'PREPARE_FOR_SUBMISSION') {
      throw new Error(`version ${version} is ${target.attributes.appStoreState}; only one being prepared can change`);
    }
    await request('PATCH', `/v1/appStoreVersions/${target.id}`, { data: {
      type: 'appStoreVersions', id: target.id, attributes: { releaseType: 'AFTER_APPROVAL' }, relationships: build,
    } });
    log(`version ${version}: build ${state.build.number}, released when review passes`);
  }
  const localizations = (await request('GET', `/v1/appStoreVersions/${target.id}/appStoreVersionLocalizations`))?.data ?? [];
  for (const localization of localizations) {
    await request('PATCH', `/v1/appStoreVersionLocalizations/${localization.id}`, { data: {
      type: 'appStoreVersionLocalizations', id: localization.id, attributes: { whatsNew },
    } });
    log(`What's New set for ${localization.attributes.locale}`);
  }
  if (!await reviewDetail(request, target.id)) {
    const source = state.live && await reviewDetail(request, state.live.id);
    if (!source) throw new Error(`version ${version} has no review details and there is no live version to copy them from: set them in App Store Connect`);
    await request('POST', '/v1/appStoreReviewDetails', { data: {
      type: 'appStoreReviewDetails',
      attributes: Object.fromEntries(REVIEW_FIELDS.filter((field) => source.attributes[field] != null).map((field) => [field, source.attributes[field]])),
      relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: target.id } } },
    } });
    log(`review details copied from ${state.live.attributes.versionString}`);
  }
  const detail = await reviewDetail(request, target.id);
  log(`review details: ${describeReview(detail, await attachments(request, detail))}`);
}

export async function attach(request, state, file, { fetch = globalThis.fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), log = console.log } = {}) {
  if (!state.target) throw new Error('this version does not exist yet: prepare it first');
  const detail = await reviewDetail(request, state.target.id);
  if (!detail) throw new Error('this version has no review details: prepare it first');
  const bytes = readFileSync(file);
  const attachment = (await request('POST', '/v1/appStoreReviewAttachments', { data: {
    type: 'appStoreReviewAttachments',
    attributes: { fileName: basename(file), fileSize: bytes.length },
    relationships: { appStoreReviewDetail: { data: { type: 'appStoreReviewDetails', id: detail.id } } },
  } })).data;
  for (const part of attachment.attributes.uploadOperations) {
    const response = await fetch(part.url, {
      method: part.method,
      headers: Object.fromEntries((part.requestHeaders ?? []).map(({ name, value }) => [name, value])),
      body: bytes.subarray(part.offset, part.offset + part.length),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!response.ok) throw new Error(`upload of bytes ${part.offset}+${part.length}: HTTP ${response.status}`);
  }
  await request('PATCH', `/v1/appStoreReviewAttachments/${attachment.id}`, { data: {
    type: 'appStoreReviewAttachments', id: attachment.id,
    attributes: { uploaded: true, sourceFileChecksum: createHash('md5').update(bytes).digest('hex') },
  } });
  let delivery;
  for (let poll = 0; poll < 60; poll++) {
    if (poll) await sleep(5_000);
    delivery = (await request('GET', `/v1/appStoreReviewAttachments/${attachment.id}`)).data.attributes.assetDeliveryState;
    if (delivery.state === 'COMPLETE' || delivery.state === 'FAILED') break;
  }
  if (delivery.state !== 'COMPLETE') throw new Error(`Apple did not take ${basename(file)}: ${JSON.stringify(delivery)}`);
  log(`${basename(file)} is attached to the review details`);
}

export async function submit(request, state, version, log = console.log) {
  const target = state.target;
  if (!target) throw new Error(`version ${version} does not exist: prepare it first`);
  if (target.attributes.appStoreState !== 'PREPARE_FOR_SUBMISSION') throw new Error(`version ${version} is ${target.attributes.appStoreState}, not one waiting to be sent`);
  if (!await reviewDetail(request, target.id)) throw new Error(`version ${version} has no review details: prepare it first`);
  const submission = (await request('POST', '/v1/reviewSubmissions', { data: {
    type: 'reviewSubmissions', attributes: { platform: 'IOS' },
    relationships: { app: { data: { type: 'apps', id: state.app } } },
  } })).data;
  await request('POST', '/v1/reviewSubmissionItems', { data: {
    type: 'reviewSubmissionItems',
    relationships: {
      reviewSubmission: { data: { type: 'reviewSubmissions', id: submission.id } },
      appStoreVersion: { data: { type: 'appStoreVersions', id: target.id } },
    },
  } });
  const sent = (await request('PATCH', `/v1/reviewSubmissions/${submission.id}`, { data: {
    type: 'reviewSubmissions', id: submission.id, attributes: { submitted: true },
  } })).data;
  log(`version ${version} is sent to App Review (submission ${submission.id}, ${sent.attributes.state}); Apple releases it when review passes`);
}

async function main(args) {
  let parsed;
  try {
    parsed = parseArguments(args);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const { step, version, file } = parsed;
  const bundleId = JSON.parse(readFileSync('app/app.json', 'utf8')).expo.ios.bundleIdentifier;
  const request = appStoreClient(credentials());
  const state = await lookUp(request, bundleId, version);
  if (step === 'inspect') await inspect(request, state);
  if (step === 'prepare') await prepare(request, state, version, readFileSync(file, 'utf8').trim());
  if (step === 'attach') await attach(request, state, file);
  if (step === 'submit') await submit(request, state, version);
  return 0;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`\napp-store: ${error.message}\n`);
    process.exitCode = 1;
  }
}
