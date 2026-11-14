# Use the frontend bundled with the reviewed BuildKit installation.
FROM nvidia/cuda@sha256:2c8193530ecc423e0f123d0c85b68a15d1395adcddabfc943e2523dbfde172e1 AS runtime
WORKDIR /opt/qwen
ENV PYTHONDONTWRITEBYTECODE=1
COPY cpython-linux.tar.gz requirements.linux-x86_64.lock runtime.sha256 ./
RUN --network=none --mount=type=bind,source=host-wheelhouse,target=/wheelhouse \
    sha256sum --check --strict runtime.sha256 && \
    mkdir python && tar -xzf cpython-linux.tar.gz -C python && \
    python/python/bin/python3.11 -m venv venv && \
    venv/bin/python -m pip --isolated --disable-pip-version-check install \
      --no-index --find-links /wheelhouse --only-binary=:all: --require-hashes --no-cache-dir \
      -r requirements.linux-x86_64.lock && \
    venv/bin/python -m pip --isolated check && \
    venv/bin/python -m pip --isolated list --format=json > dependency-inventory.json && \
    rm cpython-linux.tar.gz

FROM nvidia/cuda@sha256:2c8193530ecc423e0f123d0c85b68a15d1395adcddabfc943e2523dbfde172e1
WORKDIR /opt/qwen
COPY --from=runtime /opt/qwen /opt/qwen
COPY model/ /opt/qwen/model/
COPY model-manifest.json generation_guard.py worker.py image_worker.py ./
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 HOME=/tmp PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
RUN --network=none venv/bin/python -B image_worker.py --check
ENTRYPOINT ["/opt/qwen/venv/bin/python", "-B", "/opt/qwen/image_worker.py"]
