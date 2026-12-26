package main

import (
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

var (
	artistRE     = regexp.MustCompile(`(?i)\s*(?:[,،，&;/+•\x00]|\s+(?:x|with|and|feat\.?|ft\.?)\s+)\s*`)
	editionRE    = regexp.MustCompile(`(?i)(?:[\[(]|\s[-–—]\s)([^\])]*(?:remix|\blive\b|acoustic|sped[ -]up|slowed|nightcore|instrumental|karaoke)[^\])]*)(?:[\])]|$)`)
	labelRE      = regexp.MustCompile(`(?i)[\[(][^\])]*(?:official|music video|visuali[sz]er|lyrics?|\bfeat\b|\bft\b|\.(?:ir|com|net)\b)[^\])]*(?:[\])]|$)`)
	suffixRE     = regexp.MustCompile(`(?i)\s*[-–—|]\s*(?:official (?:audio|video)|lyrics?|visuali[sz]er)$`)
	dashRE       = regexp.MustCompile(`\s[-–—]\s`)
	unfinishedRE = regexp.MustCompile(`\([^)]*$`)
)

func edition(s string) string {
	if m := editionRE.FindStringSubmatch(s); m != nil {
		return normalize(m[1])
	}
	return ""
}
func clean(s string) string {
	return strings.Trim(suffixRE.ReplaceAllString(labelRE.ReplaceAllString(s, " "), " "), " .…")
}
func normalize(s string) string {
	s = norm.NFKD.String(cases.Fold().String(s))
	s = strings.Map(func(r rune) rune {
		switch r {
		case 'ي':
			return 'ی'
		case 'ك':
			return 'ک'
		case '$':
			return 's'
		}
		if unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return r
		}
		return ' '
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// Count contiguous matching blocks recursively, as in the catalog's SequenceMatcher.
func matchingRunes(a, b []rune) int {
	length, x, y := 0, 0, 0
	prev := make([]int, len(b)+1)
	for i, r := range a {
		before := 0
		for j, t := range b {
			old := prev[j+1]
			prev[j+1] = 0
			if r == t {
				prev[j+1] = before + 1
				if before+1 > length {
					length, x, y = before+1, i-before, j-before
				}
			}
			before = old
		}
	}
	if length == 0 {
		return 0
	}
	return length + matchingRunes(a[:x], b[:y]) + matchingRunes(a[x+length:], b[y+length:])
}
func similar(a, b string, prefix bool) float64 {
	if a == "" || b == "" {
		return 0
	}
	if a == b {
		return 1
	}
	short, long := a, b
	if utf8.RuneCountInString(a) > utf8.RuneCountInString(b) {
		short, long = b, a
	}
	if utf8.RuneCountInString(short) < 5 {
		return 0
	}
	if strings.ReplaceAll(short, " ", "") == strings.ReplaceAll(long, " ", "") || prefix && strings.HasPrefix(long, short+" ") {
		return .92
	}
	if len(long) > 512 || len(short) > 512 {
		return 0
	}
	x, y := []rune(a), []rune(b)
	score := 2 * float64(matchingRunes(x, y)) / float64(len(x)+len(y))
	if score < .85 {
		return 0
	}
	return score
}

type lyricSearch struct {
	title, artist, rawArtist, lead, edition, partial string
	queries                                          []url.Values
}

func newSearch(q lyricQuery) lyricSearch {
	title, artist := clean(q.title), q.artist
	version := edition(q.title)
	if parts := dashRE.Split(title, 2); len(parts) == 2 && ((artist == "" && version == "") || normalize(parts[0]) == normalize(artist)) {
		if artist == "" {
			artist = parts[0]
		}
		title = parts[1]
	}
	lead := strings.TrimSpace(artistRE.Split(artist, 2)[0])
	s := lyricSearch{title: normalize(title), artist: normalize(artist), rawArtist: artist, lead: normalize(lead), edition: version}
	query := title
	if strings.HasSuffix(q.title, "…") || strings.HasSuffix(q.title, "...") {
		query = strings.TrimSpace(unfinishedRE.ReplaceAllString(title, ""))
		s.partial = normalize(query)
	}
	seen := map[string]bool{}
	add := func(name, artist string) {
		params := url.Values{"track_name": {name}, "artist_name": {artist}}
		if name == "" {
			params = url.Values{"q": {artist}}
		}
		key := params.Encode()
		if !seen[key] {
			s.queries = append(s.queries, params)
			seen[key] = true
		}
	}
	add(q.title, artist)
	add(title, artist)
	add(query, lead)
	add(query, "")
	if n := normalize(query); n != "" && (n != strings.ToLower(query) || s.lead != strings.ToLower(lead)) {
		add(n, s.lead)
	}
	add("", strings.TrimSpace(query+" "+lead))
	words := strings.Fields(query)
	if lead != "" && len(words) > 1 {
		slices.SortStableFunc(words, func(a, b string) int { return utf8.RuneCountInString(b) - utf8.RuneCountInString(a) })
		for _, word := range words[:2] {
			if utf8.RuneCountInString(normalize(word)) >= 4 {
				add(word, lead)
			}
		}
	}
	return s
}

type candidate struct {
	lyrics
	singer       string
	score, delta float64
}

func (m candidate) better(other candidate) bool {
	if m.Status != other.Status {
		return m.Status == "synced" || other.Status == "instrumental"
	}
	if (m.delta <= 2) != (other.delta <= 2) {
		return m.delta <= 2
	}
	if m.score != other.score {
		return m.score > other.score
	}
	return m.delta < other.delta
}
func (s lyricSearch) match(r lyricRecord, duration float64) (candidate, bool) {
	var m candidate
	if edition(r.TrackName) != s.edition {
		return m, false
	}
	title := normalize(clean(r.TrackName))
	name := similar(s.title, title, false)
	if utf8.RuneCountInString(s.partial) >= 8 && strings.HasPrefix(title, s.partial) {
		name = max(name, .9)
	}
	if name == 0 || s.artist == "" && name != 1 {
		return m, false
	}
	m.singer = normalize(r.ArtistName)
	artist := similar(s.artist, m.singer, false)
	for _, part := range artistRE.Split(r.ArtistName, -1) {
		artist = max(artist, similar(s.lead, normalize(part), true))
	}
	if s.artist != "" && artist == 0 {
		return m, false
	}
	m.score = name + artist
	m.delta = math.Inf(1)
	if duration > 0 && r.Duration > 0 {
		m.delta = math.Abs(r.Duration - duration)
	}
	if m.delta > 2 && m.score != 2 {
		return m, false
	}
	if m.delta <= 2 {
		m.Lines = parseLRC(r.SyncedLyrics, duration)
	}
	switch {
	case len(m.Lines) > 0:
		m.Status = "synced"
	case strings.TrimSpace(r.PlainLyrics) != "":
		m.Status = "plain"
		m.Text = strings.TrimSpace(r.PlainLyrics)
	case m.delta <= 2 && m.score == 2 && r.Instrumental:
		m.Status = "instrumental"
	default:
		return m, false
	}
	return m, true
}
