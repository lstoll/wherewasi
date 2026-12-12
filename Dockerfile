FROM golang:1.27-trixie AS build

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN go install ./...

FROM debian:trixie

WORKDIR /app

# The binary bundles SQLite. The sqlite3 CLI is just for poking at the DB in
# the container.
RUN apt-get update && \
    apt-get install -y --no-install-recommends sqlite3 ca-certificates && \
    rm -rf /var/lib/apt/lists/*

COPY --from=build /go/bin/wherewasi /usr/bin/

CMD ["/usr/bin/wherewasi"]
