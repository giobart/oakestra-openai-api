package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
)

// engines starts a fake OpenAI engine for every deployed instance with a
// host port, listening on bind:<host port>, and stops it when the instance
// goes away.
type engines struct {
	bind string
	log  *slog.Logger

	mu      sync.Mutex
	running map[string]func()
}

func newEngines(bind string, log *slog.Logger) *engines {
	return &engines{bind: bind, log: log, running: make(map[string]func())}
}

func engineKey(d oakestratest.Deployment) string {
	return d.ServiceID + "/" + strconv.Itoa(d.InstanceNumber)
}

// start is the fake's OnDeploy. A port that is already taken marks the
// instance FAILED, which is what a real container that cannot bind its
// port looks like to the server.
func (e *engines) start(_ context.Context, d oakestratest.Deployment) error {
	if d.HostPort == 0 {
		return nil
	}
	addr := net.JoinHostPort(e.bind, strconv.Itoa(d.HostPort))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		e.log.Warn("fake engine failed to start", "service", d.ServiceName, "addr", addr, "err", err)
		return err
	}
	r := newResponder(d)
	srv := &http.Server{Handler: r, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			e.log.Warn("fake engine stopped with error", "addr", addr, "err", err)
		}
	}()
	e.mu.Lock()
	// Close, not Shutdown: a removed node's containers die with open
	// connections too, and the gateway must cope with that.
	e.running[engineKey(d)] = func() { _ = srv.Close() }
	e.mu.Unlock()
	e.log.Info("fake engine started", "service", d.ServiceName, "instance", d.InstanceNumber,
		"node", d.Node.Name(), "addr", addr, "model", r.served, "api_key", r.key != "")
	return nil
}

// stop is the fake's OnUndeploy.
func (e *engines) stop(d oakestratest.Deployment) {
	e.mu.Lock()
	stop, ok := e.running[engineKey(d)]
	delete(e.running, engineKey(d))
	e.mu.Unlock()
	if ok {
		stop()
		e.log.Info("fake engine stopped", "service", d.ServiceName, "instance", d.InstanceNumber)
	}
}

func (e *engines) closeAll() {
	e.mu.Lock()
	stops := make([]func(), 0, len(e.running))
	for k, s := range e.running {
		stops = append(stops, s)
		delete(e.running, k)
	}
	e.mu.Unlock()
	for _, s := range stops {
		s()
	}
}

// responder is a minimal OpenAI-compatible engine that behaves like vLLM
// where the server can tell: the served model name, the API key on /v1/*,
// the open /health, and the error shapes. It is not a language model.
type responder struct {
	d      oakestratest.Deployment
	served string
	key    string
	// logprobs is set when the SLA cmd has --logprobs-mode; without it vLLM
	// answers the decision endpoints with 501.
	logprobs bool
}

func newResponder(d oakestratest.Deployment) *responder {
	r := &responder{d: d, served: cmdFlag(d.Cmd, "--served-model-name"), key: cmdFlag(d.Cmd, "--api-key"),
		logprobs: cmdFlag(d.Cmd, "--logprobs-mode") != ""}
	if r.served == "" {
		r.served = d.ServiceName
	}
	if r.key == "" {
		for _, kv := range d.Environment {
			if v, ok := strings.CutPrefix(kv, "VLLM_API_KEY="); ok {
				r.key = v
			}
		}
	}
	return r
}

func (r *responder) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	// vLLM checks the key on /v1 only, so health probes work without it.
	if strings.HasPrefix(req.URL.Path, "/v1/") && !r.authorized(req) {
		httpx.WriteJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
		return
	}
	switch {
	case req.Method == http.MethodGet && req.URL.Path == "/health":
		// vLLM answers 200 with an empty body.
		w.WriteHeader(http.StatusOK)
	case req.Method == http.MethodGet && req.URL.Path == "/v1/models":
		r.models(w)
	case req.Method == http.MethodPost && req.URL.Path == "/v1/chat/completions":
		r.chat(w, req)
	case req.Method == http.MethodPost && req.URL.Path == "/v1/completions":
		r.completions(w, req)
	case req.Method == http.MethodPost && req.URL.Path == "/v1/embeddings":
		r.embeddings(w, req)
	case req.Method == http.MethodPost && req.URL.Path == "/v1/systemone":
		r.systemone(w, req)
	case req.Method == http.MethodPost && req.URL.Path == "/v1/decisions":
		r.decisions(w, req)
	default:
		httpx.WriteJSON(w, http.StatusNotFound, map[string]string{"detail": "Not Found"})
	}
}

func (r *responder) authorized(req *http.Request) bool {
	if r.key == "" {
		return true
	}
	got, ok := httpx.BearerToken(req)
	return ok && subtle.ConstantTimeCompare([]byte(got), []byte(r.key)) == 1
}

func cmdFlag(args []string, name string) string {
	for i, a := range args {
		if a == name && i+1 < len(args) {
			return args[i+1]
		}
		if v, ok := strings.CutPrefix(a, name+"="); ok {
			return v
		}
	}
	return ""
}

// openAIError writes the error body recent vLLM versions return.
func openAIError(w http.ResponseWriter, status int, typ, param, msg string) {
	httpx.WriteJSON(w, status, map[string]any{"error": map[string]any{
		"message": msg, "type": typ, "param": param, "code": status,
	}})
}

func (r *responder) models(w http.ResponseWriter) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data": []map[string]any{{
			"id": r.served, "object": "model", "created": time.Now().Unix(),
			"owned_by": "vllm", "root": "/model", "max_model_len": 8192,
		}},
	})
}

// decode reads a request body and checks its model the way vLLM does: an
// unknown name is a 404, an empty one means the served model.
func (r *responder) decode(w http.ResponseWriter, req *http.Request, dst any, model func() string) bool {
	if err := json.NewDecoder(req.Body).Decode(dst); err != nil {
		openAIError(w, http.StatusBadRequest, "BadRequestError", "", err.Error())
		return false
	}
	if m := model(); m != "" && m != r.served {
		openAIError(w, http.StatusNotFound, "NotFoundError", "model", fmt.Sprintf("The model %#q does not exist.", m))
		return false
	}
	return true
}

type genRequest struct {
	Model         string `json:"model"`
	Stream        bool   `json:"stream"`
	StreamOptions struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options"`
	Prompt   any `json:"prompt"`
	Messages []struct {
		Role    string `json:"role"`
		Content any    `json:"content"`
	} `json:"messages"`
}

func (r *responder) reply(prompt string) string {
	if len(prompt) > 80 {
		prompt = prompt[:80] + "..."
	}
	return fmt.Sprintf("fake reply from %s on %s to: %s", r.served, r.d.Node.Name(), prompt)
}

func (r *responder) chat(w http.ResponseWriter, req *http.Request) {
	var in genRequest
	if !r.decode(w, req, &in, func() string { return in.Model }) {
		return
	}
	last := ""
	for _, m := range in.Messages {
		if s, ok := m.Content.(string); ok && m.Role == "user" {
			last = s
		}
	}
	text := r.reply(last)
	id := "chatcmpl-fake-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	if !in.Stream {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"id": id, "object": "chat.completion", "created": time.Now().Unix(), "model": r.served,
			"choices": []map[string]any{{"index": 0, "finish_reason": "stop",
				"message": map[string]string{"role": "assistant", "content": text}}},
			"usage": usage(last, text),
		})
		return
	}
	stream(w, func(emit func(any)) {
		emit(r.chatChunk(id, map[string]string{"role": "assistant", "content": ""}, nil))
		for _, word := range strings.SplitAfter(text, " ") {
			emit(r.chatChunk(id, map[string]string{"content": word}, nil))
		}
		stop := "stop"
		emit(r.chatChunk(id, map[string]string{}, &stop))
		if in.StreamOptions.IncludeUsage {
			emit(map[string]any{"id": id, "object": "chat.completion.chunk", "created": time.Now().Unix(),
				"model": r.served, "choices": []any{}, "usage": usage(last, text)})
		}
	})
}

func (r *responder) chatChunk(id string, delta map[string]string, finish *string) map[string]any {
	return map[string]any{
		"id": id, "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": r.served,
		"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finish}},
	}
}

func (r *responder) completions(w http.ResponseWriter, req *http.Request) {
	var in genRequest
	if !r.decode(w, req, &in, func() string { return in.Model }) {
		return
	}
	prompt, _ := in.Prompt.(string)
	text := r.reply(prompt)
	id := "cmpl-fake-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	if !in.Stream {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"id": id, "object": "text_completion", "created": time.Now().Unix(), "model": r.served,
			"choices": []map[string]any{{"index": 0, "text": text, "finish_reason": "stop"}},
			"usage":   usage(prompt, text),
		})
		return
	}
	stream(w, func(emit func(any)) {
		words := strings.SplitAfter(text, " ")
		for i, word := range words {
			var finish any
			if i == len(words)-1 {
				finish = "stop"
			}
			emit(map[string]any{"id": id, "object": "text_completion", "created": time.Now().Unix(), "model": r.served,
				"choices": []map[string]any{{"index": 0, "text": word, "finish_reason": finish}}})
		}
		if in.StreamOptions.IncludeUsage {
			emit(map[string]any{"id": id, "object": "text_completion", "created": time.Now().Unix(), "model": r.served,
				"choices": []any{}, "usage": usage(prompt, text)})
		}
	})
}

func stream(w http.ResponseWriter, body func(emit func(any))) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	rc := http.NewResponseController(w)
	body(func(v any) {
		b, _ := json.Marshal(v)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
		_ = rc.Flush()
		// A short pause per chunk makes streaming visible end to end.
		time.Sleep(5 * time.Millisecond)
	})
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	_ = rc.Flush()
}

func usage(prompt, completion string) map[string]int {
	p, c := len(strings.Fields(prompt))+1, len(strings.Fields(completion))
	return map[string]int{"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c}
}

// inputs normalizes the "input" of embeddings, which may be a string or a
// list of strings.
func inputs(v any) []string {
	switch x := v.(type) {
	case string:
		return []string{x}
	case []any:
		out := make([]string, 0, len(x))
		for _, e := range x {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

// vector is a deterministic unit vector derived from s, so equal inputs
// embed equally and tests can compare results.
func vector(s string) []float64 {
	sum := sha256.Sum256([]byte(s))
	v := make([]float64, 8)
	var norm float64
	for i := range v {
		v[i] = float64(int32(binary.BigEndian.Uint32(sum[i*4:]))) / math.MaxInt32
		norm += v[i] * v[i]
	}
	norm = math.Sqrt(norm)
	for i := range v {
		v[i] /= norm
	}
	return v
}

func (r *responder) embeddings(w http.ResponseWriter, req *http.Request) {
	var in struct {
		Model string `json:"model"`
		Input any    `json:"input"`
	}
	if !r.decode(w, req, &in, func() string { return in.Model }) {
		return
	}
	data := []map[string]any{}
	tokens := 0
	for i, s := range inputs(in.Input) {
		data = append(data, map[string]any{"object": "embedding", "index": i, "embedding": vector(s)})
		tokens += len(strings.Fields(s)) + 1
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"object": "list", "model": r.served, "data": data,
		"usage": map[string]int{"prompt_tokens": tokens, "total_tokens": tokens},
	})
}

// fixedSplit gives the first of n labels 0.6 and shares the rest evenly, so
// tests and the demo see stable numbers.
func fixedSplit(n int) []float64 {
	if n == 1 {
		return []float64{1}
	}
	p := make([]float64, n)
	p[0] = 0.6
	for i := 1; i < n; i++ {
		p[i] = 0.4 / float64(n-1)
	}
	return p
}

// systemoneQuestion is one /v1/systemone question. vLLM rejects any other
// field with 400, so the fake decodes it strictly.
type systemoneQuestion struct {
	Type         string          `json:"type"`
	Instructions string          `json:"instructions"`
	Criteria     json.RawMessage `json:"criteria"`
}

// answer checks q's criteria the way vLLM documents them and answers with
// the first label (option names sorted, since a JSON object has no order
// once decoded).
func (q systemoneQuestion) answer() (map[string]any, error) {
	switch q.Type {
	case "choice":
		var options map[string]*string
		if err := json.Unmarshal(q.Criteria, &options); err != nil || len(options) == 0 {
			return nil, errors.New("choice criteria must map at least one option to a description or null")
		}
		names := slices.Sorted(maps.Keys(options))
		split := fixedSplit(len(names))
		probs := map[string]float64{}
		for i, n := range names {
			probs[n] = split[i]
		}
		return map[string]any{"type": "choice", "choice": names[0], "probabilities": probs, "confidence": split[0]}, nil
	case "noul":
		var c map[string]*string
		if len(q.Criteria) > 0 {
			if err := json.Unmarshal(q.Criteria, &c); err != nil {
				return nil, errors.New("noul criteria must be null or an object with true and false descriptions")
			}
		}
		for k := range c {
			if k != "true" && k != "false" {
				return nil, fmt.Errorf("noul criteria have no key %q", k)
			}
		}
		// noul is the probability of yes.
		return map[string]any{"type": "noul", "noul": 0.6,
			"probabilities": map[string]float64{"yes": 0.6, "no": 0.4}, "confidence": 0.6}, nil
	case "score":
		var levels []string
		if err := json.Unmarshal(q.Criteria, &levels); err != nil || len(levels) < 2 {
			return nil, errors.New("score criteria must list at least two levels")
		}
		split := fixedSplit(len(levels))
		probs, legend := map[string]float64{}, map[string]string{}
		var expected float64
		for i, l := range levels {
			key := strconv.Itoa(i)
			probs[key], legend[key] = split[i], l
			expected += float64(i) * split[i]
		}
		// score is the expected 0-indexed level, not a label.
		return map[string]any{"type": "score", "score": expected, "legend": legend,
			"probabilities": probs, "confidence": split[0]}, nil
	default:
		return nil, fmt.Errorf("unknown question type %q", q.Type)
	}
}

// decisionQuestion is one /v1/decisions question.
type decisionQuestion struct {
	Type         string   `json:"type"`
	Name         string   `json:"name,omitempty"`
	Instructions string   `json:"instructions"`
	Choices      []string `json:"choices"`
	Levels       []string `json:"levels"`
}

func (q decisionQuestion) answer() map[string]any {
	labels := []string{"a", "b"}
	switch {
	case q.Type == "predicate":
		labels = []string{"yes", "no"}
	case len(q.Choices) > 0:
		labels = q.Choices
	case len(q.Levels) > 0:
		labels = q.Levels
	case q.Type == "score":
		labels = []string{"1", "2", "3", "4", "5"}
	}
	split := fixedSplit(len(labels))
	probs := map[string]float64{}
	for i, l := range labels {
		probs[l] = split[i]
	}
	key := q.Type
	if key == "predicate" {
		key = "noul"
	}
	a := map[string]any{"type": q.Type, key: labels[0], "probabilities": probs, "confidence": split[0]}
	if q.Name != "" {
		a["name"] = q.Name
	}
	return a
}

// decisionsOff answers like vLLM without a logprobs mode.
func (r *responder) decisionsOff(w http.ResponseWriter) bool {
	if r.logprobs {
		return false
	}
	openAIError(w, http.StatusNotImplemented, "NotImplementedError", "",
		"structured decisions need the engine to run with --logprobs-mode raw_logprobs or processed_logprobs")
	return true
}

// decided writes a decision response. Tokens are words (inWords counted by
// the caller) in and one per answer out.
func (r *responder) decided(w http.ResponseWriter, object string, answers any, inWords, outTokens int) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id": object + "-fake-" + strconv.FormatInt(time.Now().UnixNano(), 36), "object": object,
		"created": time.Now().Unix(), "model": r.served, "answers": answers,
		"usage":       map[string]int{"input_tokens": inWords, "output_tokens": outTokens},
		"diagnostics": map[string]any{"label_mass": 0.98, "argmax_is_label": true},
	})
}

func (r *responder) systemone(w http.ResponseWriter, req *http.Request) {
	if r.decisionsOff(w) {
		return
	}
	var in struct {
		Model     string                     `json:"model"`
		State     json.RawMessage            `json:"state"`
		Questions map[string]json.RawMessage `json:"questions"`
	}
	if !r.decode(w, req, &in, func() string { return in.Model }) {
		return
	}
	if len(in.Questions) == 0 {
		openAIError(w, http.StatusBadRequest, "BadRequestError", "questions", "questions must be a non-empty object keyed by question id")
		return
	}
	state := string(in.State)
	var s string
	if json.Unmarshal(in.State, &s) == nil {
		state = s
	}
	words := len(strings.Fields(state))
	answers := map[string]any{}
	for id, raw := range in.Questions {
		var q systemoneQuestion
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		err := dec.Decode(&q)
		var a map[string]any
		if err == nil {
			a, err = q.answer()
		}
		if err != nil {
			openAIError(w, http.StatusBadRequest, "BadRequestError", "questions."+id, err.Error())
			return
		}
		answers[id] = a
		words += len(strings.Fields(q.Instructions))
	}
	r.decided(w, "structured_decision", answers, words, len(answers))
}

func (r *responder) decisions(w http.ResponseWriter, req *http.Request) {
	if r.decisionsOff(w) {
		return
	}
	var in struct {
		Model     string             `json:"model"`
		Input     string             `json:"input"`
		Questions []decisionQuestion `json:"questions"`
	}
	if !r.decode(w, req, &in, func() string { return in.Model }) {
		return
	}
	answers := make([]map[string]any, 0, len(in.Questions))
	words := len(strings.Fields(in.Input))
	for _, q := range in.Questions {
		answers = append(answers, q.answer())
		words += len(strings.Fields(q.Instructions))
	}
	r.decided(w, "decision", answers, words, len(answers))
}
