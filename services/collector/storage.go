package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// Probe the configured media prefix without credentials. Delete the exact version
// even when the anonymous request fails or the worker is shutting down.
func (w *worker) checkPrivate(ctx context.Context) (err error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	key := w.prefix + "/.check-" + rand.Text()
	object, err := w.store.PutObject(ctx, &s3.PutObjectInput{
		Bucket: &w.bucket, Key: &key, Body: strings.NewReader("tynx"), CacheControl: aws.String("no-store"),
	})
	if err != nil {
		return errors.New("S3 probe upload failed")
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 15*time.Second)
		defer stop()
		_, e := w.store.DeleteObject(cleanup, &s3.DeleteObjectInput{Bucket: &w.bucket, Key: &key, VersionId: object.VersionId})
		if e != nil {
			err = errors.Join(err, errors.New("S3 probe cleanup failed"))
		}
	}()
	req, err := http.NewRequestWithContext(ctx, "GET", w.endpoint+"/"+w.bucket+"/"+key, nil)
	if err != nil {
		return errors.New("invalid S3 endpoint")
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("anonymous S3 probe failed")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case 401, 403, 404:
		return nil
	default:
		return fmt.Errorf("private S3 bucket required, anonymous probe returned %d", resp.StatusCode)
	}
}
