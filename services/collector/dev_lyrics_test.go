package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"testing"
)

func TestDevLyricsBackfill(t *testing.T) {
	lookups := 0
	w := worker{devLyricsDir: t.TempDir(), lyrics: mockLyrics(t, func(u *url.URL) any {
		lookups++
		return []lyricRecord{record(1, "Song", "Artist", 100)}
	})}
	j := job{id: 5, document: 42, generation: "test", data: json.RawMessage(`{"title":"Song","artist":"Artist","duration":100,"audio_url":"https://example.org/audio","large":987654321012345678}`)}
	data, retry, err := w.process(context.Background(), j)
	if err != nil || retry || !bytes.Contains(data, []byte(`"dev_lyrics_status":"synced"`)) || !bytes.Contains(data, []byte("987654321012345678")) {
		t.Fatalf("unexpected local result %s %v %v", data, retry, err)
	}
	calls := lookups
	again, retry, err := w.process(context.Background(), j)
	if err != nil || retry || calls == 0 || lookups != calls || !bytes.Equal(again, data) {
		t.Fatal("refreshed snapshot did not reuse lyrics")
	}
	j.document++
	_, _, err = w.process(context.Background(), j)
	if err != nil || lookups == calls {
		t.Fatal("replacement document reused stale lyrics")
	}
}
