FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /srv/wiki
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-fund --no-audit
COPY quartz/ quartz/
COPY quartz.ts quartz.config.yaml quartz.config.default.yaml quillbase.json tsconfig.json ./
COPY publisher/ publisher/
RUN node quartz/bootstrap-cli.mjs build -d publisher/sample -o sample-output \
 && test -s sample-output/index.html && rm -rf sample-output \
 && node -e "require('fs').writeFileSync('engine',require('crypto').randomUUID())" \
 && mkdir -p /data && chown node:node /data
USER node
ENV WIKI_DATA=/data
CMD ["node", "publisher/server.mjs"]
