# Research notes

These documents record dated investigations, source snapshots, and hypotheses. They are not implementation specifications or a current feature backlog. The [usage guide](../usage.md), implementation, and [ADRs](../adr/) describe accepted behavior; later ADR revisions take precedence over earlier research recommendations.

| Topic | Scope and subsequent decisions |
| --- | --- |
| [Personal agent memory](personal-agent-memory.md) | Early memory design; review scheduling was superseded by ADR-0012's 2026-11-02 revision |
| [BM25 and hybrid retrieval](bm25-hybrid-retrieval.md) | Chinese tokenization and retrieval research from 2026-10-30; includes synthetic FTS5 examples, not a retrieval benchmark |
| [Memory system options](memory-system-options.md) | Dated comparison of external memory systems and migration tradeoffs; no replacement architecture has been accepted |
| [Alibaba Cloud Agent Memory](aliyun-agent-memory.md) | Distinguishes PolarDB for AI graph memory, the Mem0-compatible service, and Milvus AMS; domain fit and proposed association-retrieval experiments, with no cloud integration or migration performed |
| [Graph memory alternatives](graph-memory-alternatives.md) | November 5 follow-up prioritizes a Graphiti/Neo4j experiment beside existing Memory, with Hindsight as a comparison; earlier mechanism research and source-review limits are retained |
| [Context compaction](context-compaction.md) | Historical implementation research; current context behavior follows the [usage guide](../usage.md#models) and ADRs |
| [SnowLuma recovery](snowluma-recovery.md) | Sending and disconnection boundaries underlying ADR-0007 and ADR-0008 |
| [Social tool use](social-agent-tool-use-survey.md) | Historical comparison of resource access, tools, and skills; current apps and on-demand tool loading are documented in [Apps](../apps.md) and [ADR-0023](../adr/0023-load-seldom-used-tools-on-demand.md) |
| [Neuro-sama conversation style](neuro-sama-conversation-style.md) | Public evidence and hypothetical prompt experiments; examples are invented |
| [Aurabot anthropomorphism](aurabot-anthropomorphism.md) | Source-based behavior comparison; mechanisms and hypotheses do not demonstrate a measured improvement in human likeness |
| [QQ project feature gaps](qq-project-feature-gaps.md) | Historical comparison with qq-bridge and Aurabot; later gallery, unified apps ([ADR-0031](../adr/0031-unify-adapters-and-plugins-as-apps.md)), online-life, Discord, conditional rest watches, and conversation-policy work supersedes several gaps |
| [Koishi comparison](koishi-comparison.md) | Dated comparison of extension composition, configuration schemas, testing, platform abstractions, and operational boundaries; [ADR-0031](../adr/0031-unify-adapters-and-plugins-as-apps.md) later unified adapters and plugins as Apps |
| [Cordis plugin framework](cordis-plugin-framework.md) | Dated evaluation of Cordis 4.0.0-rc.12 against the former v2 plugin host; [ADR-0031](../adr/0031-unify-adapters-and-plugins-as-apps.md) subsequently replaced the v2 host with unified Apps (`apiVersion: 3`) while keeping host-managed drain and reload |
| [Agent TUI design references](agent-tui-design-references.md) | Design exploration; semantic themes, slash-command discovery, and conversation-first entries were subsequently implemented in the TUI |

Keep source dates, pinned revisions, inference boundaries, and reproducible synthetic examples. Do not include private deployment settings, actual account or group identifiers, credentials, private conversations, or links to ignored personal files. Local experiments and generated previews belong outside tracked research, for example under ignored `output/`.
