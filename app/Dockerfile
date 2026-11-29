# Node 22: Next 16 wants 20.9 or later, and Node 20 left support in April 2026.
FROM node:22-bookworm-slim AS build
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json next.config.mjs next-env.d.ts ./
COPY tailwind.config.ts postcss.config.js components.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
# `npm run build` is `next build --webpack`: Turbopack, the default of
# Next 16, would ignore the `webpack()` hook of next.config.mjs.
RUN npm run build


FROM node:22-bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/next.config.mjs ./
COPY --from=build /app/package.json ./
COPY --from=build /app/src ./src

ENV NODE_ENV=production
ENV TIMON_HOME=/data/.timon
# The image is meant to run behind a published port: listen on every interface
# inside the container. Outside Docker, leave HOSTNAME_BIND unset for loopback.
ENV HOSTNAME_BIND=0.0.0.0
EXPOSE 3100
CMD ["npx", "tsx", "src/server.ts"]
