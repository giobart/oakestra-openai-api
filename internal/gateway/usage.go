package gateway

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// Request sources recorded in Usage.Source.
const (
	SourceAPIKey     = "api_key"
	SourcePlayground = "playground"
)

// Usage is one request, as stored in the usage table.
type Usage struct {
	Time     time.Time
	Source   string
	APIKeyID string
	// Username is the key's owner or the playground user; "" for a key
	// without an owner.
	Username string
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

	usedMu sync.Mutex
	used   map[usedKey]usedEntry
}

type usedKey struct {
	username string
	window   time.Duration
}

type usedEntry struct {
	tokens  int64
	expires time.Time
}

// usedTTL is how long a user's token sum is reused. The quota check runs on
// every request, and a SUM over a month of rows each time would be the
// gateway's most expensive query; the quota is soft anyway, and rows arrive
// up to a second late.
const usedTTL = 5 * time.Second

// maxUsedEntries bounds the sum cache; past it, the cache starts over.
const maxUsedEntries = 4096

// NewUsageStore returns a store; call Run to start writing.
func NewUsageStore(db *store.DB, logger *slog.Logger) *UsageStore {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &UsageStore{db: db, ch: make(chan Usage, 4096), log: logger, now: time.Now, used: map[usedKey]usedEntry{}}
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
			(time, source, api_key_id, username, endpoint, model, served_model, deployment_id, cluster_name,
			 node_name, status, prompt_tokens, completion_tokens, ttft_ms, duration_ms)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return fmt.Errorf("gateway: prepare usage insert: %w", err)
		}
		defer func() { _ = stmt.Close() }()
		for _, u := range batch {
			if _, err := stmt.ExecContext(ctx, store.Millis(u.Time), u.Source, u.APIKeyID, u.Username, u.Endpoint, u.Model,
				u.ServedModel, u.DeploymentID, u.Cluster, u.Node, u.Status, u.PromptTokens, u.CompletionTokens,
				u.TTFT.Milliseconds(), u.Duration.Milliseconds()); err != nil {
				return fmt.Errorf("gateway: insert usage: %w", err)
			}
		}
		return nil
	})
}

// UsedTokens returns the prompt plus completion tokens username spent in the
// last window. Sums are cached for usedTTL per user and window.
func (s *UsageStore) UsedTokens(ctx context.Context, username string, window time.Duration) (int64, error) {
	now := s.now()
	k := usedKey{username, window}
	s.usedMu.Lock()
	e, ok := s.used[k]
	s.usedMu.Unlock()
	if ok && now.Before(e.expires) {
		return e.tokens, nil
	}
	n, err := s.sumUserTokens(ctx, username, now.Add(-window))
	if err != nil {
		return 0, err
	}
	s.usedMu.Lock()
	if len(s.used) >= maxUsedEntries {
		clear(s.used)
	}
	s.used[k] = usedEntry{tokens: n, expires: now.Add(usedTTL)}
	s.usedMu.Unlock()
	return n, nil
}

// UsedTokensUncached is UsedTokens without the cache, for the access
// administration page, so what an admin page computes never seeds the
// quota check.
func (s *UsageStore) UsedTokensUncached(ctx context.Context, username string, window time.Duration) (int64, error) {
	return s.sumUserTokens(ctx, username, s.now().Add(-window))
}

func (s *UsageStore) sumUserTokens(ctx context.Context, username string, since time.Time) (int64, error) {
	var n int64
	err := s.db.QueryRowContext(ctx,
		`SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) FROM usage WHERE username = ? AND time >= ?`,
		username, store.Millis(since)).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("gateway: sum user tokens: %w", err)
	}
	return n, nil
}

// UsedTokensByUser returns the tokens every user spent in the last window,
// uncached, for the access administration page. Rows without a user are
// left out.
func (s *UsageStore) UsedTokensByUser(ctx context.Context, window time.Duration) (map[string]int64, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT username, SUM(prompt_tokens + completion_tokens) FROM usage
		 WHERE username <> '' AND time >= ? GROUP BY username`,
		store.Millis(s.now().Add(-window)))
	if err != nil {
		return nil, fmt.Errorf("gateway: sum tokens by user: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]int64{}
	for rows.Next() {
		var user string
		var n int64
		if err := rows.Scan(&user, &n); err != nil {
			return nil, fmt.Errorf("gateway: sum tokens by user: %w", err)
		}
		out[user] = n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: sum tokens by user: %w", err)
	}
	return out, nil
}
