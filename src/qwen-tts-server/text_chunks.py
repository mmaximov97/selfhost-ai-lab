"""Split a text into pieces one generation can actually finish.

Why this exists
---------------
`token_budget.py` bounds a *runaway* generation. This module bounds a *long* one,
which is a different failure and was not covered: the model physically cannot emit
more than `HARD_MAX_TOKENS` (2048) codec tokens, i.e. 163.84 s of audio. A text
that needs more speech than that can never converge — it runs to the ceiling every
single time, and `hit_ceiling()` reports it as a failed generation.

On 2026-08-17 two jobs did exactly this: 3952 and 3711 characters. Both burned
~5.3 minutes of GPU per attempt, were classified 503 `backend_unavailable`, and
BullMQ retried them — four doomed attempts and ~24 minutes of GPU before they were
killed by hand. Retrying was pointless: the third attempt reproduced the first to
the same 163.76 s.

Chunking also restores the truth of the existing error message. Once every chunk
sits far below the ceiling, hitting it again really does mean the sampling lottery
was lost, and "retrying usually succeeds" is accurate again.

Constants are measured on this box, not guessed
-----------------------------------------------
`MEASURED_CHARS_PER_SECOND` — job_YVIdEICrx-bv (2026-08-16) synthesized 2391
characters into 152.32 s of audio: 15.7 characters per second of speech. Note this
is nearly twice `token_budget.CHARS_PER_SECOND`, and deliberately so — that one is
a deliberately slow backstop for sizing a ceiling, this one is the real rate and is
used to stay away from it.

`SAFETY_FRACTION` — a chunk targets under half the ceiling. Two reasons. Speaking
rate varies with the reference profile and the text, and attention here falls back
to sdpa (no FlashAttention below sm_80), so per-token cost grows with the context
already generated: two 1100-character chunks are cheaper than one 2200-character
generation, not merely equal. Chunking is a speedup, not only a correctness fix.
"""
import re

from token_budget import HARD_MAX_TOKENS, budget_seconds

MEASURED_CHARS_PER_SECOND = 15.7
SAFETY_FRACTION = 0.45

# ~1157 characters, about 74 s of speech against a 163.84 s ceiling.
MAX_CHUNK_CHARS = int(budget_seconds(HARD_MAX_TOKENS) * MEASURED_CHARS_PER_SECOND * SAFETY_FRACTION)

# Boundaries to cut on, coarsest first, each with the separator used to glue the
# pieces back together. Sentence-final punctuation is kept with the sentence it
# closes; Cyrillic text from the bot uses «…» and "!?" as often as ".", so all four
# end a sentence. A paragraph break survives into the chunk that spans it — the
# model reads it as a pause, and throwing it away would flatten the delivery.
BOUNDARIES = (
    (re.compile(r"\n\s*\n"), "\n\n"),
    (re.compile(r"(?<=[.!?…])\s+"), " "),
    (re.compile(r"(?<=[,;:—–])\s+"), " "),
    (re.compile(r"\s+"), " "),
)


def _greedy(pieces: list[str], max_chars: int, joiner: str) -> list[str]:
    """Fill each chunk as full as it will go before starting the next one.

    Greedy rather than balanced: it yields the fewest chunks, and every chunk
    boundary is a seam the listener can hear. The cost is that the last chunk can
    come out short — an orphan tail is the accepted price for fewer seams.
    """
    chunks: list[str] = []
    current = ""
    for piece in pieces:
        if not current:
            current = piece
        elif len(current) + len(joiner) + len(piece) <= max_chars:
            current += joiner + piece
        else:
            chunks.append(current)
            current = piece
    if current:
        chunks.append(current)
    return chunks


def _pack(text: str, max_chars: int) -> list[str]:
    """Cut `text` at the coarsest boundary that actually divides it, then pack."""
    if len(text) <= max_chars:
        return [text]
    for pattern, joiner in BOUNDARIES:
        pieces = [p.strip() for p in pattern.split(text) if p.strip()]
        if len(pieces) < 2:
            continue
        # A piece can still be too long for the chunk (a sentence that runs past the
        # limit); recursion re-cuts it at the next boundary down before packing.
        atoms: list[str] = []
        for piece in pieces:
            atoms.extend(_pack(piece, max_chars))
        return _greedy(atoms, max_chars, joiner)
    # A single word longer than the whole budget. Splitting it would be audible as a
    # stutter, so it goes out oversized and the ceiling check stays the backstop.
    return [text]


def split_for_synthesis(text: str, max_chars: int = MAX_CHUNK_CHARS) -> list[str]:
    """Split `text` into chunks of at most `max_chars`, preferring natural pauses.

    Returns [] for blank input, [text] when it already fits. Every returned chunk is
    stripped and non-empty; joining the chunks with a single space reproduces the
    original sequence of words. Chunks are at most `max_chars` long, with one
    documented exception: a single unbroken word longer than `max_chars`.
    """
    stripped = text.strip()
    if not stripped:
        return []
    return _pack(stripped, max_chars)
