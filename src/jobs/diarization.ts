export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface DiarizationSegment {
  start: number;
  end: number;
  speaker: string;
}

export interface AnnotatedSegment {
  start: number;
  end: number;
  text: string;
  speaker: string | null;
}

export function mergeTranscriptWithDiarization(
  transcriptSegments: TranscriptSegment[],
  diarizationSegments: DiarizationSegment[],
): AnnotatedSegment[] {
  return transcriptSegments.map((ts) => {
    let bestSpeaker: string | null = null;
    let bestOverlap = 0;
    for (const ds of diarizationSegments) {
      const overlap = Math.min(ts.end, ds.end) - Math.max(ts.start, ds.start);
      if (overlap > 0 && overlap >= bestOverlap) {
        bestOverlap = overlap;
        bestSpeaker = ds.speaker;
      }
    }
    return { start: ts.start, end: ts.end, text: ts.text, speaker: bestSpeaker };
  });
}
