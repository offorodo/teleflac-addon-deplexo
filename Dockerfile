FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts
COPY delivery ./delivery
COPY server.js ./
ENV NODE_ENV=production
ENV PORT=8787
EXPOSE 8787
CMD ["node", "server.js"]