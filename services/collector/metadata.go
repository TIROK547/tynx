package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"time"
)

// The collector processes jobs serially. Only newly downloaded media needs
// Mutagen. Reuse its interpreter until shutdown, timeout or protocol failure.
type tagReader struct {
	cmd     *exec.Cmd
	input   io.WriteCloser
	decoder *json.Decoder
}

func (r *tagReader) close() {
	if r.cmd == nil {
		return
	}
	r.input.Close()
	r.cmd.Process.Kill()
	r.cmd.Wait()
	*r = tagReader{}
}

func (r *tagReader) read(ctx context.Context, dir string) (map[string]any, error) {
	if r.cmd == nil {
		cmd := exec.Command("python", "-m", "metadata")
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "PYTHONPATH=" + os.Getenv("PYTHONPATH")}
		cmd.Stderr = os.Stderr
		in, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			in.Close()
			return nil, err
		}
		if err = cmd.Start(); err != nil {
			return nil, err
		}
		r.cmd, r.input, r.decoder = cmd, in, json.NewDecoder(out)
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	process := r.cmd.Process
	stop := context.AfterFunc(ctx, func() { process.Kill() })
	var data map[string]any
	err := json.NewEncoder(r.input).Encode(dir)
	if err == nil {
		err = r.decoder.Decode(&data)
	}
	if !stop() {
		err = ctx.Err()
	}
	if err != nil {
		r.close()
		return nil, err
	}
	if data == nil || data["error"] != nil {
		return nil, errors.New("cannot read audio metadata")
	}
	return data, nil
}

func (w *worker) prepare(ctx context.Context, j job, dir string) (result, []byte, error) {
	var r result
	if err := json.Unmarshal(j.data, &r.Track); err != nil {
		return r, nil, err
	}
	t := r.Track
	if t == nil {
		return r, nil, errors.New("missing track")
	}
	if t["audio_url"] == nil || t["rescan_lyrics"] == true {
		fields, err := w.tags.read(ctx, dir)
		if err != nil {
			return r, nil, err
		}
		tags, _ := fields["embedded_lyrics"].([]any)
		delete(fields, "embedded_lyrics")
		delete(t, "rescan_lyrics")
		if t["audio_url"] != nil {
			// A lyrics-only rescan must not replace the artwork or credits.
			r.Embedded = embeddedLyrics(tags, queryFor(t).duration)
			return r, nil, nil
		}
		for k, v := range fields {
			if k == "duration" && t[k] != nil && t[k] != float64(0) {
				continue
			}
			if v != "" {
				t[k] = v
			}
		}
		r.Embedded = embeddedLyrics(tags, queryFor(t).duration)
	}
	cover := embeddedCover(dir)
	official, _ := t["official"].(map[string]any)
	links, _ := official["platform_links"].(map[string]any)
	haveArt := official["cover_url"] != nil || t["cover_url"] != nil
	complete := links != nil && (j.visibility == "private" || links["apple"] != nil && official["album"] != nil && official["album"] != "")
	if haveArt && complete {
		return r, cover, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	c := catalogClient{w.catalog}
	title, _ := t["title"].(string)
	artist, _ := t["artist"].(string)
	duration, _ := t["duration"].(float64)
	name, singer := searchTerms(title, artist)
	public := j.visibility == "public"
	if public {
		if official != nil {
			name, _ = official["title"].(string)
			singer, _ = official["artist"].(string)
		}
		official, r.Retry = c.stores(ctx, official, title, name, singer, duration)
	}
	if official == nil {
		var err error
		official, err = c.recording(ctx, name, singer, duration)
		if err != nil {
			r.Retry = true
		}
	}
	if official != nil {
		if !haveArt && len(cover) == 0 {
			var failed bool
			cover, failed = c.artwork(ctx, official, public)
			r.Retry = r.Retry || failed
		}
		if official["platform_links"] == nil {
			id, _ := official["recording_id"].(string)
			found, err := c.links(ctx, id)
			if err != nil {
				r.Retry = true
			} else {
				official["platform_links"] = found
			}
		}
		t["official"] = official
	}
	return r, cover, nil
}
