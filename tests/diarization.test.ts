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

describe("mergeTranscriptWithDiarization with word timestamps", () => {
  const w = (start: number, end: number, word: string) => ({ start, end, word });

  it("splits a segment where the speaker changes mid-segment", () => {
    const result = mergeTranscriptWithDiarization(
      [{
        start: 0, end: 10, text: " Hi, I joined late. Go ahead.",
        words: [w(0, 1, " Hi,"), w(1, 2, " I"), w(2, 3, " joined"), w(3, 4, " late."), w(5, 7, " Go"), w(7, 10, " ahead.")],
      }],
      [
        { start: 0, end: 4.5, speaker: "SPEAKER_00" },
        { start: 4.5, end: 10, speaker: "SPEAKER_01" },
      ],
    );
    expect(result.map((s) => ({ start: s.start, end: s.end, text: s.text, speaker: s.speaker }))).toEqual([
      { start: 0, end: 4, text: "Hi, I joined late.", speaker: "SPEAKER_00" },
      { start: 5, end: 10, text: "Go ahead.", speaker: "SPEAKER_01" },
    ]);
    expect(result[1].words).toEqual([
      { start: 5, end: 7, word: " Go", speaker: "SPEAKER_01" },
      { start: 7, end: 10, word: " ahead.", speaker: "SPEAKER_01" },
    ]);
  });

  it("gives a word outside every diarization turn the nearest turn's speaker", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 0, end: 6, text: " a b", words: [w(0, 1, " a"), w(5, 6, " b")] }],
      [
        { start: 1.2, end: 2, speaker: "SPEAKER_00" },
        { start: 3, end: 4.5, speaker: "SPEAKER_01" },
      ],
    );
    expect(result.map((s) => [s.text, s.speaker])).toEqual([["a", "SPEAKER_00"], ["b", "SPEAKER_01"]]);
  });

  it("keeps one segment when every word has the same speaker", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 0, end: 4, text: " one two", words: [w(0, 2, " one"), w(2, 4, " two")] }],
      [{ start: 0, end: 4, speaker: "SPEAKER_00" }],
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ start: 0, end: 4, text: " one two", speaker: "SPEAKER_00" });
  });

  it("labels words null when there is no diarization at all", () => {
    const result = mergeTranscriptWithDiarization(
      [{ start: 0, end: 2, text: " x", words: [w(0, 2, " x")] }],
      [],
    );
    expect(result).toEqual([{ start: 0, end: 2, text: " x", speaker: null, words: [{ start: 0, end: 2, word: " x", speaker: null }] }]);
  });
});
