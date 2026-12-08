package gateway

import (
	"bytes"
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
)

// hintHeaderPrefix marks request headers that are hints for the scheduler.
// They are canonicalised by net/http, hence the odd casing.
const hintHeaderPrefix = "X-Ooa-"

// buildRequest extracts what a strategy may want to look at. Anything the
// body does not say stays at its zero value; the engine validates the rest.
func buildRequest(api string, fields map[string]json.RawMessage, h http.Header) scheduler.Request {
	r := scheduler.Request{API: api, Raw: fields, Hints: map[string]string{}}
	_ = json.Unmarshal(fields["stream"], &r.Stream)
	r.Tools = nonEmpty(fields["tools"])

	var maxTokens, maxCompletion int
	_ = json.Unmarshal(fields["max_tokens"], &maxTokens)
	_ = json.Unmarshal(fields["max_completion_tokens"], &maxCompletion)
	r.MaxTokens = maxTokens
	if maxCompletion > 0 {
		r.MaxTokens = maxCompletion
	}

	chars := 0
	var msgs []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(fields["messages"], &msgs) == nil {
		for _, m := range msgs {
			text := contentText(m.Content)
			r.Messages = append(r.Messages, scheduler.Message{Role: m.Role, Content: text})
			chars += len(text)
		}
	}
	switch api {
	case APICompletions:
		r.Prompt = contentText(fields["prompt"])
	case APIEmbeddings:
		r.Prompt = contentText(fields["input"])
	case APISystemOne:
		r.Prompt = systemoneText(fields["state"], fields["instructions"], fields["questions"])
	case APIDecisions:
		r.Prompt = decisionsText(fields["input"], fields["questions"])
	}
	chars += len(r.Prompt)
	// Four characters per token is the usual rule of thumb for English; it
	// is only meant to separate short from long prompts.
	r.ApproxTokens = (chars + 3) / 4

	var meta map[string]json.RawMessage
	if json.Unmarshal(fields["metadata"], &meta) == nil {
		for k, v := range meta {
			var s string
			if json.Unmarshal(v, &s) != nil {
				s = strings.TrimSpace(string(v))
			}
			r.Hints[strings.ToLower(k)] = s
		}
	}
	for k, vs := range h {
		if strings.HasPrefix(k, hintHeaderPrefix) && len(vs) > 0 {
			r.Hints[strings.ToLower(strings.TrimPrefix(k, hintHeaderPrefix))] = vs[0]
		}
	}
	return r
}

// systemoneText joins the text a /v1/systemone request makes the engine
// read: the state, the shared instructions and, per question, its id,
// instructions and criteria. questions is an object keyed by question id; an
// array, which the engine rejects, is still read rather than ignored, so a
// malformed body is sized the same way.
func systemoneText(state, instructions, questions json.RawMessage) string {
	texts := appendText(nil, anyText(state), anyText(instructions))
	var byID map[string]json.RawMessage
	if json.Unmarshal(questions, &byID) != nil {
		var list []json.RawMessage
		_ = json.Unmarshal(questions, &list)
		byID = make(map[string]json.RawMessage, len(list))
		for i, q := range list {
			byID[strconv.Itoa(i)] = q
		}
	}
	for _, id := range slices.Sorted(maps.Keys(byID)) {
		var q struct {
			Type         string          `json:"type"`
			Instructions json.RawMessage `json:"instructions"`
			Criteria     json.RawMessage `json:"criteria"`
		}
		_ = json.Unmarshal(byID[id], &q)
		texts = appendText(texts, id, anyText(q.Instructions))
		texts = appendText(texts, criteriaText(q.Type, q.Criteria)...)
	}
	return strings.Join(texts, "\n")
}

// criteriaText lists what a systemone question's criteria spell out: the
// option names and their descriptions for choice (an object of name to
// description or null), the true and false descriptions for noul, whose
// keys are fixed and say nothing, and the level names for score (a list).
func criteriaText(typ string, raw json.RawMessage) []string {
	var byName map[string]json.RawMessage
	if json.Unmarshal(raw, &byName) != nil {
		return []string{anyText(raw)}
	}
	var out []string
	for _, name := range slices.Sorted(maps.Keys(byName)) {
		if typ != "noul" {
			out = append(out, name)
		}
		out = append(out, anyText(byName[name]))
	}
	return out
}

// decisionsText joins the text a /v1/decisions request makes the engine
// read: the input and each question's instructions.
func decisionsText(input, questions json.RawMessage) string {
	texts := appendText(nil, anyText(input))
	var qs []struct {
		Instructions json.RawMessage `json:"instructions"`
	}
	_ = json.Unmarshal(questions, &qs)
	for _, q := range qs {
		texts = appendText(texts, anyText(q.Instructions))
	}
	return strings.Join(texts, "\n")
}

// appendText appends the non-empty texts.
func appendText(dst []string, texts ...string) []string {
	for _, t := range texts {
		if t != "" {
			dst = append(dst, t)
		}
	}
	return dst
}

// anyText is contentText for values that may also be any JSON, such as a
// systemone state object, which counts as its compact encoding.
func anyText(raw json.RawMessage) string {
	if t := contentText(raw); t != "" || !nonEmpty(raw) {
		return t
	}
	var buf bytes.Buffer
	if json.Compact(&buf, raw) != nil {
		return ""
	}
	return buf.String()
}

func nonEmpty(raw json.RawMessage) bool {
	s := strings.TrimSpace(string(raw))
	return s != "" && s != "null" && s != "[]" && s != "{}"
}

// contentText flattens an OpenAI content value: a string, an array of text
// parts, or (for prompts and embedding inputs) an array of strings. Parts
// that are not text, such as images, are skipped.
func contentText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []json.RawMessage
	if json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	var texts []string
	for _, p := range parts {
		var str string
		if json.Unmarshal(p, &str) == nil {
			texts = append(texts, str)
			continue
		}
		var part struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(p, &part) == nil && part.Text != "" {
			texts = append(texts, part.Text)
		}
	}
	return strings.Join(texts, "\n")
}
