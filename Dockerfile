# Three stages on one base image: the build, the production dependencies, and the runtime image that takes only what it
# runs (dependencies, compiled code, SQL migrations) as the unprivileged user of the base image.

FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS compile
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM base AS production-modules
RUN npm ci --omit=dev --ignore-scripts

FROM base AS runtime
ENV NODE_ENV=production
# The service runs on node alone: npm, npx, corepack and yarn stay out of the image that runs.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY --from=production-modules /app/node_modules ./node_modules
COPY --from=compile /app/dist ./dist
COPY migrations ./migrations
# The commit, given by the pipeline: the version in the traces. Last, so that a new one rebuilds no other layer.
ARG VERSION=""
ENV SERVICE_VERSION=$VERSION
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
