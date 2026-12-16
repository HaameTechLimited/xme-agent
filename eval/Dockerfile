FROM node:22-bookworm-slim
WORKDIR /app/eval
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund && mkdir .promptfoo && chown node .promptfoo
COPY *.js index.html ./
ENV XME_EVAL_HOST=0.0.0.0
EXPOSE 15500
USER node
CMD ["node", "web.js"]
