# 公司容器的「選用環境」變體（看板 #103，docs/20_容器環境說明.md）
#
# 以基礎映像檔為底，照建置參數多裝東西；一組環境一個標籤，例如
#   pixel-ai-office/company-base:dev-python            只多 Python
#   pixel-ai-office/company-base:dev-python-postgres   Python＋PostgreSQL
# 平台第一次有公司用到某一組時才建（伺服器自己跑 docker build）；也可以事先建：
#   npm run docker:build-envs                 三個單一環境各建一個
#   npm run docker:build-envs -- python+postgres cpp
# 建置目錄是這個資料夾（docker/company-env），只有啟動腳本，不含任何專案檔案。
ARG BASE_IMAGE=pixel-ai-office/company-base:dev
FROM ${BASE_IMAGE}

ARG WITH_PYTHON=0
ARG WITH_POSTGRES=0
ARG WITH_CPP=0

USER root

# python：pip、venv、標頭檔（編 C 擴充套件用）＋ uv。系統的 Python 受 PEP 668 保護，agent 要在 venv 裡裝套件
# cpp：cmake、ninja（g++、make 基礎映像檔已經有）
# postgres：Debian 的 postgresql（伺服器＋用戶端）。先裝 postgresql-common 並關掉「自動建立 main 叢集」，
#   這樣映像檔裡不會有 root／postgres 使用者的資料庫；資料庫由 pao-pg-ensure 以 node 使用者建在家目錄 volume
RUN set -eux; \
  export DEBIAN_FRONTEND=noninteractive; \
  pkgs=""; \
  if [ "$WITH_PYTHON" = "1" ]; then pkgs="$pkgs python3-pip python3-venv python3-dev"; fi; \
  if [ "$WITH_CPP" = "1" ]; then pkgs="$pkgs cmake ninja-build"; fi; \
  apt-get update; \
  if [ "$WITH_POSTGRES" = "1" ]; then \
    apt-get install -y --no-install-recommends postgresql-common; \
    sed -ri 's/^#?(create_main_cluster)\s*=.*$/\1 = false/' /etc/postgresql-common/createcluster.conf; \
    grep -q '^create_main_cluster = false' /etc/postgresql-common/createcluster.conf; \
    pkgs="$pkgs postgresql postgresql-client"; \
  fi; \
  if [ -n "$pkgs" ]; then apt-get install -y --no-install-recommends $pkgs; fi; \
  if [ "$WITH_PYTHON" = "1" ]; then \
    python3 -m pip install --no-cache-dir --break-system-packages --root-user-action=ignore uv; \
    uv --version; \
  fi; \
  if [ "$WITH_POSTGRES" = "1" ]; then \
    for b in /usr/lib/postgresql/*/bin/*; do ln -sf "$b" "/usr/local/bin/$(basename "$b")"; done; \
    postgres --version; \
  fi; \
  rm -rf /var/lib/apt/lists/*

# 啟動腳本（每個變體都放；沒有裝 PostgreSQL 的變體裡 pao-pg-ensure 什麼都不做）
COPY --chmod=755 pao-env-start pao-pg-ensure pao-pg-drop-run /usr/local/bin/
# 在 Windows 上 checkout 時換行可能被換成 CRLF（.gitattributes 已經指定 LF，這裡再保險一次）
RUN sed -i 's/\r$//' /usr/local/bin/pao-env-start /usr/local/bin/pao-pg-ensure /usr/local/bin/pao-pg-drop-run

USER node
WORKDIR /workspace
ENV PIP_DISABLE_PIP_VERSION_CHECK=1

# 容器啟動時：有 PostgreSQL 就以 node 使用者啟動（不需要 root），然後保持開著
CMD ["pao-env-start"]
