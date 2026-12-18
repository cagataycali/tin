FROM vllm/vllm-omni:cosmos3
RUN pip install --no-cache-dir pyarrow iopath
