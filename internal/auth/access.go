package auth

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// Policy decides which dashboard users may use the playground and their own
// API keys. Admins always may.
type Policy string

// Access policies, stored in store.SettingAccessPolicy.
const (
	PolicyAdmins   Policy = "admins"
	PolicyGranted  Policy = "granted"
	PolicyEveryone Policy = "everyone"
)

// Policies lists the valid policies in the order the UI offers them.
var Policies = []Policy{PolicyAdmins, PolicyGranted, PolicyEveryone}

// quotaWindows are the rolling windows a quota can be counted over. They stay
// within gateway.UsageRetention, or old usage would be pruned before it
// stopped counting.
var quotaWindows = map[string]time.Duration{
	"1d":  24 * time.Hour,
	"7d":  7 * 24 * time.Hour,
	"30d": 30 * 24 * time.Hour,
}

// QuotaWindows lists the window names, shortest first.
var QuotaWindows = []string{"1d", "7d", "30d"}

// WindowDuration returns the length of a window name.
func WindowDuration(name string) (time.Duration, bool) {
	d, ok := quotaWindows[name]
	return d, ok
}

// maxUsernameLen bounds user names accepted for grants. System manager names
// are far shorter; the bound only keeps junk out of the table.
const maxUsernameLen = 128

// QuotaDefault is the value of store.SettingQuotaDefault.
type QuotaDefault struct {
	// Tokens is the limit of a user without an override; nil is unlimited.
	Tokens *int64 `json:"tokens"`
	// Window is one of QuotaWindows and applies to every user.
	Window string `json:"window"`
}

var defaultQuota = QuotaDefault{Window: "30d"}

// Grant is a user_access row. Timestamps are unix milliseconds.
type Grant struct {
	Username      string `json:"username"`
	Granted       bool   `json:"granted"`
	QuotaOverride bool   `json:"quota_override"`
	// TokenQuota is read only when QuotaOverride is set; nil is unlimited.
	TokenQuota *int64 `json:"token_quota"`
	CreatedAt  int64  `json:"created_at"`
	UpdatedAt  int64  `json:"updated_at"`
}

// Limit is a user's effective token quota.
type Limit struct {
	// Tokens is nil when the user is unlimited.
	Tokens *int64
	Window string
	// Duration is the length of Window.
	Duration time.Duration
}

// Access owns the user_access table and the access_policy and quota_default
// settings, and answers who may use the playground and own API keys and how
// many tokens they may spend.
//
// Every answer comes from an in-memory snapshot of the settings and the whole
// table (one row per user that was ever configured, so it stays small). Writes
// through Access replace the snapshot at once; the TTL only bounds how long a
// change made behind its back, by hand in the database, goes unseen.
type Access struct {
	db  *store.DB
	now func() time.Time

	// writeMu serialises writes, so each one sees the result of the last
	// and the snapshot is never rebuilt from a half-applied change.
	writeMu sync.Mutex

	mu   sync.Mutex
	snap *accessSnapshot
	// gen counts invalidations. A snapshot loaded while one happened is not
	// kept, or a read that raced a write could cache the old state.
	gen      uint64
	onChange []func()
}

type accessSnapshot struct {
	policy  Policy
	quota   QuotaDefault
	grants  map[string]Grant
	expires time.Time
}

// NewAccess returns the access service on db.
func NewAccess(db *store.DB) *Access {
	return &Access{db: db, now: time.Now}
}

// OnChange registers f to run after every change to the policy, the default
// quota or a grant. Keys uses it to drop its cache of authenticated keys.
func (a *Access) OnChange(f func()) {
	a.mu.Lock()
	a.onChange = append(a.onChange, f)
	a.mu.Unlock()
}

func (a *Access) changed() {
	a.mu.Lock()
	a.snap = nil
	a.gen++
	fs := slices.Clone(a.onChange)
	a.mu.Unlock()
	for _, f := range fs {
		f()
	}
}

func (a *Access) snapshot(ctx context.Context) (*accessSnapshot, error) {
	now := a.now()
	a.mu.Lock()
	s, gen := a.snap, a.gen
	a.mu.Unlock()
	if s != nil && now.Before(s.expires) {
		return s, nil
	}
	s, err := a.load(ctx)
	if err != nil {
		return nil, err
	}
	s.expires = now.Add(cacheTTL)
	a.mu.Lock()
	if a.gen == gen {
		a.snap = s
	}
	a.mu.Unlock()
	return s, nil
}

func (a *Access) load(ctx context.Context) (*accessSnapshot, error) {
	s := &accessSnapshot{policy: PolicyAdmins, quota: defaultQuota, grants: map[string]Grant{}}
	policy, ok, err := store.GetSettingAs[Policy](ctx, a.db, store.SettingAccessPolicy)
	if err != nil {
		return nil, err
	}
	if ok && slices.Contains(Policies, policy) {
		s.policy = policy
	}
	quota, ok, err := store.GetSettingAs[QuotaDefault](ctx, a.db, store.SettingQuotaDefault)
	if err != nil {
		return nil, err
	}
	if ok && validQuota(quota) == nil {
		s.quota = quota
	}
	grants, err := a.listGrants(ctx)
	if err != nil {
		return nil, err
	}
	for _, g := range grants {
		s.grants[g.Username] = g
	}
	return s, nil
}

func (a *Access) listGrants(ctx context.Context) ([]Grant, error) {
	rows, err := a.db.QueryContext(ctx,
		`SELECT username, granted, quota_override, token_quota, created_at, updated_at
		 FROM user_access ORDER BY username`)
	if err != nil {
		return nil, fmt.Errorf("auth: list grants: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []Grant{}
	for rows.Next() {
		g, err := scanGrant(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("auth: list grants: %w", err)
	}
	return out, nil
}

type scanner interface{ Scan(dest ...any) error }

func scanGrant(r scanner) (Grant, error) {
	var g Grant
	var quota sql.NullInt64
	if err := r.Scan(&g.Username, &g.Granted, &g.QuotaOverride, &quota, &g.CreatedAt, &g.UpdatedAt); err != nil {
		return Grant{}, fmt.Errorf("auth: scan grant: %w", err)
	}
	if quota.Valid {
		g.TokenQuota = &quota.Int64
	}
	return g, nil
}

// allowed applies the policy to a user who is not an admin.
func (s *accessSnapshot) allowed(username string) bool {
	switch s.policy {
	case PolicyEveryone:
		return true
	case PolicyGranted:
		return s.grants[username].Granted
	default:
		return false
	}
}

// CanUse reports whether u may use the playground and create API keys.
func (a *Access) CanUse(ctx context.Context, u User) (bool, error) {
	if u.Admin {
		return true, nil
	}
	s, err := a.snapshot(ctx)
	if err != nil {
		return false, err
	}
	return s.allowed(u.Name), nil
}

// keyAllowed reports whether a key owned by owner may still be used. Keys
// without an owner predate ownership and are admin-managed; a key created by
// an admin keeps working under any policy.
func (a *Access) keyAllowed(ctx context.Context, owner string, ownerAdmin bool) (bool, error) {
	if owner == "" || ownerAdmin {
		return true, nil
	}
	s, err := a.snapshot(ctx)
	if err != nil {
		return false, err
	}
	return s.allowed(owner), nil
}

// Limit returns the token quota of username: an override wins, then admins
// are unlimited, then the default applies.
func (a *Access) Limit(ctx context.Context, username string, admin bool) (Limit, error) {
	s, err := a.snapshot(ctx)
	if err != nil {
		return Limit{}, err
	}
	l := Limit{Window: s.quota.Window, Duration: quotaWindows[s.quota.Window]}
	switch g, ok := s.grants[username]; {
	case ok && g.QuotaOverride:
		l.Tokens = g.TokenQuota
	case admin:
	default:
		l.Tokens = s.quota.Tokens
	}
	return l, nil
}

// Settings returns the policy and the default quota.
func (a *Access) Settings(ctx context.Context) (Policy, QuotaDefault, error) {
	s, err := a.snapshot(ctx)
	if err != nil {
		return "", QuotaDefault{}, err
	}
	return s.policy, s.quota, nil
}

func validQuota(q QuotaDefault) error {
	if _, ok := quotaWindows[q.Window]; !ok {
		return httpx.Unprocessable("window must be one of %v", QuotaWindows)
	}
	if q.Tokens != nil && *q.Tokens < 0 {
		return httpx.Unprocessable("tokens must not be negative")
	}
	return nil
}

// SetSettings stores the policy and the default quota.
func (a *Access) SetSettings(ctx context.Context, policy Policy, quota QuotaDefault) error {
	if !slices.Contains(Policies, policy) {
		return httpx.Unprocessable("policy must be one of %v", Policies)
	}
	if err := validQuota(quota); err != nil {
		return err
	}
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	err := a.db.Tx(ctx, func(tx *sql.Tx) error {
		if err := store.PutSetting(ctx, tx, store.SettingAccessPolicy, policy); err != nil {
			return err
		}
		return store.PutSetting(ctx, tx, store.SettingQuotaDefault, quota)
	})
	if err != nil {
		return err
	}
	a.changed()
	return nil
}

// Grants returns every user_access row, sorted by user name.
func (a *Access) Grants(ctx context.Context) ([]Grant, error) {
	return a.listGrants(ctx)
}

// GrantInput is the body of a grant update.
type GrantInput struct {
	Granted       bool   `json:"granted"`
	QuotaOverride bool   `json:"quota_override"`
	TokenQuota    *int64 `json:"token_quota"`
}

// ValidUsername rejects names that cannot be a dashboard user.
func ValidUsername(name string) error {
	if n := utf8.RuneCountInString(name); n < 1 || n > maxUsernameLen {
		return httpx.Unprocessable("username must be 1 to %d characters", maxUsernameLen)
	}
	return nil
}

// PutGrant creates or replaces the row of username.
func (a *Access) PutGrant(ctx context.Context, username string, in GrantInput) (Grant, error) {
	if err := ValidUsername(username); err != nil {
		return Grant{}, err
	}
	if in.TokenQuota != nil && *in.TokenQuota < 0 {
		return Grant{}, httpx.Unprocessable("token_quota must not be negative")
	}
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	now := store.Millis(a.now())
	var quota sql.NullInt64
	if in.TokenQuota != nil {
		quota = sql.NullInt64{Int64: *in.TokenQuota, Valid: true}
	}
	g, err := scanGrant(a.db.QueryRowContext(ctx,
		`INSERT INTO user_access (username, granted, quota_override, token_quota, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT (username) DO UPDATE SET granted = excluded.granted,
		   quota_override = excluded.quota_override, token_quota = excluded.token_quota,
		   updated_at = excluded.updated_at
		 RETURNING username, granted, quota_override, token_quota, created_at, updated_at`,
		username, in.Granted, in.QuotaOverride, quota, now, now))
	if err != nil {
		return Grant{}, err
	}
	a.changed()
	return g, nil
}

// DeleteGrant removes the row of username. Its keys stay; whether they work
// then follows the policy alone. An unknown user is a 404.
func (a *Access) DeleteGrant(ctx context.Context, username string) error {
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	res, err := a.db.ExecContext(ctx, `DELETE FROM user_access WHERE username = ?`, username)
	if err != nil {
		return fmt.Errorf("auth: delete grant: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("auth: delete grant: %w", err)
	}
	if n == 0 {
		return httpx.NotFound("user %q has no access entry", username)
	}
	a.changed()
	return nil
}

// RequireAccess rejects users who may not use the playground or own keys.
// It must run after Require.
func (a *Access) RequireAccess(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, ok := UserFrom(r.Context())
		if !ok {
			httpx.WriteError(w, r, httpx.Unauthorized("authentication required"))
			return
		}
		can, err := a.CanUse(r.Context(), u)
		switch {
		case err != nil:
			httpx.WriteError(w, r, err)
		case !can:
			httpx.WriteError(w, r, httpx.Forbidden("you do not have access to this feature"))
		default:
			next.ServeHTTP(w, r)
		}
	})
}
