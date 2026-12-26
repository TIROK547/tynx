package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func mockCatalog(serve http.HandlerFunc) catalogClient {
	return catalogClient{&http.Client{Transport: transport(func(req *http.Request) (*http.Response, error) {
		out := httptest.NewRecorder()
		serve(out, req)
		return out.Result(), nil
	})}}
}

const recID = "12345678-1000-4000-8000-012345678901"
const groupID = "12345678-1000-4000-8000-012345678902"
const singleID = "12345678-1000-4000-8000-012345678903"

func studio() recording {
	var r recording
	err := json.Unmarshal([]byte(`{"id":"`+recID+`","title":"Nobody","length":193426,"artist-credit":[{"artist":{"name":"Mitski"}}],
 "releases":[{"title":"Be the Cowboy","status":"Official","release-group":{"id":"`+groupID+`","primary-type":"Album"}}]}`), &r)
	if err != nil {
		panic(err)
	}
	return r
}

func TestRecording(t *testing.T) {
	r := studio()
	single := r.Releases[0]
	single.Title = "Nobody"
	single.Group.ID = singleID
	single.Group.Kind = "Single"
	r.Releases = append(r.Releases, single)
	if r.groups()[0] != singleID {
		t.Fatal("single should precede album")
	}
	for _, change := range []func(*recording){
		func(r *recording) { r.Disambiguation = "live; SiriusXM" },
		func(r *recording) { r.Title = "Nobody (remix)" },
		func(r *recording) { r.Credits[0].Artist.Name = "Another artist" },
		func(r *recording) { r.Video = true },
		func(r *recording) { r.Length = 238000 },
		func(r *recording) { r.Releases[0].Status = "Bootleg" },
	} {
		other := studio()
		change(&other)
		if bestRecording([]recording{other}, "Nobody", "Mitski", 193) != nil {
			t.Error("wrong match", other)
		}
	}
	other := studio()
	other.Credits[0].Artist.Name = "Other"
	if bestRecording([]recording{r, other}, "Nobody", "", 193) != nil || bestRecording([]recording{r}, "Nobody", "", 0) != nil || bestRecording([]recording{r}, "Nobody", "Mitski & Other", 193) != nil {
		t.Fatal("ambiguous match")
	}
	guest := r.Credits[0]
	guest.Artist.Name = "Guest"
	r.Credits[0].Joinphrase = " feat. "
	r.Credits = append(r.Credits, guest)
	if bestRecording([]recording{r}, "Nobody", "Mitski x Guest", 193)["artist"] != "Mitski feat. Guest" {
		t.Fatal("lost duet credit")
	}
}

func TestRecordingSearchAndLinks(t *testing.T) {
	title, artist := searchTerms("Mitski - nobody (Official Audio) @channel", "")
	tries := 0
	c := mockCatalog(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws/2/recording/"+recID {
			if r.URL.Query().Get("inc") != "url-rels" {
				t.Error("missing relations")
			}
			io.WriteString(w, `{"relations":[{"url":{"resource":"https://open.spotify.com/album/abc"}},{"url":{"resource":"https://soundcloud.com.example/fake/song"}},{"url":{"resource":"https://music.apple.com/us/album/nobody/123?i=456"}},{"url":{"resource":"https://open.spotify.com/track/abc123"}},{"url":{"resource":"https://music.youtube.com/watch?v=abc_123-XYZ"}}]}`)
			return
		}
		tries++
		query := r.URL.Query().Get("query")
		if tries == 1 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(503)
			return
		}
		if query != `artist:"Mitski" AND recording:"nobody"` && !strings.Contains(query, "dur:[191000 TO 195000]") {
			t.Error(query)
		}
		json.NewEncoder(w).Encode(map[string]any{"recordings": []recording{studio()}})
	})
	for _, credit := range []string{artist, ""} {
		got, err := c.recording(t.Context(), title, credit, 193)
		if err != nil || got["artist"] != "Mitski" {
			t.Fatal(got, err)
		}
	}
	links, err := c.links(t.Context(), recID)
	if err != nil || len(links) != 3 || links["spotify"] != "https://open.spotify.com/track/abc123" || links["soundcloud"] != nil {
		t.Fatal(links, err)
	}
}

func TestStores(t *testing.T) {
	const deezer = `{"data":[{"id":123,"title":"Khaan","artist":{"name":"Hiphopologist"},"duration":178,"album":{"title":"Khaan","md5_image":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}]}`
	const apple = `{"results":[{"kind":"song","trackId":456,"artistName":"Hiphopologist","trackName":"Khaan","trackTimeMillis":178300,"collectionName":"Khaan"}]}`
	lookup := func(title, a, d string, m map[string]any) (map[string]any, bool) {
		c := mockCatalog(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Host == "itunes.apple.com":
				io.WriteString(w, a)
			case r.URL.Path == "/track/123":
				io.WriteString(w, `{"contributors":[{"name":"Hiphopologist","role":"Main"},{"name":"Guest","role":"Featured"}]}`)
			default:
				io.WriteString(w, d)
			}
		})
		return c.stores(t.Context(), m, title, "Khaan", "Hiphopologist", 178)
	}
	links := map[string]any{"spotify": "existing"}
	m, failed := lookup("Khaan", apple, deezer, map[string]any{"recording_id": "old", "platform_links": links})
	if failed || m["recording_id"] != "old" || m["deezer_cover"] != strings.Repeat("a", 32) || links["spotify"] != "existing" || links["apple"] != "https://music.apple.com/us/song/456" {
		t.Fatal(m)
	}
	m, failed = lookup("Khaan (feat. Guest)", "", deezer, nil)
	if !failed || m["artist"] != "Hiphopologist, Guest" || m["recording_id"] != "deezer:123" {
		t.Fatal(m)
	}
	m, failed = lookup("Khaan", apple, `{"error":{"code":4}}`, nil)
	if !failed || m["recording_id"] != "apple:456" {
		t.Fatal(m)
	}
	m, failed = lookup("Khaan (feat. Other)", apple, deezer, nil)
	if failed || m != nil {
		t.Fatal("lost guest credit")
	}
}

func TestStoreConflicts(t *testing.T) {
	s := song{"apple", 1, "Reflections", "The Neighbourhood", 244, "Album", ""}
	if bestSong([]song{s}, s.title, "The Neighborhood", 246) == nil {
		t.Fatal("spelling variation")
	}
	for _, q := range []lyricQuery{{s.title, "Other", "", 244}, {"Reflections (Live)", s.artist, "", 244}, {s.title, s.artist, "", 110}, {s.title, "", "", 244}, {s.title, s.artist + " & Other", "", 244}} {
		if bestSong([]song{s}, q.title, q.artist, q.duration) != nil {
			t.Error(q)
		}
	}
}

func TestArtwork(t *testing.T) {
	var buf bytes.Buffer
	png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 1200, 900)))
	c := mockCatalog(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Host == "coverartarchive.org" {
			w.Header().Set("Location", "https://cdn.archive.org/image")
			w.WriteHeader(307)
			return
		}
		if r.URL.Host != "cdn.archive.org" {
			t.Error("unexpected host")
		}
		w.Write(buf.Bytes())
	})
	data, failed := c.artwork(t.Context(), map[string]any{"groups": []any{groupID}, "deezer_cover": "https://example.com/image"}, true)
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if failed || err != nil || cfg.Width != 500 || cfg.Height != 375 {
		t.Fatal(cfg, err)
	}
	dir := t.TempDir()
	os.WriteFile(dir+"/picture-1-0", buf.Bytes(), 0600)
	cfg, err = jpeg.DecodeConfig(bytes.NewReader(embeddedCover(dir)))
	if err != nil || cfg.Width != 1024 || cfg.Height != 768 {
		t.Fatal(cfg, err)
	}
	for _, code := range []int{404, 200, 302} {
		bad := mockCatalog(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Host != "coverartarchive.org" {
				t.Error("unsafe redirect")
			}
			w.Header().Set("Location", "https://other.example/image")
			w.WriteHeader(code)
			io.WriteString(w, "bad")
		})
		if data, err := bad.cover(t.Context(), "https://coverartarchive.org/image"); err != nil || data != nil {
			t.Fatal(code, err)
		}
	}
}

func TestTagProcessReuse(t *testing.T) {
	var reader tagReader
	defer reader.close()
	dir := t.TempDir()
	os.WriteFile(dir+"/audio", []byte("untagged"), 0600)
	if _, err := reader.read(t.Context(), dir); err != nil {
		t.Fatal(err)
	}
	first := reader.cmd.Process
	if _, err := reader.read(t.Context(), dir); err != nil || reader.cmd.Process != first {
		t.Fatal("worker restarted", err)
	}
	first.Kill()
	if _, err := reader.read(t.Context(), dir); err == nil {
		t.Fatal("lost worker should retry")
	}
	if _, err := reader.read(t.Context(), dir); err != nil || reader.cmd.Process == first {
		t.Fatal("worker did not recover", err)
	}
}
