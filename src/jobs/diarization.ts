export interface TranscriptWord {
  start: number;
  end: number;
  /** Verbatim from Whisper, leading space included (" Hi,"), so words join back with "". */
  word: string;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  /** Present when Whisper was asked for word timestamps. */
  words?: TranscriptWord[];
}

export interface DiarizationSegment {
  start: number;
  end: number;
  speaker: string;
}

export interface AnnotatedWord extends TranscriptWord {
  speaker: string | null;
}

export interface AnnotatedSegment {
  start: number;
  end: number;
  text: string;
  speaker: string | null;
  words?: AnnotatedWord[];
}

/** Speaker with the largest overlap over [start, end]; null if nothing overlaps. */
function speakerByOverlap(start: number, end: number, diarization: DiarizationSegment[]): string | null {
  let bestSpeaker: string | null = null;
  let bestOverlap = 0;
  for (const ds of diarization) {
    const overlap = Math.min(end, ds.end) - Math.max(start, ds.start);
    if (overlap > 0 && overlap >= bestOverlap) {
      bestOverlap = overlap;
      bestSpeaker = ds.speaker;
    }
  }
  return bestSpeaker;
}

/**
 * A word falls outside every turn routinely: pyannote trims turn edges tighter than Whisper's word
 * boundaries, and short words land in the gaps. Leaving those null would punch holes into one
 * person's sentence, so a word with no overlap takes the nearest turn.
 */
function speakerForWord(word: TranscriptWord, diarization: DiarizationSegment[]): string | null {
  const byOverlap = speakerByOverlap(word.start, word.end, diarization);
  if (byOverlap !== null) return byOverlap;
  let nearest: string | null = null;
  let bestGap = Infinity;
  for (const ds of diarization) {
    const gap = Math.max(ds.start - word.end, word.start - ds.end);
    if (gap < bestGap) {
      bestGap = gap;
      nearest = ds.speaker;
    }
  }
  return nearest;
}

/**
 * One Whisper segment covers up to ~30 s and can hold two people. With word timestamps each word
 * gets its own speaker and the segment is cut wherever the speaker changes; without them the whole
 * segment goes to whoever talks longest inside it (the old behaviour).
 */
function splitByWords(ts: TranscriptSegment, diarization: DiarizationSegment[]): AnnotatedSegment[] {
  const words: AnnotatedWord[] = ts.words!.map((w) => ({ ...w, speaker: speakerForWord(w, diarization) }));

  const runs: AnnotatedWord[][] = [];
  for (const w of words) {
    const last = runs[runs.length - 1];
    if (last && last[0].speaker === w.speaker) last.push(w);
    else runs.push([w]);
  }

  if (runs.length === 1) {
    return [{ start: ts.start, end: ts.end, text: ts.text, speaker: runs[0][0].speaker, words }];
  }
  // Outer edges keep the segment's own bounds; inner cuts sit on word boundaries.
  return runs.map((run, i) => ({
    start: i === 0 ? ts.start : run[0].start,
    end: i === runs.length - 1 ? ts.end : run[run.length - 1].end,
    text: run.map((w) => w.word).join("").trim(),
    speaker: run[0].speaker,
    words: run,
  }));
}

export function mergeTranscriptWithDiarization(
  transcriptSegments: TranscriptSegment[],
  diarizationSegments: DiarizationSegment[],
): AnnotatedSegment[] {
  return transcriptSegments.flatMap((ts) =>
    ts.words?.length
      ? splitByWords(ts, diarizationSegments)
      : [{ start: ts.start, end: ts.end, text: ts.text, speaker: speakerByOverlap(ts.start, ts.end, diarizationSegments) }],
  );
}
