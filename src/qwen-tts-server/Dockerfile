# Full python:3.12, NOT -slim: Triton compiles a CUDA shim at runtime and needs
# Python.h plus a compiler present in the running container. A missing
# python3.12-dev is exactly what broke the first generation during the smoke test.
FROM python:3.12

RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# 3 s of noise as a warmup reference. Cloning it produces garbage audio, which is
# fine — the point is to force the Triton compile before the first real request.
RUN python -c "import numpy as np, soundfile as sf; \
sf.write('/app/warmup.wav', np.random.default_rng(0).normal(0, 0.05, 16000 * 3), 16000)"

COPY main.py token_budget.py text_chunks.py audio_join.py ./

# HuggingFace downloads hang on this network without HF_HUB_DISABLE_XET=1, verified during smoke test.
ENV HF_HOME=/models \
    HF_HUB_DISABLE_XET=1

EXPOSE 8100
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8100"]
