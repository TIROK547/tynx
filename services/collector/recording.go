package main

import (
	"context"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

type recording struct {
	ID, Title, Disambiguation string
	Video                     bool
	Length                    float64
	Credits                   []struct {
		Name, Joinphrase string
		Artist           struct{ Name string }
	} `json:"artist-credit"`
	Releases []struct {
		Title, Status, Date string
		Group               struct {
			ID        string
			Kind      string   `json:"primary-type"`
			Secondary []string `json:"secondary-types"`
		} `json:"release-group"`
	}
}

func (r recording) groups() []any {
	type choice struct{ id, rank string }
	var choices []choice
	for _, release := range r.Releases {
		g := release.Group
		if release.Status != "Official" || !uuidRE.MatchString(g.ID) || !(g.Kind == "Single" || g.Kind == "Album" || g.Kind == "EP") {
			continue
		}
		if slices.ContainsFunc(g.Secondary, func(s string) bool {
			return s == "Compilation" || s == "Live" || s == "DJ-mix" || s == "Mixtape/Street"
		}) {
			continue
		}
		rank := "1"
		if g.Kind == "Single" && normalize(release.Title) == normalize(r.Title) {
			rank = "0"
		}
		date := release.Date
		if date == "" {
			date = "9999"
		}
		choices = append(choices, choice{g.ID, rank + date})
	}
	slices.SortStableFunc(choices, func(a, b choice) int { return strings.Compare(a.rank, b.rank) })
	var groups []any
	for _, item := range choices {
		if !slices.Contains(groups, any(item.id)) {
			groups = append(groups, item.id)
		}
		if len(groups) == 2 {
			break
		}
	}
	return groups
}

func bestRecording(records []recording, title, artist string, duration float64) map[string]any {
	var best map[string]any
	var bestScore, bestDelta float64
	for _, r := range records {
		if r.Video || len(r.Credits) == 0 || !uuidRE.MatchString(r.ID) {
			continue
		}
		singer := ""
		var aliases []string
		for _, credit := range r.Credits {
			name := credit.Name
			if name == "" {
				name = credit.Artist.Name
			}
			singer += name + credit.Joinphrase
			aliases = append(aliases, normalize(name), normalize(credit.Artist.Name))
		}
		singer = strings.TrimSpace(singer)
		actual := clean(r.Title)
		if unknown(singer) || variants(title) != variants(actual+" "+r.Disambiguation) {
			continue
		}
		name := similar(normalize(title), normalize(actual), false)
		score := similar(normalize(artist), normalize(singer), false)
		if artist != "" {
			lowest := 1.0
			for _, part := range artistRE.Split(artist, -1) {
				highest := 0.0
				for _, alias := range aliases {
					highest = max(highest, similar(normalize(part), alias, false))
				}
				lowest = min(lowest, highest)
			}
			score = max(score, lowest)
		}
		if name < .92 || artist != "" && score < .9 {
			continue
		}
		delta := 5.0
		if r.Length > 0 && duration > 0 {
			delta = math.Abs(r.Length/1000 - duration)
			if delta > 4 {
				continue
			}
		}
		if name+score < 2 && (delta > 2 || artist == "" && name < 1) {
			continue
		}
		groups := r.groups()
		if len(groups) == 0 {
			continue
		}
		if best != nil && normalize(best["artist"].(string)) != normalize(singer) {
			return nil
		}
		if best == nil || name+score > bestScore || name+score == bestScore && delta < bestDelta {
			bestScore, bestDelta = name+score, delta
			best = map[string]any{"recording_id": r.ID, "title": strings.TrimSpace(r.Title), "artist": singer, "groups": groups}
		}
	}
	return best
}

func (c catalogClient) recording(ctx context.Context, title, artist string, duration float64) (map[string]any, error) {
	if normalize(title) == "" || artist == "" && (duration == 0 || placeholderRE.MatchString(title)) {
		return nil, nil
	}
	quote := func(s string) string {
		return `"` + strings.NewReplacer("\\", " ", `"`, " ").Replace(shorten(s, 160)) + `"`
	}
	query := "recording:" + quote(title)
	if artist != "" {
		query = "artist:" + quote(artistRE.Split(artist, 2)[0]) + " AND " + query
	} else {
		ms := int(math.Round(duration * 1000))
		query += fmt.Sprintf(" AND dur:[%d TO %d]", ms-2000, ms+2000)
	}
	var data struct {
		Count      int
		Recordings []recording
	}
	err := c.get(ctx, recordings, url.Values{"query": {query}, "fmt": {"json"}, "limit": {"8"}}, &data)
	if err != nil {
		return nil, err
	}
	if artist == "" && data.Count > len(data.Recordings) {
		return nil, nil
	}
	return bestRecording(data.Recordings, title, artist, duration), nil
}

var trackLinks = map[string]*regexp.Regexp{
	"apple":         regexp.MustCompile(`^https://music\.apple\.com/(?:[a-z]{2}/)?(?:song/(?:[^/?#]+/)?\d+|album/[^/?#]+/\d+\?i=\d+)$`),
	"spotify":       regexp.MustCompile(`^https://open\.spotify\.com/track/[a-zA-Z0-9]+$`),
	"youtube_music": regexp.MustCompile(`^https://music\.youtube\.com/watch\?v=[a-zA-Z0-9_-]{11}$`),
	"soundcloud":    regexp.MustCompile(`^https://soundcloud\.com/[\w-]+/[\w-]+$`),
}

func (c catalogClient) links(ctx context.Context, id string) (map[string]any, error) {
	links := map[string]any{}
	if !uuidRE.MatchString(id) {
		return links, nil
	}
	var data struct {
		Relations []struct{ URL struct{ Resource string } }
	}
	err := c.get(ctx, recordings+"/"+id, url.Values{"inc": {"url-rels"}, "fmt": {"json"}}, &data)
	if err != nil {
		return nil, err
	}
	for _, rel := range data.Relations {
		for key, pattern := range trackLinks {
			if pattern.MatchString(rel.URL.Resource) && links[key] == nil {
				links[key] = rel.URL.Resource
			}
		}
	}
	return links, nil
}
