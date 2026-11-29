/**
 * PCM helpers of the Gemini Live transport. The Live API speaks raw 16-bit
 * little-endian mono PCM, base64 in JSON: 16 kHz from the microphone, 24 kHz
 * from the model. No browser API here beyond `atob`/`btoa`, so the tests run
 * them as they are.
 */

export const INPUT_RATE = 16_000;
export const OUTPUT_RATE = 24_000;
export const INPUT_MIME = `audio/pcm;rate=${INPUT_RATE}`;

/** Base64 of little-endian PCM16 to samples; an odd trailing byte is dropped. */
export function base64ToPcm16(b64: string): Int16Array {
  const binary = atob(b64);
  const count = Math.floor(binary.length / 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    const value = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8);
    out[i] = value >= 0x8000 ? value - 0x10000 : value;
  }
  return out;
}

export function pcm16ToBase64(pcm: Int16Array): string {
  let binary = '';
  const CHUNK = 0x2000;
  for (let start = 0; start < pcm.length; start += CHUNK) {
    const end = Math.min(pcm.length, start + CHUNK);
    const bytes: number[] = [];
    for (let i = start; i < end; i += 1) {
      const v = pcm[i]! & 0xffff;
      bytes.push(v & 0xff, v >> 8);
    }
    binary += String.fromCharCode(...bytes);
  }
  return btoa(binary);
}

export function pcm16ToFloat(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = pcm[i]! / 32768;
  return out;
}

function toPcm16(sample: number): number {
  const clipped = Math.max(-1, Math.min(1, sample));
  return clipped < 0 ? Math.round(clipped * 32768) : Math.min(32767, Math.round(clipped * 32768));
}

/** Microphone floats at `rate` to 16 kHz PCM16, each output sample the mean of its input span. */
export function downsampleToPcm16(input: Float32Array, rate: number): Int16Array {
  if (rate <= INPUT_RATE) return Int16Array.from(input, toPcm16);
  const ratio = rate / INPUT_RATE;
  const count = Math.floor(input.length / ratio);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    const from = Math.floor(i * ratio);
    const to = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j += 1) sum += input[j]!;
    out[i] = toPcm16(sum / Math.max(1, to - from));
  }
  return out;
}

/** `audio/pcm;rate=24000` → 24000; the model's output rate when the type says none. */
export function pcmRate(mime: string | undefined): number {
  const match = mime ? /rate\s*=\s*(\d+)/.exec(mime) : null;
  return match ? Number(match[1]) : OUTPUT_RATE;
}
