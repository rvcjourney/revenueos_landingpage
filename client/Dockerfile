# Builds the UI and serves it with nginx, which also forwards /api to the
# server container — one port (3004) for the whole app. See docker-compose.yml.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# VITE_* values are baked into the build (docker-compose.yml passes them
# from the root .env as build args).
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ARG VITE_CREDITS_ENABLED=false
ARG VITE_PSEO_ENABLED=false
RUN npx vite build

FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
