import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { debugAppId } from '../scripts/lib/android-app.mjs';
import { RECIPES, cacheKey, fingerprintOptions } from '../scripts/native-fingerprint.mjs';

/** @expo/fingerprint's SourceSkips flags, as far as the recipe reads them. */
const SKIPS = { PackageJsonAndroidAndIosScriptsIfNotContainRun: 0b1000000, ExpoConfigVersions: 0b1 };
import { renderAll } from '../scripts/workflows.mjs';
import full from './fixtures/full.json' with { type: 'json' };
import minimal from './fixtures/minimal.json' with { type: 'json' };

const runner = readFileSync(new URL('../scripts/native-e2e.sh', import.meta.url), 'utf8');
const builder = readFileSync(new URL('../scripts/native-build.sh', import.meta.url), 'utf8');
const fixtures = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function android(gradle) {
  const root = mkdtempSync(join(tmpdir(), 'ci-tools-native-'));
  fixtures.push(root);
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put('app/app.json', JSON.stringify({ expo: { android: { package: 'com.sabeelinstitute.example' } } }));
  put('app/android/app/build.gradle', gradle);
  return root;
}

describe('the native flows', () => {
  const workflow = renderAll(full).get('native.yml');

  it('warm the emulated callables from the bundle the emulators run, never a rebuild that reloads them', () => {
    const script = readFileSync(new URL('../scripts/ci-functions.mjs', import.meta.url), 'utf8');
    const warm = script.slice(script.indexOf('async function warm('), script.indexOf('\n}\n', script.indexOf('async function warm(')));
    expect(warm).toContain('loadEndpoints({ build: false })');
  });

  it('call every emulated callable once after the seed, so no flow waits on a cold function', () => {
    const at = (text) => runner.indexOf(text);
    expect(at('ci-functions.mjs" warm')).toBeGreaterThan(at('node "$SEED"'));
    expect(at('ci-functions.mjs" warm')).toBeLessThan(at('exec npx expo start --port "$METRO_PORT"'));
    expect(runner).toMatch(/ci-functions\.mjs" warm [^\n]*\\\n\s+\|\| \{ echo "native-e2e: the emulated functions did not all start/);
  });

  it("leave the workers unstarted beside x86Sim's phone, which shares the machine's memory", () => {
    expect(runner).toContain('if [ "$PLATFORM-$(uname)" != ios-Linux ]; then\n  node "$CI_TOOLS/scripts/ci-functions.mjs" warm');
  });

  it('run on every main push, never a tag, all of them, and keep what they saw', () => {
    // A release tag's commit ran on main already.
    expect(workflow).toMatch(/push:\n {4}branches: \[main\]\n {2}pull_request:/);
    expect(workflow).not.toContain('tags:');
    expect(workflow).toContain('run: sabeel-ci ci-avd');
    expect(workflow).toContain('run: sabeel-ci native-e2e --build ~/native-build ${SEED:+--seed "$SEED"} ${CLEAN_STATUS_BAR:+--clean-status-bar} "$FLOWS"\n');
    expect(workflow).toMatch(/if: always\(\)\n\s+uses: actions\/upload-artifact/);
    expect(workflow).toContain('path: shots/native/');
  });

  it('run on the iOS simulator on every main push, by hand unless asked for Android, and on a pull request only when labelled or not kept', () => {
    expect(workflow).toContain(`
  ios:
    needs: [changes, fingerprint]
    if: >-
      needs.changes.outputs.docs-only != 'true' && needs.changes.outputs.release-only != 'true' && (
        github.event_name == 'push' ||
        (github.event_name == 'workflow_dispatch' && inputs.platform != 'android') ||
        (github.event_name == 'pull_request' && (contains(github.event.pull_request.labels.*.name, 'ios') || needs.fingerprint.outputs.ios-kept != 'true')))
`);
    expect(workflow).toMatch(/\n {2}android:\n {4}needs: \[changes, fingerprint\]\n {4}if: needs\.changes\.outputs\.docs-only != 'true' && needs\.changes\.outputs\.release-only != 'true' && inputs\.platform != 'ios'\n/);
    // Adding the label starts them on the pull request's commit.
    expect(workflow).toContain('types: [opened, synchronize, reopened, labeled]');
    expect(workflow).toMatch(/\n {6}platform:\n {8}description: [^\n]+\n {8}type: choice\n {8}options: \[both, android, ios\]\n {8}default: both\n/);
    expect(workflow).toContain('runs-on: xcode-27');
    expect(workflow).toContain('run: sabeel-ci native-e2e --ios --build ~/native-build ${SEED:+--seed "$SEED"} ${CLEAN_STATUS_BAR:+--clean-status-bar} "$FLOWS"\n');
  });

  it('build the debug app only for native inputs no kept build has, and keep it before the flows', () => {
    const fingerprint = workflow.slice(workflow.indexOf('\n  fingerprint:\n'), workflow.indexOf('\n  android:\n'));
    expect(fingerprint).toContain("if: github.repository_owner == 'Sabeel-Institute'");
    expect(fingerprint).toContain('run: sabeel-ci native-fingerprint debug');
    expect(fingerprint).toMatch(/lookup-only: true/);
    for (const [name, platform] of [['android', 'android'], ['ios', 'ios']]) {
      const end = name === 'android' ? '\n  # Every main push' : '\n  # The check main';
      const job = workflow.slice(workflow.indexOf(`\n  ${name}:\n`), workflow.indexOf(end));
      expect(job).toContain('needs: [changes, fingerprint]');
      const at = (text) => job.indexOf(text);
      const key = `key: \${{ needs.fingerprint.outputs.${platform} }}`;
      expect(job.split(key)).toHaveLength(3);
      expect(at('uses: actions/cache/restore@')).toBeGreaterThan(0);
      expect(at('uses: actions/cache/restore@')).toBeLessThan(at(`run: sabeel-ci native-build ${platform} ~/native-build`));
      expect(at(`run: sabeel-ci native-build ${platform} ~/native-build`)).toBeLessThan(at('uses: actions/cache/save@'));
      expect(at('uses: actions/cache/save@')).toBeLessThan(at('run: sabeel-ci native-e2e'));
      expect(job.match(/if: steps\.kept\.outputs\.cache-hit != 'true'\n/g).length).toBeGreaterThanOrEqual(2);
    }
    // The SDK packages are the build's: the emulator brings its own.
    const android = workflow.slice(workflow.indexOf('\n  android:\n'), workflow.indexOf('\n  # Every main push'));
    expect(android).toMatch(/if: steps\.kept\.outputs\.cache-hit != 'true'\n\s+timeout-minutes: \d+\n\s+run: sabeel-ci ci-android-sdk/);
    // Gradle's cache is the build's too.
    const java = android.match(/- name: JDK 21[^\n]*\n {8}if: steps\.kept\.outputs\.cache-hit (==|!=) 'true'\n {8}timeout-minutes: \d+\n {8}uses: actions\/setup-java@[^\n]+\n {8}with:\n(?: {10}[^\n]+\n)+/g);
    expect(java).toHaveLength(2);
    expect(java.find((step) => step.includes("!= 'true'"))).toContain('cache: gradle');
    expect(java.find((step) => step.includes("== 'true'"))).not.toContain('cache:');
  });

  it('key each build by its platform\'s fingerprint, the recipe and, for iOS, the pods the lock pins', () => {
    for (const kind of Object.keys(RECIPES)) {
      const android = fingerprintOptions(kind, 'android', SKIPS);
      const ios = fingerprintOptions(kind, 'ios', SKIPS);
      // The version is no native input: a release reuses the builds its code ran on.
      for (const options of [android, ios]) expect(options.sourceSkips).toBe(SKIPS.PackageJsonAndroidAndIosScriptsIfNotContainRun | SKIPS.ExpoConfigVersions);
      expect(android.platforms).toEqual(['android']);
      expect(ios.platforms).toEqual(['ios']);
      expect(android.extraSources).toContainEqual(expect.objectContaining({ id: 'ci-tools:recipe', contents: `${kind} android ${RECIPES[kind]}` }));
      expect(ios.extraSources).toContainEqual(expect.objectContaining({ type: 'file', filePath: 'Podfile.lock' }));
      expect(android.extraSources.some((source) => source.filePath === 'Podfile.lock')).toBe(false);
    }
    expect(cacheKey('debug', 'ios', 'abc')).toBe('native-debug-ios-abc');
    expect(() => fingerprintOptions('profile', 'android', SKIPS)).toThrow(/no build kind/);
    expect(() => fingerprintOptions('debug', 'web')).toThrow(/no platform/);
  });

  it('install a build it is given, and build one only when it is not', () => {
    const at = (text) => runner.indexOf(text);
    expect(runner).toMatch(/--build\)\n/);
    expect(at('if [ -z "$BUILD" ]; then')).toBeLessThan(at('native-build.sh" "$PLATFORM" "$BUILD"'));
    expect(runner).toContain('apk="$BUILD/app-debug.apk"');
    expect(runner).toContain("app=$(find \"$BUILD\" -maxdepth 1 -name '*.app' | head -1)");
    expect(builder).toContain('cp "$apk" "$OUT/app-debug.apk"');
    expect(builder).toContain('copy_into "$app" "$OUT"');
  });

  it('boot the iOS simulator first, and start nothing on the Mac until it has quietened', () => {
    const booter = readFileSync(new URL('../scripts/ios-boot.sh', import.meta.url), 'utf8');
    for (const script of [builder, runner, booter]) expect(script).toContain('. "$CI_TOOLS/scripts/lib/ios-simulator.sh"');
    expect(booter).toMatch(/xcrun simctl boot "\$udid" [^\n]*&\n/);
    const ios = workflow.slice(workflow.indexOf('\n  ios:\n'), workflow.indexOf('\n  # The check main'));
    const at = (text) => ios.indexOf(text);
    expect(at('run: sabeel-ci ios-boot')).toBeGreaterThan(at('ci-tools, at the commit package-lock.json pins'));
    expect(at('run: sabeel-ci ios-boot')).toBeLessThan(at('run: npm ci'));
    expect(at('run: sabeel-ci ios-boot')).toBeLessThan(at('run: sabeel-ci native-build ios'));
    // A just-booted simulator kept the Mac too busy for the seed, Maestro's driver and the functions.
    const on = (text) => runner.indexOf(text);
    expect(on('xcrun simctl install "$DEVICE" "$app"')).toBeGreaterThan(on('xcrun simctl bootstatus "$DEVICE" -b'));
    expect(on('wait_for_quiet 60 600')).toBeGreaterThan(on('xcrun simctl install "$DEVICE" "$app"'));
    expect(on('wait_for_quiet 60 600')).toBeLessThan(on('node "$CI_TOOLS/scripts/emulators.mjs"'));
    expect(runner).toContain("load=$(sysctl -n vm.loadavg | awk '{ print int($2) }')");
    expect(runner).toContain('export MAESTRO_DRIVER_STARTUP_TIMEOUT="${MAESTRO_DRIVER_STARTUP_TIMEOUT:-600000}"');
  });

  it("read the iOS simulator's log only when a flow failed, since it takes minutes", () => {
    expect(runner).toMatch(/if \[ "\$PLATFORM" = ios \] && \[ "\$rc" -ne 0 \]; then\n(\s+#[^\n]*\n)*\s+xcrun simctl spawn "\$DEVICE" log show/);
    expect(runner.match(/log show/g)).toHaveLength(1);
  });

  it('keep macOS from handing out an emulator port at random before the iOS flows', () => {
    const ios = workflow.slice(workflow.indexOf('\n  ios:\n'), workflow.indexOf('\n  native:\n'));
    expect(ios).toContain('sudo sysctl -w net.inet.ip.portrange.last=60999 net.inet.ip.portrange.hilast=60999');
    expect(ios.indexOf('portrange.last=60999')).toBeLessThan(ios.indexOf('run: sabeel-ci native-e2e --ios'));
  });

  it('run on every pull request to main and gate it on the platforms it owes, failing closed', () => {
    // A path filter would leave the required check unreported, and the pull
    // request blocked, whenever it skipped the workflow.
    expect(workflow).toMatch(/pull_request:\n {4}branches: \[main\]\n {4}types: \[[a-z, ]+\]\n {2}workflow_dispatch:/);
    expect(workflow).not.toContain('paths:');
    const gate = workflow.slice(workflow.indexOf('\n  native:\n'));
    expect(gate).toContain("if: always() && github.event_name == 'pull_request'");
    // How it treats each result: docsOnly.test.mjs runs it.
    expect(gate).toContain('needs: [changes, fingerprint, android, ios]');
    expect(gate).toContain('LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}');
  });

  it('start the web dev server and the media tools only for an app that needs them', () => {
    const lean = renderAll(minimal).get('native.yml');
    for (const step of ['Install Chromium for the seed', 'Install SeaweedFS', 'Install ffmpeg']) {
      expect(workflow).toContain(`name: ${step}`);
      expect(lean).not.toContain(`name: ${step}`);
    }
    // native-e2e writes them through sabeel-ci emulators.
    expect(workflow).not.toContain('name: Emulator secret placeholders');
  });

  it('report memory, disk and the largest processes from before the build, into the job log in CI', () => {
    const at = (text) => runner.indexOf(text);
    // A runner that runs out of memory is shut down before the artifact upload.
    expect(runner).toMatch(/if \[ "\$\{GITHUB_ACTIONS:-\}" = true \]; then sample_resources \| tee -a "\$LOGS\/resources\.log"/);
    expect(at('RESOURCES_PID=$!')).toBeLessThan(at('native-build.sh" "$PLATFORM" "$BUILD"'));
    // Stopped on every exit, a failed build's included.
    expect(at('trap cleanup EXIT')).toBeLessThan(at('RESOURCES_PID=$!'));
    expect(runner).toMatch(/for pid in [^\n]*"\$\{RESOURCES_PID:-\}"; do/);
  });

  it("share ci-tools' flow steps, copied into each run before the build", () => {
    const copy = runner.indexOf('cp -R "$CI_TOOLS/maestro" maestro/ci-tools');
    expect(copy).toBeGreaterThan(0);
    expect(copy).toBeLessThan(runner.indexOf('native-build.sh" "$PLATFORM" "$BUILD"'));
    const steps = readdirSync(new URL('../maestro/', import.meta.url));
    expect(steps.sort()).toEqual(['back-until.yaml', 'back.yaml', 'tap-until.yaml', 'wait.yaml']);
    for (const name of steps) {
      expect(readFileSync(new URL(`../maestro/${name}`, import.meta.url), 'utf8').split('\n')).toContain('appId: ${APP_ID}');
    }
  });

  it('leave no Gradle or Kotlin daemon holding memory on a runner once the APK is built', () => {
    // 5 GB between them ran a 16 GB runner out of memory beside the emulator.
    expect(builder).toMatch(/\.\/gradlew assembleDebug [^\n]*-Pkotlin\.compiler\.execution\.strategy=in-process/);
    expect(builder).toContain('if $ON_CI; then (cd app/android && ./gradlew --stop --quiet); fi');
  });

  it("build the web page's scripts before the seed loads the page", () => {
    const at = (text) => runner.indexOf(text);
    const warm = at('curl -sf -o /dev/null --max-time 600 "http://127.0.0.1:${WEB_PORT}${script}"');
    expect(warm).toBeGreaterThan(at('wait_for "http://127.0.0.1:${WEB_PORT}/" "the web dev server"'));
    expect(warm).toBeLessThan(at('node "$SEED"'));
    expect(runner).toContain('native-e2e: the web dev server\'s page loads no script');
  });

  it("seed the emulators with the app's one seed script, and refuse to run without it", () => {
    expect(runner).toContain('SEED=scripts/seed-emulators.mjs\n');
    expect(runner).toMatch(/\[ -f "\$SEED" \] \|\| \{ echo "native-e2e: no \$SEED/);
  });

  it('run the seed strict, so a step it skips fails the run there rather than a flow later', () => {
    expect(runner).toMatch(/SEED_STRICT=1 node "\$SEED" >"\$LOGS\/seed\.log"/);
  });

  it('take a seed and a clean status bar by hand, for store screenshots, and put the status bar back', () => {
    expect(runner).toMatch(/--seed\)\n[^\n]*\n\s+SEED=\$2; shift 2 ;;/);
    expect(runner).toContain('--clean-status-bar) CLEAN_STATUS_BAR=true; shift ;;');
    const at = (text) => runner.indexOf(text);
    expect(at('status_bar clean\nfi')).toBeLessThan(at('run_flows "$OUT/report.xml" "$OUT" "$FLOWS" || rc=$?'));
    expect(runner).toContain('[ "${STATUS_BAR_SET:-}" != true ] || status_bar restore || true');
    expect(runner).toContain('-e command exit');
    expect(runner).toContain('xcrun simctl status_bar "$DEVICE" clear');
  });

  it("pass the dispatch's inputs to the flows through the environment, never into the script", () => {
    for (const name of ['flows', 'seed', 'ios-simulator', 'clean-status-bar']) {
      expect(workflow).toMatch(new RegExp(`\\n {6}${name}:\\n {8}description: `));
    }
    for (const line of workflow.split('\n').filter((l) => l.includes('run:'))) {
      expect(line).not.toContain('inputs.');
    }
    const ios = workflow.slice(workflow.indexOf('\n  ios:\n'), workflow.indexOf('\n  # The check main'));
    expect(ios).toContain('    env:\n      IOS_SIMULATOR: ${{ inputs.ios-simulator }}\n');
    expect(workflow.match(/CLEAN_STATUS_BAR: \$\{\{ inputs\.clean-status-bar && 'true' \|\| '' \}\}/g)).toHaveLength(2);
  });

  it('each drive the build the runner installed, on either platform', () => {
    expect(runner).toMatch(/-e APP_ID="\$APP_ID"/);
    expect(runner).toContain("APP_ID=$(node -p \"require('./app/app.json').expo.ios.bundleIdentifier\")");
    expect(runner).toContain('debugAppId()');
  });

  it("name Android's debug build by the package and the debug build type's suffix", () => {
    const types = (debug) => `android {\n    buildTypes {\n        debug {\n${debug}        }\n        release {\n            applicationIdSuffix '.never'\n        }\n    }\n}\n`;
    expect(debugAppId(android(types("            applicationIdSuffix '.debug'\n            signingConfig signingConfigs.debug\n"))))
      .toBe('com.sabeelinstitute.example.debug');
    expect(debugAppId(android(types('            signingConfig signingConfigs.debug\n')))).toBe('com.sabeelinstitute.example');
    expect(debugAppId(android('android {\n    signingConfigs {\n        debug {\n            storeFile file("debug.keystore")\n        }\n    }\n}\n')))
      .toBe('com.sabeelinstitute.example');
  });

  it('run each failed flow once more on its own, name it flaky when it passes then, and keep both tries', () => {
    const at = (text) => runner.indexOf(text);
    expect(runner.match(/run_flows "[^\n]*" \|\| rc=\$\?/g)).toEqual([
      'run_flows "$OUT/report.xml" "$OUT" "$FLOWS" || rc=$?',
      'run_flows "$OUT/report-retry.xml" "$OUT/retry" "${retry[@]}" || rc=$?',
    ]);
    expect(at('flowsToRetry(process.argv[1], process.argv[2])')).toBeLessThan(at('"$OUT/report-retry.xml" "$OUT/retry"'));
    expect(at('mv "$LOGS/logcat.txt" "$LOGS/logcat-first-try.txt"')).toBeLessThan(at('"$OUT/report-retry.xml" "$OUT/retry"'));
    expect(runner).toContain('printf \'%s\\n\' "$flaky" >"$OUT/flaky.txt"');
    expect(runner).toContain('echo "::warning title=Flaky flow::$flow');
    // The run's status is the second try's.
    expect(runner.slice(at('"$OUT/report-retry.xml" "$OUT/retry"'))).not.toMatch(/rc=0/);
  });

  it('refuse a build kept where each run clears', () => {
    expect(runner).toMatch(/case "\$BUILD\/" in\n\s+"\$OUT"\/\*\) echo "native-e2e: --build [^\n]+exit 2 ;;\nesac/);
  });

  it("keep the Firebase CLI's own logs, which say why a function failed to load", () => {
    expect(runner).toMatch(/for log in firebase-debug\.log firestore-debug\.log; do\n\s+\[ ! -f "\$log" \] \|\| cp "\$log" "\$LOGS\/"/);
  });
});

describe("React Native's prebuilt iOS binaries", () => {
  const rendered = renderAll(full);
  const job = (file, name, end) => {
    const workflow = rendered.get(file);
    const start = workflow.indexOf(`\n  ${name}:\n`);
    return workflow.slice(start, workflow.indexOf(end, start));
  };
  const version = `working-directory: app\n        run: echo "version=$(node -p "require('react-native/package.json').version")" >> "$GITHUB_OUTPUT"\n`;
  const cache = (action) => new RegExp(`uses: actions/cache/${action}@v\\d+\\n\\s+with:\\n\\s+path: ~/Library/Caches/ReactNative\\n`
    + '\\s+key: react-native-ios-\\$\\{\\{ steps\\.react-native\\.outputs\\.version \\}\\}\\n');
  const builds = [
    ['native.yml', 'ios', '\n  # The check main', 'run: sabeel-ci native-build ios'],
    ['premerge.yml', 'ios', '\n  # Every job must pass', 'run: sabeel-ci ci-premerge ios'],
    ['ios.yml', 'build', '\n  testflight:\n', 'run: sabeel-ci build-ios'],
  ];

  it('come from the cache, keyed by React Native version, before every iOS build', () => {
    for (const [file, name, end, build] of builds) {
      const steps = job(file, name, end);
      expect(steps.indexOf(version)).toBeGreaterThan(0);
      expect(steps.search(cache('restore'))).toBeGreaterThan(steps.indexOf(version));
      expect(steps.search(cache('restore'))).toBeLessThan(steps.indexOf(build));
    }
  });

  it('are kept only after a build that fetched them succeeded, and never by a signing job', () => {
    for (const [file, name, end, build] of builds) {
      const steps = job(file, name, end);
      const save = steps.search(cache('save'));
      if (file === 'ios.yml') {
        expect(save).toBe(-1);
        expect(steps).not.toMatch(/actions\/cache\/save@/);
        continue;
      }
      expect(save).toBeGreaterThan(steps.indexOf(build));
      const condition = steps.slice(steps.lastIndexOf('\n      - name:', save), save);
      expect(condition).toContain("steps.rn-binaries.outputs.cache-hit != 'true'");
      expect(condition).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    }
  });

  it('are fetched only when Native builds, never beside a kept build', () => {
    const steps = job('native.yml', 'ios', '\n  # The check main');
    for (const step of ["- name: React Native's version\n", "- name: React Native's iOS binaries, if kept for this version\n",
      "- name: Keep React Native's iOS binaries for this version\n"]) {
      const at = steps.indexOf(step);
      expect(steps.slice(at, steps.indexOf('\n      - ', at + 1))).toContain("steps.kept.outputs.cache-hit != 'true'");
    }
  });
});

describe("Native's iPhone debug app", () => {
  const workflow = renderAll(full).get('native.yml');
  const start = workflow.indexOf('\n  ios:\n');
  const steps = workflow.slice(start, workflow.indexOf('\n  # The check main', start));
  const at = steps.indexOf('- name: The debug app, to download\n');
  const step = steps.slice(at, steps.indexOf('\n      - ', at + 1));

  it('is a download of the build the flows run, kept or new, before they run', () => {
    expect(at).toBeGreaterThan(steps.indexOf('- name: Keep the debug app for these native inputs\n'));
    expect(at).toBeLessThan(steps.indexOf('run: sabeel-ci native-e2e --ios'));
    expect(step).toMatch(/uses: actions\/upload-artifact@v\d+\n\s+with:\n\s+name: native-ios-app-\$\{\{ github\.sha \}\}\n\s+path: ~\/native-build\n/);
    expect(step).not.toMatch(/\n\s+if:/);
  });
});

describe('native-build android', () => {
  const bin = fileURLToPath(new URL('../bin/sabeel-ci.mjs', import.meta.url));
  /** An app whose gradlew logs its arguments and writes a debug APK. */
  function gradleApp() {
    const root = mkdtempSync(join(tmpdir(), 'ci-tools-build-'));
    fixtures.push(root);
    writeFileSync(join(root, 'ci-tools.json'), JSON.stringify(minimal));
    mkdirSync(join(root, 'app/android'), { recursive: true });
    writeFileSync(join(root, 'app/android/gradlew'), `#!/bin/sh
echo "$*" >> "${root}/gradle.log"
mkdir -p app/build/outputs/apk/debug && echo "apk $NATIVE_BUILD_KEY" > app/build/outputs/apk/debug/app-debug.apk\n`, { mode: 0o755 });
    const build = (env, ...args) => spawnSync(process.execPath, [bin, 'native-build', 'android', join(root, 'out'), ...args], {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: '', SABEEL_BUILD_CACHE: join(root, 'kept'), NATIVE_BUILD_KEY: 'native-debug-android-1', ...env },
    });
    const gradle = () => { try { return readFileSync(join(root, 'gradle.log'), 'utf8').trim().split('\n'); } catch { return []; } };
    return { root, build, gradle };
  }

  it('reuses a build of the same native inputs off CI, and stops no Gradle daemon', () => {
    const { root, build, gradle } = gradleApp();
    const first = build({});
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout.trim()).toBe(join(root, 'out/app-debug.apk'));
    expect(gradle()).toHaveLength(1);
    expect(gradle()[0]).toMatch(/^assembleDebug /);
    const again = build({});
    expect(again.status).toBe(0);
    expect(again.stderr).toContain('these native inputs were built before (native-debug-android-1)');
    expect(gradle()).toHaveLength(1);
    expect(build({}, '--fresh').status).toBe(0);
    expect(gradle()).toHaveLength(2);
    expect(build({ NATIVE_BUILD_KEY: 'native-debug-android-2' }).status).toBe(0);
    expect(gradle()).toHaveLength(3);
    expect(readFileSync(join(root, 'out/app-debug.apk'), 'utf8')).toBe('apk native-debug-android-2\n');
  });

  it('keeps the newest three builds of an app and platform', () => {
    const { root, build } = gradleApp();
    for (const n of [1, 2, 3, 4]) expect(build({ NATIVE_BUILD_KEY: `native-debug-android-${n}` }).status).toBe(0);
    const shelf = join(root, 'kept', minimal.name);
    const [platform] = readdirSync(shelf);
    expect(readdirSync(join(shelf, platform)).sort()).toEqual(['native-debug-android-2', 'native-debug-android-3', 'native-debug-android-4']);
  });

  it('on a runner keeps nothing and stops the daemon', () => {
    const { root, build, gradle } = gradleApp();
    expect(build({ GITHUB_ACTIONS: 'true' }).status).toBe(0);
    expect(gradle()).toEqual([expect.stringMatching(/^assembleDebug /), '--stop --quiet']);
    expect(() => readdirSync(join(root, 'kept'))).toThrow();
  });

  it('refuses an unknown option', () => {
    const { build } = gradleApp();
    const result = build({}, '--fast');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('unknown option --fast');
  });
});

describe('the iOS simulator', () => {
  const LIB = fileURLToPath(new URL('../scripts/lib/ios-simulator.sh', import.meta.url));
  // What the xcode-27 image lists: the iPhone Duo on the newest runtime, first.
  const LIST = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
        { name: 'iPhone 18 Pro', udid: 'PRO-27-0', state: 'Shutdown' },
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
        { name: 'iPhone Duo', udid: 'DUO-27-2', state: 'Shutdown' },
        { name: 'iPhone 18 Pro', udid: 'PRO-27-2', state: 'Shutdown' },
        { name: 'iPhone 18 Pro Max', udid: 'MAX-27-2', state: 'Shutdown' },
      ],
      'com.apple.CoreSimulator.SimRuntime.tvOS-27-2': [{ name: 'Apple TV', udid: 'TV', state: 'Shutdown' }],
    },
  };
  const pick = (env = {}, list = LIST) => {
    const bin = mkdtempSync(join(tmpdir(), 'ios-sim-'));
    fixtures.push(bin);
    writeFileSync(join(bin, 'list.json'), JSON.stringify(list));
    writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\ncat "${join(bin, 'list.json')}"\n`, { mode: 0o755 });
    return spawnSync('bash', ['-c', `. "${LIB}"; ios_simulator`], {
      encoding: 'utf8', env: { ...process.env, IOS_SIMULATOR: '', ...env, PATH: `${bin}:${process.env.PATH}` },
    });
  };

  it('is an iPhone 18 Pro on the newest runtime, never the wide iPhone Duo', () => {
    expect(pick().stdout.trim()).toBe('PRO-27-2');
  });

  it('is the model IOS_SIMULATOR names, a booted one first', () => {
    expect(pick({ IOS_SIMULATOR: 'iPhone 18 Pro Max' }).stdout.trim()).toBe('MAX-27-2');
    const booted = structuredClone(LIST);
    booted.devices['com.apple.CoreSimulator.SimRuntime.iOS-27-0'][0].state = 'Booted';
    expect(pick({}, booted).stdout.trim()).toBe('PRO-27-0');
  });

  it('fails naming what there is when the model is missing', () => {
    const result = pick({ IOS_SIMULATOR: 'iPhone 17 Pro' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no "iPhone 17 Pro" simulator is available; there are: iPhone 18 Pro, iPhone Duo, iPhone 18 Pro Max');
  });
});
