FROM node:24-bookworm-slim
ARG NDC_VERSION=0.33.7
ARG WS_VERSION=8.18.0
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates iproute2 iptables procps \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/lab
RUN npm init -y \
  && npm install --no-audit --no-fund "node-datachannel@${NDC_VERSION}" "ws@${WS_VERSION}"
