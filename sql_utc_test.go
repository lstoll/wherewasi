package main

import (
	"context"
	"database/sql"
	"log"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	sqlite3 "github.com/mattn/go-sqlite3"
)

func TestUTCTimestampMigration(t *testing.T) {
	ctx := context.Background()

	idx := slices.IndexFunc(migrations, func(m migration) bool { return m.Idx == 202612120002 })
	if idx < 0 {
		t.Fatal("UTC migration not found")
	}

	connStr := buildConnStr(filepath.Join(t.TempDir(), "utc.db"), false)
	l := log.New(os.Stderr, "", log.LstdFlags)

	// Migrate up to just before the UTC migration.
	all := migrations
	migrations = all[:idx]
	s, err := newStorage(ctx, l, connStr)
	migrations = all
	if err != nil {
		t.Fatal(err)
	}

	// Shapes seen in real data.
	stored := []string{
		"2010-08-20 08:52:25.517-05:00",
		"2016-01-10 23:30:00.53-06:00",
		"2016-01-10 23:30:00.8-06:00",
		"2016-07-04 20:00:01-05:00",
		"2015-03-01 09:00:00+11:00",
		"2026-12-12 13:12:09+00:00",
	}
	for _, ts := range stored {
		if _, err := s.db.ExecContext(ctx, `insert into device_locations (lat, lng, timestamp) values (0, 0, ?)`, ts); err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.ExecContext(ctx, `insert into checkins (id, checkin_time) values (?, ?)`, newDBID(), ts); err != nil {
			t.Fatal(err)
		}
	}

	if err := s.migrate(ctx); err != nil {
		t.Fatalf("running UTC migration: %v", err)
	}

	for _, q := range []string{
		`select cast(timestamp as text) from device_locations order by rowid`,
		`select cast(checkin_time as text) from checkins order by rowid`,
	} {
		rows, err := s.db.QueryContext(ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		var i int
		for rows.Next() {
			var got sql.NullString
			if err := rows.Scan(&got); err != nil {
				t.Fatal(err)
			}
			want, err := time.Parse(sqlite3.SQLiteTimestampFormats[0], stored[i])
			if err != nil {
				t.Fatal(err)
			}
			wantStr := want.UTC().Format(sqlite3.SQLiteTimestampFormats[0])
			if got.String != wantStr {
				t.Errorf("%s: stored %q became %q, want %q", q, stored[i], got.String, wantStr)
			}
			i++
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		_ = rows.Close()
		if i != len(stored) {
			t.Errorf("%s: got %d rows, want %d", q, i, len(stored))
		}
	}

	// Scanning through the driver gives the same instants.
	var first time.Time
	if err := s.db.QueryRowContext(ctx, `select timestamp from device_locations order by rowid limit 1`).Scan(&first); err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2010, 8, 20, 13, 52, 25, 517e6, time.UTC); !first.Equal(want) {
		t.Errorf("scanned %s, want %s", first, want)
	}
}
