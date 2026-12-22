# Send GKE telemetry to Dash0

GKE exports traces and metrics over standard OTLP/HTTP, so any OpenTelemetry
backend works. This page shows the settings for [Dash0](https://www.dash0.com).
GKE is not affiliated with Dash0. Telemetry is off unless you turn it on, and it
never carries questions, answers, note text, paths or project ids (see
[what is exported](../../tools/kb-mcp-server/README.md#traces-and-metrics-with-opentelemetry-opt-in)).

## 1. Get an endpoint and a token

In Dash0, open **Organization Settings**:

- **Endpoints**: copy the OTLP via HTTP URL for your region, for example
  `https://ingress.<region>.<cloud>.dash0.com`.
- **Auth Tokens**: create a token with **Ingest** permission only.

Keep the token out of the repository, shell history and MCP config files that
you share. A private file works well:

```sh
mkdir -p ~/.config/dash0
printf 'export DASH0_AUTH_TOKEN=%s\n' '<paste token>' > ~/.config/dash0/env
chmod 600 ~/.config/dash0/env
```

## 2. Set the variables

```sh
. ~/.config/dash0/env
export GKE_OTEL=1
export OTEL_EXPORTER_OTLP_ENDPOINT="https://ingress.<region>.<cloud>.dash0.com"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${DASH0_AUTH_TOKEN}"
```

The header value is URL-encoded (`%20` is the space after `Bearer`). To send to
a Dash0 dataset other than `default`, append `,Dash0-Dataset=<name>`.
`OTEL_SERVICE_NAME` overrides the service name; GKE uses `gke-mcp` for the
server and `gke-eval` for the evaluators.

## 3. Send something

Run an evaluation; it exports one `gke.eval.run` span, one `gke.eval.case` span
per case and the `gke.eval.cases` counter:

```sh
npm run eval:demo -- --backend sqlite
```

For live traffic, start the MCP server from the same shell (or put the same
variables in the MCP client's local `env` block) and ask a few questions. Each
tool call becomes a `tools/call kb.answer_and_capture` span with `gke.answer`
and `gke.capture` children.

The startup line `OpenTelemetry traces and metrics enabled (OTLP/HTTP)` confirms
that both signals are on. It never prints the endpoint or headers.

## 4. What to chart

| Question                            | Where to look                                                                                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| How fast are answers?               | `gke.stage.duration` histogram by `gke.stage` (retrieval, synthesis, capture)                                                                        |
| How often does GKE decline?         | `gke.answers` counter, split by `abstained` and `confidence`                                                                                         |
| Is retrieval quality slipping?      | gauges `gke.eval.right_answer_rate`, `gke.eval.wrong_answer_rate`, `gke.eval.confident_wrong_rate`, `gke.eval.recall_at_k`, `gke.eval.top1_accuracy` |
| Which kind of question fails?       | `gke.eval.cases` counter by `gke.eval.category`, `gke.eval.confident_wrong` and `gke.eval.label`                                                     |
| Are answers slower than the target? | `gke.slo.breaches` counter                                                                                                                           |

`GKE_EVAL_LABEL=<slug>` (lowercase letters, digits and hyphens) tags every eval
span and counter, so runs over different corpora or settings can be compared
side by side. Case ids are attached only with `GKE_OTEL_EVAL_CASE_IDS=1`,
because they can name private topics.

`GKE_EVAL_VARIANT=<slug>` adds `gke.eval.variant` for the engine version or
setting under test. Give each run its own, for example `before` and `after`,
and split `gke.eval.right_answer_rate` by it to see what a change did.
`scripts/eval-corpora/run-eval.sh` sets both from its arguments. A dashboard
shows a trend; whether a change passes is decided by the floors in the
repository (`npm run eval:golden`).

## Troubleshooting

- **Nothing arrives.** Check that `GKE_OTEL=1` is set and that the endpoint is
  the HTTP one (port 4318 style URL), not gRPC. An invalid URL disables the
  signal and is reported once at startup.
- **401 or 403.** The token lacks Ingest permission or the header is not
  URL-encoded.
- **Metrics arrive late.** Metrics are exported every
  `OTEL_METRIC_EXPORT_INTERVAL` ms (default 60000) and on shutdown; short runs
  send them at exit.
