# deskhatch shelf: docker build -f shelf/Dockerfile -t deskhatch-shelf .
#   docker run -p 8787:8787 -p 8788:8788 -v shelf-data:/data deskhatch-shelf
# Behind TLS, pass the public addresses: -e SHELF_URL=https://shelf.example.com -e SHELF_CONTENT_URL=https://shelf-content.example.com
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY cli/ cli/
COPY shelf/ shelf/
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787 8788
ENV DESKHATCH_HOME=/tmp/deskhatch
ENTRYPOINT ["sh", "-c", "exec node cli/index.js shelf serve --data /data --host 0.0.0.0 ${SHELF_URL:+--url $SHELF_URL} ${SHELF_CONTENT_URL:+--content-url $SHELF_CONTENT_URL} ${SHELF_LLM_ENDPOINT:+--llm-endpoint $SHELF_LLM_ENDPOINT --llm-model $SHELF_LLM_MODEL} $SHELF_ARGS"]
