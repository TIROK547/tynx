package main

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/disintegration/imaging"
	_ "golang.org/x/image/webp"
)

func resize(data []byte, remote bool) ([]byte, int) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 25000000/cfg.Height {
		return nil, 0
	}
	edge := 1024
	if remote {
		if min(cfg.Width, cfg.Height) < 100 || max(cfg.Width, cfg.Height) > 2048 {
			return nil, 0
		}
		if format != "jpeg" && format != "png" && format != "webp" {
			return nil, 0
		}
		edge = 500
	}
	img, err := imaging.Decode(bytes.NewReader(data), imaging.AutoOrientation(true))
	if err != nil {
		return nil, 0
	}
	if max(cfg.Width, cfg.Height) > edge {
		img = imaging.Fit(img, edge, edge, imaging.Lanczos)
	}
	var buf bytes.Buffer
	if jpeg.Encode(&buf, img, &jpeg.Options{Quality: 92}) != nil {
		return nil, 0
	}
	return buf.Bytes(), min(img.Bounds().Dx(), img.Bounds().Dy())
}

func embeddedCover(dir string) []byte {
	var best []byte
	for _, pattern := range []string{"picture-1-*", "picture-0-*"} {
		paths, _ := filepath.Glob(filepath.Join(dir, pattern))
		edge := 0
		for _, p := range paths {
			data, err := os.ReadFile(p)
			if err != nil {
				continue
			}
			if cover, n := resize(data, false); n > edge {
				best, edge = cover, n
			}
		}
		if best != nil {
			break
		}
	}
	return best
}

func readCover(body io.Reader, limit int64, remote bool) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, err
	}
	cover, _ := resize(data, remote)
	return cover, nil
}

var digestRE = regexp.MustCompile("^[a-f0-9]{32}$")

func (c catalogClient) artwork(ctx context.Context, m map[string]any, public bool) ([]byte, bool) {
	var urls []string
	if digest, _ := m["deezer_cover"].(string); public && digestRE.MatchString(digest) {
		urls = append(urls, "https://cdn-images.dzcdn.net/images/cover/"+digest+"/500x500-000000-80-0-0.jpg")
	}
	groups, _ := m["groups"].([]any)
	for _, value := range groups {
		if group, ok := value.(string); ok && uuidRE.MatchString(group) {
			urls = append(urls, "https://coverartarchive.org/release-group/"+group+"/front-500")
		}
	}
	failed := false
	for _, address := range urls {
		data, err := c.cover(ctx, address)
		if err != nil {
			failed = true
		}
		if len(data) > 0 {
			return data, false
		}
	}
	return nil, failed
}

func (c catalogClient) cover(ctx context.Context, address string) ([]byte, error) {
	client := c.client()
	client.Timeout = 10 * time.Second
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		host := req.URL.Host
		if len(via) >= 5 || via[0].URL.Host != "coverartarchive.org" || req.URL.Scheme != "https" || req.URL.User != nil ||
			!(host == "coverartarchive.org" || host == "archive.org" || strings.HasSuffix(host, ".archive.org")) {
			return http.ErrUseLastResponse
		}
		return nil
	}
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", catalogAgent)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 || resp.StatusCode/100 == 3 {
		return nil, nil
	}
	if resp.StatusCode != 200 {
		return nil, errors.New("artwork provider failed")
	}
	return readCover(resp.Body, 3<<20, true)
}
