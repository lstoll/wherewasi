package main

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // the container image may not have zoneinfo
)

// JSON API for the web UI. Times in responses are unix seconds; days are
// YYYY-MM-DD in the time zone the client passes as ?tz= (an IANA name,
// default UTC).

const (
	apiMaxRange     = 45 * 24 * time.Hour
	apiDefaultAcc   = 250
	apiMaxPoints    = 40000
	apiMaxNearM     = 50000
	apiMaxNearSpans = 500
)

func writeJSON(rw http.ResponseWriter, v any) {
	rw.Header().Set("Content-Type", "application/json")
	rw.Header().Set("Cache-Control", "no-store")
	if err := json.NewEncoder(rw).Encode(v); err != nil {
		// headers are gone by now, nothing useful to send
		return
	}
}

func apiError(rw http.ResponseWriter, code int, msg string) {
	rw.Header().Set("Content-Type", "application/json")
	rw.WriteHeader(code)
	_ = json.NewEncoder(rw).Encode(map[string]string{"error": msg})
}

func appendFloat(b []byte, f float64) []byte { return strconv.AppendFloat(b, f, 'f', -1, 64) }
func appendInt(b []byte, i int64) []byte     { return strconv.AppendInt(b, i, 10) }

func requestLocation(r *http.Request) (*time.Location, error) {
	tz := r.URL.Query().Get("tz")
	if tz == "" {
		return time.UTC, nil
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, errors.New("unknown time zone " + strconv.Quote(tz))
	}
	return loc, nil
}

func queryFloat(r *http.Request, name string) (float64, error) {
	v, err := strconv.ParseFloat(r.URL.Query().Get(name), 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, errors.New(name + " must be a number")
	}
	return v, nil
}

// ---- overview ----

type overviewDay struct {
	Day      string `json:"d"`
	Points   int    `json:"n"`
	Checkins int    `json:"c,omitempty"`
}

type overviewResponse struct {
	Days  []overviewDay `json:"days"`
	Trips []tripSpan    `json:"trips"`
}

type hourCache struct {
	mu      sync.Mutex
	version string
	hours   []hourCount
}

func (w *web) hourlyCounts(r *http.Request) ([]hourCount, error) {
	ver, err := w.store.DataVersion(r.Context())
	if err != nil {
		return nil, err
	}
	w.hours.mu.Lock()
	defer w.hours.mu.Unlock()
	if w.hours.version == ver && w.hours.hours != nil {
		return w.hours.hours, nil
	}
	hours, err := w.store.HourlyCounts(r.Context())
	if err != nil {
		return nil, err
	}
	w.hours.version, w.hours.hours = ver, hours
	return hours, nil
}

func (w *web) apiOverview(rw http.ResponseWriter, r *http.Request) {
	loc, err := requestLocation(r)
	if err != nil {
		apiError(rw, http.StatusBadRequest, err.Error())
		return
	}
	hours, err := w.hourlyCounts(r)
	if err != nil {
		w.log.Printf("overview: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading overview failed")
		return
	}
	byDay := map[string]*overviewDay{}
	for _, h := range hours {
		d := h.Hour.In(loc).Format(time.DateOnly)
		od := byDay[d]
		if od == nil {
			od = &overviewDay{Day: d}
			byDay[d] = od
		}
		od.Points += h.Points
		od.Checkins += h.Checkins
	}
	resp := overviewResponse{Days: make([]overviewDay, 0, len(byDay))}
	for _, d := range byDay {
		resp.Days = append(resp.Days, *d)
	}
	sort.Slice(resp.Days, func(i, j int) bool { return resp.Days[i].Day < resp.Days[j].Day })

	if resp.Trips, err = w.store.Trips(r.Context(), ""); err != nil {
		w.log.Printf("overview trips: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading trips failed")
		return
	}
	writeJSON(rw, resp)
}

// ---- range ----

type rangeResponse struct {
	Points   []locPoint     `json:"points"`
	Sampled  bool           `json:"sampled,omitempty"` // points were thinned out
	Stays    []stay         `json:"stays"`
	Moves    []move         `json:"moves"`
	Checkins []rangeCheckin `json:"checkins"`
}

func (w *web) apiRange(rw http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, err := time.Parse(time.RFC3339, q.Get("from"))
	if err != nil {
		apiError(rw, http.StatusBadRequest, "from must be an RFC 3339 time")
		return
	}
	to, err := time.Parse(time.RFC3339, q.Get("to"))
	if err != nil {
		apiError(rw, http.StatusBadRequest, "to must be an RFC 3339 time")
		return
	}
	if !to.After(from) || to.Sub(from) > apiMaxRange {
		apiError(rw, http.StatusBadRequest, "to must be after from, and at most 45 days later")
		return
	}
	acc := apiDefaultAcc
	if v := q.Get("acc"); v != "" {
		if acc, err = strconv.Atoi(v); err != nil || acc <= 0 {
			apiError(rw, http.StatusBadRequest, "acc must be a positive number of metres")
			return
		}
	}

	ctx := r.Context()
	pts, err := w.store.PointsBetween(ctx, from, to, acc)
	if err != nil {
		w.log.Printf("range points: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading points failed")
		return
	}
	cis, err := w.store.CheckinsBetween(ctx, from, to)
	if err != nil {
		w.log.Printf("range checkins: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading check-ins failed")
		return
	}
	stays, moves := detectStays(pts)

	if len(stays) > 0 {
		minLat, maxLat, minLng, maxLng := stays[0].Lat, stays[0].Lat, stays[0].Lng, stays[0].Lng
		for _, s := range stays {
			minLat, maxLat = math.Min(minLat, s.Lat), math.Max(maxLat, s.Lat)
			minLng, maxLng = math.Min(minLng, s.Lng), math.Max(maxLng, s.Lng)
		}
		const pad = 0.002 // ~200m
		venues, err := w.store.VenuesIn(ctx, minLat-pad, maxLat+pad, minLng-pad, maxLng+pad)
		if err != nil {
			w.log.Printf("range venues: %v", err)
			apiError(rw, http.StatusInternalServerError, "loading venues failed")
			return
		}
		nameStays(stays, cis, venues)
	}

	resp := rangeResponse{Points: pts, Stays: stays, Moves: moves, Checkins: cis}
	if stays == nil {
		resp.Stays = []stay{}
	}
	if moves == nil {
		resp.Moves = []move{}
	}
	if len(pts) > apiMaxPoints {
		resp.Points = samplePoints(pts, apiMaxPoints)
		resp.Sampled = true
	}
	writeJSON(rw, resp)
}

// samplePoints keeps every k-th point, plus the last one, to stay under max.
func samplePoints(pts []locPoint, max int) []locPoint {
	step := (len(pts) + max - 1) / max
	out := make([]locPoint, 0, max+1)
	for i := 0; i < len(pts); i += step {
		out = append(out, pts[i])
	}
	if out[len(out)-1] != pts[len(pts)-1] {
		out = append(out, pts[len(pts)-1])
	}
	return out
}

// ---- near ----

type nearSpan struct {
	From   string `json:"from"` // YYYY-MM-DD
	To     string `json:"to"`   // YYYY-MM-DD, inclusive
	Days   int    `json:"days"`
	Points int    `json:"n"`
	First  int64  `json:"first"` // unix seconds of the first point in the span
}

type nearPlace struct {
	Name     string `json:"name"`
	Checkins int    `json:"n"`
}

type nearResponse struct {
	Days   int         `json:"days"`
	Spans  []nearSpan  `json:"spans"`
	More   bool        `json:"more,omitempty"` // spans were truncated
	Places []nearPlace `json:"places"`
}

func (w *web) apiNear(rw http.ResponseWriter, r *http.Request) {
	loc, err := requestLocation(r)
	if err != nil {
		apiError(rw, http.StatusBadRequest, err.Error())
		return
	}
	lat, err := queryFloat(r, "lat")
	if err != nil || lat < -90 || lat > 90 {
		apiError(rw, http.StatusBadRequest, "lat must be between -90 and 90")
		return
	}
	lng, err := queryFloat(r, "lng")
	if err != nil || lng < -180 || lng > 180 {
		apiError(rw, http.StatusBadRequest, "lng must be between -180 and 180")
		return
	}
	radius, err := queryFloat(r, "r")
	if err != nil || radius <= 0 || radius > apiMaxNearM {
		apiError(rw, http.StatusBadRequest, "r must be a radius in metres, up to 50000")
		return
	}

	dLat := radius / 111_320
	dLng := radius / (111_320 * math.Max(0.01, math.Cos(lat*math.Pi/180)))
	ctx := r.Context()
	pts, err := w.store.PointsIn(ctx, lat-dLat, lat+dLat, lng-dLng, lng+dLng)
	if err != nil {
		w.log.Printf("near points: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading points failed")
		return
	}

	type dayAgg struct {
		n     int
		first int64
	}
	days := map[string]*dayAgg{}
	for _, p := range pts {
		if haversineM(lat, lng, p.Lat, p.Lng) > radius {
			continue
		}
		d := time.Unix(p.T, 0).In(loc).Format(time.DateOnly)
		a := days[d]
		if a == nil {
			a = &dayAgg{first: p.T}
			days[d] = a
		}
		a.n++
		a.first = min(a.first, p.T)
	}
	keys := make([]string, 0, len(days))
	for d := range days {
		keys = append(keys, d)
	}
	sort.Strings(keys)

	resp := nearResponse{Days: len(keys), Spans: []nearSpan{}, Places: []nearPlace{}}
	var cur *nearSpan
	var prev time.Time
	for _, k := range keys {
		day, _ := time.Parse(time.DateOnly, k)
		a := days[k]
		if cur != nil && day.Sub(prev) == 24*time.Hour {
			cur.To, cur.Days, cur.Points = k, cur.Days+1, cur.Points+a.n
		} else {
			if cur != nil {
				resp.Spans = append(resp.Spans, *cur)
			}
			cur = &nearSpan{From: k, To: k, Days: 1, Points: a.n, First: a.first}
		}
		prev = day
	}
	if cur != nil {
		resp.Spans = append(resp.Spans, *cur)
	}
	// most recent first
	for i, j := 0, len(resp.Spans)-1; i < j; i, j = i+1, j-1 {
		resp.Spans[i], resp.Spans[j] = resp.Spans[j], resp.Spans[i]
	}
	if len(resp.Spans) > apiMaxNearSpans {
		resp.Spans, resp.More = resp.Spans[:apiMaxNearSpans], true
	}

	venues, err := w.store.VenuesIn(ctx, lat-dLat, lat+dLat, lng-dLng, lng+dLng)
	if err != nil {
		w.log.Printf("near venues: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading venues failed")
		return
	}
	for _, v := range venues {
		if haversineM(lat, lng, v.Lat, v.Lng) <= radius {
			resp.Places = append(resp.Places, nearPlace{Name: v.Name, Checkins: v.Checkins})
		}
	}
	sort.Slice(resp.Places, func(i, j int) bool { return resp.Places[i].Checkins > resp.Places[j].Checkins })
	if len(resp.Places) > 5 {
		resp.Places = resp.Places[:5]
	}
	writeJSON(rw, resp)
}

// ---- search ----

type searchResponse struct {
	People []searchHit `json:"people"`
	Places []searchHit `json:"places"`
	Trips  []tripSpan  `json:"trips"`
}

func (w *web) apiSearch(rw http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len([]rune(q)) < 2 {
		writeJSON(rw, searchResponse{People: []searchHit{}, Places: []searchHit{}, Trips: []tripSpan{}})
		return
	}
	like := likePattern(q)
	ctx := r.Context()
	var resp searchResponse
	var err error
	if resp.People, err = w.store.SearchPeople(ctx, like); err == nil {
		if resp.Places, err = w.store.SearchPlaces(ctx, like); err == nil {
			resp.Trips, err = w.store.Trips(ctx, like)
		}
	}
	if err != nil {
		w.log.Printf("search: %v", err)
		apiError(rw, http.StatusInternalServerError, "search failed")
		return
	}
	writeJSON(rw, resp)
}

// ---- check-in filter ----

const (
	apiMaxCheckins = 2000
	apiMaxFilters  = 10
)

type checkinsResponse struct {
	Checkins []matchedCheckin `json:"checkins"`
	More     bool             `json:"more,omitempty"` // results were truncated
}

// apiCheckins finds check-ins at any of the given venues (?venue=), with all
// of the given people (?person=), during any of the given time ranges
// (?range=from/to, RFC 3339).
func (w *web) apiCheckins(rw http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := checkinFilter{Venues: q["venue"], People: q["person"], Limit: apiMaxCheckins + 1}
	for _, v := range q["range"] {
		a, b, ok := strings.Cut(v, "/")
		from, err1 := time.Parse(time.RFC3339, a)
		to, err2 := time.Parse(time.RFC3339, b)
		if !ok || err1 != nil || err2 != nil || !to.After(from) {
			apiError(rw, http.StatusBadRequest, "range must be two RFC 3339 times separated by /, in order")
			return
		}
		f.Ranges = append(f.Ranges, timeRange{from, to})
	}
	n := len(f.Venues) + len(f.People) + len(f.Ranges)
	if n == 0 || n > apiMaxFilters {
		apiError(rw, http.StatusBadRequest, "give between 1 and 10 of venue, person and range")
		return
	}
	cis, err := w.store.CheckinsMatching(r.Context(), f)
	if err != nil {
		w.log.Printf("matching checkins: %v", err)
		apiError(rw, http.StatusInternalServerError, "loading check-ins failed")
		return
	}
	resp := checkinsResponse{Checkins: cis}
	if len(cis) > apiMaxCheckins {
		resp.Checkins, resp.More = cis[:apiMaxCheckins], true
	}
	writeJSON(rw, resp)
}
