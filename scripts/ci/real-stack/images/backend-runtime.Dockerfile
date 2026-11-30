ARG RUNTIME_BASE
FROM ${RUNTIME_BASE}

ARG BUILD_SHA
ARG BUILT_AT
LABEL org.opencontainers.image.revision=$BUILD_SHA \
      org.opencontainers.image.created=$BUILT_AT
ENV NODE_ENV=production
ENV APP_ENVIRONMENT=production
ENV CHROME_PATH=/usr/bin/chromium
WORKDIR /app
COPY --chown=10001:10001 . .
USER global
EXPOSE 3000
ENTRYPOINT ["node", "/app/runtime-entrypoint.mjs"]
CMD ["api"]
