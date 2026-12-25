# Miravo Wiki

Architecture reference for contributors and agents: what each component does, its modules, invariants, extension points and common pitfalls. User-facing behavior, flags and per-model detail live in the public docs (https://miravo.litmus.io/docs); these pages link there instead of duplicating that detail.

| File                                                                                   | Domain                                                                                         |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [`01-core-engine.md`](01-core-engine.md)                                               | Engine, scheduler tick pipeline, generators, serial lines, plant flows and lot tracking, persistence.              |
| [`02-mqtt-adapter.md`](02-mqtt-adapter.md)                                             | MQTT adapter: delta-driven publish, retain/tombstones, backpressure.                           |
| [`03-opcua-adapter.md`](03-opcua-adapter.md)                                           | OPC UA address space, write path, lifecycle.                                                   |
| [`04-cli.md`](04-cli.md)                                                               | CLI structure, start/detach/shutdown flow, Console and Litmus Edge integration notes, release. |
| [`05-builtin-asset-models-and-templates.md`](05-builtin-asset-models-and-templates.md) | Built-in content index and content conventions.                                                |
| [`06-admin-http-server.md`](06-admin-http-server.md)                                   | Admin routes, auth, WebSocket runtime sync.                                                    |
| [`07-protocol-adapter-timestamps.md`](07-protocol-adapter-timestamps.md)               | Shared OPC UA and MQTT timestamp mode: sim-anchored or wall-clock UTC.                         |
| [`08-web-deployment.md`](08-web-deployment.md)                                         | `packages/web` Cloudflare Pages deploy workflow, docs-page links.                        |
| [`09-modbus-adapter.md`](09-modbus-adapter.md)                                         | Modbus register allocation, framing, exception policy.                                         |
| [`11-sparkplug-adapter.md`](11-sparkplug-adapter.md) | Sparkplug B Edge Node, MQTT session, commands and UTC timestamps. |
| [`12-s7-adapter.md`](12-s7-adapter.md) | Classic S7 native server, durable DB allocation and validated writes. |
| [`13-floor.md`](13-floor.md) | Floors: the seven hand-built console floors, the display, flow and pipe data every template declares, and connections. |
| [`diagrams/`](diagrams/README.md)                                                      | Mermaid diagrams per domain.                                                                   |

Update the relevant page and diagram in the same change that alters behavior. Keep pages architecture-level: no per-PR history, no exhaustive flag lists.
