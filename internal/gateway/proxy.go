package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
)

// API names the proxied routes. They are what Usage.Endpoint records and
// scheduler.Request.API carries.
const (
	APIChat        = "chat.completions"
	APICompletions = "completions"
	APIEmbeddings  = "embeddings"
	APISystemOne   = "systemone"
	APIDecisions   = "decisions"
)

// route is where an API is served and what a model needs to answer it.
type route struct {
	path, capability string
	// legacy is a capability that still lets an explicitly named model
	// through. Models saved before "embeddings" existed served embeddings
	// under "chat"; refusing them would break working clients, and the
	// engine itself rejects a model that cannot embed. "auto" ignores it,
	// since guessing there would route to the wrong kind of model.
	legacy string
}

var routes = map[string]route{
	APIChat:        {"/v1/chat/completions", CapabilityChat, ""},
	APICompletions: {"/v1/completions", CapabilityChat, ""},
	APIEmbeddings:  {"/v1/embeddings", CapabilityEmbeddings, CapabilityChat},
	APISystemOne:   {"/v1/systemone", CapabilityDecisions, ""},
	APIDecisions:   {"/v1/decisions", CapabilityDecisions, ""},
}

// Handler serves the /v1 routes behind the API key check. Health endpoints
// are mounted by the caller.
func (g *Gateway) Handler() http.Handler {
	mux := http.NewServeMux()
	for api, rt := range routes {
		mux.HandleFunc("POST "+rt.path, func(w http.ResponseWriter, r *http.Request) { g.serveProxy(w, r, api) })
	}
	mux.HandleFunc("GET /v1/models", g.listModels)
	mux.HandleFunc("GET /v1/models/{id...}", g.getModel)
	mux.HandleFunc("/v1/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, typeInvalidRequest, "not_found", "", "unknown route "+r.Method+" "+r.URL.Path)
	})
	return g.requireKey(mux)
}

// ServePlayground returns a handler for api (APIChat, APISystemOne, ...)
// that works like its /v1 route minus the API key check. The admin
// playground uses it after authenticating the dashboard user itself and
// naming them with WithUser, so the usage is recorded under them and their
// quota applies. It panics on an unknown api, which is a wiring mistake.
func (g *Gateway) ServePlayground(api string) http.HandlerFunc {
	rt, ok := routes[api]
	if !ok {
		panic("gateway: no route for api " + api)
	}
	return func(w http.ResponseWriter, r *http.Request) {
		cl, _ := r.Context().Value(playgroundUserKey{}).(Caller)
		cl.KeyID = ""
		r = r.Clone(context.WithValue(r.Context(), callerKey{}, caller{source: SourcePlayground, Caller: cl}))
		r.URL.Path, r.URL.RawPath, r.URL.RawQuery = rt.path, "", ""
		// Start from empty headers so the dashboard token and cookies never
		// reach an engine.
		r.Header = http.Header{}
		g.serveProxy(w, r, api)
	}
}

type playgroundUserKey struct{}

// WithUser returns ctx naming the playground user for ServePlayground.
func WithUser(ctx context.Context, username string, admin bool) context.Context {
	return context.WithValue(ctx, playgroundUserKey{}, Caller{Username: username, Admin: admin})
}

type callerKey struct{}

// caller is who sent a request, for the quota check and the usage record.
type caller struct {
	source string
	Caller
}

func (g *Gateway) requireKey(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secret, ok := httpx.BearerToken(r)
		var c Caller
		if ok {
			c, ok = g.opts.Auth.Authenticate(r.Context(), secret)
		}
		if !ok {
			writeError(w, http.StatusUnauthorized, typeAuthentication, codeInvalidAPIKey, "",
				"Incorrect API key provided. Send a valid key as 'Authorization: Bearer <key>'.")
			return
		}
		ctx := context.WithValue(r.Context(), callerKey{}, caller{source: SourceAPIKey, Caller: c})
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// quotaLeft reports whether cl may start a request, and answers 429 when not.
// The check is soft: tokens are known only once a request finishes and are
// written about a second later, so the request that crosses the limit, and
// any running beside it, still complete. A failed lookup lets the request
// through, because quotas are accounting and must not take the API down.
func (g *Gateway) quotaLeft(w http.ResponseWriter, r *http.Request, cl caller) bool {
	if cl.Username == "" || g.opts.Quota == nil || g.opts.Used == nil {
		return true
	}
	ctx := r.Context()
	q, limited, err := g.opts.Quota.Quota(ctx, cl.Username, cl.Admin)
	if err != nil {
		g.log.WarnContext(ctx, "quota lookup failed; not enforcing", "err", err)
		return true
	}
	if !limited {
		return true
	}
	used, err := g.opts.Used.UsedTokens(ctx, cl.Username, q.Window)
	if err != nil {
		g.log.WarnContext(ctx, "token usage lookup failed; not enforcing the quota", "err", err)
		return true
	}
	if used < q.Tokens {
		return true
	}
	writeError(w, http.StatusTooManyRequests, typeInsufficientQuota, codeInsufficientQuota, "",
		fmt.Sprintf("token quota of %d per %s used up; try again later or ask an administrator", q.Tokens, q.WindowName))
	return false
}

func (g *Gateway) serveProxy(w http.ResponseWriter, r *http.Request, api string) {
	ctx := r.Context()
	start := time.Now()
	cl, _ := ctx.Value(callerKey{}).(caller)
	if !g.quotaLeft(w, r, cl) {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, g.opts.MaxBodyBytes))
	if err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			writeError(w, http.StatusRequestEntityTooLarge, typeInvalidRequest, codeRequestTooLarge, "",
				fmt.Sprintf("request body exceeds %d bytes", g.opts.MaxBodyBytes))
			return
		}
		writeError(w, http.StatusBadRequest, typeInvalidRequest, codeInvalidJSON, "", "could not read the request body")
		return
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		writeError(w, http.StatusBadRequest, typeInvalidRequest, codeInvalidJSON, "", "request body must be a JSON object")
		return
	}
	var model string
	if err := json.Unmarshal(fields["model"], &model); err != nil || model == "" {
		writeError(w, http.StatusBadRequest, typeInvalidRequest, codeMissingParameter, "model", "you must provide a model parameter")
		return
	}

	// Requests rejected before this point never reach a model and are not
	// recorded; neither are unknown models, which would fill the Usage page
	// with typos.
	u := Usage{Time: start, Source: cl.source, APIKeyID: cl.KeyID, Username: cl.Username, Endpoint: api, Model: model}
	record := func(status int) {
		u.Status = status
		u.Duration = time.Since(start)
		g.opts.Usage.RecordUsage(u)
	}

	rt := routes[api]
	st := g.state.Load()
	auto := model == AutoModel
	eps := st.byModel[model]
	if auto {
		eps = st.auto[rt.capability]
	} else if len(eps) > 0 {
		// Capabilities are per model, so this keeps all of eps or none. An
		// engine would answer 404 or 501; naming the route is clearer.
		if eps = serving(eps, rt.capability); len(eps) == 0 && rt.legacy != "" {
			eps = serving(st.byModel[model], rt.legacy)
		}
		if len(eps) == 0 {
			record(http.StatusBadRequest)
			writeError(w, http.StatusBadRequest, typeInvalidRequest, codeModelNotSupport, "model",
				fmt.Sprintf("the model %q does not serve %s", model, rt.path))
			return
		}
	}
	if len(eps) == 0 {
		if auto || (g.opts.KnownModel != nil && g.opts.KnownModel(model)) {
			record(http.StatusServiceUnavailable)
			writeError(w, http.StatusServiceUnavailable, typeServer, codeNoDeployment, "",
				fmt.Sprintf("no deployment is ready for model %q", model))
			return
		}
		writeError(w, http.StatusNotFound, typeInvalidRequest, codeModelNotFound, "model",
			fmt.Sprintf("the model %q does not exist", model))
		return
	}

	var stream bool
	_ = json.Unmarshal(fields["stream"], &stream)
	// Streams only report usage when asked to. The gateway asks on the
	// client's behalf and keeps the extra chunk from a client that did not.
	wantUsage := stream && (api == APIChat || api == APICompletions)
	bodies, err := newBodyCache(body, model, fields, wantUsage)
	if err != nil {
		g.encodeFailed(w, r, err)
		return
	}
	ranked := g.rank(ctx, api, fields, r.Header, eps, auto)
	e, resp, done, err := g.tryEngines(ctx, ranked, r, bodies)
	switch {
	case errors.Is(err, errUnreachable):
		record(http.StatusBadGateway)
		writeError(w, http.StatusBadGateway, typeServer, codeUpstreamUnreach, "",
			fmt.Sprintf("no engine for model %q could be reached", model))
		return
	case err != nil && ctx.Err() != nil:
		record(httpx.StatusClientClosedRequest)
		httpx.WriteError(w, r, ctx.Err())
		return
	case err != nil:
		g.encodeFailed(w, r, err)
		return
	}
	var res relayResult
	func() {
		defer done()
		res = g.relay(w, resp, e, bodies.injected())
	}()
	u.ServedModel, u.DeploymentID, u.Cluster, u.Node = e.ModelName, e.DeploymentID, e.Cluster, e.Node
	u.PromptTokens, u.CompletionTokens = res.usage.Prompt, res.usage.Completion
	if !res.first.IsZero() {
		u.TTFT = res.first.Sub(start)
	}
	status := resp.StatusCode
	switch {
	case res.clientGone:
		status = httpx.StatusClientClosedRequest
	case res.aborted:
		status = http.StatusBadGateway
	}
	record(status)
	if res.aborted {
		// Headers are out already. Aborting the connection is the only
		// way to tell the client the stream is incomplete rather than
		// finished.
		panic(http.ErrAbortHandler)
	}
}

// errUnreachable means every engine tried failed before answering.
var errUnreachable = errors.New("no engine could be reached")

// tryEngines sends the request to the ranked engines in turn, recently failed
// ones last and at most MaxAttempts of them, and returns the first that
// answers. An error wrapping errUnreachable means none answered; any other
// error comes from the context or the body cache.
func (g *Gateway) tryEngines(ctx context.Context, ranked []*ep, in *http.Request, bodies *bodyCache) (*ep, *http.Response, func(), error) {
	ranked = demoteFailed(ranked)
	var lastErr error
	for _, e := range ranked[:min(g.opts.MaxAttempts, len(ranked))] {
		body, err := bodies.forModel(e.ModelName)
		if err != nil {
			return nil, nil, nil, err
		}
		resp, done, err := g.send(ctx, e, in, body)
		if err == nil {
			return e, resp, done, nil
		}
		if ctx.Err() != nil {
			return nil, nil, nil, ctx.Err()
		}
		g.log.WarnContext(ctx, "engine unreachable", "deployment", e.DeploymentID, "node", e.Node, "err", err)
		g.failed(e)
		lastErr = err
	}
	return nil, nil, nil, fmt.Errorf("%w: %w", errUnreachable, lastErr)
}

// encodeFailed answers a request whose engine body could not be built. The
// fields were decoded from valid JSON, so re-encoding them should never
// fail; if it does, no engine can be tried.
func (g *Gateway) encodeFailed(w http.ResponseWriter, r *http.Request, err error) {
	g.log.ErrorContext(r.Context(), "cannot encode the engine request", "err", err)
	writeError(w, http.StatusInternalServerError, typeServer, codeInternal, "", "internal error")
}

// bodyCache builds the body sent to each engine. Attempts usually share a
// model name, and an unchanged body is forwarded as the client sent it, so a
// large request is re-encoded at most once per distinct model.
type bodyCache struct {
	original []byte
	model    string
	fields   map[string]json.RawMessage
	// streamOptions replaces the client's stream_options when the gateway
	// turns on stream usage; nil leaves the field as sent.
	streamOptions json.RawMessage
	built         map[string][]byte
}

func newBodyCache(original []byte, model string, fields map[string]json.RawMessage, wantUsage bool) (*bodyCache, error) {
	b := &bodyCache{original: original, model: model, fields: fields, built: map[string][]byte{}}
	if !wantUsage {
		return b, nil
	}
	var so map[string]json.RawMessage
	_ = json.Unmarshal(fields["stream_options"], &so)
	if _, set := so["include_usage"]; set {
		return b, nil
	}
	if so == nil {
		so = map[string]json.RawMessage{}
	}
	so["include_usage"] = json.RawMessage("true")
	var err error
	b.streamOptions, err = json.Marshal(so)
	return b, err
}

// injected reports that the gateway turned on stream usage, which the client
// did not ask for.
func (b *bodyCache) injected() bool { return b.streamOptions != nil }

// forModel returns the body for an engine serving name.
func (b *bodyCache) forModel(name string) ([]byte, error) {
	if name == b.model && !b.injected() {
		return b.original, nil
	}
	if body, ok := b.built[name]; ok {
		return body, nil
	}
	// fields is shared by every attempt, so the rewrite works on a copy.
	out := maps.Clone(b.fields)
	var err error
	if out["model"], err = json.Marshal(name); err != nil {
		return nil, err
	}
	if b.injected() {
		out["stream_options"] = b.streamOptions
	}
	body, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	b.built[name] = body
	return body, nil
}

// send forwards body to e as a copy of the client's request in. The returned
// done func must be called when the response body has been consumed; until
// then the request counts as in flight. An error means no response was
// received.
func (g *Gateway) send(ctx context.Context, e *ep, in *http.Request, body []byte) (resp *http.Response, done func(), err error) {
	target := e.BaseURL + in.URL.Path
	if in.URL.RawQuery != "" {
		target += "?" + in.URL.RawQuery
	}
	req, err := http.NewRequestWithContext(ctx, in.Method, target, bytes.NewReader(body))
	if err != nil {
		return nil, nil, err
	}
	copyRequestHeaders(req.Header, in.Header)
	req.Header.Set("Content-Type", "application/json")
	if id := httpx.RequestID(ctx); id != "" {
		req.Header.Set(httpx.RequestIDHeader, id)
	}
	if e.EngineKey != "" {
		req.Header.Set("Authorization", "Bearer "+e.EngineKey)
	}

	e.inflight.Add(1)
	sent := time.Now()
	resp, err = g.transport.RoundTrip(req)
	if err != nil {
		e.inflight.Add(-1)
		return nil, nil, err
	}
	e.observeTTFT(time.Since(sent))
	e.failedAt.Store(0)
	return resp, func() { e.inflight.Add(-1) }, nil
}

// relayResult is what relay learned while copying a response.
type relayResult struct {
	// first is when the first body bytes arrived.
	first time.Time
	usage tokenUsage
	// clientGone means a write to the client failed.
	clientGone bool
	// aborted means the engine's body broke off after the headers were sent.
	aborted bool
}

// maxPlainTail is how much of a non-streamed body is kept to find "usage"
// in, which engines put at the end.
const maxPlainTail = 256 << 10

// maxPendingEvent bounds how much of an SSE stream is held while waiting for
// an event to end. A stream that never delimits events is not SSE the
// gateway understands, so it is passed on rather than held.
const maxPendingEvent = 1 << 20

// relay passes the engine's answer to the client, apart from hop-by-hop
// headers, the SSE tuning headers, and a usage-only chunk the gateway asked
// for (injected) on the client's behalf. It reads token usage on the way.
func (g *Gateway) relay(w http.ResponseWriter, resp *http.Response, e *ep, injected bool) relayResult {
	defer func() { _ = resp.Body.Close() }()
	h := w.Header()
	for k, vs := range resp.Header {
		h[k] = slices.Clone(vs)
	}
	stripHopByHop(h)

	sse := strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream")
	if sse {
		h.Del("Content-Length")
		h.Set("Cache-Control", "no-cache")
		h.Set("X-Accel-Buffering", "no")
	}
	if g.opts.DebugHeaders {
		h.Set("X-OOA-Deployment", e.DeploymentID)
		h.Set("X-OOA-Node", e.Node)
		h.Set("X-OOA-Model", e.ModelName)
	}
	w.WriteHeader(resp.StatusCode)

	r := relayer{w: w, body: resp.Body}
	if sse {
		r.sse(http.NewResponseController(w), injected)
	} else {
		r.plain()
	}
	return r.res
}

// relayer copies one engine body to the client.
type relayer struct {
	w    http.ResponseWriter
	body io.Reader
	res  relayResult
}

// write sends b to the client and reports whether it is still there.
func (r *relayer) write(b []byte) bool {
	if _, err := r.w.Write(b); err != nil {
		r.res.clientGone = true // closing the body cancels the engine call
		return false
	}
	return true
}

// read reads the next chunk, noting when the first bytes arrived.
func (r *relayer) read(buf []byte) (int, error) {
	n, err := r.body.Read(buf)
	if n > 0 && r.res.first.IsZero() {
		r.res.first = time.Now()
	}
	return n, err
}

// finish records how the engine's body ended.
func (r *relayer) finish(err error) {
	r.res.aborted = !errors.Is(err, io.EOF)
}

// plain passes a body through as it arrives and reads usage from its tail.
func (r *relayer) plain() {
	buf := make([]byte, 32<<10)
	var tail []byte
	for {
		n, err := r.read(buf)
		if n > 0 {
			if !r.write(buf[:n]) {
				return
			}
			tail = append(tail, buf[:n]...)
			if len(tail) > 2*maxPlainTail {
				tail = append(tail[:0:0], tail[len(tail)-maxPlainTail:]...)
			}
		}
		if err != nil {
			if got, ok := extractUsage(tail); ok {
				r.res.usage = got
			}
			r.finish(err)
			return
		}
	}
}

// sse passes a stream on event by event, reading usage from each and
// dropping the usage-only event when the gateway asked for it (injected).
func (r *relayer) sse(rc *http.ResponseController, injected bool) {
	buf := make([]byte, 32<<10)
	var pending []byte
	for {
		n, err := r.read(buf)
		if n > 0 {
			pending = append(pending, buf[:n]...)
			consumed := 0
			for {
				end := eventEnd(pending[consumed:])
				if end < 0 {
					break
				}
				ev := pending[consumed : consumed+end]
				consumed += end
				got, ok, usageOnly := scanEvent(ev)
				if ok {
					r.res.usage = got
				}
				if injected && usageOnly {
					continue
				}
				if !r.write(ev) {
					return
				}
			}
			pending = pending[:copy(pending, pending[consumed:])]
			if len(pending) > maxPendingEvent {
				if !r.write(pending) {
					return
				}
				pending = pending[:0]
			}
			_ = rc.Flush()
		}
		if err != nil {
			if len(pending) > 0 && r.write(pending) {
				_ = rc.Flush()
			}
			r.finish(err)
			return
		}
	}
}

var hopByHop = []string{
	"Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
	"Te", "Trailer", "Transfer-Encoding", "Upgrade", "Proxy-Connection",
}

// stripHopByHop removes the standard hop-by-hop headers and any header the
// Connection header names.
func stripHopByHop(h http.Header) {
	for _, v := range h.Values("Connection") {
		for name := range strings.SplitSeq(v, ",") {
			if name = strings.TrimSpace(name); name != "" {
				h.Del(name)
			}
		}
	}
	for _, k := range hopByHop {
		h.Del(k)
	}
}

// copyRequestHeaders copies end-to-end headers to the engine request, minus
// the client's credentials and the scheduler hint headers. Content-Length is
// recomputed by net/http because the body is rewritten.
func copyRequestHeaders(dst, src http.Header) {
	h := src.Clone()
	stripHopByHop(h)
	h.Del("Authorization")
	h.Del("Content-Length")
	h.Del("Content-Type")
	for k := range h {
		if strings.HasPrefix(k, hintHeaderPrefix) {
			delete(h, k)
		}
	}
	maps.Copy(dst, h)
}
