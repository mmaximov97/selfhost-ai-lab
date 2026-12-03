# STT Transcription Workflow

## Sync vs Async

**Sync endpoint** (`POST /v1/audio/transcriptions`) requires speaches to already be listed in `active_backends` by model-manager AND will time out on files longer than ~3–4 minutes. Use only for short clips.

**Async endpoint** (`POST /v1/audio/transcriptions/async`) is the correct approach for all real-world transcription. It:
1. Saves the uploaded file to the server's uploads directory
2. Creates a job in the database
3. Returns a job ID immediately (HTTP 202)
4. The worker picks it up, triggers model-manager to activate speaches, and processes it
5. Poll `GET /v1/jobs/{id}` for `status: succeeded` and the transcript in `result.text` (status moves `queued → running → succeeded | failed`)

## Audio Preparation

Extract audio from video before uploading — reduces 300MB MP4 → ~30MB WAV:

```bash
ffmpeg -i input.mp4 -vn -acodec pcm_s16le -ar 16000 -ac 1 output.wav
```

16 kHz mono PCM is optimal for Whisper (its native sample rate).

## Batch Transcription Script

See `scripts/batch-transcribe.sh` for the full batch pipeline:
- Extracts audio with ffmpeg
- Uploads via async endpoint
- Polls until complete
- Saves transcript to `~/transcripts/onboarding/`
- Skips files already transcribed (idempotent)

## Model-Manager Activation

If speaches is not active, activate it manually:

```bash
curl -s -X POST http://your-server:8090/activate \
  -H "Content-Type: application/json" \
  -d '{"backend":"speaches"}'
```

Or check status:

```bash
curl -s http://your-server:8090/status
```

Note: model-manager port `8090` is only accessible from within the Docker network or the server itself.

## Transcription Speed

On GTX 1660 6GB with `faster-whisper-large-v3`:
- ~1.5–2× real-time (28 min audio ≈ 15–20 min to transcribe)
- Files queue sequentially (GPU is exclusive — constrained_gpu profile)
