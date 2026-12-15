# Dashboard pages

The **Overview** page shows what is deployed, the traffic of the last 24 hours, the endpoint URL and
snippets to try it, and says what to do next until something is set up.

![Overview page of the addon](images/overview.png)

On **Placement**, drag a model onto a node (or use + on the node) and press **Apply**. A node that
cannot take the model says why. Lines from the gateway at the top show which nodes serve traffic:
solid once a deployment is ready, dashed while it starts. A node may also say that a model removed
from it may still be downloading, which keeps that model off it for a while
(see [deployments.md](deployments.md)); **Clear** on that line says the node is done and lets the
model go back at once.

Only admins create and edit models, change the placement and open Settings. Playground and API keys
are open to the users the access policy allows (see [access.md](access.md)).

## Playground

Users with access can chat with any ready model or `auto` on the Playground page, without an API
key. A Chat | Decision switch (`?mode=decision`) sends decision requests to models
that serve decisions instead. Each mode routes like its public endpoint (`/v1/chat/completions` or
`/v1/systemone`) and counts against the user's limit.
Each reply shows its time, time to first token and tokens per second, and "Copy as curl" turns the
conversation into a request for the public endpoint.

A model's thinking shows above its answer and folds away once the answer starts. It comes from the
`reasoning` (or `reasoning_content`) field of an engine with a reasoning parser, or from a
`<think>...</think>` block in the reply, and is never sent back to the model. Switching off "Think
before answering" sends `chat_template_kwargs: {"enable_thinking": false}`, which Qwen3 and other
models with a thinking mode honor.

## Usage

The Usage page shows requests, tokens, error rate, time to first token and output speed for the
last 24 hours, 7 days or 30 days, per source (API keys or Playground), API key, model, node or
(admins only) user. Output speed is completion tokens over total request time, so it includes
prompt processing. Users who are not admins only see their own requests.

How requests are recorded and tokens counted is in [api.md](api.md#usage-records).
