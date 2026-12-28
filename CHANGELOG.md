# Changelog

## 0.2.0 — 2026-12-28

- Added **Extra high** as a DSH model-selector reasoning level inserted between High and Max for configured providers (`deepseek-official`, `deepseek-account`, `deepseek` by default).
- Extra high is implemented by wrapping the DSH LLM service methods (`resolveModelInfo`, `resolveCallConfig`, `prepareCall`, `stream`); provider adapters and DeepSeek packages are not modified.
- DeepSeek has no native high–max effort, so Extra high maps to `max` upstream by default; configurable with `extraHigh.mapTo`.
- Changed the default trigger from `high` to `extra-high`; High and Max no longer inject token-saver tools or guidance.
- Added `/token-saver status` information for the Extra high level and its upstream mapping.
- Added unit coverage for effort insertion, mapping, idempotence and restoration (39 tests total).

## 0.1.0 — 2026-12-28

- Initial release: `token_saver_run` / `token_saver_models` tools, `/token-saver` command, local Ollama, Qoder CN and WorkBuddy/CodeBuddy CLI backends, task-based auto routing, read-only worker constraints and sensitive-file protection.
