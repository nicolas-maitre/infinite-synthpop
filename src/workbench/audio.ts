/**
 * The reference's audio as plain arrays: a WAV parsed without the browser's decoder (so nothing
 * about MP3 priming or resampling can move it off the grid), and a pitch-keeping time stretch
 * for the slow-down.
 */

export interface Pcm {
  sampleRate: number;
  channels: Float32Array<ArrayBuffer>[];
}

/** PCM (16, 24, 32-bit) or float (32-bit) WAV, any channel count. */
export function parseWav(buf: ArrayBuffer): Pcm {
  const v = new DataView(buf);
  const tag = (at: number) => String.fromCharCode(...new Uint8Array(buf, at, 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let data: [number, number] | null = null;
  for (let at = 12; at + 8 <= buf.byteLength;) {
    const id = tag(at);
    const size = v.getUint32(at + 4, true);
    if (id === "fmt ") {
      format = v.getUint16(at + 8, true);
      channels = v.getUint16(at + 10, true);
      sampleRate = v.getUint32(at + 12, true);
      bits = v.getUint16(at + 22, true);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the subformat GUID's first two bytes.
      if (format === 0xfffe && size >= 26) format = v.getUint16(at + 32, true);
    }
    if (id === "data") data = [at + 8, Math.min(size, buf.byteLength - at - 8)];
    at += 8 + size + (size % 2);
  }
  if (!data || !channels) throw new Error("WAV without fmt or data");
  const bytes = bits / 8;
  const frames = Math.floor(data[1] / (bytes * channels));
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  const read =
    format === 3 && bits === 32
      ? (at: number) => v.getFloat32(at, true)
      : bits === 16
        ? (at: number) => v.getInt16(at, true) / 32768
        : bits === 24
          ? (at: number) =>
              ((v.getUint8(at) | (v.getUint8(at + 1) << 8) | (v.getInt8(at + 2) << 16)) >> 0) /
              8388608
          : bits === 32
            ? (at: number) => v.getInt32(at, true) / 2147483648
            : null;
  if (!read) throw new Error(`unsupported WAV: format ${format}, ${bits} bits`);
  for (let f = 0, at = data[0]; f < frames; f++) {
    for (let c = 0; c < channels; c++, at += bytes) out[c]![f] = read(at);
  }
  return { sampleRate, channels: out };
}

/** Frames `from` to `to` of every channel (copies). */
export function slicePcm(pcm: Pcm, from: number, to: number): Pcm {
  return {
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.map((c) => c.slice(Math.max(0, from), Math.max(from, to))),
  };
}

/**
 * WSOLA: plays `pcm` at `rate` (0.5 = half speed) with its pitch kept, to exactly
 * round(length / rate) frames. Windows of ~23 ms overlap by half; each is placed by its centre
 * (input centre = output centre × rate) and taken from where it best continues the last, within
 * ±4 ms of that, so a beat lands within a few ms of its stretched grid line and nothing is
 * resampled.
 */
export function stretch(pcm: Pcm, rate: number): Pcm {
  const input = pcm.channels;
  const length = input[0]?.length ?? 0;
  const outLength = Math.round(length / rate);
  if (rate === 1 || length === 0) return slicePcm(pcm, 0, length);
  const win = 1024;
  const hop = win / 2;
  const search = Math.round(pcm.sampleRate * 0.004);
  const window = new Float32Array(win);
  for (let i = 0; i < win; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win);
  const mono = new Float32Array(length);
  for (const c of input) for (let i = 0; i < length; i++) mono[i]! += c[i]! / input.length;
  const out = input.map(() => new Float32Array(outLength + win));
  const norm = new Float32Array(outLength + win);
  // Where the previous window's second half came from: the natural continuation to match.
  let prevEnd = 0;
  for (let o = 0; o < outLength; o += hop) {
    const nominal = Math.round((o + hop) * rate - hop);
    let best = nominal;
    if (o > 0) {
      let bestScore = -Infinity;
      for (let d = -search; d <= search; d++) {
        const at = nominal + d;
        if (at < 0 || at + hop >= length) continue;
        let score = 0;
        for (let i = 0; i < hop; i += 2) score += mono[at + i]! * mono[prevEnd + i]!;
        if (score > bestScore) {
          bestScore = score;
          best = at;
        }
      }
    }
    best = Math.max(0, Math.min(length - 1, best));
    for (let c = 0; c < input.length; c++) {
      const src = input[c]!;
      const dst = out[c]!;
      for (let i = 0; i < win && best + i < length; i++) dst[o + i]! += src[best + i]! * window[i]!;
    }
    for (let i = 0; i < win; i++) norm[o + i]! += window[i]!;
    prevEnd = Math.min(length - hop - 1, best + hop);
  }
  for (const c of out) for (let i = 0; i < outLength; i++) if (norm[i]! > 1e-3) c[i]! /= norm[i]!;
  return { sampleRate: pcm.sampleRate, channels: out.map((c) => c.slice(0, outLength)) };
}
