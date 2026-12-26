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

const catalogAgent = "tynx/1.0 (https://music.tirok.ir)"
const recordings = "https://musicbrainz.org/ws/2/recording"

var (
	uuidRE        = regexp.MustCompile("(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
	variantRE     = regexp.MustCompile(`\b(remix|live|acoustic|sped up|slowed|nightcore|instrumental|karaoke|demo|radio edit|extended mix)\b`)
	promoRE       = regexp.MustCompile(`(?i)(?:https?://|www\.|@)\S+`)
	placeholderRE = regexp.MustCompile(`^Track \d+$`)
	guestRE       = regexp.MustCompile(`(?i)[\[(](?:feat|ft)\.?\s+([^\])]+)`)
)

type catalogClient struct{ http *http.Client }

func (c catalogClient) client() http.Client {
	if c.http != nil {
		return *c.http
	}
	return http.Client{Timeout: 5 * time.Second}
}

func (c catalogClient) get(ctx context.Context, address string, args url.Values, out any) error {
	client := c.client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return err
	}
	req.URL.RawQuery = args.Encode()
	req.Header.Set("User-Agent", catalogAgent)
	for attempt := 0; ; attempt++ {
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		delay, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		if attempt == 0 && address == recordings && resp.StatusCode == 503 && delay >= 1 && delay <= 3 {
			resp.Body.Close()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(delay)*time.Second + 500*time.Millisecond):
			}
			continue
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return fmt.Errorf("catalog response %d", resp.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		if err != nil {
			return err
		}
		return json.Unmarshal(data, out)
	}
}

func variants(s string) string {
	parts := variantRE.FindAllString(normalize(s), -1)
	slices.Sort(parts)
	return strings.Join(slices.Compact(parts), ",")
}

func unknown(s string) bool {
	switch normalize(s) {
	case "", "unknown", "unknown artist", "various artists":
		return true
	}
	return false
}

func searchTerms(title, artist string) (string, string) {
	artist = strings.Trim(promoRE.ReplaceAllString(artist, ""), " |")
	if unknown(artist) {
		artist = ""
	}
	raw := strings.ReplaceAll(strings.Trim(promoRE.ReplaceAllString(title, ""), " |"), "_", " ")
	title = clean(raw)
	if variants(raw) != variants(title) {
		title = raw
	}
	if parts := dashRE.Split(title, 2); len(parts) == 2 && (artist == "" || normalize(parts[0]) == normalize(artist)) {
		if artist == "" {
			artist = parts[0]
		}
		title = parts[1]
	}
	return strings.TrimSpace(title), strings.TrimSpace(artist)
}

type song struct {
	source        string
	id            int64
	title, artist string
	seconds       float64
	album, cover  string
}

func credited(parts []string, credits string) bool {
	for _, part := range parts {
		if !strings.Contains(credits, normalize(part)) {
			return false
		}
	}
	return true
}

func bestSong(songs []song, title, artist string, duration float64) *song {
	if artist == "" || duration <= 0 || normalize(title) == "" {
		return nil
	}
	expected := normalize(clean(title))
	names := artistRE.Split(artist, -1)
	lead := normalize(names[0])
	var best *song
	var score, gap float64
	var primary string
	for _, s := range songs {
		delta := math.Abs(s.seconds - duration)
		if delta > 3 || s.id <= 0 || s.artist == "" || variants(s.title) != variants(title) {
			continue
		}
		name := similar(expected, normalize(clean(s.title)), false)
		first := normalize(artistRE.Split(s.artist, 2)[0])
		credit := max(similar(normalize(artist), normalize(s.artist), false), similar(lead, first, false))
		if s.source == "apple" && normalize(artist) != normalize(s.artist) && !credited(names[1:], normalize(s.artist+" "+s.title)) {
			continue
		}
		if name < .92 || credit < .9 || (name < 1 && credit < 1) || (name+credit < 2 && delta > 2) {
			continue
		}
		if best != nil && primary != first {
			return nil
		}
		if best == nil || name+credit > score || name+credit == score && delta < gap {
			best, primary, score, gap = &s, first, name+credit, delta
		}
	}
	return best
}

func (c catalogClient) storeSearch(ctx context.Context, source, query, title, artist string, duration float64) (*song, error) {
	var songs []song
	if source == "apple" {
		var response struct {
			Results []struct {
				Kind, TrackName, ArtistName, CollectionName string
				TrackID                                     int64
				TrackTimeMillis                             float64
			}
		}
		err := c.get(ctx, "https://itunes.apple.com/search", url.Values{"term": {query}, "entity": {"song"}, "limit": {"12"}}, &response)
		if err != nil || response.Results == nil {
			return nil, errors.New("Apple search failed")
		}
		for _, r := range response.Results {
			if r.Kind == "song" {
				songs = append(songs, song{source, r.TrackID, r.TrackName, r.ArtistName, r.TrackTimeMillis / 1000, r.CollectionName, ""})
			}
		}
	} else {
		var response struct {
			Data []struct {
				ID       int64
				Title    string
				Duration float64
				Artist   struct{ Name string }
				Album    struct {
					Title string
					Cover string `json:"md5_image"`
				}
			}
		}
		err := c.get(ctx, "https://api.deezer.com/search", url.Values{"q": {query}, "limit": {"12"}}, &response)
		if err != nil || response.Data == nil {
			return nil, errors.New("Deezer search failed")
		}
		for _, r := range response.Data {
			songs = append(songs, song{source, r.ID, r.Title, r.Artist.Name, r.Duration, r.Album.Title, r.Album.Cover})
		}
	}
	return bestSong(songs, title, artist, duration), nil
}

func shorten(s string, n int) string { r := []rune(s); return string(r[:min(len(r), n)]) }

func (c catalogClient) stores(ctx context.Context, m map[string]any, raw, title, artist string, duration float64) (map[string]any, bool) {
	parts := artistRE.Split(artist, -1)
	lead := strings.TrimSpace(parts[0])
	if normalize(lead) == "" || normalize(title) == "" || duration == 0 {
		return m, false
	}
	query := shorten(lead+" "+title, 180)
	var deezer *song
	var err error
	done := make(chan struct{})
	go func() {
		deez, failed := c.storeSearch(ctx, "deezer", query, title, artist, duration)
		deezer, err = deez, failed
		close(done)
	}()
	apple, appleErr := c.storeSearch(ctx, "apple", query, title, artist, duration)
	<-done
	failed := err != nil || appleErr != nil
	var guests []string
	if found := guestRE.FindStringSubmatch(raw); found != nil {
		guests = artistRE.Split(found[1], -1)
		if apple != nil && !credited(guests, normalize(apple.artist+" "+apple.title)) {
			apple = nil
		}
	}
	if apple != nil && deezer != nil && math.Abs(apple.seconds-deezer.seconds) > 3 {
		return m, failed
	}
	chosen := apple
	if chosen == nil {
		chosen = deezer
	}
	if chosen == nil {
		return m, failed
	}
	if m == nil {
		singer := chosen.artist
		if apple == nil && (len(guests) > 0 || len(parts) > 1 && normalize(artist) != normalize(singer)) {
			var info struct{ Contributors []struct{ Name, Role string } }
			if c.get(ctx, fmt.Sprintf("https://api.deezer.com/track/%d", chosen.id), nil, &info) != nil {
				return nil, true
			}
			var people []string
			for _, p := range info.Contributors {
				if (p.Role == "Main" || p.Role == "Featured") && !slices.Contains(people, p.Name) {
					people = append(people, p.Name)
				}
			}
			singer = strings.Join(people, ", ")
			if singer == "" || !credited(append(parts, guests...), normalize(singer+" "+chosen.title)) {
				return nil, failed
			}
		}
		m = map[string]any{"title": chosen.title, "artist": singer, "recording_id": fmt.Sprintf("%s:%d", chosen.source, chosen.id), "groups": []any{}, "platform_links": map[string]any{}}
	}
	if chosen.album != "" {
		m["album"] = chosen.album
	}
	if apple != nil {
		links, _ := m["platform_links"].(map[string]any)
		if links == nil {
			links = map[string]any{}
			m["platform_links"] = links
		}
		if links["apple"] == nil {
			links["apple"] = fmt.Sprintf("https://music.apple.com/us/song/%d", apple.id)
		}
	}
	if deezer != nil && digestRE.MatchString(deezer.cover) {
		m["deezer_cover"] = deezer.cover
	}
	return m, failed
}
