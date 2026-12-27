# Music Label: shared records and the assistant

Off by default. The records and the rule for who sees what live in AION Data
(`docs/architecture/music-label.md` there, migration 0025). Runtime signs the
person in, names them to the database and checks input. Nothing here
distributes music, signs an agreement or moves money.

## Turn on shared records

1. Upgrade the database to a Data version that includes 0025.
2. Runtime needs `AION_AUTH_MODE=required` and `AION_MUSIC_LABEL_ENABLED=true`.
3. An administrator adds each person with the migration login. The SQL is in the
   Data document. `restricted` is what opens agreements and earnings.

Only signed-in `operator` principals with the `invoke` role are accepted. Agent
and service credentials are refused even if someone adds them as members.

**Command Center signs in to Runtime as one principal.** Until people have their
own sign-in, everyone who can open Command Center has the same access, so
`restricted` for that principal opens agreements and money to all of them.

## Connect an agent

`AION_LABEL_AGENTS` is a JSON list. Each agent must answer OpenAI-style
`POST /v1/chat/completions`.

```json
[
  {"id":"ollama","name":"Ollama","kind":"local-model","tenantIds":["<tenant>"],
   "baseUrl":"http://127.0.0.1:11434/v1","model":"<model>","dataStaysLocal":true},
  {"id":"hermes","name":"Hermes","kind":"hermes","tenantIds":["<tenant>"],
   "baseUrl":"http://127.0.0.1:8642/v1","model":"hermes-agent","apiKeyEnv":"LABEL_HERMES_KEY",
   "dataStaysLocal":true,"toolsOff":true},
  {"id":"openclaw","name":"OpenClaw","kind":"openclaw","tenantIds":["<tenant>"],
   "baseUrl":"http://127.0.0.1:18789/v1","model":"openclaw/<agent id>","apiKeyEnv":"LABEL_OPENCLAW_KEY",
   "dataStaysLocal":true,"toolsOff":true}
]
```

`kind` is `ian`, `local-model`, `hermes`, `openclaw` or `custom`. IAN has no
service yet; when it does, it is one more entry here. Keys stay in their own
environment variables and are named by `apiKeyEnv`.

What Runtime checks: the address dialled is loopback or private (also after the
name is looked up), redirects are not followed, there is no retry and no switch
to another agent.

What Runtime cannot check, so you state it:

- `dataStaysLocal`: the agent itself runs on a model you control. Hermes and
  OpenClaw can both be set to use a public model. Don't state this if they are.
- `toolsOff`: the agent has no terminal, files, browser or messaging. Both products
  run these requests as a normal agent with its usual tools, and label text could
  contain instructions. Use a separate profile or agent with tools disabled.

Set-up pages: [Hermes API server](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server),
[OpenClaw chat completions](https://docs.openclaw.ai/gateway/openai-http-api).

## What an agent is shown

Artist names, release titles, dates, states, track titles and tasks. Never
agreements, earnings, writers, task owners or notes, whoever is asking. It can
answer and nothing else.

Runtime logs who asked which agent and whether it answered, not the words. These
questions are not Execution Objects and are not written to the audit history.
