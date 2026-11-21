# 每家公司容器的基礎映像檔（選用環境 python／postgres／cpp 的變體見 docker/company-env/Dockerfile）
# 建置：npm run docker:build-image
#   （先建 shared 與 agent-runner，再以「專案根目錄」為建置目錄：
#     docker build -f docker/company-base/Dockerfile -t pixel-ai-office/company-base:dev .）
#   建置目錄只會送進 .dockerignore 允許的檔案：agent-runner 與 shared 的 package.json、dist/、config/defaults/prompts/
#
# 容器裡：
#   /workspace                 綁定主機的 <資料目錄>/companies/<id>/workspace
#   /home/node                 這家公司自己的 volume（容器裡的 ~/.claude 等記憶屬於這家公司）
#   /opt/agent-runner          agent-runner（平台用 docker exec -i 啟動，每件工作開一個全新對話）
#   /opt/agent-runner/prompts  部門工作說明的預設版本（參考用，#65）
#   /opt/ms-playwright         Playwright 的 Chromium（WITH_BROWSER=1 時，#65）
#   Claude 登入（PAO_CLAUDE_AUTH）：
#     none（預設）            不登入，只能跑 fake 模式
#     oauth-token-env         平台執行 docker exec 時用 -e CLAUDE_CODE_OAUTH_TOKEN 傳進來（值不在參數裡）
#     credentials-file-ro     主機單一憑證檔唯讀掛到 /home/node/.claude/.credentials.json（絕不掛整個 ~/.claude/）
FROM node:24-slim

# 驗證部門的瀏覽器自動操作與截圖（#65）：Playwright＋Chromium（headless shell）
#   WITH_BROWSER=1（預設）：安裝；映像檔大約多 400～500 MB（實測數字見 docs/06_部門說明.md）
#   WITH_BROWSER=0：不裝（映像檔較小；驗證部門就不能截圖、比對畫面）
#   docker build --build-arg WITH_BROWSER=0 ...
ARG WITH_BROWSER=1
ARG PLAYWRIGHT_VERSION=1.65.1

# procps：取消工作時，平台用 pkill 找出這件工作的 runner（主機端的 docker exec 斷線，容器裡的程序不一定會結束）
# 看板 #103（docs/20_容器環境說明.md）基礎環境多裝的：
#   make、g++、python3：npm 套件要編原生模組（node-gyp）時用；python3 沒有 pip／venv，不是給 Python 專案用的
#   iproute2（ss）、net-tools（netstat）：看哪個連接埠有人在聽
#   jq：處理 JSON
# Python 專案、PostgreSQL、CMake 是「選用環境」，在 docker/company-env/Dockerfile（以這個映像檔為底的變體）
RUN apt-get update \
  && apt-get install -y --no-install-recommends git bash ca-certificates curl procps \
    make g++ python3 iproute2 net-tools jq \
  && rm -rf /var/lib/apt/lists/*

# git 的系統設定（整合試跑 #70）：
#   safe.directory：/workspace 是主機綁定的資料夾，在 Docker Desktop（Windows）上擁有者是 root、
#     agent 是 node 使用者，不設的話 git 一律回「dubious ownership」
#   user.name／user.email：容器裡沒有 git 身分，開發部門 commit 會失敗（agent 只好每次用 -c 臨時設）
#   init.defaultBranch：主線一律叫 main（平台開公司時也會用 main 初始化工作區）
RUN git config --system --add safe.directory /workspace \
  && git config --system user.name "Pixel AI Office agent" \
  && git config --system user.email "agent@pixel-ai-office.invalid" \
  && git config --system init.defaultBranch main

# Claude Code（版本固定；容器裡不自動更新，要升級就改這裡重建映像檔）
# 只安裝、不登入（使用者決定先不登入，見 docs/04_agent執行層說明.md）
ENV DISABLE_AUTOUPDATER=1
RUN npm install -g @anthropic-ai/claude-code@2.1.327 --no-audit --no-fund \
  && npm cache clean --force

# Playwright：裝在全域（指令 `playwright`），瀏覽器放 /opt/ms-playwright（node 使用者可讀）；
# NODE_PATH 讓驗證部門寫的腳本可以直接 require('playwright')
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
  NODE_PATH=/usr/local/lib/node_modules
RUN if [ "$WITH_BROWSER" = "1" ]; then \
    npm install -g "playwright@${PLAYWRIGHT_VERSION}" --no-audit --no-fund \
    && playwright install --with-deps --only-shell chromium \
    && chmod -R a+rX /opt/ms-playwright \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*; \
  else \
    echo "WITH_BROWSER=0：不安裝 Playwright 與 Chromium"; \
  fi

# agent-runner：Claude Agent SDK（版本固定，見 agent-runner/package.json）＋ zod
WORKDIR /opt/agent-runner
COPY agent-runner/package.json ./package.json
# devDependencies 只有 monorepo 裡的 @pixel-ai-office/shared（npm 上沒有），改成下面直接複製 dist
RUN npm pkg delete devDependencies \
  && npm install --omit=dev --no-audit --no-fund \
  && npm cache clean --force
COPY shared/package.json node_modules/@pixel-ai-office/shared/package.json
COPY shared/dist node_modules/@pixel-ai-office/shared/dist
COPY agent-runner/dist ./dist
# 部門工作說明的預設版本（參考用）：實際執行時用的是平台從「公司自己的設定資料夾」讀出、
# 隨工作內容（stdin）送進來的版本，公司各自改過的說明不用重建映像檔
COPY config/defaults/prompts ./prompts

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
