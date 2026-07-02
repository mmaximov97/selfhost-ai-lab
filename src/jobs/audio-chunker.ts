export interface ChunkPlan {
  index: number;
  startSec: number;
  endSec: number;
}

export interface ChunkOptions {
  targetSec?: number;
  searchSec?: number;
  maxSec?: number;
}

/**
 * Decide transcription chunk boundaries. Pure function — no I/O.
 * Hybrid strategy: advance a window of `targetSec`; snap the cut to the silence
 * point nearest the target boundary within +/- searchSec; if none, hard-cut at
 * maxSec. Chunks are back-to-back with no overlap (cuts land on silence).
 */
export function planChunks(
  durationSec: number,
  silencePoints: number[],
  opts: ChunkOptions = {},
): ChunkPlan[] {
  const targetSec = opts.targetSec ?? 110;
  const searchSec = opts.searchSec ?? 15;
  const maxSec = opts.maxSec ?? 120;

  if (durationSec <= targetSec) {
    return [{ index: 0, startSec: 0, endSec: durationSec }];
  }

  const chunks: ChunkPlan[] = [];
  let start = 0;
  let index = 0;

  while (start < durationSec) {
    const targetEnd = start + targetSec;
    let end: number;

    if (targetEnd >= durationSec) {
      end = durationSec;
    } else {
      const candidates = silencePoints.filter(
        (p) => p > start + 1 && p >= targetEnd - searchSec && p <= targetEnd + searchSec && p < durationSec,
      );
      if (candidates.length > 0) {
        end = candidates.reduce((best, p) =>
          Math.abs(p - targetEnd) < Math.abs(best - targetEnd) ? p : best,
        );
      } else {
        end = Math.min(start + maxSec, durationSec);
      }
    }

    chunks.push({ index, startSec: start, endSec: end });
    index += 1;
    start = end;
  }

  return chunks;
}

/** Parse ffmpeg `silencedetect` stderr into silence midpoints (seconds). */
export function parseFfmpegSilence(stderr: string): number[] {
  const midpoints: number[] = [];
  let pendingStart: number | null = null;

  for (const line of stderr.split("\n")) {
    const startMatch = line.match(/silence_start:\s*([0-9.]+)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([0-9.]+)/);
    if (endMatch && pendingStart !== null) {
      const end = Number(endMatch[1]);
      midpoints.push((pendingStart + end) / 2);
      pendingStart = null;
    }
  }

  return midpoints;
}
