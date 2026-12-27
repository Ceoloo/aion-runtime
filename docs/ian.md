# IAN: connect a model

Off by default. This gives IAN, and the agents people make in Command Center's
Agents app, one way to ask a model. It answers and does nothing else: no tools,
no storage, no commands. Work an answer suggests is submitted by a person through
`/v1/commands`, with the usual policy and approvals.

1. Set `AION_AUTH_MODE=required` and `AION_IAN_ENABLED=true`.
2. List the models in `AION_IAN_MODELS`. The first one is IAN's default.

```json
[{"id":"home","name":"Home model","kind":"local-model","tenantIds":["<tenant>"],
  "baseUrl":"http://127.0.0.1:11434/v1","model":"<model>","dataStaysLocal":true}]
```

The settings and the local-only address rule are the same as for the label's
agents: see [Connect an agent](music-label.md#connect-an-agent). Hermes, OpenClaw
and other agents also need `"toolsOff": true`.

Only signed-in `operator` principals with the `invoke` role may ask. Two questions
run at a time. Logs hold who asked which model and whether it answered, never the
words. Questions are not Execution Objects and are not in the audit history.
