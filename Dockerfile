FROM debian:trixie-slim AS native
RUN apt-get update && apt-get install -y --no-install-recommends clang-19 llvm-19-dev g++ make
WORKDIR /src
COPY Makefile .
COPY engine/ engine/
COPY compiler/cycle/ compiler/cycle/
RUN make out/cyclescope out/cyclescope-lower LLVM_CONFIG=llvm-config-19 LLVM_RPATH= && \
    mkdir -p /image/bin && \
    cp -L /usr/bin/clang-19 /image/bin/clang && \
    cp out/cyclescope out/cyclescope-lower /image/bin/ && \
    strip /image/bin/cyclescope /image/bin/cyclescope-lower && \
    arch="$(c++ -print-multiarch)" && mkdir -p "/image/lib/$arch" && \
    ldd /usr/bin/clang-19 out/cyclescope out/cyclescope-lower | awk '/=> \// { print $3 } $1 ~ /^\// && $1 !~ /:$/ { print $1 }' | sort -u >/tmp/deps && \
    while IFS= read -r library; do \
      case "$library" in */ld-linux*) cp --parents -L "$library" /image ;; \
        *) cp -L "$library" "/image/lib/$arch/" ;; esac; \
    done </tmp/deps

FROM golang:1.24-alpine AS http
WORKDIR /src
COPY deploy/cycle/main.go .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /server main.go

FROM native AS inventory
COPY --from=http /server /image/bin/server
COPY web/ /image/app/web/
COPY samples/ /image/app/samples/
COPY docs/model.md docs/c-to-cycle.md /image/app/docs/
COPY compiler/closed-filesystem.json /image/app/
RUN du -sb /image | cut -f1 > /image/bundle-bytes && \
    printf 'CycleScope image payload: %s bytes\n' "$(cat /image/bundle-bytes)" && \
    test "$(cat /image/bundle-bytes)" -lt 250000000

FROM scratch
COPY --from=inventory /image /
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/bin/server"]
