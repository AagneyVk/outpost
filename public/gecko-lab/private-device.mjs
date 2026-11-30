const desktops = Object.freeze([
  Object.freeze({ width: 1280, height: 720, cpus: 2 }),
  Object.freeze({ width: 1366, height: 768, cpus: 4 }),
  Object.freeze({ width: 1440, height: 900, cpus: 4 }),
  Object.freeze({ width: 1600, height: 900, cpus: 4 }),
]);

// Four buckets give each profile an equal chance from one random byte.
export function choosePrivateDevice(random = crypto.getRandomValues(new Uint8Array(1))[0]) {
  if (!Number.isInteger(random) || random < 0 || random > 255) throw Error('Invalid device profile selector.');
  return desktops[random >>> 6];
}
