// sound.mjs <socket> <seconds>: what the phone is playing, from x86Sim's tap
// on its speaker (nothing plays on this machine). Prints the level and exits
// 1 when there is none: a player whose clock runs over silence passes every
// check that reads the screen.
//
// The tap sends frames: a type (1 the format, 2 samples), the stream's id and
// the payload's length, both 32-bit little-endian, then the payload. A format
// is the rate and the channels; samples are 32-bit floats.
import { connect } from 'node:net';

const [socket, seconds] = [process.argv[2], Number(process.argv[3])];
const SILENCE_DB = -60;
let buffer = Buffer.alloc(0);
let rate = 0;
let channels = 0;
let count = 0;
let squares = 0;

const tap = connect(socket);
tap.on('error', (error) => {
  console.error(`iphone-linux: cannot listen to the phone's sound: ${error.message}`);
  process.exit(1);
});
tap.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 9 && buffer.length >= 9 + buffer.readUInt32LE(5)) {
    const payload = buffer.subarray(9, 9 + buffer.readUInt32LE(5));
    if (buffer[0] === 1) [rate, channels] = [payload.readUInt32LE(0), payload.readUInt32LE(4)];
    if (buffer[0] === 2) {
      for (let at = 0; at + 4 <= payload.length; at += 4) squares += payload.readFloatLE(at) ** 2;
      count += payload.length / 4;
    }
    buffer = buffer.subarray(9 + payload.length);
  }
});
setTimeout(() => {
  tap.destroy();
  const played = count && rate && channels ? count / rate / channels : 0;
  const level = count ? 10 * Math.log10(squares / count) : -Infinity;
  if (level <= SILENCE_DB) {
    console.error(`iphone-linux: no sound in ${seconds} s (${played ? 'the app plays silence' : 'nothing plays'})`);
    process.exit(1);
  }
  console.log(`sound: ${level.toFixed(0)} dB, ${played.toFixed(1)} of ${seconds} s`);
}, seconds * 1000);
