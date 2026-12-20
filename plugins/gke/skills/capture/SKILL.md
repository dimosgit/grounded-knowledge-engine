---
description: Save a durable finding into your Grounded Knowledge Engine, updating the record that already owns the subject.
argument-hint: "<finding to keep> [--project <project-id>]"
disable-model-invocation: true
---

Retain this finding in the user's knowledge base: $ARGUMENTS

Follow the "Retain automatically, update first" rules of the
grounded-knowledge-workflow skill. Make one GKE `kb.answer_and_capture` call with
`captureStrategy: auto` and `noteBody` set to the concise finding; add
`projectId` when the user named a project. Never store secrets, credentials or
transient chat. End with exactly one line: `KB: updated <path>`,
`KB: created <path>` or `KB: no capture (<reason>)`. If the server reports that
writes are disabled, say so and mention the plugin's "Allow capture" option.
