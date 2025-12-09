FROM bladex/alpine-java:openjdk17_cn_slim

LABEL maintainer="mars-betta@gmial.com"

RUN mkdir -p /trade

WORKDIR /trade

EXPOSE 8090

ENTRYPOINT ["java", "--add-opens", "java.base/java.lang=ALL-UNNAMED", "--add-opens", "java.base/java.lang.reflect=ALL-UNNAMED", "-Djava.security.egd=file:/dev/./urandom", "-jar", "/data/trade-solana.jar"]

CMD ["--spring.profiles.active=test"]
