import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agentsProblems, pointers } from '../lib/agents.mjs';

const tools = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = [];
afterEach(() => fixtures.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A repository holding `files`, by path. */
function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'ci-tools-agents-'));
  fixtures.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe('one short AGENTS.md', () => {
  it('is all an agent needs to find, wherever it points', () => {
    const root = repo({
      'AGENTS.md': '# Rules\n\nRead `docs/a.md` and [the other](docs/b.md#part) first. `notes.md`, `docs/<topic>.md`, `~/x/y.md` and https://example.com/c.md are not pointers.\n',
      'docs/a.md': '', 'docs/b.md': '',
    });
    expect(agentsProblems(root)).toEqual([]);
  });

  it('may not be missing, or sit beside a file that makes an agent skip it', () => {
    expect(agentsProblems(repo({ 'CLAUDE.md': '@AGENTS.md\n' }))).toEqual([
      expect.stringMatching(/^CLAUDE\.md: agents that find it stop reading AGENTS\.md/),
      expect.stringMatching(/there is no AGENTS\.md/),
    ]);
    expect(agentsProblems(repo({ 'AGENTS.md': '# Rules\n', 'app/CLAUDE.md': '# App\n', 'AGENTS.override.md': '' }))).toHaveLength(2);
  });

  it('may not outgrow what agents read, by lines or by bytes', () => {
    expect(agentsProblems(repo({ 'AGENTS.md': 'a rule\n'.repeat(200) }))).toEqual([]);
    expect(agentsProblems(repo({ 'AGENTS.md': 'a rule\n'.repeat(201) }))).toEqual([expect.stringMatching(/is 201 lines and 1407 bytes; at most 200 and 25000/)]);
    expect(agentsProblems(repo({ 'AGENTS.md': `${'é'.repeat(12_600)}\n` }))).toEqual([expect.stringMatching(/is 1 lines and 25201 bytes/)]);
  });

  it('may not send an agent to a file that is not there', () => {
    expect(agentsProblems(repo({ 'AGENTS.md': 'Read `docs/gone.md` and [this](docs/moved.md).\n' }))).toEqual([
      'AGENTS.md points to docs/moved.md, which is not there', 'AGENTS.md points to docs/gone.md, which is not there',
    ]);
  });
});

describe('the guides in docs/', () => {
  const index = readFileSync(join(tools, 'docs/README.md'), 'utf8');
  const guides = ['stack', 'stores'].flatMap((folder) => readdirSync(join(tools, 'docs', folder)).map((name) => `${folder}/${name}`));

  it('this repository keeps its own rule', () => {
    expect(agentsProblems(tools)).toEqual([]);
  });

  it('are each listed in the index, and the index lists no other', () => {
    expect(pointers(index).filter((path) => /^st/.test(path)).sort()).toEqual(guides.sort());
  });

  it('are each short enough to be read whole, and their links and scripts lead somewhere', () => {
    for (const guide of guides) {
      const path = join(tools, 'docs', guide);
      const text = readFileSync(path, 'utf8');
      expect(statSync(path).size, guide).toBeLessThanOrEqual(25_000);
      const links = [...text.matchAll(/\]\(([\w/-]+\.md)\)/g)].map((match) => join(dirname(path), match[1]));
      const scripts = [...text.matchAll(/(?<![\w/.-])tools\/[\w-]+\.\w+/g)].map((match) => join(tools, match[0]));
      expect([...links, ...scripts].filter((file) => !existsSync(file)), guide).toEqual([]);
    }
  });

  it('reach the apps: the package carries them and their scripts', () => {
    expect(JSON.parse(readFileSync(join(tools, 'package.json'), 'utf8')).files).toEqual(expect.arrayContaining(['docs', 'tools']));
  });
});
