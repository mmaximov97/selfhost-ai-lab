/** Duration of a WAV buffer, in seconds, read from its header.
 *
 * The worker needs this to record how much audio a synthesis job produced.
 * There is no ffprobe in the worker image, and the header already carries
 * everything required: bytes of audio divided by bytes per second.
 *
 * Chunks are walked rather than read at fixed offsets. Writers may place LIST
 * or fact chunks between `fmt ` and `data`, and a fixed-offset read would then
 * take another chunk's bytes as the sample count — reporting a wrong duration
 * that would be recorded as real usage.
 */
export function wavDurationSeconds(buf: Buffer): number {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE buffer");
  }

  let byteRate: number | undefined;
  let dataSize: number | undefined;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === "fmt " && body + 12 <= buf.length) byteRate = buf.readUInt32LE(body + 8);
    if (id === "data") dataSize = Math.min(size, buf.length - body);

    // Chunk bodies are padded to an even length; the pad byte is not counted in size.
    offset = body + size + (size % 2);
  }

  if (byteRate === undefined || dataSize === undefined) throw new Error("wav is missing fmt or data chunk");
  if (byteRate === 0) throw new Error("wav declares a zero byte rate");
  return dataSize / byteRate;
}
