"""HTTP wrapper around qwen-tts for ai-lab's model-manager.

Runs on a GTX 1660 (Turing, sm_75). Two constraints are measured, not guessed:
bfloat16 is mandatory (float16 overflows the talker MLP to +inf and trips a
device-side assert in multinomial; float32 OOMs on 6 GB), and FlashAttention 2
is unavailable below sm_80, so attention falls back to sdpa.
"""
import io
import logging
import os
from contextlib import asynccontextmanager

import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from qwen_tts import Qwen3TTSModel

from audio_join import join_chunks
from text_chunks import split_for_synthesis
from token_budget import budget_seconds, hit_ceiling, token_budget

# Load-bearing: without this, the effective root log level stays at the stdlib
# default (WARNING) and every log.info() below is silently dropped — including
# "loading %s" / "model loaded and warmed up". Without it, a multi-minute model
# load looks identical to a hang in `docker logs`.
logging.basicConfig(level=logging.INFO)

MODEL_ID = os.environ.get("QWEN_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-Base")
WARMUP_WAV = "/app/warmup.wav"

# ai-lab speaks ISO codes everywhere; qwen-tts wants language names. Keeping the
# translation here means the gateway stays consistent with its other backends.
LANGUAGES = {
    "zh": "Chinese", "en": "English", "ja": "Japanese", "ko": "Korean",
    "de": "German", "fr": "French", "ru": "Russian", "pt": "Portuguese",
    "es": "Spanish", "it": "Italian",
}

log = logging.getLogger("qwen-tts-server")
state: dict = {"model": None}


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("loading %s", MODEL_ID)
    model = Qwen3TTSModel.from_pretrained(
        MODEL_ID,
        device_map="cuda:0",
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
    )
    # The model itself is already usable at this point — assign it before the
    # warmup so a warmup failure degrades to "first real request pays the
    # Triton compile" instead of aborting startup entirely.
    state["model"] = model
    try:
        # Triton compiles its CUDA shim on first use. Doing that here rather than on
        # the first real request keeps the compile off a held GPU lease. The warmup
        # reference is noise, so the audio is garbage — only the code path matters.
        model.generate_voice_clone(
            text="Проверка.", language="Russian",
            ref_audio=WARMUP_WAV, ref_text="Проверка связи.",
        )
        log.info("model loaded and warmed up")
    except Exception:
        # Warmup is an optimization, not a precondition. If it raises here and
        # this is left unguarded, the exception escapes lifespan, uvicorn aborts
        # startup, and the container exits — manager.ts then burns its healthz
        # polling window and stops the container, forever, for every qwen job,
        # even though the model loaded fine and would have served requests.
        log.exception("warmup failed; first real request will pay the Triton compile")
    yield
    state["model"] = None


app = FastAPI(lifespan=lifespan)


class TtsRequest(BaseModel):
    text: str
    reference_audio_path: str
    reference_text: str
    language: str = "ru"


@app.get("/healthz")
async def healthz():
    # The model loads inside lifespan, so uvicorn does not accept connections
    # until it is ready. A reachable /healthz therefore already implies loaded.
    loaded = state["model"] is not None
    return JSONResponse({"ok": loaded, "model_loaded": loaded}, status_code=200 if loaded else 503)


# Deliberately a plain `def`, not `async def`: generate_voice_clone is a
# multi-minute blocking CUDA call. Starlette dispatches sync route handlers to
# its threadpool, which keeps the event loop free (e.g. /healthz stays
# responsive); an `async def` here would run it inline and freeze the loop for
# the whole request.
@app.post("/v1/tts")
def tts(req: TtsRequest):
    language = LANGUAGES.get(req.language.lower())
    if language is None:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported language {req.language!r}. Supported: {sorted(LANGUAGES)}",
        )
    if not os.path.exists(req.reference_audio_path):
        raise HTTPException(status_code=400, detail=f"Reference audio not found: {req.reference_audio_path}")

    # The model cannot emit more than HARD_MAX_TOKENS, so a text needing more speech
    # than that never converges — it runs to the ceiling on every attempt, which is
    # what took out two jobs on 2026-08-17 (3952 and 3711 chars, four doomed
    # attempts, ~24 min of GPU). Cut it into pieces that fit before generating.
    chunks = split_for_synthesis(req.text)
    if not chunks:
        raise HTTPException(status_code=400, detail="Text is empty")
    if len(chunks) > 1:
        log.info("text of %d chars split into %d chunks", len(req.text), len(chunks))

    pieces = []
    sr = None
    for index, chunk in enumerate(chunks, start=1):
        # Without max_new_tokens the library applies its own 2048-token default —
        # ~164 s of audio, measured at >13 min of GPU time on this card. Generation
        # is sampled, so any request can lose the lottery and never emit EOS; two
        # production jobs did on 2026-08-09 (reproduced here at roughly 1 in 10,
        # including on a five-character text with a correct reference). The input
        # cannot be cleaned to avoid it — it can only be bounded.
        budget = token_budget(chunk)
        wavs, sr = state["model"].generate_voice_clone(
            text=chunk,
            language=language,
            ref_audio=req.reference_audio_path,
            ref_text=req.reference_text,
            max_new_tokens=budget,
        )

        audio_seconds = len(wavs[0]) / float(sr)
        if hit_ceiling(audio_seconds, budget):
            # Cut at the ceiling rather than at EOS: the audio is truncated babble,
            # not speech. Fail loudly instead of returning it — a caller cannot tell
            # a runaway from a real utterance by looking at the wav.
            #
            # Now that every chunk sits far below the ceiling, reaching it really does
            # mean the sampling lottery was lost, so the retry advice below is honest
            # again and the gateway's 503 classification is the right one.
            log.warning(
                "chunk %d/%d hit its %d-token ceiling (%.2fs of audio) for %d chars",
                index, len(chunks), budget, audio_seconds, len(chunk),
            )
            raise HTTPException(
                status_code=500,
                detail=(
                    f"Generation did not converge within {budget} tokens "
                    f"({budget_seconds(budget):.1f}s of audio) for chunk {index}/{len(chunks)} "
                    f"of {len(chunk)} characters. "
                    "Sampling failed to emit an end token; retrying usually succeeds."
                ),
            )

        pieces.append(wavs[0])

    audio = join_chunks(pieces, sr)
    log.info("synthesized %.2fs of audio from %d chunk(s) for %d chars",
             len(audio) / float(sr), len(chunks), len(req.text))
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV")
    return Response(content=buf.getvalue(), media_type="audio/wav")
