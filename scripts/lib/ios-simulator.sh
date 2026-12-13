# shellcheck shell=bash
# Sourced by native-build and native-e2e, which must agree on the simulator:
# the one built for is the one booted.

# ios_simulator: the UDID of the iPhone simulator of model IOS_SIMULATOR
# (default "iPhone 18 Pro"), booted if one is, else on the newest runtime that
# has it. A named model, not "the newest": the Xcode 27 image's newest is the
# iPhone Duo, a wide screen the flows were not written for. Store screenshots
# name the phone whose size they need ("iPhone 18 Pro Max").
ios_simulator() {
  xcrun simctl list devices available -j | node -e '
    const { devices } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const named = process.env.IOS_SIMULATOR || "iPhone 18 Pro";
    const phones = Object.entries(devices)
      .filter(([runtime]) => /SimRuntime\.iOS-/.test(runtime))
      .flatMap(([runtime, list]) => list.map((device) => ({ ...device, runtime })))
      .filter((device) => /^iPhone/.test(device.name));
    const newest = (a, b) => b.runtime.localeCompare(a.runtime, undefined, { numeric: true });
    const candidates = phones.filter((device) => device.name === named);
    const pick = candidates.find((device) => device.state === "Booted") ?? candidates.sort(newest)[0];
    if (!pick) {
      const names = [...new Set(phones.map((device) => device.name))].join(", ");
      console.error("no \"" + named + "\" simulator is available; there are: " + (names || "none"));
      process.exit(1);
    }
    console.log(pick.udid);'
}
