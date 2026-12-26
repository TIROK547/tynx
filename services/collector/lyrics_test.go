package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func mockLyrics(t *testing.T, reply func(*url.URL) any) lyricClient {
	return lyricClient{http: &http.Client{Transport: transport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Host != "lrclib.net" || !strings.Contains(req.UserAgent(), "tynx") {
			t.Fatal("unexpected request")
		}
		data, err := json.Marshal(reply(req.URL))
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(data)))}, err
	})}}
}

func TestLRC(t *testing.T) {
	lines := parseLRC("[00:12.50][00:03.5]<00:03.5>سلام\n[offset:+500]\n[00:05]\n[01:12]Out of range", 20)
	if !reflect.DeepEqual(lines, []cue{{3, "سلام"}, {4.5, ""}, {12, "سلام"}}) {
		t.Fatal(lines)
	}
	if normalize("كريم") != normalize("کریم") {
		t.Fatal("Persian normalization")
	}
}

func record(id int64, title, artist string, duration float64) lyricRecord {
	return lyricRecord{ID: &id, TrackName: title, ArtistName: artist, Duration: duration, SyncedLyrics: "[00:03]Line"}
}

func TestLyrics(t *testing.T) {
	plain := record(1, "Bahar", "Radio Tehran", 328)
	plain.PlainLyrics = "Line"
	instrumental := record(1, "Song", "Artist", 100)
	instrumental.SyncedLyrics = ""
	instrumental.Instrumental = true
	for _, tc := range []struct {
		name           string
		q              lyricQuery
		search, artist string
		records        []lyricRecord
		status         string
	}{
		{"duration", lyricQuery{"WHERE WAS YOU", "Travis Scott", "", 272}, "", "", []lyricRecord{record(1, "WHERE WAS YOU", "Travis Scott", 260), record(2, "WHERE WAS YOU", "Travis Scott", 272)}, "synced"},
		{"lead", lyricQuery{"DIE4U (OFFICIAL AUDIO)", "Amin Tijay & Lil Deafo", "", 215.4}, "DIE4U", "Amin Tijay", []lyricRecord{record(1, "DIE4U", "Amin Tijay", 215)}, "synced"},
		{"truncated", lyricQuery{"Lil Peep - walk away as the door slams (feat. Lil…", "", "", 161}, "walk away as the door slams", "", []lyricRecord{record(1, "walk away as the door slams", "Lil Peep", 161)}, "synced"},
		{"typo", lyricQuery{"Midnigt Drive", "Test Artis", "", 180}, "Drive", "", []lyricRecord{record(1, "Midnight Drive", "Test Artist", 180)}, "synced"},
		{"edition", lyricQuery{"Bahar", "Radio Tehran", "", 329}, "", "", []lyricRecord{record(1, "Bahar", "Other Artist", 329), record(2, "Bahar (Live)", "Radio Tehran", 329)}, "missing"},
		{"ambiguous", lyricQuery{"Bahar", "", "", 225}, "", "", []lyricRecord{record(1, "Bahar", "Artist 1", 225), record(2, "Bahar", "Artist 2", 225)}, "missing"},
		{"plain", lyricQuery{"Bahar", "Radio Tehran", "", 300}, "", "", []lyricRecord{plain}, "plain"},
		{"instrumental", lyricQuery{"Song", "Artist", "", 100}, "", "", []lyricRecord{instrumental}, "instrumental"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := mockLyrics(t, func(u *url.URL) any {
				if tc.search != "" && u.Query().Get("track_name") != tc.search || tc.artist != "" && u.Query().Get("artist_name") != tc.artist {
					return []lyricRecord{}
				}
				return tc.records
			})
			got, err := client.lookup(t.Context(), tc.q)
			if err != nil || got.Status != tc.status {
				t.Fatalf("%+v %v", got, err)
			}
			if got.Status == "synced" && !reflect.DeepEqual(got.Lines, []cue{{3, "Line"}}) {
				t.Fatal(got)
			}
			if got.Status == "plain" && got.Text != "Line" {
				t.Fatal(got)
			}
		})
	}
}

func TestAlbumLookup(t *testing.T) {
	q := queryFor(map[string]any{"duration": 170.0, "title": "raw", "official": map[string]any{"title": "Song", "artist": "Artist", "album": "Album"}})
	client := mockLyrics(t, func(u *url.URL) any {
		if u.Path == "/api/get" {
			if u.Query().Get("album_name") != "Album" {
				t.Fatal(u)
			}
			r := record(1, "Song", "Artist", 170)
			r.SyncedLyrics = "[00:01]Album"
			return r
		}
		return []lyricRecord{record(2, "Song", "Artist", 180)}
	})
	for duration, want := range map[float64]string{170: "Album", 180: "Line"} {
		q.duration = duration
		got, err := client.lookup(t.Context(), q)
		if err != nil || len(got.Lines) != 1 || got.Lines[0].Text != want {
			t.Fatal(got, err)
		}
	}
}

func TestInvalidResponseIsRetryable(t *testing.T) {
	client := mockLyrics(t, func(*url.URL) any { return nil })
	if _, err := client.lookup(t.Context(), lyricQuery{"Song", "Artist", "", 100}); err == nil {
		t.Fatal("invalid response treated as missing")
	}
}

func TestBucketProbe(t *testing.T) {
	for _, status := range []int{200, 302, 403, 404, 500} {
		deleted := make(chan bool, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasPrefix(r.URL.Path, "/bucket/tynx/.check-") {
				t.Error(r.URL.Path)
			}
			switch r.Method {
			case "PUT":
				w.Header().Set("x-amz-version-id", "abc")
			case "GET":
				if r.Header.Get("Authorization") != "" {
					t.Error("probe signed")
				}
				w.WriteHeader(status)
			case "DELETE":
				deleted <- r.URL.Query().Get("versionId") == "abc"
			}
		}))
		w := worker{bucket: "bucket", endpoint: server.URL, prefix: "tynx"}
		w.store = s3.New(s3.Options{BaseEndpoint: &server.URL, UsePathStyle: true, Region: "us-east-1",
			Credentials: credentials.NewStaticCredentialsProvider("a", "b", ""), RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired})
		err := w.checkPrivate(context.Background())
		server.Close()
		if (err == nil) != (status == 403 || status == 404) {
			t.Fatal(status, err)
		}
		if len(deleted) != 1 || !<-deleted {
			t.Fatal("probe not cleaned up")
		}
	}
}
