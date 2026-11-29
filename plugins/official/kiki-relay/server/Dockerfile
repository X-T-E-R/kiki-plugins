FROM golang:1.24-alpine AS builder

RUN apk add --no-cache ca-certificates

WORKDIR /src
COPY go-relay/go.mod go-relay/go.sum ./
RUN go mod download

COPY go-relay/ ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/kiki-relay ./cmd/kiki-relay \
 && mkdir -p /out/state \
 && chown 65532:65532 /out/state \
 && chmod 0700 /out/state

FROM scratch

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /out/kiki-relay /kiki-relay
COPY --from=builder --chown=65532:65532 /out/state /var/lib/kiki-relay

ENV GOMEMLIMIT=28MiB \
    GOGC=50 \
    RELAY_HOST=0.0.0.0 \
    RELAY_STATE_DIR=/var/lib/kiki-relay

EXPOSE 9440/tcp 3478/udp
VOLUME ["/var/lib/kiki-relay"]

USER 65532:65532

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["/kiki-relay", "--healthcheck"]

ENTRYPOINT ["/kiki-relay"]
