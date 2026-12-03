import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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
  // Kept short (vs. the GPU's ~120s activation-buffer ceiling) so that a chunk's VAD
  // segments stay small enough for speaches' BatchedInferencePipeline (fixed batch_size,
  // no config knob) to decode without spiking past the 6GB card's VRAM — see
  // 2026-07-14 speaches CUDA OOM on a 108s Russian-speech chunk.
  const targetSec = opts.targetSec ?? 60;
  const searchSec = opts.searchSec ?? 10;
  const maxSec = opts.maxSec ?? 70;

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
      // p > start + 1: defensive minimum-chunk guard (unreachable with default params, only matters for very small custom targetSec/searchSec).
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

/** Probe an audio file for its duration and silence midpoints in one ffmpeg pass + one ffprobe. */
export async function probeAudio(filePath: string): Promise<{ durationSec: number; silencePoints: number[] }> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=nw=1:nk=1",
    filePath,
  ]);
  const durationSec = Number(stdout.trim());
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`ffprobe returned invalid duration for ${filePath}: ${stdout.trim()}`);
  }

  // silencedetect writes to stderr; a null muxer means we don't produce an output file.
  const { stderr } = await execFileAsync("ffmpeg", [
    "-i", filePath,
    "-af", "silencedetect=noise=-30dB:d=0.5",
    "-f", "null",
    "-",
  ]);

  return { durationSec, silencePoints: parseFfmpegSilence(stderr) };
}

/** Extract [startSec, endSec) from filePath into outPath (re-encoded to 16 kHz mono wav for speaches). */
export async function extractChunk(
  filePath: string,
  startSec: number,
  endSec: number,
  outPath: string,
): Promise<void> {
  // -ss/-to before -i are input options (measured on the source timeline); pcm_s16le re-encode guarantees exact boundaries.
  await execFileAsync("ffmpeg", [
    "-y",
    "-ss", String(startSec),
    "-to", String(endSec),
    "-i", filePath,
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "pcm_s16le",
    outPath,
  ]);
}
