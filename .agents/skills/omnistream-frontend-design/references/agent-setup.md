# Agent Setup and Handoff

Use this file with `SKILL.md` when installing the OmniStream frontend guidance into an agent.

## Single-folder handoff

The portable kit is this whole directory:

```text
.agents/skills/omnistream-frontend-design/
  SKILL.md
  references/
    theme-and-motion.md
    component-playbook.md
    agent-setup.md
```

Zip or copy the directory intact. Keep relative paths. In a coding agent, open the repository and ask it to read all four paths before work. If an agent does not auto-discover `.agents/skills`, explicitly attach/paste the files or install the skill using that agent's documented skill workflow.

## 21st.dev MCP: generic streamable HTTP pattern

Use the 21st.dev setup page for the selected client because client config formats vary. The general connection details are endpoint `https://21st.dev/api/mcp` and an API key in an `x-api-key` header for generic clients. Cursor, Codex, Claude, OpenCode, and Devin may expose different setup UIs/config formats; prefer the per-client current official instructions or a first-party connector.

Keep secrets private:

- Store the key in the agent's secret manager or local, untracked user config.
- Never put a literal key in project `.mcp.json`, `AGENTS.md`, a skill, prompt, tracked `.env`, frontend source, or issue/chat history.
- For machine-readable config, use the client's secret/environment-variable interpolation feature if it is supported. Do not assume `${ENV_VAR}` substitution works in every MCP client.
- Restart/reload the MCP client and verify it can list/search components without exposing the key in output.
- If a key has been pasted into a chat or shared config, revoke/rotate it in 21st.dev before continuing.

## Typical client setup sequence

1. Open the agent's MCP/tools settings and add the 21st.dev MCP using its official setup page for that exact client.
2. Authenticate through the supported OAuth/login flow or enter the API key privately in the UI/config as directed.
3. Confirm a safe read-only component search works.
4. Ask the agent to inspect a candidate component before adding code or dependencies.
5. Keep this repo skill available to the agent and specify the target screen and scope.

## Hallmark setup

Hallmark is an agent skill workflow, not a component package. Its official site currently documents global installation with `npx skills add nutlope/hallmark -g`; agent-specific installation uses `--agent <name>`. Check the current instructions and target agent before installing. Ask Hallmark to redesign the existing `client/` app, not to create a new standalone site. Follow its output with the OmniStream skill, preserve behavior, review all generated files, then build and preview.

## React Bits setup

React Bits offers public copy/install paths and separately gated Pro tooling. Check the selected component's current official install variant. This repo is JavaScript + React + Vite + Tailwind 4, so choose a compatible JavaScript/Tailwind or CSS version and adapt it. Do not install Pro registries or add a private key unless the user intentionally has that license and configures it locally.

## Motion and Anime.js setup

Neither package is currently part of the frontend dependencies. First prefer CSS transitions where sufficient. If installing one library, verify official current docs, explain why CSS is insufficient, add only one animation engine for a given interaction, and verify production build, reduced-motion behavior, cleanup, and browser runtime. Motion public package: `motion`; Anime.js package: `animejs`.
