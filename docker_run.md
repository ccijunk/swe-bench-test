# SWE-bench Docker Run Guide

## Build

```bash
cd /home/laeq/code/swe-bench/opencode
docker build -f swebench/Dockerfile -t swebench-test .
```

docker build -t swebench-test .

## Run

### Option 1: Mount local directory (recommended for development)

Mount the local `./` to `/app/swebench` so container writes directly to host filesystem. No need to rebuild for code changes, and results appear directly on host.

```bash
docker run -v $(pwd):/app/swebench --env-file .env swebench-test
```

Results will be at `./swebench/results/` on host.

### Option 2: Direct environment variable injection

```bash
docker run -e DASHSCOPE_API_KEY=sk-your-dashscope-key swebench-test
```

### Option 3: Use .env file

1. Create `.env` file:
```bash
echo "DASHSCOPE_API_KEY=sk-your-dashscope-key" > swebench/.env
```

2. Run with --env-file:
```bash
docker run --env-file swebench/.env swebench-test
```

## Run with custom parameters

Override default model, instances, timeout:

```bash
docker run -e DASHSCOPE_API_KEY=sk-your-key \
  -e MODEL=alibaba-cn/glm-5 \
  -e INSTANCES=django__django-11039 \
  -e TIMEOUT=900 \
  -e CONCURRENCY=2 \
  swebench-test
```

## Output

Results are saved to:
- `swebench/results/<run-id>/predictions.jsonl`
- `swebench/results/<run-id>/report.json`
- `swebench/results/<run-id>/logs/`

With volume mount (`-v`), results appear directly on host. Without mount, copy from container:
```bash
docker cp <container-id>:/app/swebench/results ./results
```