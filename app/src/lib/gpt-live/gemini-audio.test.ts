/**
 * PCM helpers of the Gemini Live transport: 16-bit little-endian PCM, base64
 * on the wire, 16 kHz in and 24 kHz out.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  base64ToPcm16, downsampleToPcm16, pcm16ToBase64, pcm16ToFloat, pcmRate, INPUT_RATE, OUTPUT_RATE,
} from './gemini-audio';

test('the rates are the Live API\'s', () => {
  assert.equal(INPUT_RATE, 16_000);
  assert.equal(OUTPUT_RATE, 24_000);
});

test('base64 PCM round-trips, little-endian on the wire', () => {
  const pcm = Int16Array.from([0, 1, -1, 32767, -32768, 258]);
  const b64 = pcm16ToBase64(pcm);
  assert.deepEqual([...base64ToPcm16(b64)], [...pcm]);
  // 258 = 0x0102: low byte first.
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  assert.deepEqual([...bytes.slice(10, 12)], [0x02, 0x01]);
});

test('an odd trailing byte is dropped rather than misread', () => {
  const b64 = btoa(String.fromCharCode(0x01, 0x00, 0x7f));
  assert.deepEqual([...base64ToPcm16(b64)], [1]);
});

test('PCM16 becomes floats in [-1, 1)', () => {
  assert.deepEqual([...pcm16ToFloat(Int16Array.from([0, 16384, -32768]))], [0, 0.5, -1]);
});

test('48 kHz floats are averaged down to 16 kHz PCM16, clipped', () => {
  const input = Float32Array.from([0.5, 0.5, 0.5, -1, -1, -1, 2, 2, 2]);
  assert.deepEqual([...downsampleToPcm16(input, 48_000)], [16384, -32768, 32767]);
  // Already 16 kHz: a straight conversion.
  assert.deepEqual([...downsampleToPcm16(Float32Array.from([0, 0.25]), 16_000)], [0, 8192]);
});

test('the sample rate is read from the mime type, 24 kHz when absent', () => {
  assert.equal(pcmRate('audio/pcm;rate=24000'), 24_000);
  assert.equal(pcmRate('audio/pcm; rate=16000'), 16_000);
  assert.equal(pcmRate('audio/pcm'), 24_000);
  assert.equal(pcmRate(undefined), 24_000);
});
