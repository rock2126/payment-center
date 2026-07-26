# ── 非 root nginx（2026-07-26 安全加固）──────────────────────────────────────
# 原来是 `FROM nginx:1.26.3`，master 进程以 root 运行、监听 80/443。
# 换成官方非特权变体：镜像内已 `USER 101`（nginx），自带的 default.conf 监听 8080，
# 临时目录指向 /tmp，无需再加 USER 指令。
#
# ⚠️ 发布端口从 80 变成 8080 —— 前面的反向代理/ingress 必须跟着改（见报告的运维清单）。
# 443 不再 EXPOSE：非特权进程绑不了 443，且本镜像里从来没有证书，
# TLS 一直是在宿主 nginx（mullet-frontend/nginx.conf）上终结的。
FROM nginxinc/nginx-unprivileged:1.26.3

# nginx 非特权变体的 client_body/proxy 临时文件写在 /tmp
VOLUME /tmp

ENV LANG en_US.UTF-8

# 用 COPY 而不是 ADD：ADD 会对 dist 里的 tar 包做自动解压，不是这里想要的语义
COPY ./dist/ /usr/share/nginx/html/

EXPOSE 8080
