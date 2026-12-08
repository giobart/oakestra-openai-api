package catalog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/modelpack"
)

const chatYAML = `name: qwen-chat
version: v2
title: Qwen Chat (FP8)
description: >-
  A dense 27B model with FP8 weights. The weights file is split into shards during the build.
license: apache-2.0
source:
  provider: huggingface
  repo: Qwen/Qwen-Chat
metadata:
  param_size: 27b
  precision: fp8
  reasoning: true
`

// fakeGitHub serves a models directory listing and the files it names.
type fakeGitHub struct {
	files    map[string]string // name -> body; "" body answers 500
	listings atomic.Int32
	down     atomic.Bool
}

func (g *fakeGitHub) server(t *testing.T) *httptest.Server {
	t.Helper()
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if g.down.Load() {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		if r.Header.Get("User-Agent") == "" {
			http.Error(w, "no user agent", http.StatusForbidden)
			return
		}
		switch {
		case r.URL.Path == "/repos/acme/models-repo/contents/models":
			if r.URL.Query().Get("ref") != "main" {
				http.Error(w, "wrong ref", http.StatusNotFound)
				return
			}
			g.listings.Add(1)
			var items []string
			for _, name := range slices.Sorted(func(yield func(string) bool) {
				for k := range g.files {
					if !yield(k) {
						return
					}
				}
			}) {
				items = append(items, fmt.Sprintf(`{"name":%q,"type":"file","download_url":"%s/raw/%s"}`, name, srv.URL, name))
			}
			items = append(items, `{"name":"nested","type":"dir","download_url":null}`)
			_, _ = io.WriteString(w, "["+strings.Join(items, ",")+"]")
		case strings.HasPrefix(r.URL.Path, "/raw/"):
			body, ok := g.files[strings.TrimPrefix(r.URL.Path, "/raw/")]
			if !ok || body == "" {
				http.Error(w, "no", http.StatusInternalServerError)
				return
			}
			_, _ = io.WriteString(w, body)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func newCatalog(t *testing.T, g *fakeGitHub, enrich Enricher, now func() time.Time) *Catalog {
	t.Helper()
	srv := g.server(t)
	c, err := New(Options{
		Repo: "acme/models-repo", Enrich: enrich, APIBase: srv.URL, Now: now,
		Logger: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestListParsesAndFilters(t *testing.T) {
	g := &fakeGitHub{files: map[string]string{
		"qwen-chat.yaml": chatYAML,
		"decider.yaml":   "name: decider\nversion: v1\ntask: decision\nmetadata:\n  reasoning: true\n",
		"embedder.yaml":  "name: embedder\nversion: v1\ntask: embedding\n",
		"broken.yaml":    "name: [unclosed\n",
		"README.md":      "not a model",
	}}
	c := newCatalog(t, g, nil, time.Now)
	got, err := c.List(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("entries = %+v, want the decision and the chat model", got)
	}
	decider := Entry{
		Name: "decider", Title: "decider", Reference: "ghcr.io/acme/models/decider:v1",
		UseCases: []string{UseDecisions}, Capabilities: []string{"decisions"}, EngineArgs: []string{},
	}
	chat := Entry{
		Name: "qwen-chat", Title: "Qwen Chat (FP8)",
		Summary:      "A dense 27B model with FP8 weights.",
		Reference:    "ghcr.io/acme/models/qwen-chat:v2",
		UseCases:     []string{UseChat, UseReasoning},
		Capabilities: []string{"chat"}, Params: "27b", Precision: "fp8",
		EngineArgs: []string{}, License: "apache-2.0", SourceURL: "https://huggingface.co/Qwen/Qwen-Chat",
	}
	for i, want := range []Entry{decider, chat} {
		if fmt.Sprint(got[i]) != fmt.Sprint(want) {
			t.Errorf("entry %d =\n%+v\nwant\n%+v", i, got[i], want)
		}
	}
}

func TestDecisionModelIgnoresChatFacts(t *testing.T) {
	g := &fakeGitHub{files: map[string]string{"d3.yaml": "name: d3\nversion: v1\ntask: decision\n"}}
	enrich := func(context.Context, string) (Facts, error) {
		return Facts{MemoryMB: 20480, VGPUs: 1, Reasoning: true, ToolCalls: true}, nil
	}
	got, err := newCatalog(t, g, enrich, time.Now).List(t.Context())
	if err != nil || len(got) != 1 {
		t.Fatalf("List = %+v, %v", got, err)
	}
	if !slices.Equal(got[0].UseCases, []string{UseDecisions}) || got[0].MemoryMB != 20480 {
		t.Errorf("entry = %+v, want decisions only, with the registry's sizing", got[0])
	}
}

func TestListEnriches(t *testing.T) {
	g := &fakeGitHub{files: map[string]string{
		"qwen-chat.yaml":   chatYAML,
		"unbuilt.yaml":     "name: unbuilt\nversion: v1\n",
		"unreachable.yaml": "name: unreachable\nversion: v1\nmetadata:\n  param_size: 8b\n",
	}}
	enrich := func(_ context.Context, ref string) (Facts, error) {
		switch ref {
		case "ghcr.io/acme/models/unbuilt:v1":
			return Facts{}, fmt.Errorf("inspect: %w", modelpack.ErrNotFound)
		case "ghcr.io/acme/models/unreachable:v1":
			return Facts{}, errors.New("registry down")
		}
		return Facts{
			Params: "28b", DownloadBytes: 30 << 30, MaxContext: 262144, MemoryMB: 38912, VGPUs: 1,
			EngineArgs: []string{"--reasoning-parser=qwen3"}, Reasoning: true, ToolCalls: true,
		}, nil
	}
	c := newCatalog(t, g, enrich, time.Now)
	got, err := c.List(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Name != "qwen-chat" || got[1].Name != "unreachable" {
		t.Fatalf("entries = %+v, want qwen-chat and unreachable in repository order, unbuilt dropped", got)
	}
	e := got[0]
	if e.Params != "28b" || e.Precision != "fp8" || e.MemoryMB != 38912 || e.MaxContext != 262144 ||
		e.DownloadBytes != 30<<30 || !slices.Equal(e.EngineArgs, []string{"--reasoning-parser=qwen3"}) {
		t.Errorf("enriched entry = %+v", e)
	}
	if !slices.Equal(e.UseCases, []string{UseChat, UseReasoning, UseToolCalls}) {
		t.Errorf("use cases = %v", e.UseCases)
	}
	if u := got[1]; u.Params != "8b" || u.MemoryMB != 0 || u.EngineArgs == nil {
		t.Errorf("unenriched entry = %+v, want file facts and no registry facts", u)
	}
}

func TestListCachesAndServesStale(t *testing.T) {
	g := &fakeGitHub{files: map[string]string{"qwen-chat.yaml": chatYAML}}
	now := time.Unix(1_800_000_000, 0)
	c := newCatalog(t, g, nil, func() time.Time { return now })
	ctx := t.Context()

	for range 3 {
		if _, err := c.List(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if n := g.listings.Load(); n != 1 {
		t.Errorf("listings within the TTL = %d, want 1", n)
	}

	now = now.Add(2 * time.Hour)
	g.down.Store(true)
	got, err := c.List(ctx)
	if err != nil || len(got) != 1 {
		t.Errorf("stale list = %v, %v; want the last good list", got, err)
	}

	cold := newCatalog(t, g, nil, time.Now)
	if _, err := cold.List(ctx); err == nil {
		t.Error("a cold catalog with GitHub down must fail")
	}
}

func TestNewRejectsBadRepo(t *testing.T) {
	for _, repo := range []string{"", "acme", "/x", "acme/", "a/b/c"} {
		if _, err := New(Options{Repo: repo}); err == nil {
			t.Errorf("New(%q) accepted", repo)
		}
	}
}

func TestFirstSentence(t *testing.T) {
	for in, want := range map[string]string{
		"One. Two.":                  "One.",
		"  Spread\n  over lines. X.": "Spread over lines.",
		"No full stop":               "No full stop",
		"Version 3.8 is out. More.":  "Version 3.8 is out.",
	} {
		if got := firstSentence(in); got != want {
			t.Errorf("firstSentence(%q) = %q, want %q", in, got, want)
		}
	}
}
