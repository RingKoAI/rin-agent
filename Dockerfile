FROM oven/bun:1-debian AS builder

WORKDIR /app

RUN bun add -g pnpm@12.21.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY patches ./patches
COPY packages ./packages

RUN pnpm install --frozen-lockfile
RUN pnpm run build

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git curl bash ripgrep \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/dist/rin /usr/local/bin/rin
RUN chmod +x /usr/local/bin/rin

RUN groupadd --gid 1000 rin \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash rin \
  && mkdir -p /home/rin/.rin /workspace \
  && chown -R rin:rin /home/rin/.rin /workspace

ENV RIN_HOME=/home/rin/.rin
WORKDIR /workspace
USER rin

ENTRYPOINT ["rin"]
CMD ["--help"]
