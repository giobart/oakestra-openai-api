# syntax=docker/dockerfile:1
#
# @oakestra/* comes from GitHub Packages and needs a token. Pass it as a build secret so it stays
# out of the image:
#
#   NODE_AUTH_TOKEN=$(gh auth token) docker buildx build --secret id=NODE_AUTH_TOKEN \
#     --build-arg ADDON_NAME=openai-api -t openai-api-addon-ui .

# The output is static files, so build once on the host's platform rather than under emulation.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
RUN npm install --global pnpm@12.16.1
# pnpm only expands ${VAR} in credentials from the user config. This holds the placeholder; the
# secret mount below provides the value.
RUN printf '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n' > /root/.npmrc
WORKDIR /work

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=secret,id=NODE_AUTH_TOKEN,env=NODE_AUTH_TOKEN,required=true \
    pnpm install --frozen-lockfile

# The name is baked into the Module Federation container, so it is a build argument.
ARG ADDON_NAME=openai-api
ENV ADDON_NAME=${ADDON_NAME}
COPY . .
RUN pnpm build

# Addon UI contract: plain HTTP on port 80, reachable as addonui-<ADDON_NAME> on the dashboard
# network.
FROM nginx:1.30-alpine
# Only these two are substituted into the template, so nginx's own $uri, $1 etc. survive.
ENV API_UPSTREAM=http://root_ooa:8081 \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    NGINX_ENVSUBST_FILTER="API_UPSTREAM|NGINX_LOCAL_RESOLVERS"
COPY docker/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /work/dist /usr/share/nginx/html
EXPOSE 80
