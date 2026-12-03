package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

const (
	// KeyPrefix starts every secret, so leaked keys are easy to spot in logs
	// and by secret scanners.
	KeyPrefix = "sk-ooa-"

	// secretBytes of randomness (256 bits) follow the prefix.
	secretBytes = 32
	// displayLen is how much of the secret the UI shows to tell keys apart:
	// the prefix plus four random characters.
	displayLen = len(KeyPrefix) + 4

	maxNameLen = 64

	// cacheTTL bounds how long a revoked key could still work if it was
	// revoked by another process. Revoke in this process drops the entry
	// immediately.
	cacheTTL = 30 * time.Second
	// lastUsedEvery keeps last_used_at off the hot path: one write per key
	// per minute is plenty for a "last used" column.
	lastUsedEvery = time.Minute
)

// Key is a stored API key without its secret. Timestamps are unix
// milliseconds.
type Key struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Prefix     string `json:"prefix"`
	CreatedAt  int64  `json:"created_at"`
	LastUsedAt *int64 `json:"last_used_at"`
	// Owner is the dashboard user who created the key; "" for keys from
	// before ownership, which are admin-managed.
	Owner string `json:"owner"`
}

// KeyOwner is what Authenticate knows about a live key.
type KeyOwner struct {
	ID    string
	Owner string
	// OwnerAdmin records whether the owner was an admin when creating the
	// key.
	OwnerAdmin bool
}

// Keys manages API keys in the api_keys table and authenticates them. Only
// the SHA-256 of a secret is stored.
type Keys struct {
	db     *store.DB
	access *Access
	now    func() time.Time

	mu       sync.Mutex
	cache    map[string]cached    // by secret hash
	lastUsed map[string]time.Time // by key id
	// gen counts revokes and access changes. Authenticate only caches a
	// lookup when none happened while it was reading, otherwise a key
	// revoked (or whose owner lost access) between the read and the cache
	// write would be cached as live.
	gen uint64
}

type cached struct {
	owner   KeyOwner
	expires time.Time
}

// NewKeys returns a Keys service on db. A key only authenticates while its
// owner has access according to access, and every access change drops the
// cache of authenticated keys.
func NewKeys(db *store.DB, access *Access) *Keys {
	k := &Keys{db: db, access: access, now: time.Now, cache: map[string]cached{}, lastUsed: map[string]time.Time{}}
	access.OnChange(k.flush)
	return k
}

// flush forgets every authenticated key, so the next request rechecks its
// owner's access.
func (k *Keys) flush() {
	k.mu.Lock()
	clear(k.cache)
	k.gen++
	k.mu.Unlock()
}

func hashSecret(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// Create stores a new key owned by owner and returns it with its secret,
// which cannot be retrieved again. ownerAdmin records whether the owner is an
// admin now.
func (k *Keys) Create(ctx context.Context, name, owner string, ownerAdmin bool) (Key, string, error) {
	name = strings.TrimSpace(name)
	if n := utf8.RuneCountInString(name); n < 1 || n > maxNameLen {
		return Key{}, "", httpx.Unprocessable("name must be 1 to %d characters", maxNameLen)
	}
	var raw [secretBytes]byte
	// crypto/rand.Read does not fail; it aborts the process if the OS
	// source breaks.
	_, _ = rand.Read(raw[:])
	secret := KeyPrefix + base64.RawURLEncoding.EncodeToString(raw[:])

	key := Key{
		ID:        store.NewID(store.PrefixAPIKey),
		Name:      name,
		Prefix:    secret[:displayLen],
		CreatedAt: store.Millis(k.now()),
		Owner:     owner,
	}
	_, err := k.db.ExecContext(ctx,
		`INSERT INTO api_keys (id, name, prefix, hash, created_at, owner, owner_admin) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		key.ID, key.Name, key.Prefix, hashSecret(secret), key.CreatedAt, owner, ownerAdmin)
	if err != nil {
		return Key{}, "", fmt.Errorf("auth: insert key: %w", err)
	}
	return key, secret, nil
}

// List returns every non-revoked key, newest first.
func (k *Keys) List(ctx context.Context) ([]Key, error) {
	return k.list(ctx, `WHERE revoked_at IS NULL`)
}

// ListOwned returns the non-revoked keys of owner, newest first.
func (k *Keys) ListOwned(ctx context.Context, owner string) ([]Key, error) {
	return k.list(ctx, `WHERE revoked_at IS NULL AND owner = ?`, owner)
}

func (k *Keys) list(ctx context.Context, where string, args ...any) ([]Key, error) {
	rows, err := k.db.QueryContext(ctx,
		`SELECT id, name, prefix, created_at, last_used_at, owner FROM api_keys `+where+`
		 ORDER BY created_at DESC, id DESC`, args...)
	if err != nil {
		return nil, fmt.Errorf("auth: list keys: %w", err)
	}
	defer func() { _ = rows.Close() }()
	keys := []Key{}
	for rows.Next() {
		var key Key
		var used sql.NullInt64
		if err := rows.Scan(&key.ID, &key.Name, &key.Prefix, &key.CreatedAt, &used, &key.Owner); err != nil {
			return nil, fmt.Errorf("auth: scan key: %w", err)
		}
		if used.Valid {
			key.LastUsedAt = &used.Int64
		}
		keys = append(keys, key)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("auth: list keys: %w", err)
	}
	return keys, nil
}

// Names maps every key id to its name, revoked keys included: usage
// recorded under a key outlives the key.
func (k *Keys) Names(ctx context.Context) (map[string]string, error) {
	rows, err := k.db.QueryContext(ctx, `SELECT id, name FROM api_keys`)
	if err != nil {
		return nil, fmt.Errorf("auth: key names: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]string{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, fmt.Errorf("auth: key names: %w", err)
		}
		out[id] = name
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("auth: key names: %w", err)
	}
	return out, nil
}

// Count returns the number of non-revoked keys.
func (k *Keys) Count(ctx context.Context) (int, error) {
	var n int
	err := k.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NULL`).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("auth: count keys: %w", err)
	}
	return n, nil
}

// OwnerCounts maps every owner of a live key to how many live keys they
// have. Admin-managed keys (owner "") are left out.
func (k *Keys) OwnerCounts(ctx context.Context) (map[string]int, error) {
	rows, err := k.db.QueryContext(ctx,
		`SELECT owner, COUNT(*) FROM api_keys WHERE revoked_at IS NULL AND owner <> '' GROUP BY owner`)
	if err != nil {
		return nil, fmt.Errorf("auth: count keys by owner: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]int{}
	for rows.Next() {
		var owner string
		var n int
		if err := rows.Scan(&owner, &n); err != nil {
			return nil, fmt.Errorf("auth: count keys by owner: %w", err)
		}
		out[owner] = n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("auth: count keys by owner: %w", err)
	}
	return out, nil
}

// OwnerCount returns how many live keys owner has.
func (k *Keys) OwnerCount(ctx context.Context, owner string) (int, error) {
	var n int
	err := k.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NULL AND owner = ?`, owner).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("auth: count keys of owner: %w", err)
	}
	return n, nil
}

// Revoke disables a key. Revoking an already revoked key succeeds; an
// unknown id is a 404.
func (k *Keys) Revoke(ctx context.Context, id string) error {
	return k.revoke(ctx, `WHERE id = ?`, id)
}

// RevokeOwned is Revoke limited to the keys of owner. Another user's key is
// a 404 like an unknown one, so ids are not confirmed to exist.
func (k *Keys) RevokeOwned(ctx context.Context, id, owner string) error {
	return k.revoke(ctx, `WHERE id = ? AND owner = ?`, id, owner)
}

func (k *Keys) revoke(ctx context.Context, where, id string, args ...any) error {
	res, err := k.db.ExecContext(ctx,
		`UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) `+where,
		append([]any{store.Millis(k.now()), id}, args...)...)
	if err != nil {
		return fmt.Errorf("auth: revoke key: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("auth: revoke key: %w", err)
	}
	if n == 0 {
		return httpx.NotFound("api key %q does not exist", id)
	}
	k.mu.Lock()
	for h, c := range k.cache {
		if c.owner.ID == id {
			delete(k.cache, h)
		}
	}
	delete(k.lastUsed, id)
	k.gen++
	k.mu.Unlock()
	return nil
}

// Authenticate reports whether secret is a live key whose owner still has
// access, and returns the key and its owner. Withdrawn access does not revoke
// the key: it works again once access is restored. The secret is hashed
// before any comparison, so lookups do not leak how much of a guess matched.
// Only successes are cached, which keeps the cache bounded by the number of
// real keys.
func (k *Keys) Authenticate(ctx context.Context, secret string) (KeyOwner, bool) {
	if !strings.HasPrefix(secret, KeyPrefix) {
		return KeyOwner{}, false
	}
	hash := hashSecret(secret)
	now := k.now()

	k.mu.Lock()
	c, ok := k.cache[hash]
	if ok && !now.Before(c.expires) {
		delete(k.cache, hash)
		ok = false
	}
	gen := k.gen
	k.mu.Unlock()

	o := c.owner
	if !ok {
		err := k.db.QueryRowContext(ctx,
			`SELECT id, owner, owner_admin FROM api_keys WHERE hash = ? AND revoked_at IS NULL`, hash).
			Scan(&o.ID, &o.Owner, &o.OwnerAdmin)
		if err != nil {
			// Unknown key and database error both deny; failing closed is
			// the safe answer for the second.
			return KeyOwner{}, false
		}
		allowed, err := k.access.keyAllowed(ctx, o.Owner, o.OwnerAdmin)
		if err != nil || !allowed {
			return KeyOwner{}, false
		}
		k.mu.Lock()
		if k.gen == gen {
			k.cache[hash] = cached{owner: o, expires: now.Add(cacheTTL)}
		}
		k.mu.Unlock()
	}
	k.touch(ctx, o.ID, now)
	return o, true
}

// touch records last use at most once per lastUsedEvery per key. A failed
// write is not worth failing the request for.
func (k *Keys) touch(ctx context.Context, id string, now time.Time) {
	k.mu.Lock()
	last, seen := k.lastUsed[id]
	due := !seen || now.Sub(last) >= lastUsedEvery
	if due {
		k.lastUsed[id] = now
	}
	k.mu.Unlock()
	if !due {
		return
	}
	_, _ = k.db.ExecContext(context.WithoutCancel(ctx),
		`UPDATE api_keys SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL`, store.Millis(now), id)
}
