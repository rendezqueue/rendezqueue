FROM gcr.io/distroless/nodejs24-debian12

WORKDIR /app
COPY dist/src/ ./src/
COPY src/server/package.json ./package.json
COPY node_modules/ws/ ./node_modules/ws/

CMD ["src/server/main.js", "--http_host=0.0.0.0", "--http_port=80"]
