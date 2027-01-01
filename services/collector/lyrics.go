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

type lyricWord struct {
	Time float64 `json:"time"`
	Text string  `json:"text"`
	End  float64 `json:"end,omitempty"`
}
type cue struct {
	Time  float64     `json:"time"`
	Text  string      `json:"text"`
	Words []lyricWord `json:"words,omitempty"`
}
type lyrics struct {
	Status string `json:"status"`
	Lines  []cue  `json:"lines,omitempty"`
	Text   string `json:"text,omitempty"`
}

const lrcTime = `(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?`

var (
	offsetRE = regexp.MustCompile(`(?im)^\s*\[offset:\s*([+-]?\d{1,7})\s*\]`)
	stampRE  = regexp.MustCompile(`(?m)^\[` + lrcTime + `\]`)
	wordRE   = regexp.MustCompile(`<` + lrcTime + `>`)
)

func timestamp(m []string) int {
	minutes, _ := strconv.Atoi(m[1])
	seconds, _ := strconv.Atoi(m[2])
	ms, _ := strconv.Atoi((m[3] + "000")[:3])
	return minutes*60000 + seconds*1000 + ms
}

// Enhanced LRC timestamps mark the start of the following fragment. A final
// empty marker can end the last word well before the next line starts.
func timedWords(line string, start, shift int) []lyricWord {
	markers := wordRE.FindAllStringIndex(line, -1)
	if len(markers) == 0 {
		return nil
	}
	var words []lyricWord
	at, pos := start, 0
	for _, marker := range markers {
		next := timestamp(wordRE.FindStringSubmatch(line[marker[0]:marker[1]])) + shift
		if next < at {
			return nil
		}
		if text := line[pos:marker[0]]; strings.TrimSpace(text) != "" {
			words = append(words, lyricWord{Time: float64(at) / 1000, Text: text, End: float64(next) / 1000})
		} else if text != "" && len(words) > 0 {
			words[len(words)-1].Text += text
		}
		at, pos = next, marker[1]
	}
	if pos < len(line) {
		words = append(words, lyricWord{Time: float64(at) / 1000, Text: line[pos:]})
	}
	return words
}

func parseLRC(value string, duration float64) []cue {
	offset := 0
	if m := offsetRE.FindStringSubmatch(value); m != nil {
		offset, _ = strconv.Atoi(m[1])
	}
	times := map[int]cue{}
	hasText := false
	// Bound expansion of repeated timestamps before allocating word arrays.
	remaining := 2 << 20
	for line := range strings.SplitSeq(value, "\n") {
		line = strings.TrimSpace(line)
		var stamps []int
		for {
			m := stampRE.FindStringSubmatch(line)
			if m == nil {
				break
			}
			stamps = append(stamps, timestamp(m))
			if len(stamps) > 64 {
				return nil
			}
			line = line[len(m[0]):]
		}
		if len(stamps) == 0 {
			continue
		}
		line = strings.TrimSpace(line)
		remaining -= (len(line) + 32) * len(stamps)
		if remaining < 0 || len(times)+len(stamps) > 10000 {
			return nil
		}
		text := strings.TrimSpace(wordRE.ReplaceAllString(line, ""))
		for _, raw := range stamps {
			at := max(0, raw-offset)
			t := float64(at) / 1000
			if duration > 0 && t > duration+2 || text == "" && times[at].Text != "" {
				continue
			}
			words := timedWords(line, at, raw-stamps[0]-offset)
			if len(words) == 1 && words[0].Time == t && words[0].End == 0 {
				words = nil
			}
			times[at] = cue{Time: t, Text: text, Words: words}
			hasText = hasText || text != ""
		}
	}
	if !hasText {
		return nil
	}
	lines := make([]cue, 0, len(times))
	for _, line := range times {
		lines = append(lines, line)
	}
	slices.SortFunc(lines, func(a, b cue) int { return int(math.Round(1000 * (a.Time - b.Time))) })
	for i, line := range lines {
		end := duration
		if i+1 < len(lines) {
			end = lines[i+1].Time
		}
		for _, word := range line.Words {
			if end > 0 && (word.Time >= end || word.End > end) {
				lines[i].Words = nil
				break
			}
		}
	}
	return lines
}

func embeddedLyrics(tags []any, duration float64) lyrics {
	var best lyrics
	for _, tag := range tags {
		text, _ := tag.(string)
		if lines := parseLRC(text, duration); len(lines) > 0 {
			for _, line := range lines {
				if len(line.Words) > 0 {
					return lyrics{Status: "synced", Lines: lines}
				}
			}
			if best.Status != "synced" {
				best = lyrics{Status: "synced", Lines: lines}
			}
		} else if best.Status == "" && strings.TrimSpace(text) != "" && !stampRE.MatchString(text) {
			best = lyrics{Status: "plain", Text: strings.TrimSpace(text)}
		}
	}
	return best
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

var errLyricsRateLimited = errors.New("lyrics lookup returned 429")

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
	if response.StatusCode == http.StatusTooManyRequests {
		return errLyricsRateLimited
	}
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
		if errors.Is(err, errLyricsRateLimited) {
			return lyrics{}, err
		}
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

// An empty result means keep the existing object. A retry or metadata-only
// backfill has no audio tags, so remember which lyrics came from the file.
func (c lyricClient) resolve(ctx context.Context, track map[string]any, local lyrics) (lyrics, bool) {
	if local.Status == "synced" {
		return local, false
	}
	previous, _ := track["embedded_lyrics_status"].(string)
	if track["lyrics_url"] == nil {
		previous = ""
	}
	if previous == "synced" {
		return lyrics{}, false
	}
	remote, err := c.lookup(ctx, queryFor(track))
	if err == nil && remote.Status == "synced" {
		return remote, false
	}
	if local.Status == "plain" {
		return local, err != nil
	}
	if previous == "plain" || err != nil {
		return lyrics{}, err != nil
	}
	return remote, false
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
