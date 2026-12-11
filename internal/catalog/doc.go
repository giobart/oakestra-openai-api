// Package catalog lists the models the Models page offers to add with one
// click. It reads them live from a GitHub repository laid out like
// oakestra-modelpack-models, so a model added there shows up here without a
// release of this addon, and fills in what the files do not say (size,
// context, memory) from the model's registry through an Enricher.
//
// Repository facts the client relies on:
//   - Every model is one file models/<name>.yaml with name, version, title,
//     description, license, an optional task and source.repo (a Hugging Face
//     repository). Task "chat" (or none) becomes the chat capability and
//     "decision" the decisions capability; any other task is skipped until
//     it is mapped here. No file declares an embedding task yet; once one
//     does, mapping it to the embeddings capability is all it needs.
//   - CI pushes each file as ghcr.io/<owner>/models/<name>:<version>, where
//     owner is the repository owner. A file merged before its build finished
//     has no artifact yet; the Enricher reports that as not found and the
//     entry is left out rather than offered and then failing to deploy.
//   - The directory is listed with GitHub's contents API, which allows 60
//     unauthenticated requests an hour per IP. The list is therefore cached
//     (an hour by default), one listing costs one API request, and the files
//     come from their download_url on raw.githubusercontent.com, which that
//     limit does not cover. When a refresh fails, the last good list is
//     served.
package catalog
