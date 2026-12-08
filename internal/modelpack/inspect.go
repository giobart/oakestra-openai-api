package modelpack

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path"
	"strings"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
)

const (
	mediaTypeModelConfig = "application/vnd.cncf.model.config.v1+json"
	weightPrefix         = "application/vnd.cncf.model.weight."
	weightConfigPrefix   = "application/vnd.cncf.model.weight.config."
	filepathAnnotation   = "org.cncf.model.filepath"

	manifestAccept = "application/vnd.oci.image.manifest.v1+json"

	// Manifests of models with hundreds of shards stay well below this; the
	// config files are tiny, but tokenizer_config.json can embed a large
	// chat template.
	manifestLimit = 4 << 20
	fileLimit     = 4 << 20
)

// Info is what an artifact tells about its model. Fields the artifact does
// not carry are zero.
type Info struct {
	// Repository is the last path element of the reference, e.g.
	// qwen3-4b-instruct for ghcr.io/org/qwen3-4b-instruct:v1.
	Repository string `json:"repository"`
	// Name, Family, ParamSize and Precision come from the ModelPack model
	// config, as modctl generated them from config.json.
	Name      string `json:"name,omitempty"`
	Family    string `json:"family,omitempty"`
	ParamSize string `json:"param_size,omitempty"`
	Precision string `json:"precision,omitempty"`
	// ModelType is config.json's model_type, e.g. qwen3 or llama.
	ModelType string `json:"model_type,omitempty"`
	// WeightsBytes sums the weight layers as stored in the registry.
	WeightsBytes int64 `json:"weights_bytes"`
	// MaxContext is the model's own context length in tokens.
	MaxContext int `json:"max_context,omitempty"`
	// KVBytesPerToken estimates the KV cache one token takes.
	KVBytesPerToken int64 `json:"kv_bytes_per_token,omitempty"`
	// Reasoning is true when the chat template or the model config says
	// the model thinks before it answers.
	Reasoning bool `json:"reasoning"`
	// ToolCalls is the tool call format of the chat template: "json" for
	// <tool_call>{...}</tool_call>, "xml" for <tool_call><function=...>,
	// or empty when the template has no tool calls.
	ToolCalls string `json:"tool_calls,omitempty"`
}

// Client inspects ModelPack artifacts.
type Client struct {
	http *http.Client
}

// NewClient returns a Client. A nil hc gets one with a request timeout.
func NewClient(hc *http.Client) *Client {
	if hc == nil {
		hc = defaultHTTPClient()
	}
	return &Client{http: hc}
}

type descriptor struct {
	MediaType   string            `json:"mediaType"`
	Digest      string            `json:"digest"`
	Size        int64             `json:"size"`
	Annotations map[string]string `json:"annotations"`
}

type manifest struct {
	MediaType string       `json:"mediaType"`
	Config    descriptor   `json:"config"`
	Layers    []descriptor `json:"layers"`
}

type modelConfig struct {
	Descriptor struct {
		Name   string `json:"name"`
		Family string `json:"family"`
	} `json:"descriptor"`
	Config struct {
		ParamSize    string `json:"paramSize"`
		Precision    string `json:"precision"`
		Capabilities struct {
			Reasoning bool `json:"reasoning"`
		} `json:"capabilities"`
	} `json:"config"`
}

// Reasons for the details.reason field of the errors Inspect and Check
// return; the dashboard maps them to messages and to whether saving anyway
// makes sense.
const (
	ReasonInvalidReference = "invalid_reference"
	ReasonNotFound         = "not_found"
	ReasonPrivate          = "private"
	ReasonNotModelPack     = "not_modelpack"
	ReasonUnreachable      = "unreachable"
)

func withReason(e *httpx.Error, reason string, cause error) *httpx.Error {
	e.Details = map[string]string{"reason": reason}
	return e.Wrap(cause)
}

// Check reports whether reference names a ModelPack artifact. It reads the
// manifest only, so it is cheap enough to run when a model is saved. Errors
// are those of Inspect.
func (c *Client) Check(ctx context.Context, reference string) error {
	_, _, err := c.fetchManifest(ctx, reference)
	return err
}

// fetchManifest parses reference, reads its manifest and verifies that the
// artifact is a ModelPack model.
func (c *Client) fetchManifest(ctx context.Context, reference string) (*session, manifest, error) {
	ref, err := ParseReference(reference)
	if err != nil {
		return nil, manifest{}, withReason(httpx.Unprocessable("%v", err), ReasonInvalidReference,
			fmt.Errorf("%w: %w", ErrInvalidReference, err))
	}
	s := &session{http: c.http, ref: ref}

	raw, err := s.get(ctx, "manifests/"+ref.Ref, manifestAccept, manifestLimit)
	if err != nil {
		return nil, manifest{}, registryError(ref, "the manifest", err)
	}
	var m manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, manifest{}, withReason(
			httpx.Unprocessable("%s/%s:%s has no readable OCI manifest", ref.Host, ref.Repository, ref.Ref),
			ReasonNotModelPack, fmt.Errorf("%w: %w", ErrNotModelPack, err))
	}
	if m.Config.MediaType != mediaTypeModelConfig {
		return nil, manifest{}, withReason(
			httpx.Unprocessable("%s is not a ModelPack model; package the model with modctl", reference),
			ReasonNotModelPack, ErrNotModelPack)
	}
	return s, m, nil
}

// Inspect reads the artifact at reference. Errors are httpx errors whose
// messages say what to do about them and whose details.reason says why.
func (c *Client) Inspect(ctx context.Context, reference string) (Info, error) {
	s, m, err := c.fetchManifest(ctx, reference)
	if err != nil {
		return Info{}, err
	}
	ref := s.ref

	info := Info{Repository: path.Base(ref.Repository)}
	files := map[string]descriptor{}
	for _, l := range m.Layers {
		switch {
		case strings.HasPrefix(l.MediaType, weightConfigPrefix):
			p := l.Annotations[filepathAnnotation]
			// A model in a subdirectory of the artifact has its config.json
			// there; the shallowest copy of each file is the model's own.
			base := path.Base(p)
			if prev, ok := files[base]; !ok || depth(p) < depth(prev.Annotations[filepathAnnotation]) {
				files[base] = l
			}
		case strings.HasPrefix(l.MediaType, weightPrefix):
			info.WeightsBytes += l.Size
		}
	}

	var mc modelConfig
	if raw, err := s.get(ctx, "blobs/"+m.Config.Digest, "", fileLimit); err == nil {
		_ = json.Unmarshal(raw, &mc)
	}
	info.Name, info.Family = mc.Descriptor.Name, mc.Descriptor.Family
	info.ParamSize, info.Precision = mc.Config.ParamSize, mc.Config.Precision
	info.Reasoning = mc.Config.Capabilities.Reasoning

	// The files below refine the estimate; an artifact without them is
	// still usable, with a coarser recommendation.
	if d, ok := files["config.json"]; ok {
		if raw, err := s.get(ctx, "blobs/"+d.Digest, "", fileLimit); err == nil {
			var hc hfConfig
			if json.Unmarshal(raw, &hc) == nil {
				info.ModelType = hc.ModelType
				info.MaxContext, info.KVBytesPerToken = hc.text().maxContext(), hc.text().kvBytesPerToken()
			}
		}
	}
	template := c.chatTemplate(ctx, s, files)
	if strings.Contains(template, "<think>") {
		info.Reasoning = true
	}
	if strings.Contains(template, "<tool_call>") {
		info.ToolCalls = "json"
		if strings.Contains(template, "<function=") {
			info.ToolCalls = "xml"
		}
	}
	return info, nil
}

// chatTemplate returns chat_template.jinja, or the template embedded in
// tokenizer_config.json for models packaged before the separate file.
func (c *Client) chatTemplate(ctx context.Context, s *session, files map[string]descriptor) string {
	if d, ok := files["chat_template.jinja"]; ok {
		if raw, err := s.get(ctx, "blobs/"+d.Digest, "", fileLimit); err == nil {
			return string(raw)
		}
	}
	d, ok := files["tokenizer_config.json"]
	if !ok {
		return ""
	}
	raw, err := s.get(ctx, "blobs/"+d.Digest, "", fileLimit)
	if err != nil {
		return ""
	}
	var tc struct {
		ChatTemplate json.RawMessage `json:"chat_template"`
	}
	if json.Unmarshal(raw, &tc) != nil {
		return ""
	}
	// Either a string or a list of named templates.
	var one string
	if json.Unmarshal(tc.ChatTemplate, &one) == nil {
		return one
	}
	var named []struct {
		Template string `json:"template"`
	}
	_ = json.Unmarshal(tc.ChatTemplate, &named)
	var all strings.Builder
	for _, n := range named {
		all.WriteString(n.Template)
	}
	return all.String()
}

func depth(p string) int { return strings.Count(path.Clean(p), "/") }

func registryError(ref Reference, what string, err error) error {
	name := ref.Host + "/" + ref.Repository + ":" + ref.Ref
	switch {
	case errors.Is(err, ErrNotFound):
		return withReason(httpx.Unprocessable("%s does not exist in the registry; check the name and tag", name),
			ReasonNotFound, err)
	case errors.Is(err, ErrDenied):
		// Registries such as ghcr.io deny rather than 404 a missing
		// repository, since it might be a private one.
		return withReason(httpx.Unprocessable(
			"%s does not exist or is private; the addon reads public models only, so check the name or set memory and GPUs yourself", name),
			ReasonPrivate, err)
	default:
		cause := fmt.Errorf("%w: %w", ErrUnreachable, err)
		if _, ok := errors.AsType[tooLarge](err); ok {
			return withReason(httpx.Unprocessable("%s of %s is too large to inspect", what, name), ReasonUnreachable, cause)
		}
		return withReason(httpx.Unavailable("cannot reach the registry for %s: %v", name, err), ReasonUnreachable, cause)
	}
}

// hfConfig is the part of a Hugging Face config.json the estimate needs.
type hfConfig struct {
	ModelType              string      `json:"model_type"`
	MaxPositionEmbeddings  int         `json:"max_position_embeddings"`
	NumHiddenLayers        int         `json:"num_hidden_layers"`
	NumAttentionHeads      int         `json:"num_attention_heads"`
	NumKeyValueHeads       int         `json:"num_key_value_heads"`
	HeadDim                int         `json:"head_dim"`
	NumGlobalKeyValueHeads int         `json:"num_global_key_value_heads"`
	GlobalHeadDim          int         `json:"global_head_dim"`
	HiddenSize             int         `json:"hidden_size"`
	LayerTypes             []string    `json:"layer_types"`
	FullAttentionInterval  int         `json:"full_attention_interval"`
	KVLoraRank             int         `json:"kv_lora_rank"`
	QKRopeHeadDim          int         `json:"qk_rope_head_dim"`
	LoopConfig             *loopConfig `json:"loop_config"`
	TextConfig             *hfConfig   `json:"text_config"`
}

// loopConfig describes a looped transformer: layers [CoreStart, CoreEnd)
// run NumPasses times per token.
type loopConfig struct {
	CoreStart int `json:"core_start"`
	CoreEnd   int `json:"core_end"`
	NumPasses int `json:"num_passes"`
}

// text returns the language model's config: multimodal models nest it in
// text_config.
func (c hfConfig) text() hfConfig {
	if c.TextConfig != nil && c.TextConfig.NumHiddenLayers > 0 {
		return *c.TextConfig
	}
	return c
}

func (c hfConfig) maxContext() int { return c.MaxPositionEmbeddings }

// kvCacheDtypeBytes is a 16-bit KV cache, see the package doc.
const kvCacheDtypeBytes = 2

func (c hfConfig) kvBytesPerToken() int64 {
	global, local := c.cachedLayers()
	if global+local <= 0 {
		return 0
	}
	if c.KVLoraRank > 0 {
		return int64(global+local) * int64(c.KVLoraRank+c.QKRopeHeadDim) * kvCacheDtypeBytes
	}
	heads := c.NumKeyValueHeads
	if heads <= 0 {
		heads = c.NumAttentionHeads
	}
	headDim := c.HeadDim
	if headDim <= 0 && c.NumAttentionHeads > 0 {
		headDim = c.HiddenSize / c.NumAttentionHeads
	}
	if heads <= 0 || headDim <= 0 {
		return 0
	}
	// Gemma 4 gives its full attention layers wider heads than the sliding
	// window ones; without those fields every layer has the same shape.
	globalHeads, globalHeadDim := heads, headDim
	if c.NumGlobalKeyValueHeads > 0 {
		globalHeads = c.NumGlobalKeyValueHeads
	}
	if c.GlobalHeadDim > 0 {
		globalHeadDim = c.GlobalHeadDim
	}
	// Keys and values.
	return (int64(global)*int64(globalHeads)*int64(globalHeadDim) +
		int64(local)*int64(heads)*int64(headDim)) * 2 * kvCacheDtypeBytes
}

// cachedLayers counts the KV caches one token takes, split into those of
// full attention layers and of every other cached layer. Sliding window
// layers count in full, which overestimates for long contexts and errs
// toward more memory. A looped layer keeps one cache per pass, because each
// pass attends over that pass's own keys and values.
func (c hfConfig) cachedLayers() (global, local int) {
	if len(c.LayerTypes) > 0 {
		for i, t := range c.LayerTypes {
			switch {
			case !strings.Contains(t, "attention") || strings.Contains(t, "linear"):
			case t == "full_attention":
				global += c.passes(i)
			default:
				local += c.passes(i)
			}
		}
		return global, local
	}
	if c.FullAttentionInterval > 1 {
		return c.NumHiddenLayers / c.FullAttentionInterval, 0
	}
	for i := range c.NumHiddenLayers {
		global += c.passes(i)
	}
	return global, 0
}

// passes is how often layer i runs per token.
func (c hfConfig) passes(i int) int {
	if l := c.LoopConfig; l != nil && l.NumPasses > 1 && i >= l.CoreStart && i < l.CoreEnd {
		return l.NumPasses
	}
	return 1
}
