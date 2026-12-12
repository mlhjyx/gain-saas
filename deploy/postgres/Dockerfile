ARG POSTGRES_BASE=postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685
FROM ${POSTGRES_BASE} AS build
RUN apk add --no-cache build-base
ADD --checksum=sha256:6f88a5cbdde31666f4b6c1a6b75c51dcbeffe58f9a7d2b26e502d5a6e5e14d44 https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.8.5 /tmp/pgvector.tar.gz
RUN mkdir /src && tar -xzf /tmp/pgvector.tar.gz -C /src --strip-components=1 \
    && make -C /src -j4 OPTFLAGS="" with_llvm=no \
    && make -C /src install OPTFLAGS="" with_llvm=no DESTDIR=/vector-install
FROM ${POSTGRES_BASE}
COPY --from=build /vector-install/ /
