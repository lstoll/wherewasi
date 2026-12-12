package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// Queries backing the JSON API. All times stored in the database are UTC (see
// the 202612120002 migration), so time range filters can compare strings, as
// long as the bound values are UTC too.

type hourCount struct {
	Hour     time.Time // UTC, truncated to the hour
	Points   int
	Checkins int
}

// HourlyCounts returns the number of included location points and check-ins
// per UTC hour, across all time.
func (s *Storage) HourlyCounts(ctx context.Context) ([]hourCount, error) {
	byHour := map[string]*hourCount{}
	get := func(h string) (*hourCount, error) {
		if c, ok := byHour[h]; ok {
			return c, nil
		}
		t, err := time.Parse("2006-01-02 15", h)
		if err != nil {
			return nil, fmt.Errorf("parsing hour %q: %v", h, err)
		}
		c := &hourCount{Hour: t}
		byHour[h] = c
		return c, nil
	}

	for _, q := range []struct {
		sql string
		add func(*hourCount, int)
	}{
		{`select substr(timestamp, 1, 13), count(*) from device_locations
		  where excluded_reason is null and timestamp is not null group by 1`,
			func(c *hourCount, n int) { c.Points += n }},
		{`select substr(checkin_time, 1, 13), count(*) from checkins
		  where checkin_time is not null group by 1`,
			func(c *hourCount, n int) { c.Checkins += n }},
	} {
		rows, err := s.db.QueryContext(ctx, q.sql)
		if err != nil {
			return nil, fmt.Errorf("hourly counts: %v", err)
		}
		for rows.Next() {
			var (
				h string
				n int
			)
			if err := rows.Scan(&h, &n); err != nil {
				_ = rows.Close()
				return nil, err
			}
			c, err := get(h)
			if err != nil {
				_ = rows.Close()
				return nil, err
			}
			q.add(c, n)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}

	out := make([]hourCount, 0, len(byHour))
	for _, c := range byHour {
		out = append(out, *c)
	}
	return out, nil
}

// DataVersion changes whenever locations or check-ins are added, so cached
// aggregates can be invalidated.
func (s *Storage) DataVersion(ctx context.Context) (string, error) {
	var locs, cis sql.NullInt64
	if err := s.db.QueryRowContext(ctx, `select max(rowid) from device_locations`).Scan(&locs); err != nil {
		return "", err
	}
	if err := s.db.QueryRowContext(ctx, `select count(*) from checkins`).Scan(&cis); err != nil {
		return "", err
	}
	return fmt.Sprintf("%d/%d", locs.Int64, cis.Int64), nil
}

type tripSpan struct {
	Name  string `json:"name"`
	Start string `json:"start"` // YYYY-MM-DD, inclusive
	End   string `json:"end"`   // YYYY-MM-DD, inclusive
	Where string `json:"where,omitempty"`
}

func (s *Storage) Trips(ctx context.Context, like string) ([]tripSpan, error) {
	q := `select coalesce(name, ''), substr(start_date, 1, 10), substr(end_date, 1, 10), coalesce(primary_location, '')
	      from trips where start_date is not null and end_date is not null`
	var args []any
	if like != "" {
		q += ` and (name like ? escape '\' or primary_location like ? escape '\')`
		args = append(args, like, like)
	}
	q += ` order by start_date desc`
	if like != "" {
		q += ` limit 6`
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("listing trips: %v", err)
	}
	defer func() { _ = rows.Close() }()
	out := []tripSpan{}
	for rows.Next() {
		var t tripSpan
		if err := rows.Scan(&t.Name, &t.Start, &t.End, &t.Where); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// PointsBetween returns included location points in [from, to), oldest first,
// with accuracy no worse than maxAcc metres.
func (s *Storage) PointsBetween(ctx context.Context, from, to time.Time, maxAcc int) ([]locPoint, error) {
	rows, err := s.db.QueryContext(ctx, `
		select lng, lat, unixepoch(timestamp), coalesce(accuracy, 0) from device_locations
		where timestamp >= ? and timestamp < ? and excluded_reason is null
		  and (accuracy is null or accuracy <= ?)
		order by timestamp`, from.UTC(), to.UTC(), maxAcc)
	if err != nil {
		return nil, fmt.Errorf("loading points: %v", err)
	}
	defer func() { _ = rows.Close() }()
	out := []locPoint{}
	for rows.Next() {
		var p locPoint
		if err := rows.Scan(&p.Lng, &p.Lat, &p.T, &p.Acc); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Storage) CheckinsBetween(ctx context.Context, from, to time.Time) ([]rangeCheckin, error) {
	rows, err := s.db.QueryContext(ctx, `
		select unixepoch(c.checkin_time), coalesce(v.name, ''), coalesce(v.category, ''), v.lat, v.lng,
		       coalesce(group_concat(p.name, char(31)), '')
		from checkins c
		join venues v on v.id = c.venue_id
		left join checkin_people cp on cp.checkin_id = c.id
		left join people p on p.id = cp.person_id
		where c.checkin_time >= ? and c.checkin_time < ?
		group by c.id
		order by c.checkin_time`, from.UTC(), to.UTC())
	if err != nil {
		return nil, fmt.Errorf("loading checkins: %v", err)
	}
	defer func() { _ = rows.Close() }()
	out := []rangeCheckin{}
	for rows.Next() {
		var (
			c    rangeCheckin
			with string
		)
		if err := rows.Scan(&c.T, &c.Venue, &c.Category, &c.Lat, &c.Lng, &with); err != nil {
			return nil, err
		}
		if with != "" {
			c.With = strings.Split(with, "\x1f")
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// VenuesIn returns venues inside the bounding box, with how often we've
// checked in to each.
func (s *Storage) VenuesIn(ctx context.Context, minLat, maxLat, minLng, maxLng float64) ([]nearbyVenue, error) {
	rows, err := s.db.QueryContext(ctx, `
		select coalesce(v.name, ''), coalesce(v.category, ''), v.lat, v.lng, count(c.id)
		from venues v join checkins c on c.venue_id = v.id
		where v.lat between ? and ? and v.lng between ? and ?
		group by v.id`, minLat, maxLat, minLng, maxLng)
	if err != nil {
		return nil, fmt.Errorf("loading venues: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var out []nearbyVenue
	for rows.Next() {
		var v nearbyVenue
		if err := rows.Scan(&v.Name, &v.Category, &v.Lat, &v.Lng, &v.Checkins); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// PointsIn returns included points inside the bounding box, in no order.
func (s *Storage) PointsIn(ctx context.Context, minLat, maxLat, minLng, maxLng float64) ([]locPoint, error) {
	rows, err := s.db.QueryContext(ctx, `
		select lng, lat, unixepoch(timestamp) from device_locations
		where lat between ? and ? and lng between ? and ? and excluded_reason is null`,
		minLat, maxLat, minLng, maxLng)
	if err != nil {
		return nil, fmt.Errorf("loading points: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var out []locPoint
	for rows.Next() {
		var p locPoint
		if err := rows.Scan(&p.Lng, &p.Lat, &p.T); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type searchHit struct {
	ID    string  `json:"id"`
	Name  string  `json:"name"`
	Count int     `json:"n"`
	Last  int64   `json:"last"` // unix seconds of the most recent check-in
	Where string  `json:"where,omitempty"`
	Lat   float64 `json:"lat,omitempty"`
	Lng   float64 `json:"lng,omitempty"`
}

func (s *Storage) SearchPeople(ctx context.Context, like string) ([]searchHit, error) {
	return s.searchHits(ctx, `
		select p.id, p.name, count(*), max(unixepoch(c.checkin_time)), '', 0, 0
		from people p
		join checkin_people cp on cp.person_id = p.id
		join checkins c on c.id = cp.checkin_id
		where p.name like ? escape '\'
		group by p.id order by count(*) desc limit 6`, like)
}

func (s *Storage) SearchPlaces(ctx context.Context, like string) ([]searchHit, error) {
	return s.searchHits(ctx, `
		select v.id, v.name, count(*), max(unixepoch(c.checkin_time)), coalesce(v.city, ''), v.lat, v.lng
		from venues v
		join checkins c on c.venue_id = v.id
		where v.name like ? escape '\' or v.city like ? escape '\'
		group by v.id order by count(*) desc limit 6`, like, like)
}

func (s *Storage) searchHits(ctx context.Context, q string, args ...any) ([]searchHit, error) {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("searching: %v", err)
	}
	defer func() { _ = rows.Close() }()
	out := []searchHit{}
	for rows.Next() {
		var h searchHit
		if err := rows.Scan(&h.ID, &h.Name, &h.Count, &h.Last, &h.Where, &h.Lat, &h.Lng); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// likePattern turns user input into a LIKE pattern matching it anywhere.
func likePattern(q string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(q) + "%"
}

type timeRange struct{ From, To time.Time }

// checkinFilter selects check-ins. Venues and time ranges are alternatives
// (any of them matches); people must all have been there.
type checkinFilter struct {
	Venues []string
	People []string
	Ranges []timeRange
	Limit  int
}

type matchedCheckin struct {
	rangeCheckin
	VenueID string `json:"venueId"`
}

// CheckinsMatching returns check-ins matching f, newest first.
func (s *Storage) CheckinsMatching(ctx context.Context, f checkinFilter) ([]matchedCheckin, error) {
	var (
		where []string
		args  []any
	)
	if len(f.Venues) > 0 {
		where = append(where, "c.venue_id in (?"+strings.Repeat(", ?", len(f.Venues)-1)+")")
		for _, v := range f.Venues {
			args = append(args, v)
		}
	}
	for _, p := range f.People {
		where = append(where, "exists (select 1 from checkin_people cp where cp.checkin_id = c.id and cp.person_id = ?)")
		args = append(args, p)
	}
	if len(f.Ranges) > 0 {
		var ors []string
		for _, r := range f.Ranges {
			ors = append(ors, "(c.checkin_time >= ? and c.checkin_time < ?)")
			args = append(args, r.From.UTC(), r.To.UTC())
		}
		where = append(where, "("+strings.Join(ors, " or ")+")")
	}
	if len(where) == 0 {
		return nil, fmt.Errorf("no filters")
	}
	args = append(args, f.Limit)

	rows, err := s.db.QueryContext(ctx, `
		select unixepoch(c.checkin_time), v.id, coalesce(v.name, ''), coalesce(v.category, ''), v.lat, v.lng,
		       coalesce((select group_concat(p.name, char(31)) from checkin_people cp
		                 join people p on p.id = cp.person_id where cp.checkin_id = c.id), '')
		from checkins c
		join venues v on v.id = c.venue_id
		where `+strings.Join(where, " and ")+`
		order by c.checkin_time desc
		limit ?`, args...)
	if err != nil {
		return nil, fmt.Errorf("matching checkins: %v", err)
	}
	defer func() { _ = rows.Close() }()
	out := []matchedCheckin{}
	for rows.Next() {
		var (
			c    matchedCheckin
			with string
		)
		if err := rows.Scan(&c.T, &c.VenueID, &c.Venue, &c.Category, &c.Lat, &c.Lng, &with); err != nil {
			return nil, err
		}
		if with != "" {
			c.With = strings.Split(with, "\x1f")
		}
		out = append(out, c)
	}
	return out, rows.Err()
}
