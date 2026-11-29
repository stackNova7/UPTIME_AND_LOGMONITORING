# One Dockerfile for both services. Build with --build-arg APP=api or APP=worker.
FROM node:22-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:22-slim AS runtime
ARG APP
ENV NODE_ENV=production PNPM_HOME=/pnpm PATH=/pnpm:$PATH APP=${APP}
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/db/package.json packages/db/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
# The lockfile covers every workspace package, so web's manifest must be present even though
# --filter keeps its dependencies out of this image.
COPY apps/web/package.json apps/web/
COPY packages/log-client/package.json packages/log-client/
RUN pnpm install --prod --frozen-lockfile --filter "@upm/${APP}..."
COPY --from=build /repo/packages/db/dist packages/db/dist
COPY --from=build /repo/packages/db/migrations packages/db/migrations
COPY --from=build /repo/apps/${APP}/dist apps/${APP}/dist
# Non-root user shipped with the node image.
USER node
CMD ["sh", "-c", "exec node apps/${APP}/dist/$([ \"$APP\" = api ] && echo server.js || echo main.js)"]
