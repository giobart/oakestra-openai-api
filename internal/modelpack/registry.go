package modelpack

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// The sentinels classify why a reference could not be read. Inspect and
// Check wrap them in httpx errors, so callers outside this package (the
// model validation in deploy) can branch with errors.Is.
var (
	// ErrInvalidReference means the reference does not parse.
	ErrInvalidReference = errors.New("not a valid OCI reference")
	// ErrNotFound is returned for a 404 from the registry.
	ErrNotFound = errors.New("not found in the registry")
	// ErrDenied is returned when the registry refuses an anonymous pull.
	// Registries such as ghcr.io answer this for a missing repository too.
	ErrDenied = errors.New("the registry refused an anonymous pull")
	// ErrNotModelPack means the artifact exists but is not a ModelPack model.
	ErrNotModelPack = errors.New("not a ModelPack model")
	// ErrUnreachable covers network failures and unexpected registry answers.
	ErrUnreachable = errors.New("registry unreachable")
)

// tooLarge is returned for a blob over the caller's limit.
type tooLarge struct{ limit int64 }

func (e tooLarge) Error() string { return fmt.Sprintf("larger than %d bytes", e.limit) }

// session is one inspection's conversation with a registry: it remembers
// the bearer token, so the manifest and every blob after it are fetched
// without a new token round trip each.
type session struct {
	http  *http.Client
	ref   Reference
	token string
}

func (s *session) baseURL() string {
	scheme := "https"
	if s.ref.plainHTTP() {
		scheme = "http"
	}
	return scheme + "://" + s.ref.Host + "/v2/" + s.ref.Repository
}

// get fetches path below the repository (manifests/<ref> or
// blobs/<digest>) and reads at most limit bytes of it.
func (s *session) get(ctx context.Context, path, accept string, limit int64) ([]byte, error) {
	for attempt := 0; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.baseURL()+"/"+path, http.NoBody)
		if err != nil {
			return nil, err
		}
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		if s.token != "" {
			req.Header.Set("Authorization", "Bearer "+s.token)
		}
		resp, err := s.http.Do(req)
		if err != nil {
			return nil, err
		}
		body, readErr := readLimited(resp.Body, limit)
		_ = resp.Body.Close()

		switch {
		case resp.StatusCode == http.StatusUnauthorized && attempt == 0 && s.token == "":
			challenge := resp.Header.Get("WWW-Authenticate")
			if err := s.fetchToken(ctx, challenge); err != nil {
				return nil, err
			}
			continue
		case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
			return nil, ErrDenied
		case resp.StatusCode == http.StatusNotFound:
			return nil, ErrNotFound
		case resp.StatusCode != http.StatusOK:
			return nil, fmt.Errorf("registry answered %s for %s", resp.Status, path)
		}
		return body, readErr
	}
}

// fetchToken follows a Bearer challenge anonymously. A Basic challenge
// means the registry wants credentials, which the addon does not have.
func (s *session) fetchToken(ctx context.Context, challenge string) error {
	scheme, params, _ := strings.Cut(challenge, " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return ErrDenied
	}
	p := parseChallenge(params)
	realm, err := url.Parse(p["realm"])
	if err != nil || p["realm"] == "" {
		return fmt.Errorf("registry sent an unusable token realm %q", p["realm"])
	}
	q := realm.Query()
	if p["service"] != "" {
		q.Set("service", p["service"])
	}
	scope := p["scope"]
	if scope == "" {
		scope = "repository:" + s.ref.Repository + ":pull"
	}
	q.Set("scope", scope)
	realm.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, realm.String(), http.NoBody)
	if err != nil {
		return err
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return fmt.Errorf("token request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ErrDenied
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("token request answered %s", resp.Status)
	}
	var tok struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	body, err := readLimited(resp.Body, 1<<20)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(body, &tok); err != nil {
		return fmt.Errorf("token response: %w", err)
	}
	s.token = tok.Token
	if s.token == "" {
		s.token = tok.AccessToken
	}
	if s.token == "" {
		return ErrDenied
	}
	return nil
}

// parseChallenge reads key="value" pairs. Values may contain commas
// (scope=repository:a:pull,push), so it does not just split on commas.
func parseChallenge(s string) map[string]string {
	out := map[string]string{}
	for s = strings.TrimSpace(s); s != ""; s = strings.TrimLeft(s, ", ") {
		key, rest, ok := strings.Cut(s, "=")
		if !ok {
			break
		}
		key = strings.ToLower(strings.TrimSpace(key))
		var val string
		if strings.HasPrefix(rest, `"`) {
			end := strings.Index(rest[1:], `"`)
			if end < 0 {
				val, rest = rest[1:], ""
			} else {
				val, rest = rest[1:end+1], rest[end+2:]
			}
		} else {
			val, rest, _ = strings.Cut(rest, ",")
		}
		out[key] = val
		s = rest
	}
	return out
}

func readLimited(r io.Reader, limit int64) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > limit {
		return nil, tooLarge{limit}
	}
	return body, nil
}

// defaultHTTPClient bounds each request; the caller's context bounds the
// whole inspection.
func defaultHTTPClient() *http.Client {
	return &http.Client{Timeout: 20 * time.Second}
}
