# syntax=docker/dockerfile:1

# ---- build stage: install all deps and compile TypeScript ----
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- runtime stage: production deps + compiled output only ----
FROM node:22-slim
ENV NODE_ENV=production \
    PORT=8080 \
    FUNCTION_TARGET=lookerDiag \
    FUNCTION_SIGNATURE_TYPE=http
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# catalog.json is read at runtime from the directory above dist/
COPY catalog.json ./

# Local mode (STATE_BACKEND=file) keeps watermarks here; mount a volume to persist them
RUN mkdir /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 8080
# package.json "main" (dist/index.js) is the function source; the target is set via FUNCTION_TARGET
CMD ["node_modules/.bin/functions-framework"]
