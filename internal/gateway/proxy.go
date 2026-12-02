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

// Handler serves the /v1 routes behind the API key check. Health endpoints
// are mounted by the caller.
func (g *Gateway) Handler() http.Handler {
	mux := http.NewServeMux()
	for api, path := range map[string]string{
		"chat.completions": "/v1/chat/completions",
		"completions":      "/v1/completions",
		"embeddings":       "/v1/embeddings",
	} {
		mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) { g.serveProxy(w, r, api) })
	}
	mux.HandleFunc("GET /v1/models", g.listModels)
	mux.HandleFunc("GET /v1/models/{id...}", g.getModel)
	mux.HandleFunc("/v1/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, typeInvalidRequest, "not_found", "", "unknown route "+r.Method+" "+r.URL.Path)
	})
	return g.requireKey(mux)
}

// ServeChat handles a chat completion like POST /v1/chat/completions, minus
// the API key check. The admin playground uses it after authenticating the
// dashboard user itself and naming them with WithUser, so the usage is
// recorded under them and their quota applies.
func (g *Gateway) ServeChat(w http.ResponseWriter, r *http.Request) {
	cl, _ := r.Context().Value(playgroundUserKey{}).(Caller)
	cl.KeyID = ""
	r = r.Clone(context.WithValue(r.Context(), callerKey{}, caller{source: SourcePlayground, Caller: cl}))
	r.URL.Path, r.URL.RawPath, r.URL.RawQuery = "/v1/chat/completions", "", ""
	// Start from empty headers so the dashboard token and cookies never reach
	// an engine.
	r.Header = http.Header{}
	g.serveProxy(w, r, "chat.completions")
}

type playgroundUserKey struct{}

// WithUser returns ctx naming the playground user for ServeChat.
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
		scheme, secret, ok := strings.Cut(r.Header.Get("Authorization"), " ")
		secret = strings.TrimSpace(secret)
		var c Caller
		if ok && strings.EqualFold(scheme, "Bearer") && secret != "" {
			c, ok = g.opts.Auth.Authenticate(r.Context(), secret)
		} else {
			ok = false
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
	if cl.source == "" {
		cl.source = SourceAPIKey
	}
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

	st := g.state.Load()
	auto := model == AutoModel
	eps := st.byModel[model]
	if auto {
		eps = st.auto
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

	sreq := buildRequest(api, fields, r.Header)
	// Streams only report usage when asked to. The gateway asks on the
	// client's behalf and keeps the extra chunk from a client that did not.
	wantUsage := sreq.Stream && (api == "chat.completions" || api == "completions")
	ranked := demoteFailed(g.rank(ctx, sreq, eps, auto))
	attempts := min(g.opts.MaxAttempts, len(ranked))
	for _, e := range ranked[:attempts] {
		resp, done, injected, err := g.send(ctx, e, r.Method, r.URL.Path, r.URL.RawQuery, r.Header, fields, wantUsage)
		if err != nil {
			if ctx.Err() != nil {
				record(statusClientClosed)
				httpx.WriteError(w, r, ctx.Err())
				return
			}
			g.log.WarnContext(ctx, "engine unreachable", "deployment", e.DeploymentID, "node", e.Node, "err", err)
			g.failed(e)
			continue
		}
		var res relayResult
		func() {
			defer done()
			res = g.relay(w, resp, e, injected)
		}()
		u.ServedModel, u.DeploymentID, u.Cluster, u.Node = e.ModelName, e.DeploymentID, e.Cluster, e.Node
		u.PromptTokens, u.CompletionTokens = res.usage.Prompt, res.usage.Completion
		if !res.first.IsZero() {
			u.TTFT = res.first.Sub(start)
		}
		status := resp.StatusCode
		switch {
		case res.clientGone:
			status = statusClientClosed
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
		return
	}
	record(http.StatusBadGateway)
	writeError(w, http.StatusBadGateway, typeServer, codeUpstreamUnreach, "",
		fmt.Sprintf("no engine for model %q could be reached", model))
}

// send forwards one request to e. The returned done func must be called when
// the response body has been consumed; until then the request counts as in
// flight. injected reports that the gateway turned on stream usage, which
// the client did not ask for. An error means no response was received.
func (g *Gateway) send(ctx context.Context, e *ep, method, path, rawQuery string, in http.Header,
	fields map[string]json.RawMessage, wantUsage bool,
) (resp *http.Response, done func(), injected bool, err error) {
	// fields is shared by every attempt, so the rewrite works on a copy.
	out := maps.Clone(fields)
	name, err := json.Marshal(e.ModelName)
	if err != nil {
		return nil, nil, false, err
	}
	out["model"] = name
	if wantUsage {
		var so map[string]json.RawMessage
		_ = json.Unmarshal(fields["stream_options"], &so)
		if _, set := so["include_usage"]; !set {
			if so == nil {
				so = map[string]json.RawMessage{}
			}
			so["include_usage"] = json.RawMessage("true")
			if out["stream_options"], err = json.Marshal(so); err != nil {
				return nil, nil, false, err
			}
			injected = true
		}
	}
	body, err := json.Marshal(out)
	if err != nil {
		return nil, nil, false, err
	}

	target := e.BaseURL + path
	if rawQuery != "" {
		target += "?" + rawQuery
	}
	req, err := http.NewRequestWithContext(ctx, method, target, bytes.NewReader(body))
	if err != nil {
		return nil, nil, false, err
	}
	copyRequestHeaders(req.Header, in)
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
		return nil, nil, false, err
	}
	e.observeTTFT(time.Since(sent))
	e.failedAt.Store(0)
	return resp, func() { e.inflight.Add(-1) }, injected, nil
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

	var res relayResult
	rc := http.NewResponseController(w)
	write := func(b []byte) bool {
		if _, err := w.Write(b); err != nil {
			res.clientGone = true // closing the body cancels the engine call
			return false
		}
		return true
	}
	buf := make([]byte, 32<<10)
	var pending []byte
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if res.first.IsZero() {
				res.first = time.Now()
			}
			if !sse {
				if !write(buf[:n]) {
					return res
				}
				pending = append(pending, buf[:n]...)
				if len(pending) > 2*maxPlainTail {
					pending = append(pending[:0:0], pending[len(pending)-maxPlainTail:]...)
				}
			} else {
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
						res.usage = got
					}
					if injected && usageOnly {
						continue
					}
					if !write(ev) {
						return res
					}
				}
				pending = pending[:copy(pending, pending[consumed:])]
				if len(pending) > maxPendingEvent {
					if !write(pending) {
						return res
					}
					pending = pending[:0]
				}
				_ = rc.Flush()
			}
		}
		if err == nil {
			continue
		}
		if sse && len(pending) > 0 && write(pending) {
			_ = rc.Flush()
		}
		if !sse {
			if got, ok := extractUsage(pending); ok {
				res.usage = got
			}
		}
		res.aborted = !errors.Is(err, io.EOF)
		return res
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
