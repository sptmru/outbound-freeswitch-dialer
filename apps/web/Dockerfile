FROM node:22-bookworm-slim AS build

WORKDIR /app

ARG VITE_API_BASE_URL=/api
ARG VITE_SIP_DIAGNOSTICS=false
ARG VITE_AGENT_ACCENT_CONVERSION=false
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
ENV VITE_SIP_DIAGNOSTICS=${VITE_SIP_DIAGNOSTICS}
ENV VITE_AGENT_ACCENT_CONVERSION=${VITE_AGENT_ACCENT_CONVERSION}

COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/web/package.json apps/web/package.json

RUN npm ci

COPY packages/shared packages/shared
COPY apps/web apps/web
COPY tests/fixtures/inbound/controls.mjs tests/fixtures/inbound/controls.d.mts tests/fixtures/inbound/

RUN if [ "${VITE_AGENT_ACCENT_CONVERSION}" != "true" ]; then \
      rm -rf apps/web/public/krisp; \
    elif [ -d apps/web/public/krisp ]; then \
      chmod -R a+rX apps/web/public/krisp; \
    fi

RUN npm run build --workspace @outbound-dialer/shared
RUN npm run build --workspace @outbound-dialer/web

FROM nginx:1.27-alpine AS runtime

COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html

EXPOSE 80
