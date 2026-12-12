GOPATH=$(shell go env GOPATH)

.PHONY: all $(GOPATH)/bin/wherewasi test lint proto dev

go_build_flags=

all: $(GOPATH)/bin/wherewasi test lint

$(GOPATH)/bin/wherewasi:
	go install $(go_build_flags) .

test:
	go test $(go_build_flags) -v .

lint:
	golangci-lint run ./...

# Serve a copy of the database from db/dev on http://localhost:18437, with
# login and background syncing turned off.
dev:
	go run . serve -db-path db/dev -auth-disabled -4sq-sync-disabled -tripit-sync-disabled \
		-ot-username dev -ot-password dev \
		-listen localhost:18437 -base-url http://localhost:18437 \
		-secure-key $$(openssl rand -hex 32)
