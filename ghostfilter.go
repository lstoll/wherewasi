package main

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Ghost filtering
//
// Google Takeout location history merges every device on the account. When a
// device was left behind somewhere (e.g. a tablet at home) while the phone
// travelled, the history alternates between the two, making it look like we
// teleported back and forth.
//
// A ghost anchor declares "a device sat at this spot during this period". For
// each anchor, points within its radius are checked against the nearest
// non-anchor points before and after them. If it would have been physically
// impossible to be at the anchor at that time given where the other points
// put us, the anchor point is marked excluded. Points are never deleted; they
// get an excluded_reason, which queries skip.

const ghostReasonPrefix = "ghost:"

type ghostAnchor struct {
	Name    string
	Lat     float64
	Lng     float64
	RadiusM float64
	From    time.Time // inclusive
	To      time.Time // exclusive
}

// parseGhostAnchor parses name=x,lat=1.2,lng=3.4,radius=1000,from=2015-08-01,to=2017-07-01
func parseGhostAnchor(s string) (ghostAnchor, error) {
	a := ghostAnchor{RadiusM: 1000}
	seen := map[string]bool{}
	for kv := range strings.SplitSeq(s, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(kv), "=")
		if !ok {
			return a, fmt.Errorf("anchor %q: expected key=value, got %q", s, kv)
		}
		seen[k] = true
		var err error
		switch k {
		case "name":
			a.Name = v
		case "lat":
			a.Lat, err = strconv.ParseFloat(v, 64)
		case "lng":
			a.Lng, err = strconv.ParseFloat(v, 64)
		case "radius":
			a.RadiusM, err = strconv.ParseFloat(v, 64)
		case "from":
			a.From, err = time.Parse(time.DateOnly, v)
		case "to":
			a.To, err = time.Parse(time.DateOnly, v)
		default:
			return a, fmt.Errorf("anchor %q: unknown key %q", s, k)
		}
		if err != nil {
			return a, fmt.Errorf("anchor %q: parsing %s: %v", s, k, err)
		}
	}
	for _, k := range []string{"name", "lat", "lng", "from", "to"} {
		if !seen[k] {
			return a, fmt.Errorf("anchor %q: missing %s", s, k)
		}
	}
	if strings.Contains(a.Name, ":") {
		return a, fmt.Errorf("anchor %q: name can't contain ':'", s)
	}
	if !a.To.After(a.From) {
		return a, fmt.Errorf("anchor %q: to must be after from", s)
	}
	return a, nil
}

type ghostPoint struct {
	ID  int64
	T   time.Time
	Lat float64
	Lng float64
}

type ghostParams struct {
	// MinDwell is the shortest plausible stay at the anchor between two
	// non-anchor points when at least one of them is FarKm or more away.
	// Shorter feasible windows are treated as ghost. This catches e.g. the
	// phone being silent overnight in another city while the left-behind
	// device keeps pinging. It doesn't apply to local trips, where popping
	// home for an hour is normal.
	MinDwell time.Duration
	FarKm    float64
	// LocalMinDwell is the same for local trips. It stops a few ghost pings
	// leaking through when the phone is quiet for a while somewhere nearby.
	LocalMinDwell time.Duration
	// A non-anchor point only counts as evidence if another non-anchor point
	// within CorroborateKm and CorroborateWithin backs it up, so a single GPS
	// glitch can't exclude hours of real points.
	CorroborateKm     float64
	CorroborateWithin time.Duration
}

var defaultGhostParams = ghostParams{
	MinDwell:          3 * time.Hour,
	FarKm:             50,
	LocalMinDwell:     30 * time.Minute,
	CorroborateKm:     25,
	CorroborateWithin: 2 * time.Hour,
}

// travelTime is a deliberately generous door-to-door estimate: driving for
// shorter distances, flying with airport overhead for longer ones.
func travelTime(km float64) time.Duration {
	var hours float64
	if km <= 300 {
		hours = km / 90
	} else {
		hours = 2.5 + km/750
	}
	return time.Duration(hours * float64(time.Hour))
}

func haversineKm(lat1, lng1, lat2, lng2 float64) float64 {
	const r = 6371.0
	rad := math.Pi / 180
	dlat := (lat2 - lat1) * rad
	dlng := (lng2 - lng1) * rad
	a := math.Sin(dlat/2)*math.Sin(dlat/2) +
		math.Cos(lat1*rad)*math.Cos(lat2*rad)*math.Sin(dlng/2)*math.Sin(dlng/2)
	return 2 * r * math.Asin(math.Sqrt(a))
}

// classifyGhosts returns the exclusion reason for each ghost point ID. points
// must be sorted by time. Anchors are applied in order, and points excluded by
// an earlier anchor are not used as evidence for later ones.
func classifyGhosts(points []ghostPoint, anchors []ghostAnchor, params ghostParams) map[int64]string {
	excluded := map[int64]string{}

	for _, a := range anchors {
		dist := func(p ghostPoint) float64 { return haversineKm(a.Lat, a.Lng, p.Lat, p.Lng) }
		atAnchor := func(p ghostPoint) bool { return dist(p)*1000 <= a.RadiusM }

		var others []ghostPoint
		for _, p := range points {
			if _, ok := excluded[p.ID]; !ok && !atAnchor(p) {
				others = append(others, p)
			}
		}
		corroborated := corroboratedPoints(others, params)

		// live is the anchor points plus the non-anchor points we trust as
		// evidence, in time order.
		live := make([]ghostPoint, 0, len(points))
		for _, p := range points {
			if _, ok := excluded[p.ID]; ok {
				continue
			}
			if atAnchor(p) || corroborated[p.ID] {
				live = append(live, p)
			}
		}

		for i := 0; i < len(live); {
			if !atAnchor(live[i]) {
				i++
				continue
			}
			// live[i:j] is a maximal run of anchor points
			j := i
			for j < len(live) && atAnchor(live[j]) {
				j++
			}

			var (
				lo, hi           time.Time // feasible window for being at the anchor
				prevKm, nextKm   float64
				hasPrev, hasNext = i > 0, j < len(live)
			)
			if hasPrev {
				prevKm = dist(live[i-1])
				lo = live[i-1].T.Add(travelTime(prevKm))
			}
			if hasNext {
				nextKm = dist(live[j])
				hi = live[j].T.Add(-travelTime(nextKm))
			}
			minDwell := params.LocalMinDwell
			if max(prevKm, nextKm) >= params.FarKm {
				minDwell = params.MinDwell
			}
			windowTooShort := hasPrev && hasNext && hi.Sub(lo) < minDwell

			for _, p := range live[i:j] {
				if p.T.Before(a.From) || !p.T.Before(a.To) {
					continue
				}
				var rule string
				switch {
				case hasPrev && p.T.Before(lo):
					rule = "too-soon-after-away"
				case hasNext && p.T.After(hi):
					rule = "too-late-before-away"
				case windowTooShort:
					rule = "window-too-short"
				default:
					continue
				}
				excluded[p.ID] = ghostReasonPrefix + a.Name + ":" + rule
			}
			i = j
		}
	}

	return excluded
}

// corroboratedPoints returns the IDs of points (sorted by time) that have at
// least one other point within params.CorroborateKm and
// params.CorroborateWithin.
func corroboratedPoints(points []ghostPoint, params ghostParams) map[int64]bool {
	ok := make(map[int64]bool, len(points))
	for i, p := range points {
		found := false
		for j := i - 1; j >= 0 && p.T.Sub(points[j].T) <= params.CorroborateWithin && !found; j-- {
			found = haversineKm(p.Lat, p.Lng, points[j].Lat, points[j].Lng) <= params.CorroborateKm
		}
		for j := i + 1; j < len(points) && points[j].T.Sub(p.T) <= params.CorroborateWithin && !found; j++ {
			found = haversineKm(p.Lat, p.Lng, points[j].Lat, points[j].Lng) <= params.CorroborateKm
		}
		if found {
			ok[p.ID] = true
		}
	}
	return ok
}

type ghostFilterCommand struct {
	log     logger
	storage *Storage

	anchors []ghostAnchor
	params  ghostParams
	apply   bool
}

func (g *ghostFilterCommand) run(ctx context.Context) error {
	from, to := g.anchors[0].From, g.anchors[0].To
	for _, a := range g.anchors[1:] {
		from, to = minTime(from, a.From), maxTime(to, a.To)
	}
	// Load some context either side, so runs at the edges have neighbours.
	from, to = from.AddDate(0, 0, -14), to.AddDate(0, 0, 14)

	points, err := g.storage.ghostCandidatePoints(ctx, from, to)
	if err != nil {
		return err
	}
	g.log.Printf("loaded %d google takeout points between %s and %s", len(points), from.Format(time.DateOnly), to.Format(time.DateOnly))

	excluded := classifyGhosts(points, g.anchors, g.params)

	// report by month and reason
	type key struct{ month, reason string }
	counts := map[key]int{}
	byID := make(map[int64]time.Time, len(points))
	for _, p := range points {
		byID[p.ID] = p.T
	}
	for id, reason := range excluded {
		counts[key{byID[id].UTC().Format("2006-01"), reason}]++
	}
	keys := make([]key, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].month != keys[j].month {
			return keys[i].month < keys[j].month
		}
		return keys[i].reason < keys[j].reason
	})
	for _, k := range keys {
		g.log.Printf("%s  %-45s %6d", k.month, k.reason, counts[k])
	}
	g.log.Printf("total: %d of %d points would be excluded", len(excluded), len(points))

	if !g.apply {
		g.log.Print("dry run, nothing written. Re-run with -apply to mark these points.")
		return nil
	}

	cleared, err := g.storage.applyGhostExclusions(ctx, excluded)
	if err != nil {
		return err
	}
	g.log.Printf("applied: cleared %d previous ghost marks, marked %d points", cleared, len(excluded))
	return nil
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// ghostCandidatePoints loads google takeout points in the range, sorted by
// actual instant. Timestamps are stored with mixed UTC offsets, so the range
// filter and ordering use unixepoch() rather than string comparison.
func (s *Storage) ghostCandidatePoints(ctx context.Context, from, to time.Time) ([]ghostPoint, error) {
	rows, err := s.db.QueryContext(ctx, `
		select rowid, timestamp, lat, lng from device_locations
		where raw_google_location is not null
		  and (excluded_reason is null or excluded_reason like 'ghost:%')
		  and unixepoch(timestamp) >= ? and unixepoch(timestamp) < ?`,
		from.Unix(), to.Unix())
	if err != nil {
		return nil, fmt.Errorf("loading points: %v", err)
	}
	defer func() { _ = rows.Close() }()

	var pts []ghostPoint
	for rows.Next() {
		var p ghostPoint
		if err := rows.Scan(&p.ID, &p.T, &p.Lat, &p.Lng); err != nil {
			return nil, fmt.Errorf("scanning point: %v", err)
		}
		pts = append(pts, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating points: %v", err)
	}

	slices.SortFunc(pts, func(a, b ghostPoint) int {
		if c := a.T.Compare(b.T); c != 0 {
			return c
		}
		return int(a.ID - b.ID)
	})
	return pts, nil
}

// applyGhostExclusions replaces all existing ghost marks with the given set,
// in one transaction, so re-running with different anchors is consistent.
func (s *Storage) applyGhostExclusions(ctx context.Context, excluded map[int64]string) (cleared int64, err error) {
	err = s.execTx(ctx, func(ctx context.Context, tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `update device_locations set excluded_reason = null where excluded_reason like 'ghost:%'`)
		if err != nil {
			return fmt.Errorf("clearing previous ghost marks: %v", err)
		}
		if cleared, err = res.RowsAffected(); err != nil {
			return err
		}

		stmt, err := tx.PrepareContext(ctx, `update device_locations set excluded_reason = ? where rowid = ?`)
		if err != nil {
			return err
		}
		defer func() { _ = stmt.Close() }()
		for id, reason := range excluded {
			if _, err := stmt.ExecContext(ctx, reason, id); err != nil {
				return fmt.Errorf("marking %d: %v", id, err)
			}
		}
		return nil
	})
	return cleared, err
}
