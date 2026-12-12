package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUIServing(t *testing.T) {
	w := apiTestServer(t)
	get := func(path string, hdr ...string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Set(hdr[i], hdr[i+1])
		}
		rec := httptest.NewRecorder()
		w.ServeHTTP(rec, req)
		return rec
	}

	idx := get("/")
	if idx.Code != 200 || !strings.Contains(idx.Body.String(), `src="/ui/app.js"`) {
		t.Fatalf("index: status %d, body %.200s", idx.Code, idx.Body.String())
	}
	if csp := idx.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") {
		t.Errorf("index CSP: %q", csp)
	}
	if cc := idx.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("index Cache-Control: %q", cc)
	}

	mjs := get("/ui/vendor/maplibre-gl-6.20.0/maplibre-gl.mjs")
	if mjs.Code != 200 || !strings.HasPrefix(mjs.Header().Get("Content-Type"), "text/javascript") {
		t.Errorf("vendored module: status %d, type %q", mjs.Code, mjs.Header().Get("Content-Type"))
	}
	if !strings.Contains(mjs.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("vendored module should be cached long term, got %q", mjs.Header().Get("Cache-Control"))
	}

	app := get("/ui/app.js")
	if app.Code != 200 || app.Header().Get("ETag") == "" {
		t.Fatalf("app.js: status %d, etag %q", app.Code, app.Header().Get("ETag"))
	}
	if again := get("/ui/app.js", "If-None-Match", app.Header().Get("ETag")); again.Code != http.StatusNotModified {
		t.Errorf("app.js revalidation: want 304, got %d", again.Code)
	}

	for _, p := range []string{"/nope", "/ui/nope.js", "/ui/../web.go"} {
		if code := get(p).Code; code != 404 && code != 301 && code != 307 {
			t.Errorf("%s: want 404 (or a cleaning redirect), got %d", p, code)
		}
	}

	if c := get("/classic"); c.Code != 200 || !strings.Contains(c.Body.String(), "leaflet") {
		t.Errorf("classic page: status %d", c.Code)
	}
}
