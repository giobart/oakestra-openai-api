package gateway

import (
	"bytes"
	"encoding/json"
)

type tokenUsage struct {
	Prompt, Completion int64
}

var usageKey = []byte(`"usage"`)

// extractUsage finds the token usage in a raw OpenAI-style JSON document: a
// chat, completion or embeddings response, or the data of one SSE chunk. It
// decodes the value after the last "usage" key that holds one, so it also
// works on the tail of a large embeddings body, where engines put it.
// Responses that only report total_tokens count them as prompt tokens.
// vLLM's decision endpoints report input_tokens and output_tokens instead of
// the OpenAI names; the OpenAI names win when both are present.
func extractUsage(doc []byte) (tokenUsage, bool) {
	for end := len(doc); end > 0; {
		i := bytes.LastIndex(doc[:end], usageKey)
		if i < 0 {
			return tokenUsage{}, false
		}
		end = i
		rest := bytes.TrimLeft(doc[i+len(usageKey):], " \t\r\n")
		if len(rest) == 0 || rest[0] != ':' {
			continue
		}
		var u struct {
			PromptTokens     *int64 `json:"prompt_tokens"`
			CompletionTokens *int64 `json:"completion_tokens"`
			TotalTokens      *int64 `json:"total_tokens"`
			InputTokens      *int64 `json:"input_tokens"`
			OutputTokens     *int64 `json:"output_tokens"`
		}
		// Decode reads exactly one value and ignores whatever follows.
		if err := json.NewDecoder(bytes.NewReader(rest[1:])).Decode(&u); err != nil {
			continue
		}
		if u.PromptTokens == nil {
			u.PromptTokens = u.InputTokens
		}
		if u.CompletionTokens == nil {
			u.CompletionTokens = u.OutputTokens
		}
		if u.PromptTokens == nil && u.CompletionTokens == nil && u.TotalTokens == nil {
			// "usage": null, as in every chunk but the last with include_usage.
			continue
		}
		out := tokenUsage{Prompt: deref(u.PromptTokens), Completion: deref(u.CompletionTokens)}
		if out.Prompt == 0 && out.Completion == 0 {
			out.Prompt = deref(u.TotalTokens)
		}
		return out, true
	}
	return tokenUsage{}, false
}

func deref(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

// scanEvent extracts usage from one SSE event's data lines and reports
// whether the event is a usage-only chunk (no choices).
func scanEvent(ev []byte) (u tokenUsage, ok, usageOnly bool) {
	if !bytes.Contains(ev, usageKey) {
		return tokenUsage{}, false, false
	}
	for line := range bytes.Lines(ev) {
		data, found := bytes.CutPrefix(bytes.TrimRight(line, "\r\n"), []byte("data:"))
		if !found {
			continue
		}
		data = bytes.TrimSpace(data)
		got, has := extractUsage(data)
		if !has {
			continue
		}
		u, ok = got, true
		var c struct {
			Choices []json.RawMessage `json:"choices"`
		}
		if json.Unmarshal(data, &c) == nil && len(c.Choices) == 0 {
			usageOnly = true
		}
	}
	return u, ok, usageOnly
}

// eventEnd returns the length of the first complete SSE event in b,
// including its blank-line terminator, or -1.
func eventEnd(b []byte) int {
	lf := bytes.Index(b, []byte("\n\n"))
	crlf := bytes.Index(b, []byte("\r\n\r\n"))
	switch {
	case lf >= 0 && (crlf < 0 || lf < crlf):
		return lf + 2
	case crlf >= 0:
		return crlf + 4
	default:
		return -1
	}
}
