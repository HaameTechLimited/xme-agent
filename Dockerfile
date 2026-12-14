FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY .env.dev .env.test .env.staging .env.production ./
ARG GIT_BRANCH=""
ENV GIT_BRANCH=${GIT_BRANCH}
USER node
EXPOSE 8092
CMD ["node", "src/main.js"]
