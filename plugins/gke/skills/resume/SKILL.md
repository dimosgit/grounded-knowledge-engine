---
description: Resume a named project from your Grounded Knowledge Engine (current focus, recent changes, next start, cited records).
argument-hint: "<project-id>"
disable-model-invocation: true
---

Resume the project with this explicit id: $ARGUMENTS

Call the GKE `kb.resume_project` tool with that `projectId`. Never guess the
project from similar names and never fall back to a global search: if the id is
missing or unknown, say so and stop. Summarise where the project stands and
what to do next, cite the supplied records, and end with the Evidence
confidence footer marked `N/A · Unscored`.
