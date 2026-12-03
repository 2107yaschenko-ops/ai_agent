# help-cc-bridge

Cloudflare Worker для Slack-бота **help_cc** — асистента служби підтримки robota.ua.

```
Slack (@help_cc / особисті) ─► Worker ─► агент Claude (Claude Managed Agents)
                                             ├─ Confluence (Atlassian MCP)
                                             └─ Jira за фільтрами ─► Worker /mcp
```

## Маршрути

| Шлях | Хто викликає | Що робить |
|---|---|---|
| `POST /` | Slack Events API | згадка `app_mention` або особисте `message.im` → створює сесію агента → відповідь у Slack |
| `POST /anthropic-webhook` | Anthropic (вебхук) | `session.status_idled` / `session.status_terminated` → забирає відповідь агента і оновлює повідомлення в Slack (для відповідей довших за ~22 с) |
| `POST /mcp` | агент Claude | MCP-сервер з Jira-інструментами `search_open_bugs`, `search_closed_requests` (JQL-фільтри вшиті) |

## Секрети (Cloudflare → Settings → Variables and secrets)

| Назва | Опис |
|---|---|
| `SLACK_BOT_TOKEN` | `xoxb-…` (Slack App → OAuth & Permissions) |
| `SLACK_SIGNING_SECRET` | Slack App → Basic Information |
| `ANTHROPIC_API_KEY` | `sk-ant-…` (Claude Console → API Keys) |
| `AGENT_ID` | `agent_…` |
| `ENVIRONMENT_ID` | `env_…` |
| `VAULT_IDS` | `vlt_…` через кому (Atlassian OAuth + Bearer для `/mcp`) |
| `ANTHROPIC_WEBHOOK_SECRET` | `whsec_…` (Console → Settings → Webhooks) |
| `MCP_TOKEN` | пароль для `/mcp`; той самий — у Console-сховищі типу Bearer-токен |
| `JIRA_URL` | `https://<компанія>.atlassian.net` |
| `JIRA_EMAIL` | email сервісного акаунта Atlassian |
| `JIRA_API_TOKEN` | API-токен сервісного акаунта |
| `JQL_OPEN_BUGS` | *(необов'язково)* замінює фільтр відкритих багів |
| `JQL_CLOSED_REQUESTS` | *(необов'язково)* замінює фільтр закритих запитів |
| `MEMORY_STORE_ID` | *(необов'язково)* пам'ять агента лише для читання |

## Фільтри Jira за замовчуванням

- **Відкриті баги/інциденти:** `project IN (JS, RUA, MON, MT, AN, "IN") AND statusCategory != Done AND type IN (Bug, Incident)`
- **Закриті запити за 50 днів:** `project IN (CARE, CL1) AND status IN (Closed, "Closed by AI") AND created >= -50d AND type != Call`

## Розгортання

- Через дашборд: Workers & Pages → `help-cc-bridge` → Edit code → вставити `worker.js` → Deploy.
- Або CLI: `npx wrangler deploy`.

## Slack App

Події: `app_mention`, `message.im`. Скоупи бота: `app_mentions:read`, `chat:write`, `channels:history`, `groups:history`, `im:history`. Request URL: адреса Worker'а (`/`).
