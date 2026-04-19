# SWE-bench Docker Run Guide

## Build

```bash
cd /home/laeq/code/swe-bench/swebench-test
docker build -t swebench-test .
```

Note: Building the image installs the `swebench` Python package, which is required for Docker-based evaluation.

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

### Evaluation Parameters

```bash
# Run with evaluation enabled (requires swebench package)
docker run -e DASHSCOPE_API_KEY=sk-your-key \
  -e MODEL=alibaba-cn/glm-5 \
  -e EVALUATE=true \
  swebench-test

# Evaluation method: python (runs in container) or docker (not recommended for nested Docker)
docker run -e DASHSCOPE_API_KEY=sk-your-key \
  -e EVALUATE=true \
  -e EVAL_METHOD=python \
  swebench-test
```

| Environment Variable | Description | Default |
|---------------------|-------------|---------|
| `EVALUATE` | Run evaluation after patch generation | false |
| `EVAL_METHOD` | Evaluation method: python (runs inside container) | python |

**Note:** Docker evaluation method runs inside the container using the `swebench` Python package installed during build.

## Output

Results are saved to:
- `swebench/results/<run-id>/predictions.jsonl` - Generated patches
- `swebench/results/<run-id>/report.json` - Statistics (runner + evaluation if enabled)
- `swebench/results/<run-id>/logs/` - Per-instance runner logs
- `swebench/results/<run-id>/evaluation.json` - (if EVALUATE=true) Evaluation results
- `swebench/results/<run-id>/eval_logs/` - (if EVALUATE=true) Evaluation logs

With volume mount (`-v`), results appear directly on host. Without mount, copy from container:
```bash
docker cp <container-id>:/app/swebench/results ./results
```