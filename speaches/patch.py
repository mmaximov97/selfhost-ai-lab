"""Local fixes for speaches 0.9.0-rc.3, applied at image build time.

Every replacement asserts its anchor occurs exactly once, so a speaches upgrade that moves the
code fails the build loudly instead of silently shipping an unpatched image. Drop a fix once
upstream ships it.

1. No speech -> empty transcription instead of HTTP 500 (upstream issue #608, PR #664).
   When silero VAD finds no speech, merge_segments() returns []; faster-whisper then raises
   RuntimeError("No clip timestamps found") for audio longer than its 30 s window, and the
   router does not catch it. Shorter clips fall back to the whole clip and Whisper hallucinates
   on the silence. Return an empty result and skip loading the model.

2. Drop the unconditional logger.error("Unexpected streaming transcription response type") at
   the top of transcription_response_to_http_response: it fires on every request, including
   every successful one, and reads like a failure in the logs.
"""

import pathlib
import sys

ROOT = pathlib.Path("/home/ubuntu/speaches/src/speaches")


def replace_once(path: pathlib.Path, old: str, new: str) -> None:
    text = path.read_text()
    count = text.count(old)
    if count != 1:
        sys.exit(f"patch.py: expected 1 occurrence in {path}, found {count}:\n{old}")
    path.write_text(text.replace(old, new))


whisper = ROOT / "executors" / "whisper.py"

replace_once(
    whisper,
    """        timelog_start = time.perf_counter()
        with self.load_model(request.model) as whisper:
            whisper_model = BatchedInferencePipeline(model=whisper)

            clip_timestamps = merge_segments(
                request.speech_segments,
                request.vad_options,
            )
            segments, transcription_info = whisper_model.transcribe(
""",
    """        timelog_start = time.perf_counter()
        clip_timestamps = merge_segments(
            request.speech_segments,
            request.vad_options,
        )
        if not clip_timestamps:  # ai-lab patch: no speech -> empty transcription, not a 500
            logger.info(f"VAD detected no speech in {request.audio.duration} seconds of audio")
            return segments_to_transcription_response(
                [],
                faster_whisper.transcribe.TranscriptionInfo(
                    language=request.language or "en",
                    language_probability=0.0,
                    duration=request.audio.duration,
                    duration_after_vad=0.0,
                    all_language_probs=None,
                    transcription_options=None,  # pyright: ignore[reportArgumentType]
                    vad_options=request.vad_options,
                ),
                response_format=request.response_format,
            )
        with self.load_model(request.model) as whisper:
            whisper_model = BatchedInferencePipeline(model=whisper)

            segments, transcription_info = whisper_model.transcribe(
""",
)

replace_once(
    whisper,
    """        timelog_start = time.perf_counter()
        with self.load_model(request.model) as whisper:
            whisper_model = BatchedInferencePipeline(model=whisper)

            clip_timestamps = merge_segments(
                request.speech_segments,
                request.vad_options,
            )
            segments, _transcription_info = whisper_model.transcribe(
""",
    """        timelog_start = time.perf_counter()
        clip_timestamps = merge_segments(
            request.speech_segments,
            request.vad_options,
        )
        if not clip_timestamps:  # ai-lab patch: no speech -> empty transcription, not a 500
            logger.info(f"VAD detected no speech in {request.audio.duration} seconds of audio")
            yield openai.types.audio.TranscriptionTextDoneEvent(type="transcript.text.done", text="", logprobs=None)
            return
        with self.load_model(request.model) as whisper:
            whisper_model = BatchedInferencePipeline(model=whisper)

            segments, _transcription_info = whisper_model.transcribe(
""",
)

# The empty response above carries transcription_options=None; verbose_json reads it for words.
replace_once(
    whisper,
    "                if transcription_info.transcription_options.word_timestamps\n",
    "                if transcription_info.transcription_options is not None\n"
    "                and transcription_info.transcription_options.word_timestamps\n",
)

replace_once(
    ROOT / "routers" / "stt.py",
    '    logger.error(f"Unexpected streaming transcription response type: {type(res)}")\n',
    "",
)

print("patch.py: speaches patched")
