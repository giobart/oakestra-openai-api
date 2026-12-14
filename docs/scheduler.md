# Writing a custom scheduler strategy

A strategy decides where requests for the model `auto` go. Strategies live in
`internal/scheduler`, which imports only the standard library. To add one, create a file there,
implement `Strategy` and call `Register` from `init`. The gateway and the admin API do not need to
change.

```go
package scheduler

import (
	"context"
	"encoding/json"
	"strings"
)

func init() {
	Register("tiered", func(cfg json.RawMessage, d Deps) (Strategy, error) {
		var c struct {
			Classifier string `json:"classifier"` // name of a deployed model
		}
		if err := json.Unmarshal(cfg, &c); err != nil {
			return nil, err
		}
		return &tiered{classifier: c.Classifier, deps: d}, nil
	})
}

type tiered struct {
	classifier string
	deps       Deps
}

func (*tiered) Name() string { return "tiered" }

// Short prompts go to models labelled tier=small. A decision model decides the rest.
func (s *tiered) Rank(ctx context.Context, r Request, c []Candidate) ([]Candidate, error) {
	tier := "small"
	if r.ApproxTokens > 500 && len(r.Messages) > 0 {
		answer, err := s.deps.Complete(ctx, s.classifier, []Message{
			{Role: "system", Content: "Answer with one word: small or large."},
			{Role: "user", Content: r.Messages[len(r.Messages)-1].Content},
		})
		if err != nil {
			return nil, err // the gateway falls back to least-inflight
		}
		tier = strings.TrimSpace(answer)
	}
	var matching []Candidate
	for _, cand := range c {
		if cand.Labels["tier"] == tier {
			matching = append(matching, cand)
		}
	}
	return RankLeastInflight(matching), nil
}
```

`Candidate.Labels` are the labels of the model (set with `PATCH /admin/v1/models/{id}`, see
[models.md](models.md#engine-command)); `Candidate.InFlight` and `TTFT` are live numbers.
`Deps.Complete` runs a non-streaming chat completion on a ready model of your choice. Requests it
sends are not recorded as usage.

`Rank` returns candidates best first and may drop some; an error or an empty result makes the
gateway use `least-inflight`, and a call is cut off after 2 seconds. `Rank` must not modify its
input.

Select it by name under **Settings > Scheduler**, or set `OOA_SCHEDULER=tiered` before the first start
(afterwards the stored setting wins). The strategy's JSON config is handed to the factory as `cfg`.
Add a test next to the file; strategies are plain functions over `Request` and `Candidate`.
