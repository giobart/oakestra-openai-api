package api

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/auth"
	"github.com/robertjndw/oakestra-openai-api/internal/gateway"
	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
)

// UsageReader sums recorded gateway usage.
type UsageReader interface {
	Aggregate(ctx context.Context, q gateway.UsageQuery) (gateway.UsageReport, error)
	UsedTokens(ctx context.Context, username string, window time.Duration) (int64, error)
	UsedTokensByUser(ctx context.Context, window time.Duration) (map[string]int64, error)
}

// usageRanges maps the range parameter to a window and bucket width. The
// widths keep every chart between roughly 24 and 30 points.
var usageRanges = map[string]struct{ window, bucket time.Duration }{
	"24h": {24 * time.Hour, time.Hour},
	"7d":  {7 * 24 * time.Hour, 6 * time.Hour},
	"30d": {30 * 24 * time.Hour, 24 * time.Hour},
}

var usageGroups = map[string]bool{
	gateway.GroupSource: true,
	gateway.GroupAPIKey: true,
	gateway.GroupModel:  true,
	gateway.GroupNode:   true,
	gateway.GroupUser:   true,
}

type usageTotals struct {
	Requests         int64   `json:"requests"`
	PromptTokens     int64   `json:"prompt_tokens"`
	CompletionTokens int64   `json:"completion_tokens"`
	Errors           int64   `json:"errors"`
	AvgTTFTMs        float64 `json:"avg_ttft_ms"`
}

type usageGroup struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	Other bool   `json:"other,omitempty"`
	usageTotals
}

type usageSeries struct {
	Key      string  `json:"key"`
	Label    string  `json:"label"`
	Other    bool    `json:"other,omitempty"`
	Tokens   []int64 `json:"tokens"`
	Requests []int64 `json:"requests"`
}

type usageReport struct {
	Range     string `json:"range"`
	GroupBy   string `json:"group_by"`
	BucketSec int    `json:"bucket_sec"`
	// Buckets holds the start of every bucket in unix ms, oldest first.
	Buckets []int64       `json:"buckets"`
	Series  []usageSeries `json:"series"`
	Groups  []usageGroup  `json:"groups"`
	Total   usageTotals   `json:"total"`
}

func (a *API) usage(w http.ResponseWriter, r *http.Request) {
	qv := r.URL.Query()
	rangeName := qv.Get("range")
	if rangeName == "" {
		rangeName = "24h"
	}
	rg, ok := usageRanges[rangeName]
	if !ok {
		httpx.WriteError(w, r, httpx.BadRequest("range must be 24h, 7d or 30d"))
		return
	}
	groupBy := qv.Get("group_by")
	if groupBy == "" {
		groupBy = gateway.GroupSource
	}
	if !usageGroups[groupBy] {
		httpx.WriteError(w, r, httpx.BadRequest("group_by must be source, api_key, model, node or user"))
		return
	}
	// The window ends at the close of the current bucket so the newest,
	// partial bucket is shown rather than cut off.
	to := time.Now().UTC().Truncate(rg.bucket).Add(rg.bucket)
	q := gateway.UsageQuery{
		From: to.Add(-rg.window), To: to, Bucket: rg.bucket, GroupBy: groupBy, APIKeyID: qv.Get("api_key_id"),
	}
	// Non-admins see only their own requests, whatever they ask for.
	if u, _ := auth.UserFrom(r.Context()); !u.Admin {
		q.Username = &u.Name
	}
	rep, err := a.opts.Usage.Aggregate(r.Context(), q)
	if errors.Is(err, gateway.ErrBadUsageQuery) {
		httpx.WriteError(w, r, httpx.BadRequest("%s", err.Error()))
		return
	}
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}

	labels := a.usageLabels(r.Context(), groupBy, rep.Groups)
	out := usageReport{
		Range: rangeName, GroupBy: groupBy, BucketSec: int(rg.bucket.Seconds()),
		Buckets: make([]int64, len(rep.Buckets)),
		Series:  make([]usageSeries, 0, len(rep.Series)), Groups: make([]usageGroup, 0, len(rep.Groups)),
		Total: totalsOf(rep.Total),
	}
	for i, b := range rep.Buckets {
		out.Buckets[i] = b.UnixMilli()
	}
	for i, g := range rep.Groups {
		label := labels[g.Key]
		if g.Other {
			label = "Other"
		}
		out.Groups = append(out.Groups, usageGroup{Key: g.Key, Label: label, Other: g.Other, usageTotals: totalsOf(g)})
		s := rep.Series[i]
		out.Series = append(out.Series, usageSeries{Key: g.Key, Label: label, Other: g.Other,
			Tokens: s.Tokens, Requests: s.Requests})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func totalsOf(g gateway.UsageGroup) usageTotals {
	return usageTotals{
		Requests: g.Requests, PromptTokens: g.PromptTokens, CompletionTokens: g.CompletionTokens,
		Errors: g.Errors, AvgTTFTMs: g.AvgTTFTMs,
	}
}

// usageLabels names the groups. Key names come from the auth store, so the
// gateway's SQL never reads its table; a failed lookup falls back to the id.
func (a *API) usageLabels(ctx context.Context, groupBy string, groups []gateway.UsageGroup) map[string]string {
	labels := make(map[string]string, len(groups))
	for _, g := range groups {
		labels[g.Key] = g.Key
	}
	switch groupBy {
	case gateway.GroupSource:
		labels[gateway.SourceAPIKey], labels[gateway.SourcePlayground] = "API keys", "Playground"
	case gateway.GroupAPIKey:
		names, err := a.opts.Keys.Names(ctx)
		if err != nil {
			a.log.WarnContext(ctx, "usage: key names", "err", err)
		}
		for _, g := range groups {
			if name, ok := names[g.Key]; ok {
				labels[g.Key] = name
			}
		}
		labels[""] = "Playground"
	case gateway.GroupNode:
		labels[""] = "No engine"
	case gateway.GroupUser:
		labels[""] = "(none)"
	}
	return labels
}
