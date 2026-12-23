# The image a delegated session runs in under `isolation: container` (software-factory#7).
# It holds the vendor CLIs under their own names and nothing of yours: no login, no key, no
# SSH config. The session gets its credential by name (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN,
# OPENAI_API_KEY, GEMINI_API_KEY, ...) from the factory's environment, and reaches only its
# model API through the egress proxy.
#
#   docker build -t software-factory-cli:local \
#     --build-arg CLAUDE_CODE_VERSION=<x.y.z> --build-arg CODEX_VERSION=<x.y.z> docker/cli-sandbox
#
# The versions are required on purpose: what runs your sessions is a version you chose.
# agy is not on npm: add it in an image of your own built FROM this one.
FROM node:24-slim
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
RUN test -n "$CLAUDE_CODE_VERSION" && test -n "$CODEX_VERSION" \
  && npm install --global --no-fund --no-audit \
    "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force
USER node
WORKDIR /tmp
