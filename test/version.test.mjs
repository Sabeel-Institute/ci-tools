import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION_CODE_MAX, androidIdentity, buildNumber, nextPatch, versionCode, versionProblems } from '../lib/version.mjs';

const computed = '        versionCode computedVersionCode\n        versionName expoVersion\n';

describe('app versions', () => {
  it('takes three integers without leading zeros, within the versionCode scheme', () => {
    for (const version of ['0.0.1', '0.1.33', '1.0.0', '2100.0.0']) expect(versionProblems(version)).toEqual([]);
    for (const version of ['1.2.3-beta.1', '1.2.3.4', 'v1.2.3', '2026.07.01', '01.2.3', '1.2', '0.1.1000', '0.1000.0',
      '2100.0.1', '1.2.3 ', '', '1000000000000000.0.0']) {
      expect(versionProblems(version), version).not.toEqual([]);
    }
    expect(versionProblems(undefined)).toEqual(['undefined is not a version string.']);
  });

  it('gives Android and iOS one number per version, rising with it', () => {
    expect(versionCode('0.2.1')).toBe(2001);
    expect(versionCode('0.12.3')).toBe(12003);
    expect(versionCode('1.0.0')).toBe(1000000);
    expect(versionCode('2100.0.0')).toBe(VERSION_CODE_MAX);
    // Two-digit fields made 0.1.100 and 0.2.0 the same code once.
    expect(versionCode('0.1.999')).toBeLessThan(versionCode('0.2.0'));
    expect(buildNumber('0.29.2')).toBe('29002');
    expect(() => versionCode('0.2.1-beta')).toThrow(/X\.Y\.Z/);
  });

  it("reads Android's identity only from a build.gradle that derives it from app.json", () => {
    const app = { version: '0.2.0', android: { package: 'com.test.app' } };
    expect(androidIdentity(app, computed)).toEqual({ packageName: 'com.test.app', versionName: '0.2.0', versionCode: 2000 });
    expect(() => androidIdentity(app, '        versionCode 38\n        versionName "0.2.0"\n')).toThrow(/derive the version from app\.json/);
    expect(() => androidIdentity(app, '')).toThrow(/derive the version/);
    expect(() => androidIdentity({ ...app, android: { ...app.android, versionCode: 2000 } }, computed)).toThrow(/states android\.versionCode 2000; remove it/);
    expect(() => androidIdentity({ ...app, version: '0.2' }, computed)).toThrow(/X\.Y\.Z/);
  });
});

describe('nextPatch', () => {
  it('raises only the patch number', () => {
    expect(nextPatch('1.4.0')).toBe('1.4.1');
    expect(nextPatch('0.30.9')).toBe('0.30.10');
  });

  it('refuses what is not a version', () => {
    expect(() => nextPatch('1.4')).toThrow(/X\.Y\.Z/);
  });
});

describe('next-patch', () => {
  it('writes the next patch version, its build number and a deploy-log entry', () => {
    const root = mkdtempSync(join(tmpdir(), 'next-patch-'));
    try {
      mkdirSync(join(root, 'app'));
      const app = { expo: { name: 'Demo', version: '1.4.0', ios: { buildNumber: '1004000', bundleIdentifier: 'com.example' } } };
      writeFileSync(join(root, 'app/app.json'), JSON.stringify(app, null, 2) + '\n');
      mkdirSync(join(root, 'docs'));
      writeFileSync(join(root, 'docs/PHASE_STATUS.md'), '# Status\n\n## Deploy log\n\n### 2026-12-07 — Attendance — v1.4.0\n\nNotes.\n');
      const script = fileURLToPath(new URL('../scripts/next-patch.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('1.4.1\n');
      const written = JSON.parse(readFileSync(join(root, 'app/app.json'), 'utf8'));
      expect(written).toEqual({ expo: { ...app.expo, version: '1.4.1', ios: { ...app.expo.ios, buildNumber: '1004001' } } });
      const notes = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/deploy-notes.mjs', import.meta.url)), '1.4.1', '--title'],
        { cwd: root, encoding: 'utf8' });
      expect(notes.stdout.trim()).toBe("v1.4.1 — Apple's check of the iPhone build, never released");
      expect(readFileSync(join(root, 'docs/PHASE_STATUS.md'), 'utf8')).toMatch(/v1\.4\.1\n\nBuilt on a runner[^\n]*\n\n### 2026-12-07/);
      expect(spawnSync(process.execPath, [script, 'extra'], { cwd: root, encoding: 'utf8' }).status).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
