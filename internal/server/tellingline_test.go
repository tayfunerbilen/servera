package server

import (
	"strings"
	"testing"
)

// A failed deployment says why in the app's own words: the last line with an error word, else the
// last line, without colours.
func TestTellingLine(t *testing.T) {
	for _, c := range []struct {
		lines []string
		want  string
	}{
		{[]string{"connecting to the database...", "Error: connect ECONNREFUSED 127.0.0.1:5432", "    at TCPConnectWrap.afterConnect", ""}, "Error: connect ECONNREFUSED 127.0.0.1:5432"},
		{[]string{"\x1b[31mFATAL\x1b[0m: missing DATABASE_URL", "exiting"}, "FATAL: missing DATABASE_URL"},
		{[]string{"starting", "listening on :3000", "  "}, "listening on :3000"},
		{[]string{"Traceback (most recent call last):", "ModuleNotFoundError: No module named 'flask'"}, "ModuleNotFoundError: No module named 'flask'"},
		{nil, ""},
	} {
		if got := tellingLine(c.lines); got != c.want {
			t.Errorf("tellingLine(%q) = %q, want %q", c.lines, got, c.want)
		}
	}
	if got := tellingLine([]string{"error: " + strings.Repeat("x", 500)}); len([]rune(got)) != 200 {
		t.Errorf("a long line is cut to 200 characters, got %d", len([]rune(got)))
	}
}
