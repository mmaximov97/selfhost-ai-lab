"""Tests for splitting a long text into chunks one generation can actually hold.

Run without pytest (the repo has none installed):
`python3 test_text_chunks.py`.
"""
import re

from text_chunks import MAX_CHUNK_CHARS, MEASURED_CHARS_PER_SECOND, split_for_synthesis
from token_budget import HARD_MAX_TOKENS, budget_seconds

SENTENCE_ENDINGS = (".", "!", "?", "…")


def words(text: str) -> list[str]:
    return re.findall(r"\S+", text)


def test_text_that_already_fits_is_returned_untouched():
    """One chunk in, one chunk out — chunking must not disturb the common case."""
    text = "Здравствуйте! Мне нужен стол на две персоны на 19 вечера."
    assert split_for_synthesis(text) == [text]


def test_every_chunk_fits_the_limit():
    text = "Это предложение занимает примерно сорок пять символов. " * 60
    for chunk in split_for_synthesis(text, 300):
        assert len(chunk) <= 300, f"chunk of {len(chunk)} chars exceeds the 300 limit"


def test_no_word_is_lost_or_duplicated():
    """Splitting is a partition of the text, not a rewrite of it."""
    text = "Первое предложение. Второе предложение! Третье предложение? Четвёртое. " * 20
    chunks = split_for_synthesis(text, 200)
    assert len(chunks) > 1, "text well past the limit came back as one chunk"
    assert words(" ".join(chunks)) == words(text)


def test_never_splits_mid_word():
    """A chunk boundary inside a word would be audible as a stutter."""
    text = "неразрывное " * 300
    chunks = split_for_synthesis(text, 200)
    assert len(chunks) > 1
    for chunk in chunks:
        assert len(chunk) <= 200
        assert chunk == chunk.strip(), "chunk carries boundary whitespace"
        for word in words(chunk):
            assert word == "неразрывное", f"word was cut: {word!r}"


def test_prefers_sentence_boundaries():
    """Cutting mid-sentence puts a pause where the meaning has none."""
    text = "Первое предложение. Второе предложение. Третье предложение. Четвёртое предложение."
    chunks = split_for_synthesis(text, 45)
    assert len(chunks) > 1, "text past the limit came back as one chunk"
    for chunk in chunks:
        assert len(chunk) <= 45
        assert chunk.endswith(SENTENCE_ENDINGS), f"chunk does not end a sentence: {chunk!r}"


def test_sentence_longer_than_the_limit_is_still_split():
    """No punctuation to lean on — the text must still come back, bounded."""
    text = "слово " * 400
    chunks = split_for_synthesis(text, 200)
    assert len(chunks) > 1
    assert all(len(c) <= 200 for c in chunks)
    assert words(" ".join(chunks)) == words(text)


def test_empty_text_produces_no_chunks():
    assert split_for_synthesis("") == []
    assert split_for_synthesis("   \n  ") == []


def test_production_outage_text_is_split_below_the_token_ceiling():
    """The 2026-08-17 outage: 3952 characters went to the model as one generation.

    The model cannot emit more than HARD_MAX_TOKENS, so at the measured speaking
    rate anything past ~2570 characters can never converge. Every chunk must land
    well under that, or the outage simply repeats one chunk at a time.
    """
    text = "Морфеус говорит медленно и очень тяжело, взвешивая каждое слово. " * 62
    assert len(text) > 3900
    ceiling_chars = budget_seconds(HARD_MAX_TOKENS) * MEASURED_CHARS_PER_SECOND
    for chunk in split_for_synthesis(text):
        assert len(chunk) < ceiling_chars, f"{len(chunk)} chars can never converge"


def test_default_limit_leaves_room_for_a_slower_than_measured_voice():
    """MAX_CHUNK_CHARS is a backstop, so it must sit far below the hard ceiling."""
    ceiling_chars = budget_seconds(HARD_MAX_TOKENS) * MEASURED_CHARS_PER_SECOND
    assert MAX_CHUNK_CHARS < ceiling_chars / 2


if __name__ == "__main__":
    # Report every failure, not just the first: while the heuristic is being written
    # it matters which of the boundary rules are already satisfied and which are not.
    failed = 0
    for name, fn in sorted(globals().items()):
        if not (name.startswith("test_") and callable(fn)):
            continue
        try:
            fn()
        except AssertionError as exc:
            failed += 1
            print(f"FAIL {name}: {exc}")
        else:
            print(f"ok   {name}")
    print("all ok" if not failed else f"{failed} failing")
    raise SystemExit(1 if failed else 0)
