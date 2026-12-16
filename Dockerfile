# 基础镜像说明：服务器 docker daemon 配置了镜像加速器（registry-mirrors）。
# 加速器限流(429)时 build 拉 ubuntu:22.04 元数据失败，处理（任选）：
#   1. docker pull ubuntu:22.04 多试几次（429 是临时限流）
#   2. /etc/docker/daemon.json 配多个 mirror（见仓库 docs 或下方列表），systemctl restart docker
#   3. 应急直连：docker pull docker.m.daocloud.io/library/ubuntu:22.04
#      然后 docker tag docker.m.daocloud.io/library/ubuntu:22.04 ubuntu:22.04
# 候选加速器：docker.1ms.run / docker.m.daocloud.io / docker.1panel.live /
#            hub.rat.dev / docker.xuanyuan.me / dockerpull.org
FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    TZ=Asia/Shanghai

# apt 加超时重试；依次尝试多个国内 http 镜像，全部失败时打印 DNS/源诊断再退出。
# 注意1：ubuntu:22.04 基础镜像无 ca-certificates，https 源必握手失败，只能 http。
# 注意2：apt 2.4 索引全部失败时 apt-get update 也可能返回 0（只 W: 不 E:），
#        所以成功判定必须校验 InRelease 索引真的落盘，不能信退出码。
# 清华 TUNA 会对机房 IP 整站 403，不再使用。
RUN echo 'Acquire::http::Timeout "30";\nAcquire::https::Timeout "30";\nAcquire::Retries "3";\nAcquire::http::Pipeline-Depth "0";' > /etc/apt/apt.conf.d/99timeout \
    && ok=""; \
    for U in \
      http://mirrors.cloud.tencent.com/ubuntu/ \
      http://mirrors.aliyun.com/ubuntu/ \
      http://mirrors.ustc.edu.cn/ubuntu/ \
      http://mirrors.huaweicloud.com/ubuntu/ \
      http://mirrors.163.com/ubuntu/ \
    ; do \
      echo "===== apt mirror try: $U ====="; \
      rm -rf /var/lib/apt/lists/*; \
      printf 'deb %s jammy main restricted universe multiverse\ndeb %s jammy-updates main restricted universe multiverse\ndeb %s jammy-backports main restricted universe multiverse\ndeb %s jammy-security main restricted universe multiverse\n' "$U" "$U" "$U" "$U" > /etc/apt/sources.list; \
      apt-get update || true; \
      if ls /var/lib/apt/lists/*InRelease >/dev/null 2>&1; then ok="$U"; echo "===== mirror OK: $U ====="; break; fi; \
      echo "===== WARN: mirror failed: $U ====="; \
    done; \
    if [ -z "$ok" ]; then \
      echo '===== ALL APT MIRRORS FAILED - diagnostics ====='; \
      echo '--- sources.list ---'; cat /etc/apt/sources.list; \
      echo '--- resolv.conf ---'; cat /etc/resolv.conf; \
      getent hosts mirrors.aliyun.com || echo 'DNS FAIL: cannot resolve mirrors.aliyun.com'; \
      getent hosts mirrors.cloud.tencent.com || echo 'DNS FAIL: cannot resolve mirrors.cloud.tencent.com'; \
      exit 100; \
    fi; \
    echo "===== apt mirror in use: $ok =====" \
    && apt-get install -y --no-install-recommends \
      curl ca-certificates gnupg tzdata xz-utils \
      fonts-wqy-microhei fonts-noto-cjk fonts-droid-fallback \
      libreoffice-core libreoffice-calc libreoffice-common libreoffice-writer \
      tesseract-ocr tesseract-ocr-chi-sim poppler-utils \
    && apt-get purge -y --auto-remove libreoffice-help* libreoffice-l10n* 2>/dev/null \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man /usr/share/locale

# Node.js 20 从 npmmirror CDN 下载二进制包（绕过被墙的 deb.nodesource.com）
RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "x86_64" ]; then NODE_ARCH="x64"; elif [ "$ARCH" = "aarch64" ]; then NODE_ARCH="arm64"; fi && \
    curl -fsSL "https://cdn.npmmirror.com/binaries/node/v20.18.0/node-v20.18.0-linux-${NODE_ARCH}.tar.xz" | tar -xJ -C /usr/local --strip-components=1 && \
    node -v && npm -v

WORKDIR /app

COPY package*.json ./

# 镜像内一场 npm ci（npmmirror + 超时/重试，国内网络下失败即带 [ERROR] 退出，不再 2000s 卡死）
# 探针已实锤：宿主预装+bind 在无 node 的 Ubuntu 上只产出空目录 → 镜像依赖层被压成空 → app 无限 Restart(1)
# 所以依赖必须/只能 ci 在镜像内这一层。
# --omit=optional：跳过 canvas（pdfjs-dist 的可选渲染依赖）——其 install 脚本要从 GitHub Releases
# 下载预编译二进制，国内服务器连不上会永久卡死；服务端只用 pdfjs 做静态文件/文本提取，不需要 canvas。
RUN npm config set registry https://registry.npmmirror.com \
    && npm config set fetch-timeout 300000 \
    && npm config set fetch-retries 3 \
    && npm config set fetch-retry-mintimeout 20000 \
    && npm config set fetch-retry-maxtimeout 120000 \
    && npm ci --omit=dev --omit=optional --no-audit --no-fund

COPY . .

RUN mkdir -p /app/uploads /app/backups && chown -R 1000:1000 /app

USER 1000:1000
EXPOSE 3000
CMD ["node", "server.js"]
