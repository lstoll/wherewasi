package main

import "testing"

func TestUpsert4sqCheckin(t *testing.T) {
	ctx, s := setupDB(t)

	ci := fsqCheckin{
		ID: "abcdef",
	}

	_, err := s.Upsert4sqCheckin(ctx, ci)
	if err != nil {
		t.Fatalf("initial insert: %v", err)
	}

	_, err = s.Upsert4sqCheckin(ctx, ci)
	if err != nil {
		t.Fatalf("subsequent insert: %v", err)
	}
}

func TestSync4sqUsersIncludesCreator(t *testing.T) {
	ctx, s := setupDB(t)

	// c1: you checked in with Alice. c2: Bob checked you in, with Alice too.
	// c3: Bob checked you in on his own, and has no surname on file.
	for id, raw := range map[string]string{
		"c1": `{"id":"f1","with":[{"id":"1","firstName":"Alice","lastName":"Example"}]}`,
		"c2": `{"id":"f2","with":[{"id":"1","firstName":"Alice","lastName":"Example"}],"createdBy":{"id":"2","firstName":"Bob","lastName":"Example"}}`,
		"c3": `{"id":"f3","createdBy":{"id":"3","firstName":"till"}}`,
	} {
		if _, err := s.db.ExecContext(ctx, `insert into checkins (id, fsq_id, fsq_raw) values (?, ?, ?)`, id, id+"-fsq", raw); err != nil {
			t.Fatal(err)
		}
	}
	// twice, to check it's idempotent
	for range 2 {
		if err := s.Sync4sqUsers(ctx); err != nil {
			t.Fatal(err)
		}
	}

	with := func(checkinID string) string {
		t.Helper()
		var names string
		err := s.db.QueryRowContext(ctx, `
			select coalesce(group_concat(name, ','), '') from (
				select p.name from checkin_people cp join people p on p.id = cp.person_id
				where cp.checkin_id = ? order by p.name)`, checkinID).Scan(&names)
		if err != nil {
			t.Fatal(err)
		}
		return names
	}
	for id, want := range map[string]string{
		"c1": "Alice Example",
		"c2": "Alice Example,Bob Example",
		"c3": "till",
	} {
		if got := with(id); got != want {
			t.Errorf("%s: got %q, want %q", id, got, want)
		}
	}
}
