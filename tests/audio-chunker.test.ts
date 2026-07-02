import { describe, it, expect } from "vitest";
import { planChunks, parseFfmpegSilence } from "../src/jobs/audio-chunker.js";

describe("planChunks", () => {
  it("returns a single chunk when audio is at or under the target window", () => {
    expect(planChunks(90, [])).toEqual([{ index: 0, startSec: 0, endSec: 90 }]);
  });

  it("hard-cuts at maxSec when no silence is near the boundary", () => {
    expect(planChunks(300, [])).toEqual([
      { index: 0, startSec: 0, endSec: 120 },
      { index: 1, startSec: 120, endSec: 240 },
      { index: 2, startSec: 240, endSec: 300 },
    ]);
  });

  it("cuts on the silence point nearest the target boundary", () => {
    expect(planChunks(300, [108, 205])).toEqual([
      { index: 0, startSec: 0, endSec: 108 },
      { index: 1, startSec: 108, endSec: 205 },
      { index: 2, startSec: 205, endSec: 300 },
    ]);
  });

  it("produces contiguous, non-overlapping chunks that cover the whole file", () => {
    const chunks = planChunks(500, [100, 111, 230, 340]);
    expect(chunks[0].startSec).toBe(0);
    expect(chunks[chunks.length - 1].endSec).toBe(500);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].startSec).toBe(chunks[i - 1].endSec);
    }
  });
});

describe("parseFfmpegSilence", () => {
  it("extracts midpoints from silence_start/silence_end pairs", () => {
    const stderr = [
      "[silencedetect @ 0x1] silence_start: 10",
      "[silencedetect @ 0x1] silence_end: 12 | silence_duration: 2",
      "[silencedetect @ 0x1] silence_start: 100.5",
      "[silencedetect @ 0x1] silence_end: 103.5 | silence_duration: 3",
    ].join("\n");
    expect(parseFfmpegSilence(stderr)).toEqual([11, 102]);
  });

  it("ignores an unterminated trailing silence_start", () => {
    const stderr = "[silencedetect @ 0x1] silence_start: 50";
    expect(parseFfmpegSilence(stderr)).toEqual([]);
  });
});
