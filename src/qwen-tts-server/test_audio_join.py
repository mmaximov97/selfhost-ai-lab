"""Tests for gluing per-chunk waveforms back into one utterance.

Needs numpy, which exists only in the backend image (see requirements.txt), so run
this inside it rather than on the host:

    docker run --rm -v "$PWD":/src -w /src --entrypoint python ai-lab-qwen-tts \
        test_audio_join.py
"""
import numpy as np

from audio_join import SEAM_SILENCE_SECONDS, join_chunks

SR = 24000


def test_single_chunk_comes_back_untouched():
    """One chunk means no seam — the common case must not gain padding."""
    wav = np.array([0.1, -0.2, 0.3], dtype=np.float32)
    assert np.array_equal(join_chunks([wav], SR), wav)


def test_seam_adds_exactly_the_configured_silence():
    a = np.ones(100, dtype=np.float32)
    b = np.ones(50, dtype=np.float32)
    gap = int(round(0.2 * SR))
    assert len(join_chunks([a, b], SR, gap_seconds=0.2)) == 100 + gap + 50


def test_the_seam_is_actually_silent():
    a = np.ones(10, dtype=np.float32)
    b = np.ones(10, dtype=np.float32)
    gap = int(round(0.2 * SR))
    joined = join_chunks([a, b], SR, gap_seconds=0.2)
    assert np.all(joined[10:10 + gap] == 0.0), "seam is not silence"


def test_speech_survives_in_order():
    a = np.array([1.0, 2.0], dtype=np.float32)
    b = np.array([3.0, 4.0], dtype=np.float32)
    joined = join_chunks([a, b], SR, gap_seconds=0.1)
    assert np.array_equal(joined[:2], a)
    assert np.array_equal(joined[-2:], b)


def test_zero_gap_is_plain_concatenation():
    a = np.array([1.0, 2.0], dtype=np.float32)
    b = np.array([3.0], dtype=np.float32)
    assert np.array_equal(join_chunks([a, b], SR, gap_seconds=0.0), np.array([1.0, 2.0, 3.0]))


def test_dtype_is_preserved():
    """soundfile writes what it is handed; a silent upcast to float64 doubles the wav."""
    a = np.ones(4, dtype=np.float32)
    assert join_chunks([a, a], SR).dtype == np.float32


def test_no_chunks_is_a_programming_error():
    try:
        join_chunks([], SR)
    except ValueError:
        return
    raise AssertionError("expected ValueError for an empty chunk list")


def test_default_seam_is_a_pause_not_a_gap():
    """Long enough to read as a sentence break, short enough not to sound broken."""
    assert 0.05 <= SEAM_SILENCE_SECONDS <= 0.4


if __name__ == "__main__":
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
