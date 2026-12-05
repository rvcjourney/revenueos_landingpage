# Local test image for the standalone site builder (server/gen/run-generate.js).
# Not the production server — see docker-compose.yml at the repo root.
FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

WORKDIR /app/gen
ENTRYPOINT ["node", "run-generate.js"]
