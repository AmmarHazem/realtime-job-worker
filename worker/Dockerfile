FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app/worker
COPY worker/package.json worker/package-lock.json ./
RUN npm ci --omit=dev
COPY worker/ .
COPY shared/ /app/shared/
USER node
EXPOSE 3001
CMD ["node", "index.ts"]
