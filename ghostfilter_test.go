package main

import (
	"slices"
	"testing"
	"time"
)

// Generic city-centre coordinates, roughly 720km apart, plus a nearby town.
var (
	home   = [2]float64{41.4993, -81.6944}
	far    = [2]float64{36.1627, -86.7816}
	nearby = [2]float64{41.0814, -81.519} // ~45km from home
)

type ghostSeq struct {
	pts []ghostPoint
	id  int64
}

// every adds points at loc every step in [from, to)
func (s *ghostSeq) every(loc [2]float64, from, to time.Time, step time.Duration) []int64 {
	var ids []int64
	for t := from; t.Before(to); t = t.Add(step) {
		s.id++
		s.pts = append(s.pts, ghostPoint{ID: s.id, T: t, Lat: loc[0], Lng: loc[1]})
		ids = append(ids, s.id)
	}
	return ids
}

func (s *ghostSeq) sorted() []ghostPoint {
	p := slices.Clone(s.pts)
	slices.SortFunc(p, func(a, b ghostPoint) int { return a.T.Compare(b.T) })
	return p
}

func day(d, h int) time.Time {
	return time.Date(2016, 9, d, h, 0, 0, 0, time.UTC)
}

var homeAnchor = ghostAnchor{
	Name: "home", Lat: home[0], Lng: home[1], RadiusM: 1000,
	From: day(1, 0), To: day(30, 0),
}

func TestClassifyGhostsTrip(t *testing.T) {
	var s ghostSeq
	// home device pings every 2 min for the whole period
	homeIDs := s.every(home, day(1, 0), day(20, 0), 2*time.Minute)
	// phone is in far from the 5th to the 10th, pinging every 30 min
	away := s.every(far, day(5, 12), day(10, 12), 30*time.Minute)

	ex := classifyGhosts(s.sorted(), []ghostAnchor{homeAnchor}, defaultGhostParams)

	for _, id := range away {
		if _, ok := ex[id]; ok {
			t.Fatalf("away point %d should never be excluded", id)
		}
	}

	ptByID := map[int64]time.Time{}
	for _, p := range s.pts {
		ptByID[p.ID] = p.T
	}
	for _, id := range homeIDs {
		ts := ptByID[id]
		_, gone := ex[id]
		switch {
		case ts.After(day(5, 13)) && ts.Before(day(10, 11)):
			if !gone {
				t.Errorf("home point at %s, mid-trip, should be excluded", ts)
			}
		case ts.Before(day(5, 8)) || ts.After(day(10, 16)):
			// well clear of the trip, allowing for travel time each way
			if gone {
				t.Errorf("home point at %s, outside the trip, should be kept (%s)", ts, ex[id])
			}
		}
	}
}

func TestClassifyGhostsOvernightGap(t *testing.T) {
	var s ghostSeq
	homeIDs := s.every(home, day(5, 0), day(7, 0), 2*time.Minute)
	// phone in far, silent overnight between 23:00 and 08:00
	s.every(far, day(5, 12), day(5, 23), 30*time.Minute)
	s.every(far, day(6, 8), day(6, 20), 30*time.Minute)

	ex := classifyGhosts(s.sorted(), []ghostAnchor{homeAnchor}, defaultGhostParams)

	ptByID := map[int64]time.Time{}
	for _, p := range s.pts {
		ptByID[p.ID] = p.T
	}
	for _, id := range homeIDs {
		ts := ptByID[id]
		if ts.After(day(5, 23)) && ts.Before(day(6, 8)) {
			if _, ok := ex[id]; !ok {
				t.Errorf("home point at %s during overnight gap should be excluded", ts)
			}
		}
	}
}

func TestClassifyGhostsLocalTripKept(t *testing.T) {
	var s ghostSeq
	homeIDs := s.every(home, day(5, 0), day(5, 10), 5*time.Minute)
	s.every(nearby, day(5, 11), day(5, 14), 10*time.Minute)
	homeIDs = append(homeIDs, s.every(home, day(5, 15), day(6, 0), 5*time.Minute)...)

	ex := classifyGhosts(s.sorted(), []ghostAnchor{homeAnchor}, defaultGhostParams)
	for _, id := range homeIDs {
		if r, ok := ex[id]; ok {
			t.Errorf("home point %d around a feasible local trip excluded: %s", id, r)
		}
	}
}

func TestClassifyGhostsOutsideRangeUntouched(t *testing.T) {
	var s ghostSeq
	s.every(far, day(5, 0), day(5, 12), 30*time.Minute)
	s.every(home, day(5, 1), day(5, 11), 2*time.Minute)

	a := homeAnchor
	a.From, a.To = day(10, 0), day(20, 0)
	if ex := classifyGhosts(s.sorted(), []ghostAnchor{a}, defaultGhostParams); len(ex) != 0 {
		t.Errorf("want nothing excluded outside the anchor range, got %d", len(ex))
	}
}

func TestClassifyGhostsAnchorOrder(t *testing.T) {
	// Phone in home (visiting), a device left in far pinging. The
	// far anchor should exclude the far pings; a home anchor
	// applied afterwards must not then treat them as evidence.
	var s ghostSeq
	visit := s.every(home, day(5, 0), day(8, 0), 10*time.Minute)
	ghost := s.every(far, day(5, 0), day(8, 0), 37*time.Minute)

	farAnchor := ghostAnchor{Name: "far", Lat: far[0], Lng: far[1], RadiusM: 1000, From: day(1, 0), To: day(30, 0)}
	ex := classifyGhosts(s.sorted(), []ghostAnchor{farAnchor, homeAnchor}, defaultGhostParams)

	for _, id := range visit {
		if r, ok := ex[id]; ok {
			t.Fatalf("visit point %d excluded: %s", id, r)
		}
	}
	var n int
	for _, id := range ghost {
		if _, ok := ex[id]; ok {
			n++
		}
	}
	if n < len(ghost)-2 {
		t.Errorf("want (nearly) all %d far ghost points excluded, got %d", len(ghost), n)
	}
}

func TestParseGhostAnchor(t *testing.T) {
	a, err := parseGhostAnchor("name=home,lat=41.4993,lng=-81.6944,radius=800,from=2015-08-01,to=2017-07-01")
	if err != nil {
		t.Fatal(err)
	}
	want := ghostAnchor{Name: "home", Lat: 41.4993, Lng: -81.6944, RadiusM: 800,
		From: time.Date(2015, 8, 1, 0, 0, 0, 0, time.UTC), To: time.Date(2017, 7, 1, 0, 0, 0, 0, time.UTC)}
	if a != want {
		t.Errorf("got %+v, want %+v", a, want)
	}

	for _, bad := range []string{
		"lat=1,lng=2,from=2015-01-01,to=2016-01-01",                   // no name
		"name=x,lat=1,lng=2,from=2016-01-01,to=2015-01-01",            // backwards
		"name=x,lat=1,lng=2,from=2015-01-01,to=2016-01-01,colour=red", // unknown key
		"name=a:b,lat=1,lng=2,from=2015-01-01,to=2016-01-01",          // colon in name
		"name=x,lat=nope,lng=2,from=2015-01-01,to=2016-01-01",         // bad float
	} {
		if _, err := parseGhostAnchor(bad); err == nil {
			t.Errorf("want error for %q", bad)
		}
	}
}

func TestClassifyGhostsLunchAtHomeKept(t *testing.T) {
	work := [2]float64{41.5200, -81.6944} // ~2.3km away
	var s ghostSeq
	s.every(work, day(5, 9), day(5, 12), 10*time.Minute)
	lunch := s.every(home, day(5, 12), day(5, 13), 2*time.Minute)
	s.every(work, day(5, 13).Add(10*time.Minute), day(5, 17), 10*time.Minute)

	ex := classifyGhosts(s.sorted(), []ghostAnchor{homeAnchor}, defaultGhostParams)
	var n int
	for _, id := range lunch {
		if _, ok := ex[id]; ok {
			n++
		}
	}
	// only the couple of points within driving time of work may go
	if n > 2 {
		t.Errorf("lunch at home: %d of %d points excluded", n, len(lunch))
	}
}

func TestClassifyGhostsSingleGlitchIgnored(t *testing.T) {
	var s ghostSeq
	homeIDs := s.every(home, day(5, 0), day(6, 0), 2*time.Minute)
	s.every(far, day(5, 12).Add(time.Minute), day(5, 12).Add(2*time.Minute), time.Minute) // one bogus fix

	if ex := classifyGhosts(s.sorted(), []ghostAnchor{homeAnchor}, defaultGhostParams); len(ex) != 0 {
		t.Errorf("a single uncorroborated far fix excluded %d of %d home points", len(ex), len(homeIDs))
	}
}
