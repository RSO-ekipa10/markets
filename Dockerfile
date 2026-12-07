# Three stages on one base image: the build, the production dependencies, and the runtime image that takes only what it
# runs (dependencies, compiled code, SQL migrations) as the unprivileged user of the base image.

FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS base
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
COPY --from=production-modules /app/node_modules ./node_modules
COPY --from=compile /app/dist ./dist
COPY migrations ./migrations
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
