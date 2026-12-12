package main

import (
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/json"
	"fmt"
	"html"
	"html/template"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ancientlore/go-tripit"
	geojson "github.com/paulmach/go.geojson"
	"golang.org/x/oauth2"
)

var (
	//go:embed index.tmpl.html
	indexTmplHtml string
	indexTmpl     = template.Must(template.New("index.tmpl.html").Parse(indexTmplHtml))
)

// the world wide web
type web struct {
	log logger

	monce sync.Once
	mux   *http.ServeMux

	baseURL string

	smgr  *secretsManager
	store *Storage

	fsqOauthConfig oauth2.Config

	tripitAPIKey    string
	tripitAPISecret string

	// state for in-progress /connect flows
	pendingMu       sync.Mutex
	fsqState        string
	tripitReqToken  string
	tripitReqSecret string

	// cached per-hour counts for the overview
	hours hourCache
	// embedded UI files, by path under ui/
	ui map[string]uiFile
}

type indexData struct {
	DeviceLocations    template.JS
	DeviceLocationLine template.JS
	Checkins           template.JS

	From string
	To   string

	Accuracy        int
	AccuracyOptions []int

	Line bool
}

var defaultAccuracyOptions = []int{50, 100, 250, 5000, 20000}

// accuracyOptions returns the selectable accuracy values, including current if
// it was set to something non-standard via the URL.
func accuracyOptions(current int) []int {
	opts := slices.Clone(defaultAccuracyOptions)
	if !slices.Contains(opts, current) {
		opts = append(opts, current)
		slices.Sort(opts)
	}
	return opts
}

func (w *web) index(rw http.ResponseWriter, r *http.Request) {
	var (
		from     = time.Now().Add(-7 * 24 * time.Hour)
		to       = time.Now()
		accuracy = 100
		drawLine = false
	)

	if r.URL.Query().Get("from") != "" {
		f, err := time.Parse("2006-01-02", r.URL.Query().Get("from"))
		if err != nil {
			w.log.Printf("parsing from %v", err)
			http.Error(rw, err.Error(), http.StatusBadRequest)
			return
		}
		from = f
	}

	if r.URL.Query().Get("to") != "" {
		t, err := time.Parse("2006-01-02", r.URL.Query().Get("to"))
		if err != nil {
			w.log.Printf("parsing to %v", err)
			http.Error(rw, err.Error(), http.StatusBadRequest)
			return
		}
		to = t
	}

	if r.URL.Query().Get("acc") != "" {
		a, err := strconv.Atoi(r.URL.Query().Get("acc"))
		if err != nil {
			w.log.Printf("parsing acc %v", err)
			http.Error(rw, err.Error(), http.StatusBadRequest)
			return
		}
		accuracy = a
	}

	if r.URL.Query().Get("line") == "on" {
		drawLine = true
	}

	// make it to the end of the "to" day
	// TODO timezone awareness? Or move to EU where it's all closer to UTC
	// anyway
	rl, err := w.store.RecentLocations(r.Context(), from, to.Add(24*time.Hour-1*time.Second))
	if err != nil {
		w.log.Printf("getting recent locations: %v", err)
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}

	cis, err := w.store.GetCheckins(r.Context(), from, to.Add(24*time.Hour-1*time.Second))
	if err != nil {
		w.log.Printf("getting checkins: %v", err)
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}

	deviceLocations := geojson.NewFeatureCollection()
	linePoints := [][]float64{}
	checkins := geojson.NewFeatureCollection()

	for _, l := range rl {
		if l.Accuracy <= accuracy {
			vel := 0
			if l.Velocity != nil {
				vel = *l.Velocity
			}
			// Popup content is built client-side from these properties, as
			// text, so nothing here is interpreted as HTML.
			deviceLocations.AddFeature(&geojson.Feature{
				Geometry: geojson.NewPointGeometry([]float64{l.Lng, l.Lat}),
				Properties: map[string]any{
					"accuracy":  l.Accuracy,
					"timestamp": l.Timestamp.UTC().Format(time.RFC3339),
					"velocity":  vel,
				},
			})
			if drawLine {
				linePoints = append(linePoints, []float64{l.Lng, l.Lat})
			}
		}
	}
	line := geojson.NewMultiLineStringFeature(linePoints)

	for _, ci := range cis {
		checkins.AddFeature(&geojson.Feature{
			Geometry: geojson.NewPointGeometry([]float64{ci.VenueLng, ci.VenueLat}),
			Properties: map[string]any{
				"venueName": ci.VenueName,
				"with":      ci.With,
				"timestamp": ci.Timestamp.UTC().Format(time.RFC3339),
			},
		})

	}

	geoJSON, err := json.Marshal(deviceLocations)
	if err != nil {
		w.log.Printf("marshaling geoJSON: %v", err)
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}

	lineJSON, err := json.Marshal(line)
	if err != nil {
		w.log.Printf("marshaling lineJSON: %v", err)
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}

	checkinsJSON, err := json.Marshal(checkins)
	if err != nil {
		w.log.Printf("marshaling checkinsJSON: %v", err)
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}

	tmpData := indexData{
		DeviceLocations:    template.JS(geoJSON),
		DeviceLocationLine: template.JS(lineJSON),
		Checkins:           template.JS(checkinsJSON),

		From: from.Format("2006-01-02"),
		To:   to.Format("2006-01-02"),

		Accuracy:        accuracy,
		AccuracyOptions: accuracyOptions(accuracy),

		Line: drawLine,
	}

	if err := indexTmpl.Execute(rw, tmpData); err != nil {
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}
}

func (w *web) connect(rw http.ResponseWriter, r *http.Request) {
	var links []string
	if w.fsqOauthConfig.ClientID != "" {
		state := rand.Text()
		w.pendingMu.Lock()
		w.fsqState = state
		w.pendingMu.Unlock()
		links = append(links, fmt.Sprintf(`<a href="%s">Connect Foursquare</a>`, html.EscapeString(w.fsqOauthConfig.AuthCodeURL(state))))
	}
	if w.tripitAPIKey != "" {
		cred := tripit.NewOAuthRequestCredential(w.tripitAPIKey, w.tripitAPISecret)
		t := tripit.New(tripit.ApiUrl, tripit.ApiVersion, apiHTTPClient, cred)
		m, err := t.GetRequestToken()
		if err != nil {
			http.Error(rw, "Getting tripit request token: "+err.Error(), http.StatusInternalServerError)
			return
		}
		// Hold the request token until the callback. It must not replace the
		// saved access token, which the background sync is using.
		w.pendingMu.Lock()
		w.tripitReqToken = m["oauth_token"]
		w.tripitReqSecret = m["oauth_token_secret"]
		w.pendingMu.Unlock()

		aurl := w.baseURL + "/connect/tripitcallback"

		links = append(links, fmt.Sprintf(`<a href="%s">Connect TripIt</a>`, html.EscapeString(fmt.Sprintf(tripit.UrlObtainUserAuthorization, url.QueryEscape(m["oauth_token"]), url.QueryEscape(aurl)))))
	}
	rw.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = fmt.Fprint(rw, strings.Join(links, "<br>"))
}

func (w *web) fsqcallback(rw http.ResponseWriter, r *http.Request) {
	w.pendingMu.Lock()
	want := w.fsqState
	w.fsqState = ""
	w.pendingMu.Unlock()
	if want == "" || subtle.ConstantTimeCompare([]byte(want), []byte(r.FormValue("state"))) != 1 {
		http.Error(rw, "invalid or expired state, start again at /connect", http.StatusBadRequest)
		return
	}

	tok, err := w.fsqOauthConfig.Exchange(r.Context(), r.FormValue("code"))
	if err != nil {
		http.Error(rw, err.Error(), http.StatusInternalServerError)
		return
	}

	if err := w.smgr.Update(func(s *secrets) {
		s.FourquareAPIKey = tok.AccessToken
	}); err != nil {
		http.Error(rw, "saving token: "+err.Error(), http.StatusInternalServerError)
		return
	}
	_, _ = fmt.Fprint(rw, "saved")
}

func (w *web) tripitCallback(rw http.ResponseWriter, r *http.Request) {
	w.pendingMu.Lock()
	reqToken, reqSecret := w.tripitReqToken, w.tripitReqSecret
	w.tripitReqToken, w.tripitReqSecret = "", ""
	w.pendingMu.Unlock()
	if reqToken == "" {
		http.Error(rw, "no pending tripit authorization, start again at /connect", http.StatusBadRequest)
		return
	}

	cred := tripit.NewOAuth3LeggedCredential(w.tripitAPIKey, w.tripitAPISecret, reqToken, reqSecret)
	t := tripit.New(tripit.ApiUrl, tripit.ApiVersion, apiHTTPClient, cred)
	m, err := t.GetAccessToken()
	if err != nil {
		http.Error(rw, "Getting tripit access token: "+err.Error(), http.StatusInternalServerError)
		return
	}

	if err := w.smgr.Update(func(s *secrets) {
		s.TripitOAuthToken = m["oauth_token"]
		s.TripitOAuthSecret = m["oauth_token_secret"]
	}); err != nil {
		http.Error(rw, "saving token: "+err.Error(), http.StatusInternalServerError)
		return
	}
	_, _ = fmt.Fprint(rw, "saved")
}

func (w *web) init() {
	w.monce.Do(func() {
		w.mux = http.NewServeMux()

		// w.mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.Dir("static"))))

		ui, err := uiAssets()
		if err != nil {
			panic(err) // embedded at build time, can't fail at run time
		}
		w.ui = ui

		w.mux.HandleFunc("GET /{$}", w.uiIndex)
		w.mux.HandleFunc("GET /ui/", w.uiStatic)
		w.mux.HandleFunc("/", http.NotFound)

		// The original Leaflet page, while the new one beds in.
		w.mux.HandleFunc("/classic", w.index)

		w.mux.HandleFunc("GET /api/overview", w.apiOverview)
		w.mux.HandleFunc("GET /api/range", w.apiRange)
		w.mux.HandleFunc("GET /api/near", w.apiNear)
		w.mux.HandleFunc("GET /api/search", w.apiSearch)
		w.mux.HandleFunc("GET /api/checkins", w.apiCheckins)

		w.mux.HandleFunc("/connect", w.connect)
		w.mux.HandleFunc("/connect/fsqcallback", w.fsqcallback)
		w.mux.HandleFunc("/connect/tripitcallback", w.tripitCallback)
	})
}

func (w *web) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	w.init()
	w.mux.ServeHTTP(rw, r)
}
