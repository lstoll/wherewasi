package main

import (
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func apiTestServer(t *testing.T) *web {
	t.Helper()
	ctx, s := setupDB(t)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.db.ExecContext(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	at := func(v string) time.Time {
		tm, err := time.Parse(time.RFC3339, v)
		if err != nil {
			t.Fatal(err)
		}
		return tm.UTC()
	}
	addPoint := func(lat, lng float64, ts string, excluded bool) {
		var reason any
		if excluded {
			reason = "ghost:test"
		}
		exec(`insert into device_locations (lat, lng, accuracy, timestamp, excluded_reason) values (?, ?, 10, ?, ?)`, lat, lng, at(ts), reason)
	}

	// A morning at a cafe on 2016-09-10 (UTC), visible as 2016-09-09 evening in New York.
	for m := 0; m < 60; m += 5 {
		addPoint(41.5, -81.7, time.Date(2016, 9, 10, 2, m, 0, 0, time.UTC).Format(time.RFC3339), false)
	}
	// The same cafe the next day, then a gap, then again.
	addPoint(41.5, -81.7, "2016-09-11T15:00:00Z", false)
	addPoint(41.5, -81.7, "2016-09-14T15:00:00Z", false)
	// Somewhere far away, and an excluded ghost point.
	addPoint(36.2, -86.7, "2016-09-12T15:00:00Z", false)
	addPoint(41.5, -81.7, "2016-09-12T15:00:00Z", true)

	exec(`insert into venues (id, name, lat, lng, category, city) values ('v1', 'Kettle & Crumb', 41.5, -81.7, 'Café', 'Cleveland')`)
	exec(`insert into venues (id, name, lat, lng, category, city) values ('v2', '100% Bar', 36.2, -86.7, 'Bar', 'Nashville')`)
	exec(`insert into checkins (id, venue_id, checkin_time) values ('c1', 'v1', ?)`, at("2016-09-10T02:10:00Z"))
	exec(`insert into checkins (id, venue_id, checkin_time) values ('c2', 'v2', ?)`, at("2016-09-12T15:00:00Z"))
	exec(`insert into people (id, name) values ('p1', 'Alice Example')`)
	exec(`insert into checkin_people (checkin_id, person_id) values ('c1', 'p1')`)
	exec(`insert into trips (id, name, start_date, end_date, primary_location) values ('t1', 'Music City', ?, ?, 'Nashville, TN')`, at("2016-09-12T00:00:00Z"), at("2016-09-13T00:00:00Z"))

	return &web{log: log.New(os.Stderr, "", 0), store: s}
}

func apiGet(t *testing.T, w *web, path string, q url.Values, into any) int {
	t.Helper()
	rec := httptest.NewRecorder()
	w.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path+"?"+q.Encode(), nil))
	if rec.Code == http.StatusOK && into != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), into); err != nil {
			t.Fatalf("%s: decoding %s: %v", path, rec.Body.String(), err)
		}
	}
	return rec.Code
}

func TestAPIOverview(t *testing.T) {
	w := apiTestServer(t)

	var resp overviewResponse
	if code := apiGet(t, w, "/api/overview", url.Values{"tz": {"America/New_York"}}, &resp); code != 200 {
		t.Fatalf("status %d", code)
	}
	days := map[string]overviewDay{}
	for _, d := range resp.Days {
		days[d.Day] = d
	}
	if d := days["2016-09-09"]; d.Points != 12 || d.Checkins != 1 {
		t.Errorf("2016-09-09 in New York: want 12 points and 1 check-in, got %+v", d)
	}
	if d := days["2016-09-12"]; d.Points != 1 {
		t.Errorf("2016-09-12: want 1 point (the excluded one skipped), got %+v", d)
	}
	if len(resp.Trips) != 1 || resp.Trips[0].Start != "2016-09-12" || resp.Trips[0].End != "2016-09-13" {
		t.Errorf("trips: got %+v", resp.Trips)
	}

	if code := apiGet(t, w, "/api/overview", url.Values{"tz": {"Mars/Olympus"}}, nil); code != 400 {
		t.Errorf("unknown tz: want 400, got %d", code)
	}
}

func TestAPIRange(t *testing.T) {
	w := apiTestServer(t)

	var resp rangeResponse
	q := url.Values{"from": {"2016-09-10T00:00:00Z"}, "to": {"2016-09-11T00:00:00Z"}}
	if code := apiGet(t, w, "/api/range", q, &resp); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(resp.Points) != 12 {
		t.Errorf("want 12 points, got %d", len(resp.Points))
	}
	if len(resp.Stays) != 1 {
		t.Fatalf("want 1 stay, got %+v", resp.Stays)
	}
	if s := resp.Stays[0]; s.Name != "Kettle & Crumb" || !s.Checkin || len(s.With) != 1 || s.With[0] != "Alice Example" {
		t.Errorf("stay should be named from the check-in, got %+v", s)
	}
	if len(resp.Checkins) != 1 {
		t.Errorf("want 1 check-in, got %d", len(resp.Checkins))
	}

	for name, q := range map[string]url.Values{
		"bad from":  {"from": {"yesterday"}, "to": {"2016-09-11T00:00:00Z"}},
		"backwards": {"from": {"2016-09-11T00:00:00Z"}, "to": {"2016-09-10T00:00:00Z"}},
		"too long":  {"from": {"2016-01-01T00:00:00Z"}, "to": {"2016-12-01T00:00:00Z"}},
		"bad acc":   {"from": {"2016-09-10T00:00:00Z"}, "to": {"2016-09-11T00:00:00Z"}, "acc": {"-1"}},
	} {
		if code := apiGet(t, w, "/api/range", q, nil); code != 400 {
			t.Errorf("%s: want 400, got %d", name, code)
		}
	}
}

func TestAPINear(t *testing.T) {
	w := apiTestServer(t)

	var resp nearResponse
	q := url.Values{"lat": {"41.5"}, "lng": {"-81.7"}, "r": {"200"}, "tz": {"UTC"}}
	if code := apiGet(t, w, "/api/near", q, &resp); code != 200 {
		t.Fatalf("status %d", code)
	}
	// 10th and 11th merge into one span; the 14th is separate; the excluded
	// point on the 12th doesn't count.
	if resp.Days != 3 || len(resp.Spans) != 2 {
		t.Fatalf("want 3 days in 2 spans, got %+v", resp)
	}
	if s := resp.Spans[0]; s.From != "2016-09-14" || s.Days != 1 {
		t.Errorf("most recent span first: got %+v", s)
	}
	if s := resp.Spans[1]; s.From != "2016-09-10" || s.To != "2016-09-11" || s.Days != 2 {
		t.Errorf("want a 2-day span from the 10th, got %+v", s)
	}
	if len(resp.Places) != 1 || resp.Places[0].Name != "Kettle & Crumb" {
		t.Errorf("places: got %+v", resp.Places)
	}

	for name, q := range map[string]url.Values{
		"no lat":     {"lng": {"1"}, "r": {"100"}},
		"huge r":     {"lat": {"1"}, "lng": {"1"}, "r": {"1e9"}},
		"bad lng":    {"lat": {"1"}, "lng": {"500"}, "r": {"100"}},
		"nan radius": {"lat": {"1"}, "lng": {"1"}, "r": {"NaN"}},
	} {
		if code := apiGet(t, w, "/api/near", q, nil); code != 400 {
			t.Errorf("%s: want 400, got %d", name, code)
		}
	}
}

func TestAPISearch(t *testing.T) {
	w := apiTestServer(t)

	var resp searchResponse
	if code := apiGet(t, w, "/api/search", url.Values{"q": {"alice"}}, &resp); code != 200 {
		t.Fatalf("status %d", code)
	}
	if len(resp.People) != 1 || resp.People[0].Count != 1 {
		t.Errorf("people: got %+v", resp.People)
	}

	resp = searchResponse{}
	apiGet(t, w, "/api/search", url.Values{"q": {"nashville"}}, &resp)
	if len(resp.Places) != 1 || len(resp.Trips) != 1 {
		t.Errorf("nashville should find the bar by city and the trip by location, got %+v", resp)
	}

	// LIKE wildcards in the query are literal
	resp = searchResponse{}
	apiGet(t, w, "/api/search", url.Values{"q": {"0%"}}, &resp)
	if len(resp.Places) != 1 || resp.Places[0].Name != "100% Bar" {
		t.Errorf("'0%%' should only match the literal, got %+v", resp.Places)
	}

	resp = searchResponse{}
	apiGet(t, w, "/api/search", url.Values{"q": {"a"}}, &resp)
	if len(resp.People)+len(resp.Places)+len(resp.Trips) != 0 {
		t.Errorf("one-letter queries should return nothing, got %+v", resp)
	}
}

func TestAPICheckins(t *testing.T) {
	w := apiTestServer(t)
	for _, q := range []string{
		`insert into people (id, name) values ('p2', 'Bob Example')`,
		`insert into checkins (id, venue_id, checkin_time) values ('c3', 'v1', '2016-09-14 15:00:00+00:00')`,
		`insert into checkins (id, venue_id, checkin_time) values ('c4', 'v2', '2016-09-15 20:00:00+00:00')`,
		`insert into checkin_people (checkin_id, person_id) values ('c3', 'p1'), ('c3', 'p2'), ('c4', 'p2')`,
	} {
		if _, err := w.store.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}

	venues := func(q url.Values) []string {
		t.Helper()
		var resp checkinsResponse
		if code := apiGet(t, w, "/api/checkins", q, &resp); code != 200 {
			t.Fatalf("%v: status %d", q, code)
		}
		var out []string
		for _, c := range resp.Checkins {
			out = append(out, c.VenueID+"@"+time.Unix(c.T, 0).UTC().Format("02"))
		}
		return out
	}
	for name, tc := range map[string]struct {
		q    url.Values
		want string
	}{
		"one person, newest first": {url.Values{"person": {"p1"}}, "v1@14 v1@10"},
		"two people means both":    {url.Values{"person": {"p1", "p2"}}, "v1@14"},
		"place and person":         {url.Values{"venue": {"v1"}, "person": {"p2"}}, "v1@14"},
		"two places means either":  {url.Values{"venue": {"v1", "v2"}}, "v2@15 v1@14 v2@12 v1@10"},
		"person in a range":        {url.Values{"person": {"p2"}, "range": {"2016-09-15T00:00:00Z/2016-09-16T00:00:00Z"}}, "v2@15"},
		"two ranges means either": {url.Values{"range": {
			"2016-09-10T00:00:00Z/2016-09-11T00:00:00Z", "2016-09-15T00:00:00Z/2016-09-16T00:00:00Z"}}, "v2@15 v1@10"},
		"no matches": {url.Values{"venue": {"v2"}, "person": {"p1"}}, ""},
	} {
		if got := strings.Join(venues(tc.q), " "); got != tc.want {
			t.Errorf("%s: got %q, want %q", name, got, tc.want)
		}
	}

	var resp checkinsResponse
	apiGet(t, w, "/api/checkins", url.Values{"venue": {"v1"}, "person": {"p1", "p2"}}, &resp)
	if len(resp.Checkins) != 1 || strings.Join(resp.Checkins[0].With, ",") != "Alice Example,Bob Example" && strings.Join(resp.Checkins[0].With, ",") != "Bob Example,Alice Example" {
		t.Errorf("want everyone who was there listed, got %+v", resp.Checkins)
	}

	tooMany := url.Values{}
	for i := 0; i < 11; i++ {
		tooMany.Add("person", "p1")
	}
	for name, q := range map[string]url.Values{
		"no filters": {},
		"bad range":  {"range": {"2016-09-10T00:00:00Z"}},
		"backwards":  {"range": {"2016-09-11T00:00:00Z/2016-09-10T00:00:00Z"}},
		"too many":   tooMany,
	} {
		if code := apiGet(t, w, "/api/checkins", q, nil); code != 400 {
			t.Errorf("%s: want 400, got %d", name, code)
		}
	}

	var sr searchResponse
	apiGet(t, w, "/api/search", url.Values{"q": {"bob"}}, &sr)
	if len(sr.People) != 1 || sr.People[0].ID != "p2" {
		t.Errorf("search results should carry ids, got %+v", sr.People)
	}
}
