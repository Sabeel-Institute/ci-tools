/**
 * THE HELP FILMS' PUBLISHERS, one per destination `films.publish` can name.
 * Each takes the files whole: everything asked for, both cuts and their
 * captions, is checked to be there before any of it is sent, so a half-made
 * set is never half published.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filmCuts } from './record.mjs';

const TYPES = { mp4: 'video/mp4', vtt: 'text/vtt; charset=utf-8' };

/**
 * The file names of the given films (every catalogued one when `ids` is
 * empty), both cuts, video and captions; with the whole set, the module's
 * `extras` too: files made another way that the destination carries.
 */
export function filmFiles(mod, ids = new Set()) {
  const films = mod.catalogue
    .filter((v) => !ids.size || ids.has(v.id))
    .flatMap((v) => filmCuts(mod, v.id).flatMap((variant) => ['video', 'captions'].map((kind) => mod.fileName(v.id, variant, kind))));
  return ids.size ? films : [...films, ...(mod.extras ?? [])];
}

/** Stops before anything is sent when a file is not there. */
function allThere(from, files) {
  const absent = files.filter((f) => !existsSync(join(from, f)));
  if (absent.length) throw new Error(`not there, so nothing sent:\n  ${absent.join('\n  ')}`);
}

/**
 * To a Firebase Hosting site, in one deploy. A deploy replaces the whole site,
 * so it takes the WHOLE set or nothing. The site is not the app's, so the
 * app's own deploys never touch the films, and the films, which are not in
 * git, never ride along with the app. It answers every origin
 * (`Access-Control-Allow-Origin: *`): the website's `<video>` loads its
 * caption track under CORS. After the deploy each file is fetched back and its
 * size compared, so a film that did not land fails here rather than on
 * someone's phone.
 */
export async function toFirebase(mod, from, site) {
  const project = JSON.parse(readFileSync('.firebaserc', 'utf8')).projects?.default;
  if (!project) throw new Error('.firebaserc names no default project');
  const files = filmFiles(mod);
  allThere(from, files);
  const stage = mkdtempSync(join(tmpdir(), 'help-films-'));
  try {
    mkdirSync(join(stage, 'public'));
    for (const f of files) cpSync(join(from, f), join(stage, 'public', f));
    const headers = [
      {
        source: '**/*.@(mp4|vtt)',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Cache-Control', value: 'public, max-age=3600' },
        ],
      },
      { source: '**/*.vtt', headers: [{ key: 'Content-Type', value: TYPES.vtt }] },
    ];
    writeFileSync(join(stage, 'firebase.json'), JSON.stringify({ hosting: { site, public: 'public', headers } }, null, 2));
    execFileSync('firebase', ['deploy', '--only', 'hosting', '--project', project, '--config', 'firebase.json', '--non-interactive'], {
      cwd: stage,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const origin = `https://${site}.web.app`;
  const wrong = [];
  for (const f of files) {
    // Uncompressed, or a caption file's length is its gzipped one.
    const r = await fetch(`${origin}/${f}`, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
    const size = Number(r.headers.get('content-length'));
    if (!r.ok || size !== statSync(join(from, f)).size) wrong.push(`${f}: ${r.status}, ${size} bytes served, ${statSync(join(from, f)).size} sent`);
  }
  if (wrong.length) throw new Error(`${wrong.length} of ${files.length} file(s) are not what was sent:\n  ${wrong.join('\n  ')}`);
  return `${files.length} file(s) live on ${origin}`;
}

/**
 * To a Cloudflare R2 bucket, under `prefix`, one object a file, through
 * wrangler signed in to the bucket's account (`npx wrangler login`). An
 * object is replaced whole, so `ids` may name the films re-recorded; the rest
 * stay as they are. A bucket has no deploy to take the set at once: a failed
 * upload stops the run, and the files before it are already live.
 */
export function toR2(mod, from, bucket, prefix = '', ids = new Set()) {
  const files = filmFiles(mod, ids);
  allThere(from, files);
  for (const f of files) {
    const type = TYPES[f.split('.').pop()];
    if (!type) throw new Error(`${f}: not an .mp4 or a .vtt`);
    execFileSync('npx', ['--yes', 'wrangler@4', 'r2', 'object', 'put', `${bucket}/${prefix}${f}`, '--file', join(from, f), '--content-type', type, '--remote'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    console.log(`  ${prefix}${f}`);
  }
  return `${files.length} file(s) in ${bucket}/${prefix}`;
}
