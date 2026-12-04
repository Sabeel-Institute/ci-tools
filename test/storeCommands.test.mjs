import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTES_MAX, parseArguments as playArguments, promote } from '../scripts/play-promote.mjs';
import { attach, describeReview, lookUp, parseArguments as storeArguments, prepare, submit } from '../scripts/app-store.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function file(text, name = 'notes.txt') {
  const root = mkdtempSync(join(tmpdir(), 'store-'));
  roots.push(root);
  writeFileSync(join(root, name), text);
  return join(root, name);
}

/** A Play API that answers `routes` (`'METHOD path'` to an answer or a function of the body) and records every call. */
function fakePlay(routes) {
  const calls = [];
  return {
    calls,
    packageName: 'org.example',
    call: async (method, path, body) => {
      calls.push(body === undefined ? `${method} ${path}` : `${method} ${path} ${JSON.stringify(body)}`);
      const key = `${method} ${path.replace(/\/edits\/e1/, '/edits/{edit}')}`;
      const answer = key in routes ? routes[key] : (method === 'POST' && path === '/edits' ? { id: 'e1' } : {});
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(body) : answer;
    },
  };
}

describe('play-promote', () => {
  const internal = { releases: [{ name: '1.3.0', versionCodes: ['1003000'], status: 'completed' }, { name: '1.4.0', versionCodes: ['1004000'], status: 'draft' }] };
  const routes = (extra = {}) => ({
    'GET /edits/{edit}/tracks/internal': internal,
    'GET /edits/{edit}/tracks/production': { releases: [{ name: '1.2.0', versionCodes: ['1002000'], status: 'completed' }] },
    'PUT /edits/{edit}/tracks/production': (body) => body,
    ...extra,
  });

  it("puts the tested release on production with the notes, validates it, and discards it unless told to commit", async () => {
    const api = fakePlay(routes());
    const result = await promote(api, { version: '1.3.0', notes: 'Faster.', commit: false });
    expect(result.before.map((release) => release.name)).toEqual(['1.2.0']);
    expect(result.after).toEqual([{ name: '1.3.0', versionCodes: ['1003000'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Faster.' }] }]);
    expect(api.calls.filter((call) => /:validate|:commit|DELETE/.test(call))).toEqual(['POST /edits/e1:validate', 'DELETE /edits/e1']);
  });

  it('commits only with --commit, after Play validated it', async () => {
    const api = fakePlay(routes());
    await promote(api, { version: '1.3.0', notes: 'Faster.', commit: true });
    const tail = api.calls.slice(-2);
    expect(tail).toEqual(['POST /edits/e1:validate', 'POST /edits/e1:commit']);
    expect(api.calls.some((call) => call.startsWith('DELETE'))).toBe(false);
  });

  it('refuses a version testers have not had, and changes nothing', async () => {
    for (const version of ['1.4.0', '1.5.0']) {
      const api = fakePlay(routes());
      await expect(promote(api, { version, notes: 'x', commit: true })).rejects.toThrow(/is not a completed release on internal testing/);
      expect(api.calls.some((call) => call.startsWith('PUT') || call.includes(':commit'))).toBe(false);
      expect(api.calls.at(-1)).toBe('DELETE /edits/e1');
    }
  });

  it('commits nothing when Play refuses the release', async () => {
    const api = fakePlay(routes({ 'POST /edits/{edit}:validate': new Error('HTTP 403') }));
    await expect(promote(api, { version: '1.3.0', notes: 'x', commit: true })).rejects.toThrow(/403/);
    expect(api.calls.some((call) => call.includes(':commit'))).toBe(false);
  });

  it('takes a version and notes Play accepts, and names what is wrong otherwise', () => {
    const notes = file('Faster sign-in.\n');
    expect(playArguments(['1.3.0', '--notes', notes])).toEqual({ version: '1.3.0', notes: 'Faster sign-in.', commit: false });
    expect(playArguments(['1.3.0', '--notes', notes, '--commit']).commit).toBe(true);
    expect(() => playArguments(['1.3.0'])).toThrow(/usage/);
    expect(() => playArguments(['--notes', notes, '1.3.0'])).toThrow(/usage/);
    expect(() => playArguments(['v1.3.0', '--notes', notes])).toThrow(/X\.Y\.Z/);
    expect(() => playArguments(['1.3.0', '--notes', file('  \n')])).toThrow(/empty/);
    expect(() => playArguments(['1.3.0', '--notes', file('x'.repeat(NOTES_MAX + 1))])).toThrow(/501 characters; Play takes 500/);
  });
});

/** App Store Connect answering `routes` (`'METHOD path'`, path without its query, to an answer); unknown reads are 404s. */
function fakeStore(routes) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    const key = `${method} ${path.split('?')[0]}`;
    if (!(key in routes)) {
      if (method === 'GET') return null;
      throw new Error(`unexpected ${key}`);
    }
    const answer = routes[key];
    return typeof answer === 'function' ? answer(body) : answer;
  };
  return { calls, request, writes: () => calls.filter((call) => call.method !== 'GET').map((call) => `${call.method} ${call.path}`) };
}

const REVIEW = { id: 'rd-live', attributes: { contactFirstName: 'A', contactLastName: 'B', contactPhone: '+1 555', contactEmail: 'a@example.com',
  demoAccountName: 'review@example.com', demoAccountPassword: 'secret-pass', demoAccountRequired: true, notes: 'Sign in with email.' } };
const version = (id, versionString, appStoreState) => ({ id, attributes: { versionString, appStoreState, releaseType: 'AFTER_APPROVAL' } });

describe('app-store', () => {
  const base = (extra = {}) => ({
    'GET /v1/apps': { data: [{ id: 'app1', attributes: { bundleId: 'org.example' } }] },
    'GET /v1/builds': { data: [{ id: 'b1', attributes: { processingState: 'VALID' } }] },
    'GET /v1/apps/app1/appStoreVersions': { data: [version('v-live', '1.2.0', 'READY_FOR_SALE')] },
    'GET /v1/appStoreVersions/v-live/appStoreReviewDetail': { data: REVIEW },
    ...extra,
  });

  it("finds the build by the version's build number, the live version and this one", async () => {
    const store = fakeStore(base());
    const state = await lookUp(store.request, 'org.example', '1.3.0');
    expect(state).toMatchObject({ app: 'app1', build: { id: 'b1', number: '1003000', state: 'VALID' }, live: { id: 'v-live' } });
    expect(state.target).toBeUndefined();
    expect(store.calls[1].path).toContain('filter[version]=1003000');
  });

  it("makes the version with its build, What's New and the live version's review details", async () => {
    const made = version('v-new', '1.3.0', 'PREPARE_FOR_SUBMISSION');
    let detail = null;
    const store = fakeStore(base({
      'POST /v1/appStoreVersions': { data: made },
      'GET /v1/appStoreVersions/v-new/appStoreVersionLocalizations': { data: [{ id: 'l1', attributes: { locale: 'en-US' } }] },
      'PATCH /v1/appStoreVersionLocalizations/l1': {},
      'GET /v1/appStoreVersions/v-new/appStoreReviewDetail': () => ({ data: detail }),
      'POST /v1/appStoreReviewDetails': (body) => {
        detail = { id: 'rd-new', attributes: body.data.attributes };
        return { data: detail };
      },
    }));
    const said = [];
    await prepare(store.request, await lookUp(store.request, 'org.example', '1.3.0'), '1.3.0', 'Faster.', (line) => said.push(line));
    expect(store.writes()).toEqual(['POST /v1/appStoreVersions', 'PATCH /v1/appStoreVersionLocalizations/l1', 'POST /v1/appStoreReviewDetails']);
    const created = store.calls.find((call) => call.path === '/v1/appStoreVersions').body.data;
    expect(created.attributes).toEqual({ platform: 'IOS', versionString: '1.3.0', releaseType: 'AFTER_APPROVAL' });
    expect(created.relationships.build.data.id).toBe('b1');
    expect(store.calls.find((call) => call.method === 'PATCH').body.data.attributes).toEqual({ whatsNew: 'Faster.' });
    expect(store.calls.find((call) => call.path === '/v1/appStoreReviewDetails').body.data.attributes).toEqual(REVIEW.attributes);
    // Nothing printed names the password, the phone or the email.
    expect(said.join('\n')).not.toMatch(/secret-pass|555|a@example\.com/);
  });

  it('prepares only a processed build, and only a version still being prepared', async () => {
    const processing = fakeStore(base({ 'GET /v1/builds': { data: [{ id: 'b1', attributes: { processingState: 'PROCESSING' } }] } }));
    await expect(prepare(processing.request, await lookUp(processing.request, 'org.example', '1.3.0'), '1.3.0', 'x', () => {}))
      .rejects.toThrow(/build 1003000 is PROCESSING/);
    const missing = fakeStore(base({ 'GET /v1/builds': { data: [] } }));
    await expect(prepare(missing.request, await lookUp(missing.request, 'org.example', '1.3.0'), '1.3.0', 'x', () => {}))
      .rejects.toThrow(/not uploaded/);
    const sent = fakeStore(base({ 'GET /v1/apps/app1/appStoreVersions': { data: [version('v-new', '1.3.0', 'WAITING_FOR_REVIEW')] } }));
    await expect(prepare(sent.request, await lookUp(sent.request, 'org.example', '1.3.0'), '1.3.0', 'x', () => {}))
      .rejects.toThrow(/WAITING_FOR_REVIEW; only one being prepared can change/);
    for (const store of [processing, missing, sent]) expect(store.writes()).toEqual([]);
  });

  it('sends a prepared version to review in one submission', async () => {
    const store = fakeStore(base({
      'GET /v1/apps/app1/appStoreVersions': { data: [version('v-new', '1.3.0', 'PREPARE_FOR_SUBMISSION')] },
      'GET /v1/appStoreVersions/v-new/appStoreReviewDetail': { data: REVIEW },
      'POST /v1/reviewSubmissions': { data: { id: 's1' } },
      'POST /v1/reviewSubmissionItems': {},
      'PATCH /v1/reviewSubmissions/s1': { data: { id: 's1', attributes: { state: 'WAITING_FOR_REVIEW' } } },
    }));
    await submit(store.request, await lookUp(store.request, 'org.example', '1.3.0'), '1.3.0', () => {});
    expect(store.writes()).toEqual(['POST /v1/reviewSubmissions', 'POST /v1/reviewSubmissionItems', 'PATCH /v1/reviewSubmissions/s1']);
    expect(store.calls.at(-1).body.data.attributes).toEqual({ submitted: true });
  });

  it('submits nothing for a version not made, not being prepared, or without review details', async () => {
    const cases = [
      [base(), /does not exist/],
      [base({ 'GET /v1/apps/app1/appStoreVersions': { data: [version('v-new', '1.3.0', 'WAITING_FOR_REVIEW')] } }), /WAITING_FOR_REVIEW, not one waiting/],
      [base({ 'GET /v1/apps/app1/appStoreVersions': { data: [version('v-new', '1.3.0', 'PREPARE_FOR_SUBMISSION')] } }), /no review details/],
    ];
    for (const [routes, message] of cases) {
      const store = fakeStore(routes);
      await expect(submit(store.request, await lookUp(store.request, 'org.example', '1.3.0'), '1.3.0', () => {})).rejects.toThrow(message);
      expect(store.writes()).toEqual([]);
    }
  });

  it('uploads an attachment in the parts Apple names, then waits until Apple has it', async () => {
    const video = file('0123456789', 'walkthrough.mp4');
    const parts = [];
    let polls = 0;
    const store = fakeStore(base({
      'GET /v1/apps/app1/appStoreVersions': { data: [version('v-new', '1.3.0', 'PREPARE_FOR_SUBMISSION')] },
      'GET /v1/appStoreVersions/v-new/appStoreReviewDetail': { data: { ...REVIEW, id: 'rd-new' } },
      'POST /v1/appStoreReviewAttachments': { data: { id: 'at1', attributes: { uploadOperations: [
        { method: 'PUT', url: 'https://upload.example/1', offset: 0, length: 6, requestHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] },
        { method: 'PUT', url: 'https://upload.example/2', offset: 6, length: 4 },
      ] } } },
      'PATCH /v1/appStoreReviewAttachments/at1': {},
      'GET /v1/appStoreReviewAttachments/at1': () => ({ data: { attributes: { assetDeliveryState: { state: ++polls < 2 ? 'UPLOAD_COMPLETE' : 'COMPLETE' } } } }),
    }));
    const fetch = async (url, init) => {
      parts.push([url, Buffer.from(init.body).toString(), init.headers]);
      return { ok: true, status: 200 };
    };
    await attach(store.request, await lookUp(store.request, 'org.example', '1.3.0'), video, { fetch, sleep: async () => {}, log: () => {} });
    expect(parts).toEqual([['https://upload.example/1', '012345', { 'Content-Type': 'video/mp4' }], ['https://upload.example/2', '6789', {}]]);
    const committed = store.calls.find((call) => call.method === 'PATCH').body.data.attributes;
    expect(committed).toEqual({ uploaded: true, sourceFileChecksum: '781e5e245d69b566979b86e28d23f2c7' });
    expect(polls).toBe(2);
  });

  it('prints review details without the private fields', () => {
    const shown = describeReview(REVIEW, ['walkthrough.mp4']);
    expect(shown).toContain('demoAccountPassword=<set>');
    expect(shown).toContain('contactPhone=<set>');
    expect(shown).toContain('notes=19 characters');
    expect(shown).not.toMatch(/secret-pass|555|a@example\.com|Sign in with email/);
    expect(describeReview(null)).toBe('none');
  });

  it('takes the four steps as documented, and names what is wrong otherwise', () => {
    const notes = file('Faster.');
    expect(storeArguments(['inspect', '1.3.0'])).toEqual({ step: 'inspect', version: '1.3.0', file: undefined });
    expect(storeArguments(['prepare', '1.3.0', '--whats-new', notes]).file).toBe(notes);
    expect(storeArguments(['attach', '1.3.0', notes]).file).toBe(notes);
    expect(() => storeArguments(['prepare', '1.3.0', notes])).toThrow(/usage/);
    expect(() => storeArguments(['submit', '1.3.0', 'extra'])).toThrow(/usage/);
    expect(() => storeArguments(['release', '1.3.0'])).toThrow(/usage/);
    expect(() => storeArguments(['inspect', '1.3'])).toThrow(/X\.Y\.Z/);
    expect(() => storeArguments(['attach', '1.3.0', '/nonexistent/file.mp4'])).toThrow(/no file/);
  });
});
