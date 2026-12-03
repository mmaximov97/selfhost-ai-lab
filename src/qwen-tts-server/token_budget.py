"""Bound one qwen-tts generation to the audio its text could plausibly need.

Why this exists
---------------
Qwen3-TTS is autoregressive over audio codec tokens: it emits them one at a
time and stops only when it produces EOS. Sampling is on by default
(`do_sample=True`, `temperature=0.9`, `top_k=50`), so generation is stochastic —
a rare unlucky path never emits EOS and the model just keeps going. Nothing
stops it except a token ceiling.

The library's ceiling (`_merge_generate_kwargs` hard defaults) is
`max_new_tokens=2048` — about 164 seconds of audio. Reaching it on the GTX 1660
was measured at **over 13 minutes** of GPU time, and the cost is worse than
linear in length: FlashAttention is unavailable below sm_80 so attention falls
back to sdpa, whose per-token cost grows with the context already generated.

On 2026-08-09 two production jobs did exactly this for a four-second phrase and
were reported to the user as "backend unavailable" (see
`src/clients/qwen-tts-client.ts`). Sizing the ceiling to the text turns a
13-minute burn into a bounded one, and makes "it did not converge" detectable
instead of silently returning truncated babble.

Constants are measured on this box, not guessed
-----------------------------------------------
`FRAME_RATE_HZ` — every wav this server returned had a duration that was an
exact multiple of 0.08 s (measured across 16 generations: 0.80, 1.12, 1.84,
2.24, 2.88, 3.52, 3.68, 4.00, 4.56, 5.04, 5.44, 5.52). 1/0.08 = 12.5 codec
frames per second of audio, despite the "12Hz" in the model name.

`CHARS_PER_SECOND` — measured Russian on this voice ran ~12.3 characters per
second of speech. 8.0 is deliberately slower so a normal phrase never comes
close to its budget; the budget is a runaway backstop, not a length target.
"""
import math

FRAME_RATE_HZ = 12.5
CHARS_PER_SECOND = 8.0
SAFETY_FACTOR = 1.5
# Even an empty-ish string gets room to breathe: a 7-character input once
# legitimately produced 2.24 s of audio, so a tight floor would false-positive.
MIN_BUDGET_SECONDS = 8.0
# The library's own default. Never exceed it — going higher only buys a longer
# burn, and a text that genuinely needs more than this is already truncated by
# the library today.
HARD_MAX_TOKENS = 2048


def token_budget(text: str) -> int:
    """Token ceiling for synthesizing `text`, as `max_new_tokens`."""
    seconds = max(MIN_BUDGET_SECONDS, len(text) / CHARS_PER_SECOND * SAFETY_FACTOR)
    return min(HARD_MAX_TOKENS, math.ceil(seconds * FRAME_RATE_HZ))


def budget_seconds(budget_tokens: int) -> float:
    """Audio duration the budget allows, in seconds."""
    return budget_tokens / FRAME_RATE_HZ


def hit_ceiling(audio_seconds: float, budget_tokens: int) -> bool:
    """True when generation stopped because it ran out of budget, not because it finished.

    A converged generation ends on EOS and lands strictly under the ceiling; one
    that ran away is cut at exactly the ceiling. One frame of tolerance absorbs
    rounding in the decoder's sample count.
    """
    return audio_seconds >= budget_seconds(budget_tokens) - 1.0 / FRAME_RATE_HZ
