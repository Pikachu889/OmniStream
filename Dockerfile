FROM node:22-alpine

WORKDIR /app

RUN apk add --no-cache python3 py3-pip \
  && python3 -m venv /opt/spotify-counts-venv

COPY package*.json ./
RUN npm ci --omit=dev

COPY requirements-spotify-counts.txt ./
COPY scripts/spotify_play_counts.py ./scripts/spotify_play_counts.py
RUN /opt/spotify-counts-venv/bin/pip install --no-cache-dir --require-hashes --no-deps -r requirements-spotify-counts.txt

COPY src ./src
COPY db ./db
COPY scripts ./scripts

ENV NODE_ENV=production
ENV SPOTIFY_SCRAPER_PYTHON=/opt/spotify-counts-venv/bin/python
ENV SPOTIFY_SCRAPER_ENABLED=false
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/api/health/live || exit 1

CMD ["npm", "start"]
