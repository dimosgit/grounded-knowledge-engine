---
description: Ask your Grounded Knowledge Engine a question and get a cited answer from your own Markdown knowledge base.
argument-hint: "<question>"
disable-model-invocation: true
---

Answer this question from the user's knowledge base: $ARGUMENTS

Follow the grounded-knowledge-workflow skill. Call the GKE `kb.answer_and_capture`
tool exactly once with `responseMode: auto`, `responseFormat: compact` and
`captureStrategy: auto`; do not search first. Return the answer with the
Evidence confidence footer (score out of 100, label, rationale and
workspace-relative `path:line` citations), the capture status and the token
summary. If no GKE tools are available, say the GKE MCP server is not connected
and point to the plugin's README; never answer as if the KB had been checked.
