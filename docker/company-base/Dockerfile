# 每家公司容器的基礎映像檔
# 建置：npm run docker:build-image（= docker build -t pixel-ai-office/company-base:dev docker/company-base）
#
# 容器裡：
#   /workspace                          綁定主機的 <資料目錄>/companies/<id>/workspace
#   /home/node                          這家公司自己的 volume（容器裡的 ~/.claude 等記憶屬於這家公司）
#   /home/node/.claude/.credentials.json  主機上的單一憑證檔，唯讀掛進來（絕不掛整個 ~/.claude/）
FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git bash ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# TODO(#63 agent 執行層)：安裝 Claude Code / Claude Agent SDK，例如
# RUN npm install -g @anthropic-ai/claude-code
# 版本要固定，並確認唯讀憑證檔下的登入與權杖更新行為。

# 先建立 ~/.claude，讓第一次掛上 volume 時目錄擁有者是 node
RUN mkdir -p /home/node/.claude /workspace \
  && chown -R node:node /home/node /workspace

USER node
WORKDIR /workspace
ENV HOME=/home/node

LABEL pixel-ai-office.managed="true" \
  org.opencontainers.image.title="pixel-ai-office company base" \
  org.opencontainers.image.description="像素辦公室 AI 工作平台：每家公司的隔離環境"

# 容器保持開著，agent 之後用 docker exec 進來做事
CMD ["sleep", "infinity"]
