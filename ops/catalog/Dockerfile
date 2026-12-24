# 文書から本文を取り出すだけのイメージ。動かすときはネットワークを切る（config.example.json の extract_command）。
FROM python:3.12-slim
COPY requirements.txt requirements-ocr.txt /app/
# antlr4-python3-runtime（設定の読み込みに使う）だけは配布物がソースしか無い
RUN pip install --no-cache-dir --only-binary :all: -r /app/requirements.txt \
 && pip install --no-cache-dir --only-binary :all: --no-binary antlr4-python3-runtime --no-deps -r /app/requirements-ocr.txt
COPY --chmod=0644 extract_worker.py /app/extract_worker.py
ENV PYTHONDONTWRITEBYTECODE=1
# 動かすときは --user でバックアップの持ち主に合わせる。付け忘れても root では動かない
USER nobody
ENTRYPOINT ["python", "-I", "/app/extract_worker.py"]
