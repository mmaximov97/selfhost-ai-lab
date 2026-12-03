# speaches with local fixes — see patch.py for what and why.
FROM ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cuda
COPY patch.py /tmp/ai-lab-patch.py
RUN /home/ubuntu/speaches/.venv/bin/python /tmp/ai-lab-patch.py \
 && /home/ubuntu/speaches/.venv/bin/python -m py_compile \
      /home/ubuntu/speaches/src/speaches/executors/whisper.py \
      /home/ubuntu/speaches/src/speaches/routers/stt.py
