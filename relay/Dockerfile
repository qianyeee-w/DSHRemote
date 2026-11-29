# Kite 中继（docs/relay-protocol.md）。最终镜像只有一个静态编译的文件，以非 root 用户运行。
#   docker build -t kite-relay .
# 部署方式见 README.md。

FROM golang:1.27.4-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/kite-relay ./cmd/kite-relay \
 && mkdir -p /out/data && chmod 700 /out/data

FROM scratch
COPY --from=build /out/kite-relay /kite-relay
COPY --from=build --chown=65532:65532 /out/data /data
USER 65532:65532
# 容器里监听 8443（非 root 用户），由 Docker 映射到对外的 443
ENV KITE_RELAY_LISTEN=:8443 \
    KITE_RELAY_PUBLIC_PORT=443 \
    KITE_RELAY_DATA=/data
EXPOSE 8443
VOLUME /data
ENTRYPOINT ["/kite-relay"]
CMD ["serve"]
