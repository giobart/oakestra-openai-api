package gateway

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// Usage group-by names accepted by UsageStore.Aggregate.
const (
	GroupSource = "source"
	GroupAPIKey = "api_key"
	GroupModel  = "model"
	GroupNode   = "node"
	GroupUser   = "user"
	// GroupType groups by the capability the request's API needs, so chat
	// and decision traffic can be told apart.
	GroupType = "type"
)

// usageTopGroups is how many groups get their own series; the rest fold
// into one "other" group so the chart stays readable.
const usageTopGroups = 8

// maxUsageBuckets bounds the series length a caller can ask for.
const maxUsageBuckets = 1000

// usageGroupOrder lists the group-by names in the order error messages
// name them.
var usageGroupOrder = []string{GroupSource, GroupAPIKey, GroupModel, GroupNode, GroupUser, GroupType}

// groupExprs maps the group-by names to SQL. It is a whitelist: the
// expression is concatenated into the statement, so nothing a client sends
// may ever reach it. A request no engine answered groups under the model it
// asked for, and under no node.
var groupExprs = map[string]string{
	GroupSource: "source",
	GroupAPIKey: "api_key_id",
	GroupModel:  "COALESCE(NULLIF(served_model, ''), model)",
	GroupNode:   "CASE WHEN node_name <> '' THEN cluster_name || '/' || node_name ELSE '' END",
	GroupUser:   "username",
	GroupType:   typeExpr(),
}

// typeExpr maps the recorded endpoint to its route's capability. It is built
// from routes so a new API lands in the right group without a second list;
// the endpoint names are our own constants, never client input.
func typeExpr() string {
	apis := make([]string, 0, len(routes))
	for api := range routes {
		apis = append(apis, api)
	}
	sort.Strings(apis)
	var b strings.Builder
	b.WriteString("CASE endpoint")
	for _, api := range apis {
		fmt.Fprintf(&b, " WHEN '%s' THEN '%s'", api, routes[api].capability)
	}
	b.WriteString(" ELSE '' END")
	return b.String()
}

// genRow selects the rows OutputTPS counts. Failed requests and requests
// without completion tokens (embeddings, clients that left early) would
// pull the rate towards zero.
const genRow = "status < 400 AND completion_tokens > 0 AND duration_ms > 0"

// UsageQuery selects what Aggregate sums.
type UsageQuery struct {
	// From (inclusive) and To (exclusive) bound the window. From is also
	// the start of the first bucket.
	From, To time.Time
	Bucket   time.Duration
	// GroupBy is one of the Group* constants.
	GroupBy string
	// APIKeyID, when set, restricts the rows to one key.
	APIKeyID string
	// Username, when not nil, restricts the rows to one user. A pointer,
	// because "" is a real value (keys without an owner).
	Username *string
}

// UsageGroup is the totals of one group. Key is empty for rows with no
// value in the grouped column; Other is set on the folded remainder.
type UsageGroup struct {
	Key              string
	Other            bool
	Requests         int64
	PromptTokens     int64
	CompletionTokens int64
	Errors           int64
	// AvgTTFTMs averages the requests that received a first byte.
	AvgTTFTMs float64
	// OutputTPS is completion tokens divided by request time, both summed
	// over the rows genRow selects, so long requests weigh more than short
	// ones. It includes prompt processing. Subtracting TTFT would not help:
	// a non-streamed response arrives in one piece, so its TTFT is nearly
	// its whole duration.
	OutputTPS float64

	ttftSum, ttftN   int64
	genTokens, genMs int64
}

// UsageSeries is one group per bucket.
type UsageSeries struct {
	Key   string
	Other bool
	// Tokens is prompt plus completion tokens.
	Tokens   []int64
	Requests []int64
}

// UsageReport is the result of Aggregate. Groups and Series list the same
// groups in the same order, largest first, "other" last.
type UsageReport struct {
	// Buckets holds the start of every bucket.
	Buckets []time.Time
	Series  []UsageSeries
	Groups  []UsageGroup
	Total   UsageGroup
}

// Aggregate sums usage per bucket and group.
func (s *UsageStore) Aggregate(ctx context.Context, q UsageQuery) (UsageReport, error) {
	expr, ok := groupExprs[q.GroupBy]
	if !ok {
		last := len(usageGroupOrder) - 1
		return UsageReport{}, httpx.BadRequest("group_by must be %s or %s",
			strings.Join(usageGroupOrder[:last], ", "), usageGroupOrder[last])
	}
	if q.Bucket <= 0 || !q.To.After(q.From) {
		return UsageReport{}, httpx.BadRequest("the usage window and bucket must not be empty")
	}
	n := int((q.To.Sub(q.From) + q.Bucket - 1) / q.Bucket)
	if n > maxUsageBuckets {
		return UsageReport{}, httpx.BadRequest("%d buckets is more than the %d allowed", n, maxUsageBuckets)
	}

	where := ` WHERE time >= ? AND time < ?`
	args := []any{store.Millis(q.From), store.Millis(q.To)}
	if q.APIKeyID != "" {
		where += ` AND api_key_id = ?`
		args = append(args, q.APIKeyID)
	}
	if q.Username != nil {
		where += ` AND username = ?`
		args = append(args, *q.Username)
	}

	// Integer division on unix ms gives the bucket index; rows are inside
	// [From, To), so it is within [0, n).
	rows, err := s.db.QueryContext(ctx,
		`SELECT (time - ?) / ? AS b, `+expr+` AS g, COUNT(*),
			COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0),
			COALESCE(SUM(status >= 400), 0),
			COALESCE(SUM(ttft_ms), 0), COALESCE(SUM(ttft_ms > 0), 0),
			COALESCE(SUM(CASE WHEN `+genRow+` THEN completion_tokens END), 0),
			COALESCE(SUM(CASE WHEN `+genRow+` THEN duration_ms END), 0)
		 FROM usage`+where+` GROUP BY b, g`,
		append([]any{store.Millis(q.From), q.Bucket.Milliseconds()}, args...)...)
	if err != nil {
		return UsageReport{}, fmt.Errorf("gateway: aggregate usage: %w", err)
	}
	defer func() { _ = rows.Close() }()

	type acc struct {
		UsageGroup
		tokens, requests []int64
	}
	byKey := map[string]*acc{}
	var all UsageGroup
	for rows.Next() {
		var b int
		var key string
		var g UsageGroup
		if err := rows.Scan(&b, &key, &g.Requests, &g.PromptTokens, &g.CompletionTokens, &g.Errors,
			&g.ttftSum, &g.ttftN, &g.genTokens, &g.genMs); err != nil {
			return UsageReport{}, fmt.Errorf("gateway: aggregate usage: %w", err)
		}
		if b < 0 || b >= n {
			continue
		}
		a := byKey[key]
		if a == nil {
			a = &acc{UsageGroup: UsageGroup{Key: key}, tokens: make([]int64, n), requests: make([]int64, n)}
			byKey[key] = a
		}
		a.add(g)
		all.add(g)
		a.tokens[b] += g.PromptTokens + g.CompletionTokens
		a.requests[b] += g.Requests
	}
	if err := rows.Err(); err != nil {
		return UsageReport{}, fmt.Errorf("gateway: aggregate usage: %w", err)
	}

	ordered := make([]*acc, 0, len(byKey))
	for _, a := range byKey {
		ordered = append(ordered, a)
	}
	sort.Slice(ordered, func(i, j int) bool {
		a, b := ordered[i], ordered[j]
		if at, bt := a.PromptTokens+a.CompletionTokens, b.PromptTokens+b.CompletionTokens; at != bt {
			return at > bt
		}
		if a.Requests != b.Requests {
			return a.Requests > b.Requests
		}
		return a.Key < b.Key
	})

	rep := UsageReport{Buckets: make([]time.Time, n)}
	for i := range rep.Buckets {
		rep.Buckets[i] = q.From.Add(time.Duration(i) * q.Bucket)
	}
	other := acc{UsageGroup: UsageGroup{Other: true}, tokens: make([]int64, n), requests: make([]int64, n)}
	for i, a := range ordered {
		if i < usageTopGroups {
			rep.Groups = append(rep.Groups, finish(a.UsageGroup))
			rep.Series = append(rep.Series, UsageSeries{Key: a.Key, Tokens: a.tokens, Requests: a.requests})
			continue
		}
		other.add(a.UsageGroup)
		for j := range n {
			other.tokens[j] += a.tokens[j]
			other.requests[j] += a.requests[j]
		}
	}
	if other.Requests > 0 {
		rep.Groups = append(rep.Groups, finish(other.UsageGroup))
		rep.Series = append(rep.Series, UsageSeries{Other: true, Tokens: other.tokens, Requests: other.requests})
	}
	rep.Total = finish(all)
	return rep, nil
}

func (g *UsageGroup) add(o UsageGroup) {
	g.Requests += o.Requests
	g.PromptTokens += o.PromptTokens
	g.CompletionTokens += o.CompletionTokens
	g.Errors += o.Errors
	g.ttftSum += o.ttftSum
	g.ttftN += o.ttftN
	g.genTokens += o.genTokens
	g.genMs += o.genMs
}

func finish(g UsageGroup) UsageGroup {
	if g.ttftN > 0 {
		g.AvgTTFTMs = float64(g.ttftSum) / float64(g.ttftN)
	}
	if g.genMs > 0 {
		g.OutputTPS = float64(g.genTokens) * 1000 / float64(g.genMs)
	}
	return g
}
