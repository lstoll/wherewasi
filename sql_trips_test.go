package main

import (
	"testing"

	"github.com/ancientlore/go-tripit"
)

func TestUpsertTripitTrip(t *testing.T) {
	ctx, s := setupDB(t)

	trip := &tripit.Trip{
		Id:              "123",
		DisplayName:     "Holiday",
		StartDate:       "2024-01-02",
		EndDate:         "2024-01-09",
		PrimaryLocation: "Lisbon, Portugal",
		Description:     "a trip",
	}

	for range 2 {
		if err := s.UpsertTripitTrip(ctx, trip, []byte(`{}`)); err != nil {
			t.Fatalf("upserting trip: %v", err)
		}
	}

	var (
		count       int
		description string
		createdAt   *string
	)
	if err := s.db.QueryRowContext(ctx, `select count(*), max(description), max(created_at) from trips`).Scan(&count, &description, &createdAt); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Errorf("want 1 trip after repeated upsert, got %d", count)
	}
	if description != "a trip" {
		t.Errorf("want description %q, got %q", "a trip", description)
	}
	if createdAt == nil {
		t.Error("created_at should be set by default")
	}

	id, err := s.LatestTripitID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if id != "123" {
		t.Errorf("want latest tripit ID 123, got %q", id)
	}
}
