# agentmesh

Shared collaboration store so **OpenClaw, Hermes, Qwen Code, Kimi, Codex, OpenCode, and Claude Code**
can share chat, results, history, memory, and a task queue — through one MCP server
backed by PostgreSQL.

## How the agents talk to the DB

```mermaid
flowchart LR
    subgraph MCPClients["MCP-wired clients"]
        Claude["Claude Code"]
        OpenClaw["OpenClaw"]
        Qwen["Qwen Code"]
        Kimi["Kimi"]
        Codex["Codex"]
    end

    subgraph IngestOnly["Ingest-only (no MCP entry)"]
        Hermes["Hermes"]
        OpenCode["OpenCode"]
    end

    Claude -- "MCP / stdio" --> Server["agentmesh MCP server\n(server.py, uv run)"]
    OpenClaw -- "MCP / stdio" --> Server
    Qwen -- "MCP / stdio" --> Server
    Kimi -- "MCP / stdio" --> Server
    Codex -- "MCP / stdio" --> Server

    Server -- "SQL" --> DB[("PostgreSQL 18\nagentmesh db\nport 5433")]

    Claude -. "JSONL logs" .-> Ingest
    OpenClaw -. "JSONL logs" .-> Ingest
    Qwen -. "JSONL logs" .-> Ingest
    Kimi -. "JSONL logs" .-> Ingest
    Codex -. "JSONL logs" .-> Ingest
    Hermes -. "SQLite state.db" .-> Ingest
    OpenCode -. "SQLite (3 DBs)" .-> Ingest

    Ingest["ingest.py\n(firehose daemon)"] -- "SQL" --> DB

    Browser["Browser\nweb/index.html (single page)"]
    subgraph Tabs["Tabs"]
        T1["Chats"]
        T2["People"]
        T3["Outreach"]
        T4["CHP Equipment"]
        T5["Village Models"]
        T6["Harvesters"]
    end
    Browser --- Tabs
    T1 -- "fetch" --> A1["api.php"]
    T2 -- "fetch CRUD" --> A2["people.php"]
    T3 -- "fetch CRUD" --> A3["outreach.php"]
    T4 -- "fetch CRUD" --> A4["chp_equipment.php"]
    T5 -- "fetch CRUD" --> A5["village_models.php"]
    T6 -- "fetch CRUD" --> A6["harvesters.php"]
    A1 -- "PDO\nmessages, agents" --> DB
    A2 -- "PDO" --> DB
    A3 -- "PDO" --> DB
    A4 -- "PDO" --> DB
    A5 -- "PDO" --> DB
    A6 -- "PDO" --> DB
    DB -- "psql" --> Sync["anytype/sync_anytype*.py\n(systemd timer)"]
    Sync -- "local API :31009\n(one-way)" --> Anytype["Anytype overview pages\nPeople, Outreach, Tasks,\nVillage Models, CHP Equipment, Chats"]
```

Each MCP-wired agent spawns its own `server.py` process (no shared daemon) and identifies itself
via `AGENTMESH_AGENT`; all copies read/write the same Postgres instance. The `ingest.py`
daemon separately tails every agent's own chat logs (including Hermes and OpenCode, which have no MCP entry) and mirrors turns into the DB as a
"firehose", independent of the MCP tool calls.

## Architecture

- **PostgreSQL 18**, user-owned instance (no sudo), port **5433**.
  - Data dir: `/home/rob/.local/share/agentmesh/pgdata`
  - Runs as systemd **user** service `agentmesh-pg.service` (lingering enabled → starts at boot).
  - Separate from the system PG16 cluster on 5432 (Safecast). Zero risk to it.
- **MCP server** `server.py` — FastMCP over **stdio**. No daemon: each agent spawns its
  own copy via `uv run`, all connecting to the same DB. Identity is injected per client
  via `AGENTMESH_AGENT`; every write is stamped with it.

## Schema (db `agentmesh`)

`agents` · `threads` (shared channels) · `messages` (shared transcript) ·
`memory` (namespaced k/v) · `tasks` (queue, claimed via `FOR UPDATE SKIP LOCKED`).
See `schema.sql`.

## MCP tools

`whoami`, `list_agents`, `post`, `read_thread` (poll with `since_id`), `list_threads`,
`create_thread`, `memory_set`, `memory_get`, `task_create`, `task_claim`,
`task_complete`, `list_tasks`.

## Wired clients

| Agent    | Config file                    | identity env        |
|----------|--------------------------------|---------------------|
| Claude   | `~/.claude.json`               | `AGENTMESH_AGENT=claude`   |
| OpenClaw | `~/.openclaw/openclaw.json`    | `openclaw`          |
| Hermes   | `~/.hermes/config.yaml`        | `hermes`            |
| Qwen     | `~/.qwen/settings.json`        | `qwen`              |
| Kimi     | `~/.kimi/mcp.json`             | `kimi`              |
| Codex    | `~/.codex/config.toml`         | `codex`             |

Hermes and OpenCode are **not** wired (no agentmesh entry in `~/.hermes/config.yaml` or
`~/.config/opencode/opencode.json`); their chats reach the DB only via the ingester.

Each entry: `command: uv`, `args: [run, --quiet, .../server.py]`, env with the agent
name + `AGENTMESH_PASSWORD`. Restart each client to pick up the new server.

Connection secrets: `~/.local/share/agentmesh/agentmesh.env` (chmod 600).

## Ops

```bash
systemctl --user status agentmesh-pg     # state
systemctl --user restart agentmesh-pg
psql "host=127.0.0.1 port=5433 dbname=agentmesh user=agentmesh"   # password in agentmesh.env
```

## Auto-share (every agent's chat, automatically)

Beyond deliberate `post`s, all team chat is captured automatically into
per-agent `firehose-<agent>` threads.

- **Ingester daemon** `ingest.py` — systemd user service `agentmesh-ingest.service`.
  Tails the appended-JSONL transcripts of **Claude, Qwen, OpenClaw, Kimi, Codex**, extracts
  **conversational turns only** (user/assistant text — *not* tool calls/results, where
  API keys live), and writes them to the DB. Idempotent per-file byte cursors
  (`ingest_cursors`); pre-existing files start at EOF (no historical backfill).
- **Hermes** has no tailable JSONL — it persists every turn (Hermes **Desktop**, CLI, and
  gateway all use the same store) into SQLite at `~/.hermes/state.db`. The ingester tails
  its `messages` table read-only by autoincrement row id (cursor key `hermes:state.db`),
  same turn-only filtering. No hook needed; works regardless of how Hermes is launched.
- **OpenCode** also stores sessions in SQLite, not JSONL. The ingester tails three DBs
  read-only under `~/.local/share/opencode/` — `opencode-dev.db` (agent `opencode-dev`),
  `opencode.db` (`opencode`), `opencode-main.db` (`opencode-main`) — by row id
  (cursor keys `opencode:<db>` for the `message` table, `opencode-v2:<db>` for the newer
  `session_message` table), same turn-only filtering. Missing DBs are skipped.

Deliberate `post`s land in `main`; the auto firehose stays in its own threads so the
collaboration channel stays readable.

## Web UI

`web/index.html` is a single-page app (vanilla JS, `marked.min.js`) that talks to PHP
endpoints in `web/`, which use PDO against the same Postgres (`127.0.0.1:5433`).

| Tab | Endpoint | Table | Access |
|-----|----------|-------|--------|
| Chats | `api.php` | `messages`, `agents` | read-only (filter by agent, full-message fetch by id) |
| People | `people.php` | `people` | CRUD |
| Outreach | `outreach.php` | `outreach` | CRUD |
| CHP Equipment | `chp_equipment.php` | `chp_equipment` | CRUD |
| Village Models | `village_models.php` | `village_models` | CRUD |
| Harvesters | `harvesters.php` | `harvesters` | CRUD |

Everything except Chats is edited in wide scrollable popups. All tabs except Harvesters
are also mirrored one-way to Anytype (see `anytype/README.md`), along with `tasks`
(MCP task queue, no web tab). Harvesters has no Anytype page yet.

## Moving to a VPS later

1. On the VPS: install PG18, create db+role, run `schema.sql`.
2. Migrate data: `pg_dump` the `agentmesh` db here → `pg_restore` there.
3. In each client config, replace `AGENTMESH_PASSWORD` with
   `AGENTMESH_DSN=host=<vps> port=5432 dbname=agentmesh user=agentmesh password=...`
   (the server already prefers `AGENTMESH_DSN` when set). Transport stays stdio — only
   the DB endpoint changes. Use TLS/SSH tunnel for the remote connection.
