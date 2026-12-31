# Magpie

Requires Kiki's native provider v2, provider quota and managed-process APIs. Install this plugin and open **Magpie** in Settings. Local discovery runs on the Kiki server computer, not the computer displaying the panel. For an installed but stopped gateway, choose **启动 Magpie 网关并连接**. Only a gateway started by Kiki stops with the service. An existing desktop, tray, web or daemon instance stays running.

Local usage defaults to attribution as Kiki. Choose anonymous access or a gateway key instead if needed. A remote connection needs a trusted HTTPS URL and a new gateway key. A reverse-proxy prefix is supported. A read-only key can show quotas without enabling inference. Gateway usage covers all clients during the displayed period; it is separate from Kiki session usage.

Models without a confirmed interface or context limit remain in Settings. Choose an interface and enter the missing context in tokens. Choices are saved per gateway and exact model ID. Routing groups send the alias, not a selected member. Magpie may translate a request when the selected member speaks another protocol.

## Calling the same panel actions from a terminal

From the installed plugin directory, pipe the local service descriptor directly into the client. It contains a Kiki owner token. For a different space pass `--home` to `kiki serve`.

```sh
magpie_panel() { kiki serve --query --json | node lib/cli.mjs "$@"; }
magpie_panel status
magpie_panel discover
magpie_panel test
magpie_panel connect
magpie_panel refresh
magpie_panel usage
magpie_panel route --session SESSION_ID
```

`start` attaches or starts locally. `connect --auth anonymous` selects anonymous access. For a key stored in an environment variable, use `connect --auth key --key-env GATEWAY_KEY` locally or `connect --url https://gateway.example.com --key-env GATEWAY_KEY` remotely. `test` accepts the same options without saving. Use `override --source SOURCE --model provider/model --protocol google-genai --context 131072` with `details.source` and an ID from `details.items`; omit protocol and context to clear that override. `disconnect` removes the Kiki binding.
