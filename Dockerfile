FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive

# Use Tsinghua APT mirror (Ubuntu 22.04)
RUN sed -i 's/archive.ubuntu.com/mirrors.tuna.tsinghua.edu.cn/g' /etc/apt/sources.list

RUN apt-get update && apt-get install -y \
    curl \
    git \
    python3 \
    python3-pip \
    nodejs \
    npm \
    jq \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# Configure pip to use Tsinghua mirror
RUN python3 -m pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple

# Configure npm to use npmmirror (China mirror)
RUN npm config set registry https://registry.npmmirror.com

# Install bun (requires unzip)
RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:$PATH"

# Install opencode (npm package) – now using China mirror automatically
# RUN npm install -g @anomaly/opencode || true
RUN curl -fsSL https://opencode.ai/install | bash
ENV PATH="/root/.opencode/bin:$PATH"

WORKDIR /app

COPY ./ ./swebench/

RUN mkdir -p /root/.local/share/opencode /root/.config/opencode
RUN chmod +x ./swebench/entrypoint.sh

# Install swebench for evaluation harness
RUN python3 -m pip install swebench

ENTRYPOINT ["./swebench/entrypoint.sh"]