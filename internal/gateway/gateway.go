package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
)

// AutoModel is the model name that lets the scheduler choose.
const AutoModel = "auto"

// Capabilities name the API families an endpoint serves; every route needs
// one of them.
const (
	// CapabilityChat covers chat and text completions.
	CapabilityChat = "chat"
	// CapabilityEmbeddings covers /v1/embeddings.
	CapabilityEmbeddings = "embeddings"
	// CapabilityDecisions covers vLLM's /v1/systemone and /v1/decisions.
	CapabilityDecisions = "decisions"
)

// DefaultRankTimeout is how long a strategy may take to rank candidates
// before the gateway falls back to least-inflight.
const DefaultRankTimeout = 2 * time.Second

// Endpoint is one routable (ready) deployment.
type Endpoint struct {
	DeploymentID string
	// ModelName is the public model name and also the name the engine
	// serves, so request bodies are rewritten to it and responses need no
	// rewriting.
	ModelName string
	// Auto marks the model as eligible for "auto".
	Auto   bool
	Labels map[string]string
	// Capabilities lists what the model serves (CapabilityChat,
	// CapabilityEmbeddings, CapabilityDecisions). Empty means chat only, as
	// for a model stored before models had capabilities.
	Capabilities []string

	Cluster, Node string
	// BaseURL is the engine's address without a trailing path, for example
	// http://10.0.0.5:18000.
	BaseURL   string
	EngineKey string

	// MaxModelLen is the engine's context length, 0 when it reports none.
	MaxModelLen int
	// ModelCreatedAt is when the model was created, in unix ms; 0 if
	// unknown.
	ModelCreatedAt int64
	// Features lists what the engine accepts beyond its routes ("tools",
	// "reasoning"), sorted.
	Features []string
}

// Caller is who sent a request: the API key and its owner, or the
// playground user.
type Caller struct {
	// KeyID is empty for the playground.
	KeyID string
	// Username is the key's owner or the playground user. "" marks a key
	// without an owner, which is never quota-limited.
	Username string
	// Admin marks an admin (for a key: an owner who was one when creating
	// it). It only changes which quota applies.
	Admin bool
}

// Authenticator checks an API key secret and returns who it belongs to.
type Authenticator interface {
	Authenticate(ctx context.Context, secret string) (c Caller, ok bool)
}

// Quota is a user's token limit over a rolling window.
type Quota struct {
	Tokens int64
	Window time.Duration
	// WindowName is how the window is shown to the client, for example 30d.
	WindowName string
}

// QuotaSource returns the token limit of a user. limited is false for an
// unlimited user.
type QuotaSource interface {
	Quota(ctx context.Context, username string, admin bool) (q Quota, limited bool, err error)
}

// TokenCounter returns how many tokens a user spent in the last window.
type TokenCounter interface {
	UsedTokens(ctx context.Context, username string, window time.Duration) (int64, error)
}

// Options configures a Gateway.
type Options struct {
	// Auth is required.
	Auth Authenticator
	// MaxAttempts is the number of candidates tried per request (minimum 1).
	MaxAttempts int
	// MaxBodyBytes caps request bodies; 0 means 16 MiB.
	MaxBodyBytes int64
	// DebugHeaders adds X-OOA-Deployment, X-OOA-Node and X-OOA-Model to
	// responses. Off by default so clients learn nothing about topology.
	DebugHeaders bool
	Logger       *slog.Logger
	// Transport carries requests to engines. Nil uses a transport with a
	// short dial timeout and no overall timeout, because completions can run
	// for minutes.
	Transport http.RoundTripper
	// KnownModel tells a model that exists but has nothing ready (503) from
	// one that does not exist (404). Optional.
	KnownModel func(name string) bool
	// RankTimeout overrides DefaultRankTimeout.
	RankTimeout time.Duration
	// Usage receives one record per finished request. Nil discards them.
	Usage UsageRecorder
	// Quota and Used enforce token quotas before a request is proxied. Both
	// are needed; without them nothing is limited.
	Quota QuotaSource
	Used  TokenCounter
}

// Gateway serves the /v1 API.
type Gateway struct {
	opts      Options
	transport http.RoundTripper
	log       *slog.Logger
	started   time.Time

	state    atomic.Pointer[state]
	strategy atomic.Pointer[scheduler.Strategy]
	onFail   atomic.Pointer[func(string)]
}

// New returns a Gateway with no endpoints and the least-inflight strategy.
func New(o Options) *Gateway {
	if o.MaxAttempts < 1 {
		o.MaxAttempts = 1
	}
	if o.MaxBodyBytes <= 0 {
		o.MaxBodyBytes = 16 << 20
	}
	if o.RankTimeout <= 0 {
		o.RankTimeout = DefaultRankTimeout
	}
	if o.Usage == nil {
		o.Usage = discardUsage{}
	}
	g := &Gateway{opts: o, transport: o.Transport, log: o.Logger, started: time.Now()}
	if g.log == nil {
		g.log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if g.transport == nil {
		g.transport = &http.Transport{
			DialContext:         (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			MaxIdleConnsPerHost: 16,
			IdleConnTimeout:     90 * time.Second,
		}
	}
	g.state.Store(&state{auto: map[string][]*ep{}, byModel: map[string][]*ep{}})
	if s, err := scheduler.New(scheduler.LeastInflight, nil, scheduler.Deps{}); err == nil {
		g.SetStrategy(s)
	}
	return g
}

// ep is an Endpoint plus the live counters of its deployment. The counters
// live in a separate allocation so they survive SetEndpoints, which replaces
// the Endpoint (the address may have changed) but not the deployment.
type ep struct {
	Endpoint
	*stats
}

func (e *ep) serves(capability string) bool {
	return slices.Contains(e.Capabilities, capability)
}

// serving returns the endpoints of eps that serve capability, eps itself
// when all of them do.
func serving(eps []*ep, capability string) []*ep {
	lacks := func(e *ep) bool { return !e.serves(capability) }
	if !slices.ContainsFunc(eps, lacks) {
		return eps
	}
	return slices.DeleteFunc(slices.Clone(eps), lacks)
}

type stats struct {
	inflight atomic.Int64
	ttftNS   atomic.Int64
	// failedAt is when a connection to the engine last failed (unix nanos).
	failedAt atomic.Int64
}

// failurePenalty is how long an engine that refused a connection is tried
// last. A dead engine has no requests in flight, so without this it would
// rank first again and cost every request a connect timeout until the
// health probe takes it out of rotation.
const failurePenalty = 15 * time.Second

func (s *stats) recentlyFailed(now time.Time) bool {
	at := s.failedAt.Load()
	return at != 0 && now.Sub(time.Unix(0, at)) < failurePenalty
}

// demoteFailed moves recently failed endpoints behind the others, keeping
// the ranked order within each group.
func demoteFailed(eps []*ep) []*ep {
	now := time.Now()
	out := make([]*ep, 0, len(eps))
	var failed []*ep
	for _, e := range eps {
		if e.recentlyFailed(now) {
			failed = append(failed, e)
		} else {
			out = append(out, e)
		}
	}
	return append(out, failed...)
}

// observeTTFT folds a sample into an exponentially weighted average, so one
// slow request does not dominate the estimate.
func (s *stats) observeTTFT(d time.Duration) {
	const alpha = 0.3
	for {
		old := s.ttftNS.Load()
		next := int64(d)
		if old > 0 {
			next = int64(alpha*float64(d) + (1-alpha)*float64(old))
		}
		next = max(next, 1)
		if s.ttftNS.CompareAndSwap(old, next) {
			return
		}
	}
}

type state struct {
	all []*ep
	// auto holds the "auto" endpoints per capability, so "auto" on a route
	// never picks a model that cannot answer it.
	auto    map[string][]*ep
	byModel map[string][]*ep
}

// SetEndpoints replaces the routable set. Deployments present before and
// after keep their in-flight count and TTFT estimate.
func (g *Gateway) SetEndpoints(eps []Endpoint) {
	old := map[string]*stats{}
	for _, e := range g.state.Load().all {
		old[e.DeploymentID] = e.stats
	}
	st := &state{auto: map[string][]*ep{}, byModel: map[string][]*ep{}}
	for _, e := range eps {
		e.BaseURL = strings.TrimRight(e.BaseURL, "/")
		if len(e.Capabilities) == 0 {
			e.Capabilities = []string{CapabilityChat}
		}
		s := old[e.DeploymentID]
		if s == nil {
			s = &stats{}
			old[e.DeploymentID] = s // a duplicate id in one call shares counters
		}
		p := &ep{Endpoint: e, stats: s}
		st.all = append(st.all, p)
		st.byModel[e.ModelName] = append(st.byModel[e.ModelName], p)
		if e.Auto {
			for _, c := range e.Capabilities {
				st.auto[c] = append(st.auto[c], p)
			}
		}
	}
	g.state.Store(st)
}

// SetStrategy swaps the strategy used for "auto".
func (g *Gateway) SetStrategy(s scheduler.Strategy) {
	g.strategy.Store(&s)
}

// OnUpstreamFailure registers a callback invoked with the deployment id each
// time an engine could not be reached. It runs on the request goroutine, so
// it must not block.
func (g *Gateway) OnUpstreamFailure(f func(deploymentID string)) {
	g.onFail.Store(&f)
}

func (g *Gateway) failed(e *ep) {
	e.failedAt.Store(time.Now().UnixNano())
	if f := g.onFail.Load(); f != nil && *f != nil {
		(*f)(e.DeploymentID)
	}
}

func candidate(e *ep) scheduler.Candidate {
	return scheduler.Candidate{
		DeploymentID: e.DeploymentID,
		Model:        e.ModelName,
		Cluster:      e.Cluster,
		Node:         e.Node,
		Labels:       e.Labels,
		InFlight:     int(e.inflight.Load()),
		TTFT:         time.Duration(e.ttftNS.Load()),
	}
}

func candidates(eps []*ep) []scheduler.Candidate {
	out := make([]scheduler.Candidate, len(eps))
	for i, e := range eps {
		out[i] = candidate(e)
	}
	return out
}

// order maps ranked candidates back to endpoints, ignoring ids the
// strategy invented and repeats.
func order(eps []*ep, ranked []scheduler.Candidate) []*ep {
	byID := make(map[string]*ep, len(eps))
	for _, e := range eps {
		byID[e.DeploymentID] = e
	}
	var out []*ep
	for _, c := range ranked {
		if e, ok := byID[c.DeploymentID]; ok && !slices.Contains(out, e) {
			out = append(out, e)
		}
	}
	return out
}

// rank orders eps for a request to api. Explicit models always use
// least-inflight; "auto" asks the configured strategy under a time budget
// and falls back to least-inflight on error, timeout or an empty answer.
func (g *Gateway) rank(ctx context.Context, api string, fields map[string]json.RawMessage, h http.Header, eps []*ep, auto bool) []*ep {
	cands := candidates(eps)
	strat := *g.strategy.Load()
	// The built-in least-inflight strategy ignores the request and cannot
	// fail or stall, so it skips decoding the prompt and the guarded call.
	if !auto || strat.Name() == scheduler.LeastInflight {
		return order(eps, scheduler.RankLeastInflight(cands))
	}
	ranked, err := g.runStrategy(ctx, strat, buildRequest(api, fields, h), cands)
	if err == nil {
		if out := order(eps, ranked); len(out) > 0 {
			return out
		}
		err = errNoCandidates
	}
	g.log.WarnContext(ctx, "scheduler strategy failed, using least-inflight",
		"strategy", strat.Name(), "err", err)
	return order(eps, scheduler.RankLeastInflight(cands))
}

var (
	errNoCandidates     = errors.New("strategy returned no usable candidates")
	errStrategyPanicked = errors.New("strategy panicked")
)

// runStrategy enforces the time budget even for a strategy that ignores its
// context, and keeps a panicking strategy from taking the request down.
func (g *Gateway) runStrategy(ctx context.Context, s scheduler.Strategy, r scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
	ctx, cancel := context.WithTimeout(ctx, g.opts.RankTimeout)
	defer cancel()
	type result struct {
		c   []scheduler.Candidate
		err error
	}
	ch := make(chan result, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				ch <- result{err: errStrategyPanicked}
			}
		}()
		out, err := s.Rank(ctx, r, c)
		ch <- result{out, err}
	}()
	select {
	case res := <-ch:
		return res.c, res.err
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}
