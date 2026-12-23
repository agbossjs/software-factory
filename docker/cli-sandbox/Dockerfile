# The image a delegated session runs in under `isolation: container` (software-factory#7).
# It holds the vendor CLIs under their own names and nothing of yours: no login, no key, no
# SSH config. The session never gets a credential either: the factory points the CLI at a
# model proxy (ANTHROPIC_BASE_URL / OPENAI_BASE_URL) with a per-run token, and the proxy, in
# a container of its own, holds the real key.
#
#   docker build -t software-factory-cli:local \
#     --build-arg CLAUDE_CODE_VERSION=<x.y.z> --build-arg CODEX_VERSION=<x.y.z> docker/cli-sandbox
#
# The versions are required on purpose: what runs your sessions is a version you chose. The base
# image is pinned by digest. agy is not supported in a sandbox (it cannot be fronted by the proxy).
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
RUN test -n "$CLAUDE_CODE_VERSION" && test -n "$CODEX_VERSION" \
  && npm install --global --no-fund --no-audit \
    "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force
USER node
WORKDIR /tmp
