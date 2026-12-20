#!/usr/bin/env node
/**
 * sabeel-ci films <lines|tts|asr|record|publish> — the app's help films.
 *
 *   sabeel-ci films lines                         every line of narration, as JSON
 *   sabeel-ci films tts --wav <dir> [--only id,id] [--threads N] [--user-override]   render the narration (one WAV a line)
 *   sabeel-ci films asr --wav <dir> [--only id,id] [--user-override]  transcribe it and compare with the script
 *   sabeel-ci films record --wav <dir> --out <dir> [--only film,film] [--variant phone|computer]
 *   sabeel-ci films publish --from <dir> [--only film,film]   both cuts and captions, where films.publish says
 *
 * The app names its films module in ci-tools.json (`films.module`), and where
 * they are published (`films.publish`: a Firebase Hosting site, which takes
 * the whole set in one deploy, or an R2 bucket, which also takes --only). For `lines`, `tts` and `asr` the
 * module need only export `films`, the scripts (`checkLines`); to record and
 * publish it also holds the catalogue, the stack and world to film in, and
 * the off-camera sign-in (`checkFilms`). `films.instruct` says how the
 * narration speaks, when not lib/films/tts.py's own way.
 *
 * HEAVY: the narration model peaks near 11 GB and the speech check near 4 GB
 * (measured, 2026-12-12), so each runs alone: `tts` and `asr` refuse while
 * an Android emulator, an iPhone simulator, Firebase emulators or the other
 * of the two runs (README, "This machine"). --user-override runs beside them,
 * only when the user has asked for that in so many words. Rendering takes
 * about six seconds of CPU per second of speech, and a line whose WAV was
 * rendered from the same words is skipped, so a run resumes. Recording runs
 * in real time, twice per film.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from '../lib/config.mjs';
import { toFirebase, toR2 } from '../lib/films/publish.mjs';
import { checkFilms, checkLines, filmCuts, linesOf, recordFilms } from '../lib/films/record.mjs';

const TOOLS = process.env.CI_TOOLS ?? resolve(import.meta.dirname, '..');
const [task, ...given] = process.argv.slice(2);
const usage = 'usage: sabeel-ci films lines | tts --wav <dir> [--only a,b] [--threads N] [--user-override] | asr --wav <dir> [--only a,b] [--user-override] | record --wav <dir> --out <dir> [--only a,b] [--variant v] | publish --from <dir> [--only a,b]';
/** Each task's flags that take a value; --user-override (tts and asr) takes none. */
const FLAGS = { lines: [], tts: ['wav', 'only', 'threads'], asr: ['wav', 'only'], record: ['wav', 'out', 'only', 'variant'], publish: ['from', 'only'] };
if (!Object.hasOwn(FLAGS, task)) {
  console.error(usage);
  process.exit(2);
}
let override = false;
const args = {};
for (let i = 0; i < given.length; i++) {
  const flag = given[i];
  const name = flag.startsWith('--') ? flag.slice(2) : '';
  if (flag === '--user-override' && (task === 'tts' || task === 'asr')) override = true;
  else if (FLAGS[task].includes(name) && i + 1 < given.length && !given[i + 1].startsWith('--')) args[name] = given[++i];
  else {
    console.error(`films ${task}: ${FLAGS[task].includes(name) ? `${flag} needs a value` : `unknown argument ${flag}`}\n${usage}`);
    process.exit(2);
  }
}

const settings = config('.');
if (!settings.films) {
  console.error('ci-tools.json has no films section: name the films module there (films.module)');
  process.exit(2);
}
const to = settings.films.publish;
if (task === 'publish' && !to) {
  console.error('ci-tools.json names nowhere to publish the films (films.publish)');
  process.exit(2);
}
if (task === 'publish' && args.only && !to.r2) {
  console.error('films publish: --only is for an R2 bucket; a Hosting deploy replaces the whole site, so it takes every film');
  process.exit(2);
}
const mod = (await import(pathToFileURL(resolve(settings.films.module)).href)).default;
const problems = ['record', 'publish'].includes(task) ? checkFilms(mod) : checkLines(mod);
if (problems.length) {
  console.error(`the films module is not ready:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

/** A temporary lines.json, for the Python tools: every film's lines, or `only` some films'. */
function linesFile(only = new Set()) {
  const dir = mkdtempSync(join(tmpdir(), 'films-lines-'));
  const file = join(dir, 'lines.json');
  writeFileSync(file, `${JSON.stringify(linesOf(mod.films.filter((f) => !only.size || only.has(f.id))), null, 2)}\n`);
  return file;
}

/** A Python tool of this package, run by uv with the dependencies pinned in it. */
function uv(script, toolArgs) {
  const r = spawnSync('uv', ['run', '--script', join(TOOLS, 'lib', 'films', script), ...toolArgs], { stdio: 'inherit' });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

/**
 * Narration runs alone on this machine: refuse while anything heavy runs
 * (scripts/lib/heavy.sh), unless the user asked for it (--user-override).
 */
function alone() {
  // heavy.sh's rule table, and its start lock, held until the model shows.
  const r = spawnSync('bash', [join(TOOLS, 'scripts', 'lib', 'heavy.sh'), '--claim', 'narration', ...(override ? ['--user-override'] : [])],
    { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) process.exit(1);
}

/** --only's films, each one the module scripts. */
function onlyFilms() {
  const only = new Set((args.only ?? '').split(',').filter(Boolean));
  for (const id of only) {
    if (!mod.films.some((f) => f.id === id)) {
      console.error(`--only names no film: ${id}`);
      process.exit(2);
    }
  }
  return only;
}

const need = (name) => {
  if (!args[name]) {
    console.error(usage);
    process.exit(2);
  }
  return resolve(args[name]);
};

if (task === 'lines') {
  process.stdout.write(`${JSON.stringify(linesOf(mod.films), null, 2)}\n`);
} else if (task === 'tts') {
  const threads = args.threads ?? '8';
  if (!/^[1-9]\d*$/.test(threads)) {
    console.error('--threads must be a whole number of at least 1');
    process.exit(2);
  }
  const only = onlyFilms();
  alone();
  const instruct = settings.films.instruct ? ['--instruct', settings.films.instruct] : [];
  process.exit(uv('tts.py', ['--model', '1.7B', '--speaker', 'aiden', '--lines', linesFile(only), '--out', need('wav'), '--threads', threads, ...instruct]));
} else if (task === 'asr') {
  alone();
  process.exit(uv('asr_check.py', ['--lines', linesFile(), '--wav', need('wav'), ...(args.only ? ['--only', args.only] : [])]));
} else if (task === 'record') {
  const only = onlyFilms();
  if (args.variant && !mod.variants.includes(args.variant)) {
    console.error(`--variant must be one of ${mod.variants.join(', ')}, not ${args.variant}`);
    process.exit(2);
  }
  if (args.variant) {
    const selected = mod.films.filter((f) => !only.size || only.has(f.id));
    if (selected.length > 0 && selected.every((f) => !filmCuts(mod, f.id).includes(args.variant))) {
      console.error(`no selected film has a ${args.variant} cut`);
      process.exit(2);
    }
  }
  const failures = await recordFilms(mod, { wavDir: need('wav'), outDir: need('out'), only, variant: args.variant });
  process.exit(failures ? 1 : 0);
} else {
  try {
    console.log(to.r2 ? toR2(mod, need('from'), to.r2, to.prefix, onlyFilms()) : await toFirebase(mod, need('from'), to.firebase));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
