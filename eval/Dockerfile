FROM node:22-bookworm-slim
WORKDIR /app/eval
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund && mkdir .promptfoo && chown node .promptfoo
COPY *.js ./
EXPOSE 15500
USER node
CMD ["npm", "start"]
