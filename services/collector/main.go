// Collector consumes private SSE wakeups. Postgres is the durable source of work.
// One session lock serializes downloads, including during a rolling deploy.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5"
)

type worker struct {
	devLyricsDir                            string
	tags                                    tagReader
	catalog                                 *http.Client
	lyrics                                  lyricClient
	db                                      *pgx.Conn
	store                                   *s3.Client
	endpoint, bucket, prefix, bridge, token string
}
type job struct {
	number, id, document            int64
	generation, channel, visibility string
	data                            json.RawMessage
}
type result struct {
	Track    map[string]any
	Retry    bool
	Embedded lyrics
}

func required(name string) string {
	v := os.Getenv(name)
	if v == "" {
		log.Fatal("Missing ", name)
	}
	return v
}
func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if len(os.Args) == 2 && os.Args[1] == "--dev-lyrics" {
		if err := runDevLyrics(ctx); err != nil && ctx.Err() == nil {
			log.Fatal(err)
		}
		return
	}
	w := worker{endpoint: strings.TrimRight(required("S3_ENDPOINT_URL"), "/"), bucket: required("S3_BUCKET"), prefix: required("S3_PREFIX"), bridge: strings.TrimRight(required("BRIDGE_URL"), "/"), token: required("COLLECTOR_TOKEN")}
	defer w.tags.close()
	w.lyrics = lyricClient{http: &http.Client{Timeout: 5 * time.Second}, pause: 200 * time.Millisecond}
	if w.prefix != "tynx" && w.prefix != "ttv-music" {
		log.Fatal("Unknown media prefix")
	}
	w.store = s3.New(s3.Options{BaseEndpoint: &w.endpoint, UsePathStyle: true, Region: required("S3_REGION"),
		Credentials:                credentials.NewStaticCredentialsProvider(required("S3_ACCESS_KEY_ID"), required("S3_SECRET_ACCESS_KEY"), ""),
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired})
	if err := w.checkPrivate(ctx); err != nil {
		log.Fatal(err)
	}
	db, err := pgx.Connect(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal("Database connection failed")
	}
	defer db.Close(context.Background())
	w.db = db
	if _, err = db.Exec(ctx, "select pg_advisory_lock(672934609)"); err != nil {
		log.Fatal("Cannot take collector lock")
	}
	wake := make(chan struct{}, 1)
	go w.subscribe(ctx, wake)
	if err = w.run(ctx, wake); err != nil && ctx.Err() == nil {
		log.Fatalf("Queue stopped (%T)", err)
	}
}

func (w *worker) get(ctx context.Context, path string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", w.bridge+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+w.token)
	return (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
}

func scan(stream io.Reader, wake chan<- struct{}) error {
	s := bufio.NewScanner(stream)
	for s.Scan() {
		if s.Text() == "data: ready" {
			select {
			case wake <- struct{}{}:
			default:
			}
		}
	}
	return s.Err()
}

func (w *worker) subscribe(ctx context.Context, wake chan<- struct{}) {
	for ctx.Err() == nil {
		// A bounded stream also recovers half-open connections, with a fresh drain on reconnect.
		stream, cancel := context.WithTimeout(ctx, 30*time.Minute)
		resp, err := w.get(stream, "/events")
		if err == nil {
			if resp.StatusCode == 200 && strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
				scan(resp.Body, wake)
			}
			resp.Body.Close()
		}
		cancel()
		if ctx.Err() == nil {
			log.Print("Reconnecting to event stream")
			time.Sleep(3 * time.Second)
		}
	}
}

// Sleep until the next known retry deadline or an SSE event. No idle queue scans.
func (w *worker) run(ctx context.Context, wake <-chan struct{}) error {
	filter := ""
	if w.devLyricsDir != "" {
		filter = " and t.data->>'audio_url' is not null and t.data->>'lyrics_url' is null and t.document_id is not null and t.data->>'rescan_lyrics' is distinct from 'true'"
	}
	for {
		var j job
		err := w.db.QueryRow(ctx, `select q.job,t.id,t.document_id,c.generation::text,c.id,c.visibility,t.data
    from music.collect_jobs q join music.import_tracks t using(generation,id)
    join music.channels c on c.generation=q.generation
    where c.status='approved' and q.attempts<8 and q.ready_at<=now() `+filter+`
    order by (t.data->>'audio_url' is null) desc,t.requested_at desc nulls last,q.job limit 1`).Scan(
			&j.number, &j.id, &j.document, &j.generation, &j.channel, &j.visibility, &j.data)
		if errors.Is(err, pgx.ErrNoRows) {
			var delay *float64
			if err = w.db.QueryRow(ctx, `select extract(epoch from min(ready_at)-now())::float8
    from music.collect_jobs q join music.import_tracks t using(generation,id) join music.channels c using(generation)
    where c.status='approved' and q.attempts<8`+filter).Scan(&delay); err != nil {
				return err
			}
			var retry <-chan time.Time
			if delay != nil {
				retry = time.After(time.Duration(*delay * float64(time.Second)))
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-wake:
			case <-retry:
			}
			continue
		}
		if err != nil {
			return err
		}
		work, cancel := context.WithTimeout(ctx, 30*time.Minute)
		data, retry, err := w.process(work, j)
		cancel()
		if err != nil {
			log.Printf("Job %d failed (%T)", j.number, err)
			retry = true
		}
		if err = w.finish(ctx, j, data, retry); err != nil {
			return err
		}
	}
}

func (w *worker) finish(ctx context.Context, j job, data []byte, retry bool) error {
	return pgx.BeginFunc(ctx, w.db, func(tx pgx.Tx) error {
		if data != nil {
			_, err := tx.Exec(ctx, `update music.import_tracks t set data=$1,requested_at=null
    where generation=$2 and id=$3 and document_id=$4
    and exists(select from music.collect_jobs where job=$5)`, data, j.generation, j.id, j.document, j.number)
			if err != nil {
				return err
			}
		}
		if retry {
			_, err := tx.Exec(ctx, `update music.collect_jobs set attempts=attempts+1,
    ready_at=now()+ interval '1 minute' * power(2,attempts) where job=$1`, j.number)
			return err
		}
		_, err := tx.Exec(ctx, "delete from music.collect_jobs where job=$1", j.number)
		return err
	})
}
func (w *worker) put(ctx context.Context, key, mime string, body io.ReadSeeker) (string, error) {
	_, err := w.store.PutObject(ctx, &s3.PutObjectInput{Bucket: &w.bucket, Key: &key, Body: body, ContentType: &mime, CacheControl: aws.String("private, no-store")})
	return w.endpoint + "/" + w.bucket + "/" + key, err
}

var extension = regexp.MustCompile(`^\.[A-Za-z0-9]{1,12}$`)

// Older imports have no status in the catalog. Check the stored lyrics before
// replacing them with untimed text during a lyrics-only rescan.
func (w *worker) rescanLyrics(ctx context.Context, key string, r result) (lyrics, error) {
	if r.Embedded.Status == "plain" && r.Track["lyrics_url"] != nil {
		object, err := w.store.GetObject(ctx, &s3.GetObjectInput{Bucket: &w.bucket, Key: &key})
		if err != nil {
			return lyrics{}, err
		}
		defer object.Body.Close()
		var saved struct{ Status string }
		if err := json.NewDecoder(io.LimitReader(object.Body, 8<<20)).Decode(&saved); err != nil {
			return lyrics{}, err
		}
		if saved.Status == "synced" {
			return lyrics{}, nil
		}
	}
	return r.Embedded, nil
}

func (w *worker) process(ctx context.Context, j job) ([]byte, bool, error) {
	if w.devLyricsDir != "" {
		return w.devLyrics(ctx, j)
	}
	dir, err := os.MkdirTemp("", "tynx-")
	if err != nil {
		return nil, false, err
	}
	defer os.RemoveAll(dir)
	base := fmt.Sprintf("%s/%s/%s/tracks/%d-%d/", w.prefix, j.channel, j.generation, j.id, j.document)
	path := fmt.Sprintf("/media/%s/%d/%d", j.generation, j.id, j.document)
	var track struct {
		AudioURL     string `json:"audio_url"`
		RescanLyrics bool   `json:"rescan_lyrics"`
		Ext          string
		Size         int64
	}
	if err = json.Unmarshal(j.data, &track); err != nil {
		return nil, false, err
	}
	if track.AudioURL == "" || track.RescanLyrics {
		if !extension.MatchString(track.Ext) || track.Size <= 0 {
			return nil, false, errors.New("invalid audio")
		}
		resp, err := w.get(ctx, path)
		if err != nil {
			return nil, false, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return nil, false, errors.New("audio unavailable")
		}
		f, err := os.Create(dir + "/audio")
		if err != nil {
			return nil, false, err
		}
		defer f.Close()
		n, err := io.Copy(f, io.LimitReader(resp.Body, track.Size+1))
		if err != nil || n != track.Size {
			return nil, false, errors.New("audio size mismatch")
		}
		if track.AudioURL == "" {
			if _, err = f.Seek(0, 0); err != nil {
				return nil, false, err
			}
			mediaType := mime.TypeByExtension(track.Ext)
			if !strings.HasPrefix(mediaType, "audio/") {
				mediaType = "application/octet-stream"
			}
			track.AudioURL, err = w.put(ctx, base+"audio/song"+track.Ext, mediaType, f)
			if err != nil {
				return nil, false, err
			}
		}
	}
	r, cover, err := w.prepare(ctx, j, dir)
	if err != nil {
		return nil, false, err
	}
	r.Track["audio_url"] = track.AudioURL
	official, _ := r.Track["official"].(map[string]any)
	if !track.RescanLyrics && len(cover) == 0 && r.Track["cover_url"] == nil && official["cover_url"] == nil {
		resp, err := w.get(ctx, path+"?thumb=true")
		if err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == 200 {
				cover, err = readCover(resp.Body, 4<<20, false)
			} else if resp.StatusCode != 204 {
				r.Retry = true
			}
		}
		if err != nil {
			r.Retry = true
			cover = nil
		}
	}
	if len(cover) > 0 {
		url, err := w.put(ctx, base+"cover.jpg", "image/jpeg", bytes.NewReader(cover))
		if err != nil {
			return nil, false, err
		}
		r.Track["cover_url"], r.Track["cover"] = url, true
	}
	var found lyrics
	if track.RescanLyrics {
		found, err = w.rescanLyrics(ctx, base+"lyrics.json", r)
		if err != nil {
			return nil, false, err
		}
	} else {
		var retry bool
		found, retry = w.lyrics.resolve(ctx, r.Track, r.Embedded)
		r.Retry = r.Retry || retry
	}
	if found.Status != "" {
		payload, err := json.Marshal(found)
		if err != nil {
			return nil, false, err
		}
		url, err := w.put(ctx, base+"lyrics.json", "application/json", bytes.NewReader(payload))
		if err != nil {
			return nil, false, err
		}
		r.Track["lyrics_url"] = url
		r.Track["lyrics_revision"] = fmt.Sprintf("%x", sha256.Sum256(payload))[:16]
		if found.Status == r.Embedded.Status {
			r.Track["embedded_lyrics_status"] = found.Status
		} else {
			delete(r.Track, "embedded_lyrics_status")
		}
	}
	data, err := json.Marshal(r.Track)
	if err != nil {
		return nil, false, err
	}
	if _, err = w.put(ctx, base+"metadata.json", "application/json", bytes.NewReader(data)); err != nil {
		return nil, false, err
	}
	return data, r.Retry, nil
}
