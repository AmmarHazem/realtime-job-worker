FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app/core
COPY core/package.json core/package-lock.json ./
RUN npm ci --omit=dev
COPY core/ .
COPY shared/ /app/shared/
USER node
EXPOSE 3000
CMD ["node", "index.ts"]
