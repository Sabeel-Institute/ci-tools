// `simctl list -j` from x86Sim's own list: what Maestro and ios-simulator.sh
// read of it, and every field Maestro's parser refuses to do without.
import { execFileSync } from 'node:child_process';

const x86sim = (...args) => execFileSync('x86sim', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const { phones } = JSON.parse(x86sim('device', 'list', '--json'));
const devices = {};
for (const phone of phones) {
  const version = phone.os.split(' ').at(-1);
  const runtime = `com.apple.CoreSimulator.SimRuntime.${phone.os.split(' ')[0]}-${version.replaceAll('.', '-')}`;
  (devices[runtime] ??= []).push({
    name: phone.model,
    udid: x86sim('getenv', phone.name, 'SIMULATOR_UDID').trim(),
    dataPath: `${phone.path}/data`,
    logPath: null,
    isAvailable: phone.installed,
    deviceTypeIdentifier: null,
    state: phone.state === 'running' && phone.home ? 'Booted' : phone.state === 'off' ? 'Shutdown' : 'Booting',
    availabilityError: null,
  });
}
console.log(JSON.stringify({ devicetypes: [], runtimes: [], devices, pairs: {} }));
