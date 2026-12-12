package main

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"fmt"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"
)

// The web UI is static files under ui/, embedded in the binary. Pages fetch
// their data from /api/.

//go:embed ui
var uiFiles embed.FS

type uiFile struct {
	body []byte
	etag string
}

// uiAssets loads the embedded UI files and works out their ETags up front, so
// browsers can revalidate cheaply. The embedded files carry no modification
// times, so http.FileServer can't do this for us.
func uiAssets() (map[string]uiFile, error) {
	out := map[string]uiFile{}
	err := fs.WalkDir(uiFiles, "ui", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := uiFiles.ReadFile(p)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(b)
		out[strings.TrimPrefix(p, "ui/")] = uiFile{body: b, etag: `"` + base64.RawURLEncoding.EncodeToString(sum[:12]) + `"`}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("loading embedded ui: %v", err)
	}
	return out, nil
}

// serveUI serves an embedded UI file. Vendored files have the version in
// their path, so they're safe to cache for a long time; our own files are
// revalidated on every load.
func (w *web) serveUI(rw http.ResponseWriter, r *http.Request, name string) {
	f, ok := w.ui[name]
	if !ok {
		http.NotFound(rw, r)
		return
	}
	h := rw.Header()
	h.Set("ETag", f.etag)
	if strings.HasPrefix(name, "vendor/") {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	switch path.Ext(name) {
	case ".mjs":
		h.Set("Content-Type", "text/javascript; charset=utf-8")
	case ".webmanifest":
		h.Set("Content-Type", "application/manifest+json")
	}
	h.Set("X-Content-Type-Options", "nosniff")
	if name == "index.html" {
		h.Set("Content-Security-Policy", uiCSP)
		h.Set("Referrer-Policy", "no-referrer")
	}
	http.ServeContent(rw, r, name, time.Time{}, bytes.NewReader(f.body))
}

// Map tiles, styles and fonts come from OpenFreeMap; everything else is ours.
// MapLibre runs its worker from a blob: URL.
const uiCSP = "default-src 'self'; " +
	"script-src 'self'; " +
	"worker-src 'self' blob:; " +
	"style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob: https://tiles.openfreemap.org; " +
	"connect-src 'self' https://tiles.openfreemap.org; " +
	"frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

func (w *web) uiIndex(rw http.ResponseWriter, r *http.Request) {
	w.serveUI(rw, r, "index.html")
}

func (w *web) uiStatic(rw http.ResponseWriter, r *http.Request) {
	w.serveUI(rw, r, strings.TrimPrefix(r.URL.Path, "/ui/"))
}
