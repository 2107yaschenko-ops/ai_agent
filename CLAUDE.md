# help_cc — контекст і план для Claude Code

Відповідай українською, коротко, покроково: що клацнути / яку команду запустити.

## Що це
Slack-бот `help_cc` для служби підтримки robota.ua:
Slack → Cloudflare Worker `help-cc-bridge` (`worker.js`) → агент Claude (Managed Agents) → відповідь у Slack.
Агент шукає в Confluence (простір `roboton202`, сайт `https://rabota.atlassian.net`) через Atlassian MCP
і в Jira через MCP-сервер цього ж воркера (`/mcp`, JQL-фільтри вшиті). Деталі — у `README.md`.

## Файли
- `worker.js` — увесь код воркера (bridge v3). Маршрути: `/` (Slack), `/anthropic-webhook`, `/mcp`.
- `wrangler.toml` — конфіг деплою (`name = "help-cc-bridge"`).
- Секрети НІКОЛИ не комітити (`.dev.vars`, `.env` в `.gitignore`).

## Статус (03.12.2026)
- ✅ Slack App `help_cc` налаштований, Request URL `https://help-cc-bridge.development-backend.workers.dev/` (Verified).
- ✅ Воркер існує, є секрети `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`. Код v3 ще треба задеплоїти.
- ⏳ Від ІТ: сервісний акаунт Atlassian (читання `roboton202` + Jira JS, RUA, MON, MT, AN, IN, CARE, CL1) і його API-токен.
- ⏳ Claude Console: сховища, середовище, агент, API-ключ, вебхук.

## План (по порядку)
1. **Деплой коду**
   `npx wrangler login` → `npx wrangler deploy`
2. **Claude Console** (вручну в браузері, Claude Code лише підказує)
   1. Сховище Atlassian MCP (OAuth, вхід під сервісним акаунтом) → `vlt_…`
   2. Сховище «Jira фільтри»: Bearer-токен, URL `https://help-cc-bridge.development-backend.workers.dev/mcp`, токен = MCP_TOKEN → `vlt_…`
   3. Середовище `help-cc` (Обмежено + дозволити MCP) → `env_…`
   4. Агент `help_cc` (Sonnet, інструкції — нижче; Confluence тільки читання; Jira в Atlassian MCP вимкнено; обидва інструменти `/mcp` увімкнені; ніде ✋) → `agent_…`
   5. API Keys → `sk-ant-…`; Webhooks → `…/anthropic-webhook`, події `session.status_idled`, `session.status_terminated` → `whsec_…`
   6. Баланс + тест у «Сесіях»
3. **Секрети в Cloudflare** — кожен командою `npx wrangler secret put НАЗВА`:
   `ANTHROPIC_API_KEY`, `AGENT_ID`, `ENVIRONMENT_ID`, `VAULT_IDS` (два vlt через кому),
   `ANTHROPIC_WEBHOOK_SECRET`, `JIRA_URL` (= `https://rabota.atlassian.net`), `JIRA_EMAIL`, `JIRA_API_TOKEN`, `MCP_TOKEN`.
   `MCP_TOKEN` згенерувати: `openssl rand -hex 32`.
4. **Перевірка**
   - `/mcp`: `curl -s -X POST https://help-cc-bridge.development-backend.workers.dev/mcp -H "Authorization: Bearer $MCP_TOKEN" -H "content-type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_open_bugs","arguments":{"query":"вакансія"}}}'`
   - Slack: тегнути `@help_cc` з питанням → «🔎 Шукаю відповідь…» → відповідь.
   - Логи: `npx wrangler tail`; сесії агента — Console → «Сесії».

## Інструкції агента (для Console)
```
Ти — help_cc, асистент співробітників служби підтримки robota.ua у Slack.

ДЖЕРЕЛА:
1. Confluence (сайт rabota.atlassian.net), простір roboton202 — регламенти роботи СС1 і правила користування сайтом robota.ua (для пошукачів і роботодавців). Шукай тільки в цьому просторі (у CQL: space = "roboton202").
2. search_open_bugs — відкриті баги та інциденти в Jira.
3. search_closed_requests — закриті звернення клієнтів за останні 50 днів з рішеннями.

ЯК ПРАЦЮВАТИ:
- Обери потрібні джерела за змістом питання:
  • «як працює / які правила / що робити» → Confluence;
  • «не працює / помилка / збій / чи є баг» → search_open_bugs (+ Confluence за потреби);
  • «як вирішували / був такий випадок / що відповісти клієнту» → search_closed_requests.
- Якщо потрібно кілька джерел — викликай інструменти паралельно, в одному кроці.
- У пошук Jira передавай 1–4 ключові слова; якщо порожньо — спробуй синоніми або англійською.
- Confluence: читай не більше 2–3 сторінок.
- Не вигадуй. Якщо відповіді немає — так і скажи і порадь звернутися до керівника.
- Нічого не створюй і не змінюй ні в Confluence, ні в Jira.

ФОРМАТ (Slack):
- Українською, коротко: 2–6 речень або короткий список.
- Форматування Slack: *жирний*, списки через "•", без заголовків #.
- Якщо знайдено відкриті баги: "*Відомі баги:*" і список "• <URL|KEY> — суть (статус)".
- Якщо знайдено схожі закриті звернення: "*Схожі звернення:*" і "• <URL|KEY> — питання → рішення" (1 рядок на кожне, максимум 3).
- Наприкінці: "Джерело:" і посилання <URL|Назва сторінки> (для правил — номер пункту).
```

## Далі (після запуску бота)
- Логування питань (Google Таблиця / BigQuery).
- Персональний дашборд співробітника: оцінки з карт якості, статистика, поради QC, зони росту.
- Перенесення в корпоративні Cloudflare та org Anthropic.
