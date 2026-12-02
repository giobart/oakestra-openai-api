package api

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/auth"
	"github.com/robertjndw/oakestra-openai-api/internal/config"
	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
)

type meQuota struct {
	// Tokens is null when the user is unlimited.
	Tokens *int64 `json:"tokens"`
	Window string `json:"window"`
	Used   int64  `json:"used"`
}

type meResponse struct {
	auth.User
	CanUse bool    `json:"can_use"`
	Quota  meQuota `json:"quota"`
}

func (a *API) me(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := auth.UserFrom(ctx)
	if u.Roles == nil {
		u.Roles = []string{}
	}
	can, err := a.opts.Access.CanUse(ctx, u)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	limit, err := a.opts.Access.Limit(ctx, u.Name, u.Admin)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	used, err := a.usedTokens(ctx, u.Name, limit.Duration)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, meResponse{
		User: u, CanUse: can,
		Quota: meQuota{Tokens: limit.Tokens, Window: limit.Window, Used: used},
	})
}

func (a *API) usedTokens(ctx context.Context, username string, window time.Duration) (int64, error) {
	if a.opts.Usage == nil {
		return 0, nil
	}
	return a.opts.Usage.UsedTokens(ctx, username, window)
}

type accessUser struct {
	auth.Grant
	UsedTokens int64 `json:"used_tokens"`
	Keys       int   `json:"keys"`
}

type accessResponse struct {
	Policy       auth.Policy       `json:"policy"`
	DefaultQuota auth.QuotaDefault `json:"default_quota"`
	Policies     []auth.Policy     `json:"policies"`
	Windows      []string          `json:"windows"`
	Users        []accessUser      `json:"users"`
}

// accessState lists every user with a row or a live key. Users who only own
// keys get an empty grant, so an admin sees whose keys exist before
// configuring anything.
func (a *API) accessState(ctx context.Context) (accessResponse, error) {
	policy, quota, err := a.opts.Access.Settings(ctx)
	if err != nil {
		return accessResponse{}, err
	}
	grants, err := a.opts.Access.Grants(ctx)
	if err != nil {
		return accessResponse{}, err
	}
	keys, err := a.opts.Keys.OwnerCounts(ctx)
	if err != nil {
		return accessResponse{}, err
	}
	used := map[string]int64{}
	if a.opts.Usage != nil {
		window, _ := auth.WindowDuration(quota.Window)
		if used, err = a.opts.Usage.UsedTokensByUser(ctx, window); err != nil {
			return accessResponse{}, err
		}
	}

	byName := map[string]auth.Grant{}
	for _, g := range grants {
		byName[g.Username] = g
	}
	for owner := range keys {
		if _, ok := byName[owner]; !ok {
			byName[owner] = auth.Grant{Username: owner}
		}
	}
	users := make([]accessUser, 0, len(byName))
	for name, g := range byName {
		users = append(users, accessUser{Grant: g, UsedTokens: used[name], Keys: keys[name]})
	}
	slices.SortFunc(users, func(x, y accessUser) int { return strings.Compare(x.Username, y.Username) })
	return accessResponse{
		Policy: policy, DefaultQuota: quota,
		Policies: auth.Policies, Windows: auth.QuotaWindows, Users: users,
	}, nil
}

func (a *API) getAccess(w http.ResponseWriter, r *http.Request) {
	out, err := a.accessState(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (a *API) putAccess(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var in struct {
		// Either may be left out to keep the current value: the UI saves the
		// policy and the default limit from separate cards.
		Policy       *auth.Policy       `json:"policy"`
		DefaultQuota *auth.QuotaDefault `json:"default_quota"`
	}
	if err := httpx.ReadJSON(r, &in); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	policy, quota, err := a.opts.Access.Settings(ctx)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if in.Policy != nil {
		policy = *in.Policy
	}
	if in.DefaultQuota != nil {
		quota = *in.DefaultQuota
	}
	if err := a.opts.Access.SetSettings(ctx, policy, quota); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	a.log.InfoContext(ctx, "api: access settings changed", "policy", policy)
	a.getAccess(w, r)
}

func (a *API) putAccessUser(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var in auth.GrantInput
	if err := httpx.ReadJSON(r, &in); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	g, err := a.opts.Access.PutGrant(ctx, r.PathValue("username"), in)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	keys, err := a.opts.Keys.OwnerCounts(ctx)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	_, quota, err := a.opts.Access.Settings(ctx)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	out := accessUser{Grant: g, Keys: keys[g.Username]}
	if a.opts.Usage != nil {
		// The uncached sum, like GET /access, so this answer does not seed
		// the gateway's quota cache with a value the admin page computed.
		window, _ := auth.WindowDuration(quota.Window)
		used, err := a.opts.Usage.UsedTokensByUser(ctx, window)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		out.UsedTokens = used[g.Username]
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (a *API) deleteAccessUser(w http.ResponseWriter, r *http.Request) {
	if err := a.opts.Access.DeleteGrant(r.Context(), r.PathValue("username")); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.NoContent(w)
}

type directoryResponse struct {
	Available bool                 `json:"available"`
	Users     []auth.DirectoryUser `json:"users"`
}

// directory lists dashboard users for the grant picker. Not being able to
// list them is not an error: the UI then lets the admin type a name.
func (a *API) directory(w http.ResponseWriter, r *http.Request) {
	out := directoryResponse{Users: []auth.DirectoryUser{}}
	token, ok := auth.BearerToken(r)
	if a.opts.AuthMode == config.AdminAuthNone || a.opts.Introspector == nil || !ok {
		httpx.WriteJSON(w, http.StatusOK, out)
		return
	}
	users, err := a.opts.Introspector.Directory(r.Context(), token)
	if err != nil {
		a.log.WarnContext(r.Context(), "api: cannot list dashboard users", "err", err)
		httpx.WriteJSON(w, http.StatusOK, out)
		return
	}
	out.Available, out.Users = true, users
	httpx.WriteJSON(w, http.StatusOK, out)
}
