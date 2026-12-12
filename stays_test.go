package main

import (
	"encoding/json"
	"testing"
)

// offset returns a point roughly dx metres east and dy metres north of base.
func offset(base locPoint, dx, dy float64, t int64) locPoint {
	return locPoint{Lat: base.Lat + dy/111_320, Lng: base.Lng + dx/(111_320*0.75), T: t, Acc: 10}
}

var stayBase = locPoint{Lat: 41.5, Lng: -81.7}

// sitAt adds points every step seconds for dur seconds, jittering within ~30m.
func sitAt(pts []locPoint, at locPoint, start, dur, step int64) []locPoint {
	for t := start; t <= start+dur; t += step {
		j := float64(t%7) * 4
		pts = append(pts, offset(at, j, -j, t))
	}
	return pts
}

// travel adds points along a straight line from a to b.
func travel(pts []locPoint, a, b locPoint, start, dur, step int64) []locPoint {
	for t := start + step; t < start+dur; t += step {
		f := float64(t-start) / float64(dur)
		pts = append(pts, locPoint{Lat: a.Lat + (b.Lat-a.Lat)*f, Lng: a.Lng + (b.Lng-a.Lng)*f, T: t, Acc: 10})
	}
	return pts
}

func TestDetectStaysDay(t *testing.T) {
	home := stayBase
	work := offset(stayBase, 4000, 2000, 0) // ~4.5km away
	cafe := offset(work, 300, 0, 0)

	var pts []locPoint
	pts = sitAt(pts, home, 0, 8*3600, 120)                  // home until 08:00
	pts = travel(pts, home, work, 8*3600, 15*60, 30)        // drive
	pts = sitAt(pts, work, 8*3600+15*60, 4*3600, 120)       // work
	pts = travel(pts, work, cafe, 12*3600+15*60, 5*60, 30)  // walk
	pts = sitAt(pts, cafe, 12*3600+20*60, 40*60, 60)        // lunch
	pts = append(pts, offset(cafe, 2000, 0, 12*3600+30*60)) // one GPS glitch mid-lunch
	pts = travel(pts, cafe, work, 13*3600, 5*60, 30)
	pts = sitAt(pts, work, 13*3600+5*60, 4*3600, 120)
	sortPoints(pts)

	stays, moves := detectStays(pts)
	if len(stays) != 4 {
		for _, s := range stays {
			t.Logf("stay %d-%d (%d pts)", s.Start, s.End, s.Points)
		}
		t.Fatalf("want 4 stays (home, work, cafe, work), got %d", len(stays))
	}
	if len(moves) != 3 {
		t.Fatalf("want 3 moves, got %d", len(moves))
	}
	if d := haversineM(stays[2].Lat, stays[2].Lng, cafe.Lat, cafe.Lng); d > 60 {
		t.Errorf("lunch stay centre is %.0fm from the cafe", d)
	}
	if moves[0].Mode != "drive" || moves[1].Mode != "walk" {
		t.Errorf("want drive then walk, got %s then %s", moves[0].Mode, moves[1].Mode)
	}
	if moves[0].Km < 4 || moves[0].Km > 6 {
		t.Errorf("drive to work should be ~4.5km, got %.2f", moves[0].Km)
	}
}

func TestDetectStaysOvernightGapIsOneStay(t *testing.T) {
	var pts []locPoint
	pts = sitAt(pts, stayBase, 0, 3600, 300)
	pts = sitAt(pts, stayBase, 9*3600, 3600, 300) // phone silent for 8 hours at home
	stays, _ := detectStays(pts)
	if len(stays) != 1 || stays[0].End-stays[0].Start < 9*3600 {
		t.Fatalf("want one long stay across the gap, got %+v", stays)
	}
}

func TestDetectStaysPassingThroughIsNotAStay(t *testing.T) {
	var pts []locPoint
	pts = travel(pts, stayBase, offset(stayBase, 20000, 0, 0), 0, 30*60, 20)
	if stays, _ := detectStays(pts); len(stays) != 0 {
		t.Fatalf("driving through should give no stays, got %d", len(stays))
	}
}

func TestMoveMode(t *testing.T) {
	for _, tc := range []struct {
		metres float64
		secs   int64
		want   string
	}{
		{300, 60, "walk"},
		{2000, 25 * 60, "walk"},
		{4500, 15 * 60, "drive"},
		{700_000, 2 * 3600, "flight"},
		{377_000, 17 * 3600, "travel"},
	} {
		if got := moveMode(tc.metres, tc.secs); got != tc.want {
			t.Errorf("%.0fm in %ds: got %s, want %s", tc.metres, tc.secs, got, tc.want)
		}
	}
}

func TestNameStays(t *testing.T) {
	cafe := offset(stayBase, 300, 0, 0)
	stays := []stay{
		{Lat: stayBase.Lat, Lng: stayBase.Lng, Start: 0, End: 3600},
		{Lat: cafe.Lat, Lng: cafe.Lng, Start: 5000, End: 7000},
		{Lat: 10, Lng: 10, Start: 8000, End: 9000},
		{Lat: cafe.Lat, Lng: cafe.Lng, Start: 10000, End: 10000 + 8*3600}, // overnight
	}
	checkins := []rangeCheckin{{T: 5100, Venue: "Kettle", Lat: cafe.Lat, Lng: cafe.Lng, With: []string{"Alice"}}}
	venues := []nearbyVenue{
		{Name: "Corner Shop", Lat: stayBase.Lat, Lng: stayBase.Lng + 0.0003, Checkins: 2},
		{Name: "Busy Bar", Lat: stayBase.Lat + 0.0003, Lng: stayBase.Lng, Checkins: 9},
		{Name: "Far Away", Lat: stayBase.Lat + 0.01, Lng: stayBase.Lng, Checkins: 99},
	}
	nameStays(stays, checkins, venues)

	if s := stays[0]; s.Name != "Busy Bar" || !s.Guess || s.Checkin {
		t.Errorf("first stay: want a guess of the busiest nearby venue, got %+v", s)
	}
	if s := stays[1]; s.Name != "Kettle" || s.Guess || !s.Checkin || len(s.With) != 1 {
		t.Errorf("second stay: want the check-in, got %+v", s)
	}
	if s := stays[2]; s.Name != "" {
		t.Errorf("third stay: want no name, got %q", s.Name)
	}
	checkins = append(checkins, rangeCheckin{T: 20000, Venue: "Kettle", Lat: cafe.Lat, Lng: cafe.Lng})
	nameStays(stays[3:], checkins, venues)
	if s := stays[3]; s.Name != "" || s.Checkin {
		t.Errorf("long stay: want no name even with a check-in during it, got %+v", s)
	}
}

func TestLocPointJSON(t *testing.T) {
	b, err := json.Marshal([]locPoint{{Lng: -81.5, Lat: 41.25, T: 1700000000, Acc: 12}})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := string(b), `[[-81.5,41.25,1700000000,12]]`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
}

func TestSamplePoints(t *testing.T) {
	pts := make([]locPoint, 1001)
	for i := range pts {
		pts[i].T = int64(i)
	}
	out := samplePoints(pts, 100)
	if len(out) > 101 || out[0].T != 0 || out[len(out)-1].T != 1000 {
		t.Errorf("got %d points, first %d last %d", len(out), out[0].T, out[len(out)-1].T)
	}
}

func sortPoints(pts []locPoint) {
	for i := 1; i < len(pts); i++ {
		for j := i; j > 0 && pts[j].T < pts[j-1].T; j-- {
			pts[j], pts[j-1] = pts[j-1], pts[j]
		}
	}
}
