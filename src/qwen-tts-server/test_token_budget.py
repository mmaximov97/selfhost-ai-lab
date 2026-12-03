from token_budget import (
    HARD_MAX_TOKENS,
    MIN_BUDGET_SECONDS,
    budget_seconds,
    hit_ceiling,
    token_budget,
)


def test_budget_leaves_real_phrases_room_to_spare():
    """The phrase that ran away in production on 2026-08-09.

    It legitimately synthesizes to 4.56-5.52 s of audio (measured over 4 runs),
    so its budget must sit comfortably above that — otherwise the backstop
    would start truncating healthy speech.
    """
    phrase = "Здравствуйте! Мне нужен стол на две персоны на 19 вечера."
    assert budget_seconds(token_budget(phrase)) > 5.52 * 1.5


def test_short_input_still_gets_the_floor():
    """A 7-character input once produced 2.24 s of audio — 3x its 'expected' length.

    Budgeting purely proportionally would clip inputs like that, so short texts
    get MIN_BUDGET_SECONDS rather than their proportional share.
    """
    assert budget_seconds(token_budget("/canceč")) == MIN_BUDGET_SECONDS
    assert budget_seconds(token_budget("")) == MIN_BUDGET_SECONDS


def test_budget_never_exceeds_the_library_default():
    """Going past the library's own 2048 ceiling buys nothing but a longer burn."""
    assert token_budget("а" * 100_000) == HARD_MAX_TOKENS


def test_budget_is_far_below_the_library_default_for_ordinary_text():
    """The whole point: an ordinary phrase must not be allowed to burn 2048 tokens.

    2048 tokens is ~164 s of audio and was measured at >13 min of GPU time.
    """
    assert token_budget("Здравствуйте! Мне нужен стол на две персоны на 19 вечера.") < HARD_MAX_TOKENS / 10


def test_budget_grows_with_text_length():
    assert token_budget("а" * 500) > token_budget("а" * 100) > token_budget("а" * 10)


def test_ceiling_detected_when_generation_is_cut_at_the_budget():
    budget = token_budget("Здравствуйте! Мне нужен стол на две персоны на 19 вечера.")
    assert hit_ceiling(budget_seconds(budget), budget)


def test_ceiling_not_detected_for_a_generation_that_converged():
    budget = token_budget("Здравствуйте! Мне нужен стол на две персоны на 19 вечера.")
    assert not hit_ceiling(5.52, budget)
    assert not hit_ceiling(budget_seconds(budget) / 2, budget)


def test_ceiling_tolerates_one_frame_of_decoder_rounding():
    """A generation one frame short of the ceiling is still a runaway, not a convergence."""
    budget = token_budget("тест")
    assert hit_ceiling(budget_seconds(budget) - 1.0 / 12.5, budget)
