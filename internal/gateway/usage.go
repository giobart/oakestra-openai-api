package gateway

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// Request sources recorded in Usage.Source.
const (
	SourceAPIKey     = "api_key"
	SourcePlayground = "playground"
)

// statusClientClosed is recorded when the client went away before the
// answer was complete. It is nginx's code for the same situation.
const statusClientClosed = 499

// Usage is one request, as stored in the usage table.
type Usage struct {
	Time     time.Time
	Source   string
	APIKeyID string
	// Endpoint is the OpenAI API name, for example chat.completions.
	Endpoint string
	// Model is the name the client asked for, "auto" included.
	Model string
	// ServedModel, DeploymentID, Cluster and Node describe the engine that
	// answered; they are empty when none did.
	ServedModel  string
	DeploymentID string
	Cluster      string
	Node         string
	// Status is the HTTP status the client saw.
	Status           int
	PromptTokens     int64
	CompletionTokens int64
	// TTFT is the time to the first response byte, zero when none arrived.
	TTFT     time.Duration
	Duration time.Duration
}

// UsageRecorder receives a Usage after each request finishes. It runs on the
// request goroutine, so it must not block.
type UsageRecorder interface {
	RecordUsage(u Usage)
}

type discardUsage struct{}

func (discardUsage) RecordUsage(Usage) {}

// UsageRetention is how long usage rows are kept. It covers the longest
// range the Usage page shows plus a bucket of slack.
const UsageRetention = 31 * 24 * time.Hour

// UsageStore writes usage rows to SQLite from a background goroutine, in
// batches. Requests never wait on the database: when the buffer is full
// records are dropped and counted, which loses accounting, never traffic.
type UsageStore struct {
	db      *store.DB
	ch      chan Usage
	dropped atomic.Int64
	log     *slog.Logger
	now     func() time.Time
}

// NewUsageStore returns a store; call Run to start writing.
func NewUsageStore(db *store.DB, logger *slog.Logger) *UsageStore {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &UsageStore{db: db, ch: make(chan Usage, 4096), log: logger, now: time.Now}
}

// RecordUsage implements UsageRecorder.
func (s *UsageStore) RecordUsage(u Usage) {
	select {
	case s.ch <- u:
	default:
		if s.dropped.Add(1)%100 == 1 {
			s.log.Warn("usage buffer full, dropping records", "dropped", s.dropped.Load())
		}
	}
}

// Run writes records until ctx is done, then flushes what is buffered. It
// also prunes rows older than UsageRetention once an hour. Stop it only
// after the listeners have shut down, or the last requests go unrecorded.
func (s *UsageStore) Run(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	prune := time.NewTicker(time.Hour)
	defer prune.Stop()
	s.prune(ctx)

	batch := make([]Usage, 0, 256)
	flush := func(ctx context.Context) {
		if len(batch) == 0 {
			return
		}
		if err := s.insert(ctx, batch); err != nil {
			s.log.Error("write usage", "rows", len(batch), "err", err)
		}
		batch = batch[:0]
	}
	for {
		select {
		case u := <-s.ch:
			batch = append(batch, u)
			if len(batch) == cap(batch) {
				flush(ctx)
			}
		case <-tick.C:
			flush(ctx)
		case <-prune.C:
			s.prune(ctx)
		case <-ctx.Done():
			for {
				select {
				case u := <-s.ch:
					batch = append(batch, u)
				default:
					flush(context.WithoutCancel(ctx))
					return
				}
			}
		}
	}
}

func (s *UsageStore) prune(ctx context.Context) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM usage WHERE time < ?`, store.Millis(s.now().Add(-UsageRetention)))
	if err != nil {
		if ctx.Err() == nil {
			s.log.Error("prune usage", "err", err)
		}
		return
	}
	if n, _ := res.RowsAffected(); n > 0 {
		s.log.Debug("pruned usage", "rows", n)
	}
}

func (s *UsageStore) insert(ctx context.Context, batch []Usage) error {
	return s.db.Tx(ctx, func(tx *sql.Tx) error {
		stmt, err := tx.PrepareContext(ctx, `INSERT INTO usage
			(time, source, api_key_id, endpoint, model, served_model, deployment_id, cluster_name, node_name,
			 status, prompt_tokens, completion_tokens, ttft_ms, duration_ms)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return fmt.Errorf("gateway: prepare usage insert: %w", err)
		}
		defer func() { _ = stmt.Close() }()
		for _, u := range batch {
			if _, err := stmt.ExecContext(ctx, store.Millis(u.Time), u.Source, u.APIKeyID, u.Endpoint, u.Model,
				u.ServedModel, u.DeploymentID, u.Cluster, u.Node, u.Status, u.PromptTokens, u.CompletionTokens,
				u.TTFT.Milliseconds(), u.Duration.Milliseconds()); err != nil {
				return fmt.Errorf("gateway: insert usage: %w", err)
			}
		}
		return nil
	})
}
