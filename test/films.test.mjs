import { afterEach, describe, expect, it } from 'vitest';
import { checkFilms, checkLines, filmCuts, lineId, linesOf, vtt, vttStamp } from '../lib/films/record.mjs';
import { filmFiles } from '../lib/films/publish.mjs';
import { validate } from '../lib/config.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const step = (say) => ({ say, do: async () => {} });
const mod = (films, catalogue = films.map((f) => ({ id: f.id }))) => ({
  catalogue,
  variants: ['phone', 'computer'],
  fileName: (id, v, kind) => `${id}-${v}.${kind === 'video' ? 'mp4' : 'vtt'}`,
  films,
  stack: async () => ({}),
  world: async () => ({}),
  signIn: async () => {},
  ready: () => null,
});

describe('the help films', () => {
  it('name each line by its film and its step, counted from 01', () => {
    expect(lineId('clocking', 0)).toBe('clocking-01');
    expect(linesOf([{ id: 'a', steps: [step('One.'), step('Two.')] }])).toEqual([
      { id: 'a-01', text: 'One.' },
      { id: 'a-02', text: 'Two.' },
    ]);
  });

  it('film exactly what the catalogue lists', () => {
    expect(checkFilms(mod([{ id: 'a', steps: [step('Hi.')] }]))).toEqual([]);
    expect(checkFilms(mod([{ id: 'a', steps: [step('Hi.')] }], [{ id: 'a' }, { id: 'b' }]))).toEqual([
      'catalogued but not scripted: b',
    ]);
    expect(checkFilms(mod([{ id: 'a', steps: [step('Hi.')] }, { id: 'x', steps: [step('Hi.')] }], [{ id: 'a' }]))).toEqual([
      'scripted but not catalogued: x',
    ]);
  });

  it('refuse a step with nothing to say, nothing to do, or a cut there is not', () => {
    const bad = mod([{ id: 'a', steps: [{ say: ' ', do: async () => {} }, { say: 'Hi.' }, { say: 'Hi.', do: async () => {}, cut: 'tablet' }] }]);
    expect(checkFilms(bad)).toEqual(['a step 1: nothing to say', 'a step 2: nothing to do', 'a step 3: no cut called tablet']);
  });

  it('take an open of a film only as a function, and only a permission there is', () => {
    expect(checkFilms(mod([{ id: 'a', open: async () => {}, steps: [step('Hi.')] }]))).toEqual([]);
    expect(checkFilms(mod([{ id: 'a', open: 'courses', steps: [step('Hi.')] }]))).toEqual(['a: open is not a function']);
    expect(checkFilms({ ...mod([{ id: 'a', steps: [step('Hi.')] }]), permission: 'ask' })).toEqual(['permission must be default, denied or granted']);
  });

  it('take extras only as plain file names', () => {
    expect(checkFilms({ ...mod([{ id: 'a', steps: [step('Hi.')] }]), extras: ['agent.mp4'] })).toEqual([]);
    expect(checkFilms({ ...mod([{ id: 'a', steps: [step('Hi.')] }]), extras: ['../x.mp4'] })).toEqual(['extras must be a list of file names']);
  });

  it('lets a film name the cuts it has, and accepts a step only in one of its own cuts', () => {
    const oneCut = {
      ...mod([{ id: 'a', steps: [step('Hi.')] }, { id: 'b', steps: [{ ...step('Hi.'), cut: 'phone' }] }]),
      variantsFor: (id) => (id === 'a' ? ['computer'] : ['phone', 'computer']),
    };
    expect(checkFilms(oneCut)).toEqual([]);
    expect(filmCuts(oneCut, 'a')).toEqual(['computer']);
    expect(filmCuts(oneCut, 'b')).toEqual(['phone', 'computer']);
    expect(filmCuts(mod([{ id: 'a', steps: [step('Hi.')] }]), 'a')).toEqual(['phone', 'computer']);

    const wrongStep = {
      ...mod([{ id: 'a', steps: [{ ...step('Hi.'), cut: 'phone' }] }]),
      variantsFor: () => ['computer'],
    };
    expect(checkFilms(wrongStep)).toEqual(['a step 1: no cut called phone']);

    const unknownCut = { ...mod([{ id: 'a', steps: [step('Hi.')] }]), variantsFor: () => ['tablet'] };
    expect(checkFilms(unknownCut)).toEqual(['a: variants name a cut the module does not: tablet']);

    const noCuts = { ...mod([{ id: 'a', steps: [step('Hi.')] }]), variantsFor: () => [] };
    expect(checkFilms(noCuts)).toEqual(['a: no cuts']);
  });

  it('asks for only the cuts each film has when publishing', () => {
    const oneCut = {
      ...mod([{ id: 'a', steps: [step('Hi.')] }, { id: 'b', steps: [step('Hi.')] }]),
      variantsFor: (id) => (id === 'b' ? ['computer'] : ['phone', 'computer']),
    };
    expect(filmFiles(oneCut, new Set(['b']))).toEqual(['b-computer.mp4', 'b-computer.vtt']);
    expect(filmFiles(oneCut)).toEqual([
      'a-phone.mp4',
      'a-phone.vtt',
      'a-computer.mp4',
      'a-computer.vtt',
      'b-computer.mp4',
      'b-computer.vtt',
    ]);
  });

  it('refuse a module missing a part', () => {
    const { stack: _stack, ...rest } = mod([{ id: 'a', steps: [step('Hi.')] }]);
    expect(checkFilms(rest)).toEqual(['the films module exports no stack']);
  });

  it('time the captions from the film’s first frame', () => {
    expect(vttStamp(3725.5)).toBe('01:02:05.500');
    expect(vtt([{ start: 2, dur: 1.25, text: 'Hello.' }], 1.5)).toBe('WEBVTT\n\n1\n00:00:00.500 --> 00:00:01.750\nHello.\n');
  });

  it('are configured with a module, and where they publish and an instruction when the app has them', () => {
    const base = JSON.parse(readFileSync(new URL('./fixtures/minimal.json', import.meta.url), 'utf8'));
    const films = (f) => () => validate({ ...base, films: f });
    expect(films({ module: 'scripts/films/films.mjs', publish: { firebase: 'some-help' } })).not.toThrow();
    expect(films({ module: 'scripts/films/films.mjs', publish: { r2: 'some-media', prefix: 'help/' } })).not.toThrow();
    expect(films({ module: 'scripts/films/films.mjs', instruct: 'Speak calmly.' })).not.toThrow();
    expect(films({ publish: { firebase: 'some-help' } })).toThrow(/films needs a module/);
    expect(films({ module: 'f.mjs', publish: {} })).toThrow(/one destination: firebase or r2/);
    expect(films({ module: 'f.mjs', publish: { firebase: 'some-help', r2: 'some-media' } })).toThrow(/one destination/);
    expect(films({ module: 'f.mjs', publish: { firebase: 'some-help', prefix: 'help/' } })).toThrow(/prefix is a folder in an r2 bucket/);
    expect(films({ module: 'f.mjs', publish: { r2: 'some-media', prefix: 'help' } })).toThrow(/films.publish.prefix/);
    expect(films({ module: 'f.mjs', site: 'some-help' })).toThrow(/unknown key films.site/);
    expect(films({ module: 'f.mjs', instruct: ' ' })).toThrow(/films.instruct/);
    expect(films({ module: '../outside.mjs' })).toThrow(/films.module/);
  });

  it('need only scripts with something to say, for the narration', () => {
    expect(checkLines({ films: [{ id: 'a', steps: [{ say: 'Hi.' }] }] })).toEqual([]);
    expect(checkLines({ films: [{ id: 'a', steps: [{ say: '' }] }, { id: 'b', steps: [] }] })).toEqual(['a step 1: nothing to say', 'b: no steps']);
    expect(checkLines({})).toEqual(['the films module exports no films']);
  });
});

describe('films publish', () => {
  const roots = [];
  afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));
  const bin = fileURLToPath(new URL('../bin/sabeel-ci.mjs', import.meta.url));
  /** An app with two films, publishing to an R2 bucket (or `publish`), with wrangler stood in for by npx. */
  function app(publish = { r2: 'some-media', prefix: 'help/' }, extras = []) {
    const root = mkdtempSync(join(tmpdir(), 'ci-tools-films-'));
    roots.push(root);
    const base = JSON.parse(readFileSync(new URL('./fixtures/minimal.json', import.meta.url), 'utf8'));
    writeFileSync(join(root, 'ci-tools.json'), JSON.stringify({ ...base, films: { module: 'films.mjs', publish } }));
    writeFileSync(join(root, 'films.mjs'), `const step = { say: 'Hi.', do: async () => {} };
export default {
  catalogue: [{ id: 'a' }, { id: 'b' }], variants: ['phone', 'computer'], extras: ${JSON.stringify(extras)},
  fileName: (id, v, kind) => \`\${id}-\${v}.\${kind === 'video' ? 'mp4' : 'vtt'}\`,
  films: [{ id: 'a', steps: [step] }, { id: 'b', steps: [step] }],
  stack: async () => ({}), world: async () => ({}), signIn: async () => {}, ready: () => null,
};\n`);
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/npx'), `#!/bin/sh\necho "$*" >> "${root}/npx.log"\n`, { mode: 0o755 });
    mkdirSync(join(root, 'out'));
    const film = (...names) => names.forEach((n) => writeFileSync(join(root, 'out', n), n));
    const run = (...args) => spawnSync(process.execPath, [bin, 'films', 'publish', '--from', 'out', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` },
    });
    const sent = () => (existsSync(join(root, 'npx.log')) ? readFileSync(join(root, 'npx.log'), 'utf8').trim().split('\n') : []);
    return { root, film, run, sent };
  }
  const cuts = (id) => [`${id}-phone.mp4`, `${id}-phone.vtt`, `${id}-computer.mp4`, `${id}-computer.vtt`];

  it('sends nothing to the bucket while a file asked for is missing', () => {
    const { film, run, sent } = app();
    film(...cuts('a'), 'b-phone.mp4');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not there, so nothing sent');
    expect(result.stderr).toContain('b-computer.vtt');
    expect(sent()).toEqual([]);
  });

  it('puts each file under the prefix with its type, and --only only those films', () => {
    const { root, film, run, sent } = app();
    film(...cuts('a'));
    const result = run('--only', 'a');
    expect(result.status, result.stderr).toBe(0);
    expect(sent()).toHaveLength(4);
    expect(sent()[0]).toBe(`--yes wrangler@4 r2 object put some-media/help/a-phone.mp4 --file ${join(root, 'out/a-phone.mp4')} --content-type video/mp4 --remote`);
    expect(sent()[1]).toContain('some-media/help/a-phone.vtt --file');
    expect(sent()[1]).toContain('--content-type text/vtt; charset=utf-8');
    expect(result.stdout).toContain('4 file(s) in some-media/help/');
  });

  it('sends the extras with the whole set, and not with --only', () => {
    const { film, run, sent } = app(undefined, ['agent.mp4']);
    film(...cuts('a'), ...cuts('b'));
    expect(run('--only', 'a').status).toBe(0);
    expect(sent().some((l) => l.includes('agent.mp4'))).toBe(false);
    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('agent.mp4');
    film('agent.mp4');
    expect(run().status).toBe(0);
    expect(sent().filter((l) => l.includes('some-media/help/agent.mp4 '))).toHaveLength(1);
  });

  it('refuses --only for a Hosting site, which takes the whole set', () => {
    const { film, run, sent } = app({ firebase: 'some-help' });
    film(...cuts('a'));
    const result = run('--only', 'a');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--only is for an R2 bucket');
    expect(sent()).toEqual([]);
  });

  it('refuses --only naming no film', () => {
    const result = app().run('--only', 'z');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--only names no film: z');
  });
});

describe('films record', () => {
  it('refuses to ask for a phone cut of a film that has none', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-tools-record-'));
    try {
      const base = JSON.parse(readFileSync(new URL('./fixtures/minimal.json', import.meta.url), 'utf8'));
      writeFileSync(join(root, 'ci-tools.json'), JSON.stringify({ ...base, films: { module: 'films.mjs' } }));
      writeFileSync(join(root, 'films.mjs'), `const step = { say: 'Hi.', do: async () => {} };
export default {
  catalogue: [{ id: 'a' }], variants: ['phone', 'computer'], variantsFor: () => ['computer'],
  fileName: (id, v, kind) => \`\${id}-\${v}.\${kind === 'video' ? 'mp4' : 'vtt'}\`,
  films: [{ id: 'a', steps: [step] }],
  stack: async () => { throw new Error('stack should not start'); },
  world: async () => ({}), signIn: async () => {}, ready: () => null,
};\n`);
      const result = spawnSync(process.execPath, [
        fileURLToPath(new URL('../bin/sabeel-ci.mjs', import.meta.url)),
        'films', 'record', '--wav', 'wav', '--out', 'out', '--only', 'a', '--variant', 'phone',
      ], { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('no selected film has a phone cut');
      expect(result.stderr).not.toContain('stack should not start');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
