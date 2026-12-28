# Linux 测试环境：Ubuntu 26.04 + code-server 4.151.0
# 构建（在项目根目录执行，构建上下文为 dev/）：
#   docker build -f dev/linux/Dockerfile -t runfold-ubuntu26 dev
# 运行（映射到本机 41881，局域网开放，密码 123）：
#   docker run -d --name runfold-ubuntu26 -p 41881:8080 \
#     --mount "type=bind,source=${PWD}/release,target=/mnt/release,readonly" \
#     runfold-ubuntu26
#
# 可选：挂载 release 目录后，entrypoint 会在启动时把最新的 runfold-*.vsix 安装到测试环境。

FROM ubuntu:26.04

ARG CODE_SERVER_VERSION=4.151.0
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git openssl \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz" \
        | tar -xz -C /opt \
    && mv "/opt/code-server-${CODE_SERVER_VERSION}-linux-amd64" /opt/code-server \
    && ln -s /opt/code-server/bin/code-server /usr/local/bin/code-server

RUN useradd --create-home --uid 1001 --shell /bin/bash coder \
    && mkdir -p /home/coder/.config/code-server /home/coder/.local/share/code-server \
    && printf 'bind-addr: 0.0.0.0:8080\nauth: password\npassword: "123"\ncert: false\n' \
        > /home/coder/.config/code-server/config.yaml \
    && chown -R coder:coder /home/coder

COPY linux/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENV HOME=/home/coder
USER coder
WORKDIR /home/coder

EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
