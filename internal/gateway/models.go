package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
)

// modelObject is OpenAI's model object plus a few fields OpenAI clients
// ignore: capabilities tells which routes the model answers, features what
// its requests may use beyond that, and max_model_len the context window.
type modelObject struct {
	ID           string   `json:"id"`
	Object       string   `json:"object"`
	Created      int64    `json:"created"`
	OwnedBy      string   `json:"owned_by"`
	Capabilities []string `json:"capabilities"`
	Features     []string `json:"features"`
	MaxModelLen  int      `json:"max_model_len,omitempty"`
}

// models lists the ready models by name, then "auto" with the union of the
// capabilities it can route, if any model is eligible for it.
//
// A request may land on any ready endpoint of a model, so per model the
// context window is the smallest any endpoint reports and the features are
// those every endpoint has. Only aggregates leave here: nothing tells the
// endpoints apart.
func (g *Gateway) models() []modelObject {
	st := g.state.Load()
	out := make([]modelObject, 0, len(st.byModel)+1)
	for _, name := range slices.Sorted(maps.Keys(st.byModel)) {
		eps := st.byModel[name]
		caps := map[string]bool{}
		var created int64
		features := append([]string{}, eps[0].Features...)
		for _, e := range eps {
			for _, c := range e.Capabilities {
				caps[c] = true
			}
			if e.ModelCreatedAt > 0 && (created == 0 || e.ModelCreatedAt < created) {
				created = e.ModelCreatedAt
			}
			features = slices.DeleteFunc(features, func(f string) bool { return !slices.Contains(e.Features, f) })
		}
		m := g.model(name, caps)
		if created > 0 {
			m.Created = created / 1000
		}
		slices.Sort(features)
		m.Features = slices.Compact(features)
		m.MaxModelLen = minMaxModelLen(eps)
		out = append(out, m)
	}
	auto := map[string]bool{}
	for c, eps := range st.auto {
		if len(eps) > 0 {
			auto[c] = true
		}
	}
	if len(auto) > 0 {
		m := g.model(AutoModel, auto)
		// Clients size chat requests by the window, and a chat request on
		// "auto" only goes to chat endpoints.
		m.MaxModelLen = minMaxModelLen(st.auto[CapabilityChat])
		out = append(out, m)
	}
	return out
}

// minMaxModelLen is the smallest positive context length of eps, 0 if none
// reports one.
func minMaxModelLen(eps []*ep) int {
	n := 0
	for _, e := range eps {
		if e.MaxModelLen > 0 && (n == 0 || e.MaxModelLen < n) {
			n = e.MaxModelLen
		}
	}
	return n
}

func (g *Gateway) model(id string, caps map[string]bool) modelObject {
	return modelObject{ID: id, Object: "model", Created: g.started.Unix(), OwnedBy: "oakestra",
		Capabilities: slices.Sorted(maps.Keys(caps)), Features: []string{}}
}

func (g *Gateway) listModels(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"object": "list", "data": g.models()})
}

func (g *Gateway) getModel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	all := g.models()
	i := slices.IndexFunc(all, func(m modelObject) bool { return m.ID == id })
	if i < 0 {
		writeError(w, http.StatusNotFound, typeInvalidRequest, codeModelNotFound, "model",
			fmt.Sprintf("the model %q does not exist", id))
		return
	}
	httpx.WriteJSON(w, http.StatusOK, all[i])
}

// Complete runs a non-streaming chat completion against a ready deployment
// of the named model and returns the assistant text. It is meant for
// scheduler.Deps.Complete, so a strategy can consult a decision model.
func (g *Gateway) Complete(ctx context.Context, model string, msgs []scheduler.Message) (string, error) {
	eps := g.state.Load().byModel[model]
	if len(eps) == 0 {
		return "", fmt.Errorf("gateway: no ready deployment of model %q", model)
	}
	if eps = serving(eps, CapabilityChat); len(eps) == 0 {
		return "", fmt.Errorf("gateway: model %q does not serve chat", model)
	}
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	cm := make([]chatMessage, len(msgs))
	for i, m := range msgs {
		cm[i] = chatMessage{m.Role, m.Content}
	}
	messages, err := json.Marshal(cm)
	if err != nil {
		return "", err
	}
	fields := map[string]json.RawMessage{
		"messages": messages,
		"stream":   json.RawMessage("false"),
	}

	in, err := http.NewRequestWithContext(ctx, http.MethodPost, "/v1/chat/completions", http.NoBody)
	if err != nil {
		return "", err
	}
	// No client model name to keep, so every body is built for its engine.
	bodies, err := newBodyCache(nil, "", fields, false)
	if err != nil {
		return "", err
	}
	ranked := g.rank(ctx, APIChat, fields, in.Header, eps, false)
	_, resp, done, err := g.tryEngines(ctx, ranked, in, bodies)
	if err != nil {
		return "", fmt.Errorf("gateway: model %q: %w", model, err)
	}
	defer done()
	return readCompletion(resp)
}

func readCompletion(resp *http.Response) (string, error) {
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", fmt.Errorf("gateway: read completion: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("gateway: engine answered %d: %s", resp.StatusCode, strings.TrimSpace(string(body[:min(len(body), 200)])))
	}
	var out struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return "", fmt.Errorf("gateway: decode completion: %w", err)
	}
	if len(out.Choices) == 0 {
		return "", errors.New("gateway: completion has no choices")
	}
	return out.Choices[0].Message.Content, nil
}
