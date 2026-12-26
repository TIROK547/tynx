package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type cue struct {
	Time float64 `json:"time"`
	Text string  `json:"text"`
}
type lyrics struct {
	Status string `json:"status"`
	Lines  []cue  `json:"lines,omitempty"`
	Text   string `json:"text,omitempty"`
}

var (
	offsetRE = regexp.MustCompile(`(?im)^\s*\[offset:\s*([+-]?\d{1,7})\s*\]`)
	stampRE  = regexp.MustCompile(`^\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]`)
	wordRE   = regexp.MustCompile(`<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>`)
)

func parseLRC(value string, duration float64) []cue {
	offset := 0
	if m := offsetRE.FindStringSubmatch(value); m != nil {
		offset, _ = strconv.Atoi(m[1])
	}
	times := map[int]string{}
	hasText := false
	for line := range strings.SplitSeq(value, "\n") {
		line = strings.TrimSpace(line)
		var stamps []int
		for {
			m := stampRE.FindStringSubmatch(line)
			if m == nil {
				break
			}
			min, _ := strconv.Atoi(m[1])
			sec, _ := strconv.Atoi(m[2])
			ms, _ := strconv.Atoi((m[3] + "000")[:3])
			stamps = append(stamps, max(0, 60000*min+1000*sec+ms-offset))
			line = line[len(m[0]):]
		}
		text := strings.TrimSpace(wordRE.ReplaceAllString(line, ""))
		for _, at := range stamps {
			if float64(at)/1000 > duration+2 {
				continue
			}
			if text != "" || times[at] == "" {
				times[at] = text
			}
			hasText = hasText || text != ""
		}
	}
	if !hasText {
		return nil
	}
	lines := make([]cue, 0, len(times))
	for at, text := range times {
		lines = append(lines, cue{float64(at) / 1000, text})
	}
	slices.SortFunc(lines, func(a, b cue) int { return int(math.Round(1000 * (a.Time - b.Time))) })
	return lines
}

type lyricRecord struct {
	ID                                               *int64
	TrackName, ArtistName, SyncedLyrics, PlainLyrics string
	Duration                                         float64
	Instrumental                                     bool
}
type lyricQuery struct {
	title, artist, album string
	duration             float64
}
type lyricClient struct {
	http  *http.Client
	pause time.Duration
}

func (c lyricClient) fetch(ctx context.Context, path string, params url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, "GET", "https://lrclib.net/api/"+path+"?"+params.Encode(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "tynx/1.0 (https://music.tirok.ir)")
	response, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return fmt.Errorf("lyrics lookup returned %d", response.StatusCode)
	}
	const limit = 8 << 20
	body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return err
	}
	if len(body) > limit {
		return errors.New("oversized lyrics response")
	}
	return json.Unmarshal(body, out)
}

func (c lyricClient) lookup(ctx context.Context, q lyricQuery) (lyrics, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	missing := lyrics{Status: "missing"}
	q.title = strings.TrimSpace(q.title)
	q.artist = strings.TrimSpace(q.artist)
	search := newSearch(q)
	if search.title == "" {
		return missing, nil
	}
	if q.album != "" && search.artist != "" && q.duration > 0 {
		args := url.Values{"track_name": {q.title}, "artist_name": {search.rawArtist}, "album_name": {q.album}, "duration": {strconv.Itoa(int(math.RoundToEven(q.duration)))}}
		var record lyricRecord
		short, stop := context.WithTimeout(ctx, 3*time.Second)
		err := c.fetch(short, "get", args, &record)
		stop()
		if err == nil && math.Abs(record.Duration-q.duration) <= 2 && normalize(record.TrackName) == normalize(q.title) && normalize(record.ArtistName) == search.artist {
			if lines := parseLRC(record.SyncedLyrics, q.duration); len(lines) > 0 {
				return lyrics{Status: "synced", Lines: lines}, nil
			}
		}
	}
	var matches []candidate
	seen := map[int64]bool{}
	for i, params := range search.queries {
		if i > 0 && c.pause > 0 {
			select {
			case <-ctx.Done():
				return lyrics{}, ctx.Err()
			case <-time.After(c.pause):
			}
		}
		var records []json.RawMessage
		if err := c.fetch(ctx, "search", params, &records); err != nil {
			return lyrics{}, err
		}
		if records == nil {
			return lyrics{}, errors.New("invalid lyrics response")
		}
		exact := false
		for _, raw := range records {
			var r lyricRecord
			if json.Unmarshal(raw, &r) != nil || r.ID == nil || seen[*r.ID] {
				continue
			}
			m, ok := search.match(r, q.duration)
			if !ok {
				continue
			}
			seen[*r.ID] = true
			matches = append(matches, m)
			exact = exact || m.Status == "synced" && m.score == 2
		}
		if exact {
			break
		}
	}
	if len(matches) == 0 {
		return missing, nil
	}
	best := matches[0]
	for _, m := range matches[1:] {
		if m.better(best) {
			best = m
		}
	}
	if search.artist == "" {
		for _, m := range matches {
			if m.singer != best.singer && math.Abs(m.delta-best.delta) <= 1 {
				return missing, nil
			}
		}
	}
	return best.lyrics, nil
}

// Prefer verified credits, but use the measured duration from the media.
func queryFor(track map[string]any) lyricQuery {
	credits, ok := track["official"].(map[string]any)
	if !ok {
		credits = track
	}
	title, _ := credits["title"].(string)
	artist, _ := credits["artist"].(string)
	album, _ := credits["album"].(string)
	duration, _ := track["duration"].(float64)
	return lyricQuery{title, artist, album, duration}
}
