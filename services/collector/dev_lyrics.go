package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/jackc/pgx/v5"
)

// A development snapshot has audio already. Use the same queue and matcher
// without a Telegram session or any S3 credentials.
func runDevLyrics(ctx context.Context) error {
	cfg, err := pgx.ParseConfig("")
	if err != nil || !filepath.IsAbs(cfg.Host) || filepath.Base(cfg.Host) != ".tynx-dev" ||
		cfg.User != "tynx_collector" || (cfg.Database != "tynx_a" && cfg.Database != "tynx_b") {
		return errors.New("expected a local Tynx development socket and database")
	}
	db, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return err
	}
	defer db.Close(context.Background())
	if _, err := db.Exec(ctx, "select pg_advisory_lock(672934609)"); err != nil {
		return err
	}
	w := worker{db: db, devLyricsDir: filepath.Join(cfg.Host, "lyrics"),
		lyrics: lyricClient{http: &http.Client{Timeout: 10 * time.Second}, pause: 1200 * time.Millisecond}}
	if err := os.MkdirAll(w.devLyricsDir, 0700); err != nil {
		return err
	}
	log.Print("Processing local lyrics jobs")
	return w.run(ctx, nil)
}

func (w *worker) devLyrics(ctx context.Context, j job) ([]byte, bool, error) {
	var track map[string]json.RawMessage
	if err := json.Unmarshal(j.data, &track); err != nil || track == nil {
		return nil, false, errors.New("invalid local track")
	}
	// Cache per document across database refreshes. Never use a track title as a path.
	key := fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s/%d/%d", j.generation, j.id, j.document))))
	path := filepath.Join(w.devLyricsDir, key+".json")
	payload, err := os.ReadFile(path)
	var found lyrics
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}
	if err != nil || json.Unmarshal(payload, &found) != nil || found.Status == "" {
		select {
		case <-ctx.Done():
			return nil, false, ctx.Err()
		case <-time.After(w.lyrics.pause):
		}
		var fields map[string]any
		if err := json.Unmarshal(j.data, &fields); err != nil {
			return nil, false, err
		}
		found, err = w.lyrics.lookup(ctx, queryFor(fields))
		if err != nil {
			if errors.Is(err, errLyricsRateLimited) {
				log.Print("LRCLIB rate limit reached. Pausing local collection for 30 seconds.")
				select {
				case <-ctx.Done():
					return nil, false, ctx.Err()
				case <-time.After(30 * time.Second):
				}
			}
			return nil, true, err
		}
		payload, err = json.Marshal(found)
		if err != nil {
			return nil, false, err
		}
		if err := os.WriteFile(path+".tmp", payload, 0600); err != nil {
			return nil, false, err
		}
		if err := os.Rename(path+".tmp", path); err != nil {
			return nil, false, err
		}
	}
	track["dev_lyrics_key"], _ = json.Marshal(key)
	track["dev_lyrics_status"], _ = json.Marshal(found.Status)
	track["lyrics_revision"], _ = json.Marshal(fmt.Sprintf("%x", sha256.Sum256(payload))[:16])
	data, err := json.Marshal(track)
	log.Printf("Local lyrics job %d: %s", j.number, found.Status)
	return data, false, err
}
