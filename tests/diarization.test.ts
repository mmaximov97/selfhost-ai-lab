import { describe, expect, it } from "vitest";
import { mergeTranscriptWithDiarization } from "../src/jobs/diarization.js";

describe("mergeTranscriptWithDiarization", () => {
  it("annotates segments with the speaker with maximum overlap", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 0, end: 4, text: "Hello world" }],
      [
        { start: 0, end: 2, speaker: "SPEAKER_00" },
        { start: 2, end: 5, speaker: "SPEAKER_01" },
      ],
    );
    expect(result).toEqual([{ start: 0, end: 4, text: "Hello world", speaker: "SPEAKER_01" }]);
  });

  it("assigns null when no diarization segment overlaps", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 10, end: 12, text: "silence after" }],
      [{ start: 0, end: 5, speaker: "SPEAKER_00" }],
    );
    expect(result).toEqual([{ start: 10, end: 12, text: "silence after", speaker: null }]);
  });

  it("handles multiple segments and multiple speakers", () => {
    const result = mergeTranscriptWithDiarization(
      [
        { start: 0, end: 3, text: "Привет" },
        { start: 3, end: 6, text: "Хорошо" },
      ],
      [
        { start: 0, end: 3, speaker: "SPEAKER_00" },
        { start: 3, end: 6, speaker: "SPEAKER_01" },
      ],
    );
    expect(result[0].speaker).toBe("SPEAKER_00");
    expect(result[1].speaker).toBe("SPEAKER_01");
  });

  it("returns empty array for empty transcript", () => {
    const result = mergeTranscriptWithDiarization([], [{ start: 0, end: 5, speaker: "SPEAKER_00" }]);
    expect(result).toEqual([]);
  });

  it("assigns null for all segments when diarization is empty", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 0, end: 3, text: "text" }],
      [],
    );
    expect(result).toEqual([{ start: 0, end: 3, text: "text", speaker: null }]);
  });

  it("assigns null when diarization segment is adjacent but not overlapping", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 2.5, end: 5.0, text: "second" }],
      [{ start: 0.0, end: 2.5, speaker: "SPEAKER_00" }],
    );
    expect(result[0].speaker).toBeNull();
  });
});
