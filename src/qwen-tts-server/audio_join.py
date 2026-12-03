"""Glue per-chunk waveforms back into one utterance.

`text_chunks.py` cuts a long text at sentence boundaries so each piece fits the
model's 2048-token ceiling. Each piece is generated separately, so the wav comes
back in pieces too, and the seam between them is audible: butt-joining two
generations drops the next sentence straight onto the previous one's decay.

`SEAM_SILENCE_SECONDS` is a starting point, not a measurement — unlike the
constants in `token_budget.py`, nothing here was timed on hardware. The chunks meet
at sentence boundaries, where a speaker pauses anyway, and the model emits some
trailing silence of its own, so the seam only has to top that up. Too little and
the sentences run together; too much and the reply sounds like two recordings
spliced end to end. Tune it by ear on a real reply before trusting it.
"""
import numpy as np

SEAM_SILENCE_SECONDS = 0.18


def join_chunks(wavs: list, sample_rate: int, gap_seconds: float = SEAM_SILENCE_SECONDS):
    """Concatenate `wavs` with `gap_seconds` of silence at every seam.

    A single chunk is returned as-is, so the common case never gains padding. The
    silence takes the chunks' own dtype: soundfile writes whatever it is handed, and
    an accidental upcast to float64 would double the size of the wav on the wire.
    """
    if not wavs:
        raise ValueError("join_chunks needs at least one waveform")
    if len(wavs) == 1:
        return wavs[0]

    silence = np.zeros(int(round(gap_seconds * sample_rate)), dtype=wavs[0].dtype)

    pieces = [wavs[0]]
    for wav in wavs[1:]:
        pieces.append(silence)
        pieces.append(wav)
    return np.concatenate(pieces)
