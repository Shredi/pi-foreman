# Repository review patterns

- **Gate without an audit** — A gate is added, loosened or removed without the [Loosening a gate](docs/orchestration-design.md#loosening-a-gate) steps. Identify what it protects and check other paths that share its state.
- **New config key** — A setting or compatibility switch is added without the owner's explicit approval and an update to the config-key pin. Check the [settings freeze](AGENTS.md) before accepting a new key.
- **Private data** — A public diff, commit message, fixture or PR image exposes credentials, personal paths, internal hosts, or employer or customer information. Apply the [public-repo rule](AGENTS.md#public-repo-rule).
- **Changed sent message** — A hook rewrites a message already sent to the model. Compare successive requests: the sent prefix stays byte-identical until compaction. Put a per-turn hint in a new message.
- **Windows assumption** — A path, shell or lock check assumes POSIX syntax or file semantics. Verify on Windows where behaviour depends on the platform.
- **Command-text parsing in guards** — New guard code parses command text to decide whether a call may run. Look for a Pi hook or a structured field instead; compare any claimed exception with the existing skip-only rule in [AGENTS.md](AGENTS.md).
