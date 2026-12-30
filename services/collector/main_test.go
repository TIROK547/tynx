package main

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5"
)

func TestWakeups(t *testing.T) {
	wake := make(chan struct{}, 1)
	scan(strings.NewReader(": keepalive\n\nevent: songs\ndata: ready\n\ndata: ready\n\n"), wake)
	if len(wake) != 1 {
		t.Fatal("missing or uncoalesced wakeup")
	}
	<-wake
	scan(strings.NewReader(": keepalive\n\n"), wake)
	if len(wake) != 0 {
		t.Fatal("heartbeat triggered query")
	}
}

func TestUpload(t *testing.T) {
	t.Setenv("PYTHONPATH", "../../shared/models:../../shared/storage")
	objects := map[string]string{}
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, req *http.Request) {
		if req.Method == "GET" {
			if req.Header.Get("Authorization") != "Bearer test" {
				out.WriteHeader(401)
				return
			}
			if req.URL.Query().Has("thumb") {
				png.Encode(out, image.NewRGBA(image.Rect(0, 0, 120, 100)))
			} else {
				io.WriteString(out, "audio")
			}
			return
		}
		if req.Method != "PUT" || !strings.HasPrefix(req.Header.Get("Authorization"), "AWS4-") {
			out.WriteHeader(403)
			return
		}
		b, _ := io.ReadAll(req.Body)
		mu.Lock()
		defer mu.Unlock()
		objects[req.URL.Path] = string(b)
	}))
	defer server.Close()
	w := worker{lyrics: mockLyrics(t, func(*url.URL) any { t.Fatal("empty title caused a lookup"); return nil }), bridge: server.URL, endpoint: server.URL, token: "test", bucket: "music", prefix: "tynx"}
	w.store = s3.New(s3.Options{BaseEndpoint: &server.URL, UsePathStyle: true, Region: "us-east-1",
		Credentials: credentials.NewStaticCredentialsProvider("a", "b", ""), RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired})
	defer w.tags.close()
	// Use the real local metadata helper with a track without searchable tags.
	j := job{generation: "generation", channel: "sample", id: 9, document: 23, visibility: "private",
		data: json.RawMessage(`{"id":9,"title":"","artist":"","date":"2026-01-01","duration":0,"size":5,"ext":".mp3","cover":false}`)}
	data, retry, err := w.process(context.Background(), j)
	if err != nil || retry {
		t.Fatalf("process: %v retry %v", err, retry)
	}
	mu.Lock()
	defer mu.Unlock()
	base := "/music/tynx/sample/generation/tracks/9-23/"
	if cfg, err := jpeg.DecodeConfig(strings.NewReader(objects[base+"cover.jpg"])); err != nil || cfg.Width != 120 || cfg.Height != 100 {
		t.Fatal(cfg, err)
	}
	for key, want := range map[string]string{"audio/song.mp3": "audio", "lyrics.json": `{"status":"missing"}`, "metadata.json": string(data)} {
		if objects[base+key] != want {
			t.Errorf("%s unexpected %q", key, objects[base+key])
		}
	}
}

func TestEmbeddedRescan(t *testing.T) {
	t.Setenv("PYTHONPATH", "../../shared/models:../../shared/storage")
	for _, embedded := range []string{"[00:01]One <00:02.250>two", "plain", ""} {
		t.Run(embedded, func(t *testing.T) {
			path := t.TempDir() + "/test.wav"
			out, err := exec.Command("python", "-c", `
import sys, wave
from mutagen.wave import WAVE
from mutagen.id3 import USLT, TIT2
with wave.open(sys.argv[1], "wb") as w:
    w.setparams((1, 2, 8000, 0, "NONE", "NONE"))
    w.writeframes(bytes(64000))
audio = WAVE(sys.argv[1])
audio.add_tags()
audio.tags.add(TIT2(encoding=3, text="ignored"))
if sys.argv[2]:
    audio.tags.add(USLT(encoding=3, lang="eng", text=sys.argv[2]))
audio.save()
`, path, embedded).CombinedOutput()
			if err != nil {
				t.Fatal(err, string(out))
			}
			audio, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			published := make(chan lyrics, 1)
			server := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, req *http.Request) {
				switch {
				case req.Method == "GET" && req.URL.RequestURI() == "/media/gen/9/23":
					out.Write(audio)
				case req.Method == "GET" && strings.HasSuffix(req.URL.Path, "/lyrics.json"):
					io.WriteString(out, `{"status":"synced"}`)
				case req.Method == "PUT" && strings.HasSuffix(req.URL.Path, "/lyrics.json"):
					var got lyrics
					if err := json.NewDecoder(req.Body).Decode(&got); err != nil {
						t.Error(err)
					}
					published <- got
				case req.Method == "PUT" && strings.HasSuffix(req.URL.Path, "/metadata.json"):
				default:
					t.Error("unexpected request", req.Method, req.URL)
				}
			}))
			defer server.Close()
			w := worker{bucket: "music", prefix: "tynx", endpoint: server.URL, bridge: server.URL}
			w.store = s3.New(s3.Options{BaseEndpoint: &server.URL, UsePathStyle: true, Region: "us-east-1",
				Credentials: credentials.NewStaticCredentialsProvider("a", "b", ""), RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired})
			defer w.tags.close()
			j := job{generation: "gen", channel: "sample", id: 9, document: 23,
				data: json.RawMessage(fmt.Sprintf(`{"rescan_lyrics":true,"title":"Saved","size":%d,"ext":".wav","duration":4,"audio_url":"https://s3/audio","lyrics_url":"https://s3/lyrics.json"}`, len(audio)))}
			data, retry, err := w.process(t.Context(), j)
			var track map[string]any
			if err != nil || retry || json.Unmarshal(data, &track) != nil || track["title"] != "Saved" || track["audio_url"] != "https://s3/audio" || track["rescan_lyrics"] != nil || track["embedded_lyrics"] != nil {
				t.Fatal(string(data), retry, err)
			}
			if embedded == "" || embedded == "plain" {
				if len(published) != 0 || track["lyrics_url"] != "https://s3/lyrics.json" {
					t.Fatal("rescan lost existing synced lyrics")
				}
				return
			}
			if len(published) != 1 || track["lyrics_revision"] == nil || track["embedded_lyrics_status"] != "synced" {
				t.Fatal(track)
			}
			got := <-published
			if len(got.Lines) != 1 || len(got.Lines[0].Words) != 2 || got.Lines[0].Words[1].Time != 2.25 {
				t.Fatal(got)
			}
		})
	}
}

func TestIdleQueueAndRetry(t *testing.T) {
	url := os.Getenv("TTV_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(context.Background())
	var gen string
	if err = db.QueryRow(ctx, `insert into music.channels(id,status) values ('go_queue_fixture','approved') returning generation::text`).Scan(&gen); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(context.Background(), "delete from music.media_deletions where generation=$1", gen)
	defer db.Exec(context.Background(), "delete from music.channels where generation=$1", gen)
	for _, sql := range []string{
		"insert into music.imports(generation,title) values($1,'test')",
		"insert into music.import_tracks(generation,id,document_id,data) values($1,1,1,'{}')",
		"insert into music.collect_jobs(generation,id) values($1,1)",
	} {
		if _, err = db.Exec(ctx, sql, gen); err != nil {
			t.Fatal(err)
		}
	}
	w := worker{db: db}
	run, stop := context.WithTimeout(ctx, 500*time.Millisecond)
	defer stop()
	if err = w.run(run, make(chan struct{})); err != context.DeadlineExceeded {
		t.Fatal(err)
	}
	var attempts int
	if err = db.QueryRow(ctx, "select attempts from music.collect_jobs where generation=$1", gen).Scan(&attempts); err != nil || attempts != 1 {
		t.Fatalf("retry %d: %v", attempts, err)
	}
}

func TestBackfillOutagePreservesLyrics(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // Complete metadata needs no Python process.
	server := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, req *http.Request) {
		if req.Method != "PUT" || !strings.HasSuffix(req.URL.Path, "/metadata.json") {
			t.Error("unexpected request", req.URL)
		}
	}))
	defer server.Close()
	w := worker{bucket: "music", prefix: "tynx", endpoint: server.URL}
	w.store = s3.New(s3.Options{BaseEndpoint: &server.URL, UsePathStyle: true, Region: "us-east-1",
		Credentials: credentials.NewStaticCredentialsProvider("a", "b", ""), RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired})
	w.lyrics = mockLyrics(t, func(*url.URL) any { return nil })
	j := job{generation: "gen", channel: "sample", id: 9, document: 23, visibility: "private",
		data: json.RawMessage(`{"id":9,"official":{"title":"Song","artist":"Artist","platform_links":{}},"audio_url":"https://s3/audio","cover_url":"https://s3/cover","lyrics_url":"https://s3/old/lyrics.json"}`)}
	data, retry, err := w.process(t.Context(), j)
	if err != nil || !retry || !strings.Contains(string(data), "https://s3/old/lyrics.json") {
		t.Fatal(string(data), retry, err)
	}
}
