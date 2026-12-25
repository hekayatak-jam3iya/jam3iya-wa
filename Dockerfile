FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
# The container is 512MB; keep Node's heap under the ceiling so it can never grow into
# a platform kill, and leave headroom for the non-heap side of the process.
ENV NODE_OPTIONS=--max-old-space-size=384

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV PORT=8080
EXPOSE 8080
CMD ["node", "src/index.js"]
