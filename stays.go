package main

import (
	"encoding/json"
	"math"
	"sort"
)

// Stay and move detection
//
// Location points are grouped into stays (time spent within a small radius)
// and the moves between them. This is deliberately simple: walk the points in
// time order, grow a cluster while points stay within stayRadiusM of its
// centroid, and keep it as a stay if it lasted at least stayMinDuration.
// Brief GPS jumps out of the cluster are tolerated.

const (
	stayRadiusM      = 150
	stayMinDuration  = 8 * 60  // seconds
	stayOutlierSkip  = 3       // points that may briefly leave a cluster
	stayOutlierLimit = 10 * 60 // seconds an excursion may last and still rejoin
	stayMergeGap     = 20 * 60 // merge stays at the same spot this close in time
)

type locPoint struct {
	Lng float64
	Lat float64
	T   int64 // unix seconds
	Acc int
}

// MarshalJSON writes a point compactly as [lng, lat, t, acc].
func (p locPoint) MarshalJSON() ([]byte, error) {
	b := make([]byte, 0, 48)
	b = append(b, '[')
	b = appendFloat(b, p.Lng)
	b = append(b, ',')
	b = appendFloat(b, p.Lat)
	b = append(b, ',')
	b = appendInt(b, p.T)
	b = append(b, ',')
	b = appendInt(b, int64(p.Acc))
	b = append(b, ']')
	return b, nil
}

// UnmarshalJSON reads the [lng, lat, t, acc] form written by MarshalJSON.
func (p *locPoint) UnmarshalJSON(b []byte) error {
	var a [4]float64
	if err := json.Unmarshal(b, &a); err != nil {
		return err
	}
	*p = locPoint{Lng: a[0], Lat: a[1], T: int64(a[2]), Acc: int(a[3])}
	return nil
}

type stay struct {
	Lat      float64  `json:"lat"`
	Lng      float64  `json:"lng"`
	Start    int64    `json:"start"`
	End      int64    `json:"end"`
	Points   int      `json:"n"`
	Name     string   `json:"name,omitempty"`
	Category string   `json:"category,omitempty"`
	Guess    bool     `json:"guess,omitempty"`   // named after a nearby venue, not a check-in
	Checkin  bool     `json:"checkin,omitempty"` // a check-in happened during this stay
	With     []string `json:"with,omitempty"`
}

type move struct {
	Start int64   `json:"start"`
	End   int64   `json:"end"`
	Km    float64 `json:"km"`
	Mode  string  `json:"mode"`
}

func haversineM(lat1, lng1, lat2, lng2 float64) float64 {
	const r = 6371000.0
	rad := math.Pi / 180
	dlat := (lat2 - lat1) * rad
	dlng := (lng2 - lng1) * rad
	a := math.Sin(dlat/2)*math.Sin(dlat/2) +
		math.Cos(lat1*rad)*math.Cos(lat2*rad)*math.Sin(dlng/2)*math.Sin(dlng/2)
	return 2 * r * math.Asin(math.Sqrt(a))
}

// detectStays groups time-sorted points into stays and the moves between
// them.
func detectStays(pts []locPoint) ([]stay, []move) {
	var stays []stay
	n := len(pts)
	for i := 0; i < n; {
		cLat, cLng, count := pts[i].Lat, pts[i].Lng, 1
		last := i // last point that belongs to the cluster
		j := i + 1
		for j < n {
			if haversineM(cLat, cLng, pts[j].Lat, pts[j].Lng) <= stayRadiusM {
				count++
				cLat += (pts[j].Lat - cLat) / float64(count)
				cLng += (pts[j].Lng - cLng) / float64(count)
				last = j
				j++
				continue
			}
			// Tolerate a brief excursion if we come back soon.
			rejoin := -1
			for k := j + 1; k < n && k <= j+stayOutlierSkip; k++ {
				if pts[k].T-pts[last].T > stayOutlierLimit {
					break
				}
				if haversineM(cLat, cLng, pts[k].Lat, pts[k].Lng) <= stayRadiusM {
					rejoin = k
					break
				}
			}
			if rejoin < 0 {
				break
			}
			j = rejoin
		}
		if pts[last].T-pts[i].T >= stayMinDuration {
			stays = append(stays, stay{Lat: cLat, Lng: cLng, Start: pts[i].T, End: pts[last].T, Points: count})
			i = last + 1
		} else {
			i++
		}
	}

	stays = mergeStays(stays)
	return stays, movesBetween(pts, stays)
}

func mergeStays(stays []stay) []stay {
	if len(stays) < 2 {
		return stays
	}
	out := []stay{stays[0]}
	for _, s := range stays[1:] {
		p := &out[len(out)-1]
		if s.Start-p.End <= stayMergeGap && haversineM(p.Lat, p.Lng, s.Lat, s.Lng) <= stayRadiusM {
			total := float64(p.Points + s.Points)
			p.Lat = (p.Lat*float64(p.Points) + s.Lat*float64(s.Points)) / total
			p.Lng = (p.Lng*float64(p.Points) + s.Lng*float64(s.Points)) / total
			p.Points += s.Points
			p.End = s.End
			continue
		}
		out = append(out, s)
	}
	return out
}

func movesBetween(pts []locPoint, stays []stay) []move {
	var moves []move
	for k := 1; k < len(stays); k++ {
		a, b := stays[k-1], stays[k]
		// path: from a's centre, through the points in between, to b's centre
		lat, lng := a.Lat, a.Lng
		var m float64
		lo := sort.Search(len(pts), func(i int) bool { return pts[i].T > a.End })
		for i := lo; i < len(pts) && pts[i].T < b.Start; i++ {
			m += haversineM(lat, lng, pts[i].Lat, pts[i].Lng)
			lat, lng = pts[i].Lat, pts[i].Lng
		}
		m += haversineM(lat, lng, b.Lat, b.Lng)
		moves = append(moves, move{Start: a.End, End: b.Start, Km: math.Round(m/10) / 100, Mode: moveMode(m, b.Start-a.End)})
	}
	return moves
}

func moveMode(metres float64, secs int64) string {
	// Points near either end get absorbed into the stays, so short moves look
	// implausibly fast. Under this distance, assume walking.
	if metres < 800 {
		return "walk"
	}
	if secs <= 0 {
		return "travel"
	}
	kmh := metres / 1000 / (float64(secs) / 3600)
	switch {
	case metres > 100_000 && kmh > 200:
		return "flight"
	case secs > 3*60*60:
		// Hours between stays usually means sparse data rather than a
		// very slow drive, so don't guess.
		return "travel"
	case kmh < 6.5:
		return "walk"
	default:
		return "drive"
	}
}

type rangeCheckin struct {
	T        int64    `json:"t"`
	Venue    string   `json:"venue"`
	Category string   `json:"category,omitempty"`
	Lat      float64  `json:"lat"`
	Lng      float64  `json:"lng"`
	With     []string `json:"with,omitempty"`
}

type nearbyVenue struct {
	Name     string
	Category string
	Lat, Lng float64
	Checkins int
}

const (
	checkinMatchBefore = 20 * 60 // a check-in this long before a stay can belong to it
	checkinMatchAfter  = 5 * 60
	checkinMatchM      = 400
	venueGuessM        = 75
	// Longer stays are usually home, work or a hotel. A check-in during one
	// is more likely a bar down the road than the place itself, so they're
	// left unnamed and the check-ins listed on their own.
	nameMaxDuration = 3 * 60 * 60
)

// nameStays names stays after a check-in made during them, or failing that
// the most-visited venue close by.
func nameStays(stays []stay, checkins []rangeCheckin, venues []nearbyVenue) {
	for i := range stays {
		s := &stays[i]
		if s.End-s.Start > nameMaxDuration {
			continue
		}
		best, bestDT := -1, int64(math.MaxInt64)
		for ci, c := range checkins {
			if c.T < s.Start-checkinMatchBefore || c.T > s.End+checkinMatchAfter {
				continue
			}
			if haversineM(s.Lat, s.Lng, c.Lat, c.Lng) > checkinMatchM {
				continue
			}
			dt := c.T - s.Start
			if dt < 0 {
				dt = -dt
			}
			if dt < bestDT {
				best, bestDT = ci, dt
			}
		}
		if best >= 0 {
			c := checkins[best]
			s.Name, s.Category, s.Checkin, s.With = c.Venue, c.Category, true, c.With
			continue
		}
		var guess *nearbyVenue
		for vi := range venues {
			v := &venues[vi]
			if haversineM(s.Lat, s.Lng, v.Lat, v.Lng) > venueGuessM {
				continue
			}
			if guess == nil || v.Checkins > guess.Checkins {
				guess = v
			}
		}
		if guess != nil {
			s.Name, s.Category, s.Guess = guess.Name, guess.Category, true
		}
	}
}
