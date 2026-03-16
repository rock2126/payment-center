# 网络问题无法下载可以改为阿里云镜像
FROM registry.cn-hangzhou.aliyuncs.com/bladex-repo/alpine-java:openjdk17_cn_slim
# FROM bladex/alpine-java:openjdk17_cn_slim

LABEL maintainer="trade@gmial.com"

RUN mkdir -p /trade/solana

WORKDIR /trade/solana

EXPOSE 8090

ENTRYPOINT ["java", "--add-opens", "java.base/java.lang=ALL-UNNAMED", "--add-opens", "java.base/java.lang.reflect=ALL-UNNAMED", "-Djava.security.egd=file:/dev/./urandom", "-jar", "/data/trade-solana.jar"]

CMD ["--spring.profiles.active=test"]
