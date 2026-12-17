/**
 * Generate the built-in foreground-operation cue sounds used by the DSH settings page.
 * Usage: node scripts/generate-foreground-sounds.mjs
 * All tones are synthesized here from scratch (no third-party audio).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SAMPLE_RATE = 44100;
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'assets', 'foreground-sound');

function envelope(t, duration) {
  const attack = Math.min(0.012, duration / 4);
  const fadeIn = Math.min(1, t / attack);
  const fadeOut = Math.max(0, Math.min(1, (duration - t) / Math.min(0.16, duration * 0.5)));
  const decay = Math.exp(-2.6 * t / duration);
  return fadeIn * fadeOut * decay;
}

function render(notes, duration) {
  const total = Math.ceil(SAMPLE_RATE * duration);
  const out = new Float32Array(total);
  for (const note of notes) {
    const start = Math.floor(note.start * SAMPLE_RATE);
    const count = Math.floor(note.duration * SAMPLE_RATE);
    for (let i = 0; i < count && start + i < total; i += 1) {
      const t = i / SAMPLE_RATE;
      const env = envelope(t, note.duration) * (note.gain ?? 0.5);
      const phase = 2 * Math.PI * note.freq * t;
      out[start + i] += env * (Math.sin(phase) + 0.22 * Math.sin(phase * 2) + 0.08 * Math.sin(phase * 3));
    }
  }
  return out;
}

function toWav(samples) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + samples.length * 2, 4);
  data.write('WAVE', 8);
  data.write('fmt ', 12);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(SAMPLE_RATE, 24);
  data.writeUInt32LE(SAMPLE_RATE * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples.length * 2, 40);
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const scale = peak > 0 ? 0.78 / peak : 1;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i] * scale));
    data.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return data;
}

const sounds = {
  'chime.wav': { duration: 0.82, notes: [
    { freq: 987.77, start: 0, duration: 0.30, gain: 0.55 },
    { freq: 1318.51, start: 0.14, duration: 0.62, gain: 0.60 },
  ] },
  'soft.wav': { duration: 0.52, notes: [
    { freq: 880, start: 0, duration: 0.46, gain: 0.55 },
    { freq: 440, start: 0, duration: 0.46, gain: 0.20 },
  ] },
  'alert.wav': { duration: 0.96, notes: [
    { freq: 659.25, start: 0.00, duration: 0.20, gain: 0.55 },
    { freq: 880.00, start: 0.22, duration: 0.20, gain: 0.55 },
    { freq: 659.25, start: 0.44, duration: 0.20, gain: 0.55 },
    { freq: 880.00, start: 0.66, duration: 0.28, gain: 0.60 },
  ] },
};

mkdirSync(OUT_DIR, { recursive: true });
for (const [name, spec] of Object.entries(sounds)) {
  const wav = toWav(render(spec.notes, spec.duration));
  writeFileSync(join(OUT_DIR, name), wav);
  console.log(name, wav.length, 'bytes');
}
