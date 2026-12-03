import { describe, it, expect } from "vitest";
import { wavDurationSeconds } from "../src/jobs/wav-duration.js";

/** Minimal canonical WAV: 44-byte header followed by `frames` silent samples. */
function makeWav({
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16,
  frames = 24000,
}: { sampleRate?: number; channels?: number; bitsPerSample?: number; frames?: number } = {}): Buffer {
  const blockAlign = (channels * bitsPerSample) / 8;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe("wavDurationSeconds", () => {
  it("reads duration from the header of a 24 kHz mono wav", () => {
    // qwen-tts returns 24 kHz mono; one second is exactly 24000 frames.
    expect(wavDurationSeconds(makeWav({ frames: 24000 }))).toBeCloseTo(1.0, 5);
  });

  it("finds the data chunk even when another chunk precedes it", () => {
    // Writers are free to put LIST/fact chunks between `fmt ` and `data`. Reading
    // the size from a fixed offset would take the padding as the sample count and
    // report a wildly wrong duration, which would then be logged as real usage.
    const canonical = makeWav({ frames: 12000 });
    const list = Buffer.alloc(8 + 16);
    list.write("LIST", 0, "ascii");
    list.writeUInt32LE(16, 4);
    const withList = Buffer.concat([canonical.subarray(0, 36), list, canonical.subarray(36)]);
    withList.writeUInt32LE(withList.length - 8, 4);

    expect(wavDurationSeconds(withList)).toBeCloseTo(0.5, 5);
  });
});
