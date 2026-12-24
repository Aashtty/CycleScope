FROM node:24-trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends clang-19 llvm-19 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY compiler/*.mjs compiler/closed-filesystem.json ./compiler/
COPY lib/compiler-api.mjs ./lib/
ENV CLANG=clang-19 LLVM_MCA=llvm-mca-19 HOST=0.0.0.0 PORT=4020
USER node
EXPOSE 4020
CMD ["node", "compiler/server.mjs"]
