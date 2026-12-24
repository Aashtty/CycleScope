FROM debian:trixie-slim AS llvm
RUN apt-get update && apt-get install -y --no-install-recommends clang-19
RUN set -eu; \
    mkdir -p /image/bin; \
    cp -L /usr/bin/clang-19 /image/bin/clang; \
    ldd /usr/bin/clang-19 | awk '/=> \// { print $3 } $1 ~ /^\// { print $1 }' | sort -u > /tmp/clang-libs; \
    while IFS= read -r library; do cp --parents -L "$library" /image; done < /tmp/clang-libs

FROM golang:1.24-alpine AS build
WORKDIR /src
COPY main.go .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /smoke main.go

FROM llvm AS inventory
COPY --from=build /smoke /image/bin/smoke
RUN du -sb /image | cut -f1 > /image/bundle-bytes && \
    test "$(cat /image/bundle-bytes)" -lt 250000000 && \
    printf 'Clang smoke image payload: %s bytes\n' "$(cat /image/bundle-bytes)"

FROM scratch
COPY --from=inventory /image /
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/bin/smoke"]
