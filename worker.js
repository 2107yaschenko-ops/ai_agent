/**
 * help_cc — місток Slack ⇄ агент Claude (Claude Managed Agents). Cloudflare Worker, один файл.
 *
 * Як працює:
 *  1. Slack надсилає подію (згадка в каналі або особисте повідомлення) → POST /
 *  2. Worker пише в Slack «🔎 Шукаю відповідь…» і створює сесію агента з питанням.
 *  3. Відповідь забирається двома шляхами (що спрацює першим):
 *     • швидкий: Worker сам перевіряє сесію ~22 с;
 *     • довгий: Anthropic викликає вебхук POST /anthropic-webhook, коли агент закінчив (без ліміту часу).
 *  4. Worker замінює «Шукаю…» на відповідь агента.
 *
 * Secrets / Variables (Worker → Settings → Variables and Secrets):
 *   SLACK_BOT_TOKEN           xoxb-...                         (обов'язково)
 *   SLACK_SIGNING_SECRET      Slack App → Basic Information    (обов'язково)
 *   ANTHROPIC_API_KEY         sk-ant-...                       (обов'язково)
 *   AGENT_ID                  agent_...                        (обов'язково)
 *   ENVIRONMENT_ID            env_...                          (обов'язково)
 *   VAULT_IDS                 vlt_... (кілька — через кому)    (якщо агент використовує Atlassian MCP)
 *   ANTHROPIC_WEBHOOK_SECRET  whsec_...                        (для довгих відповідей; див. інструкцію)
 *   MEMORY_STORE_ID           memstore_...                     (необов'язково, підключає пам'ять лише для читання)
 *
 * Jira-інструменти для агента (MCP-сервер за адресою /mcp, фільтри JQL вшиті — агент не бачить нічого поза ними):
 *   JIRA_URL                  https://<компанія>.atlassian.net
 *   JIRA_EMAIL                email сервісного акаунта Atlassian
 *   JIRA_API_TOKEN            API-токен цього акаунта (id.atlassian.com → Security → API tokens)
 *   MCP_TOKEN                 довгий випадковий пароль; той самий вписати в Console (сховище типу Bearer-токен)
 *   JQL_OPEN_BUGS             (необов'язково) замінює фільтр відкритих багів/інцидентів
 *   JQL_CLOSED_REQUESTS       (необов'язково) замінює фільтр закритих запитів
 */

// Фільтри за замовчуванням (можна перевизначити змінними JQL_OPEN_BUGS / JQL_CLOSED_REQUESTS у Cloudflare)
const DEFAULT_JQL_OPEN_BUGS =
  'project IN (JS, RUA, MON, MT, AN, "IN") AND statusCategory != Done AND type IN (Bug, Incident)';
const DEFAULT_JQL_CLOSED_REQUESTS =
  'project IN (CARE, CL1) AND status IN (Closed, "Closed by AI") AND created >= -50d AND type != Call';

const PLACEHOLDER = "🔎 Шукаю відповідь…";
const API = "https://api.anthropic.com/v1";
const POLL_MS = 22000; // скільки чекаємо відповідь самі (Cloudflare дає ~30 с), далі — вебхук

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
      return handleMcp(request, env);
    }
    if (request.method !== "POST") return new Response("ok");
    if (url.pathname === "/anthropic-webhook") return handleAnthropicWebhook(request, env, ctx);
    return handleSlack(request, env, ctx);
  },
};

// ======================= Slack → агент =======================

async function handleSlack(request, env, ctx) {
  const body = await request.text();
  let payload;
  try { payload = JSON.parse(body); } catch { return new Response("bad request", { status: 400 }); }

  // Slack перевіряє адресу під час налаштування застосунку
  if (payload.type === "url_verification") {
    return new Response(payload.challenge, { headers: { "content-type": "text/plain" } });
  }
  if (!env.SLACK_SIGNING_SECRET || !(await verifySlack(request, body, env.SLACK_SIGNING_SECRET))) {
    return new Response("bad signature", { status: 401 });
  }
  // Slack повторює подію, якщо не отримав відповідь за 3 с — повтори пропускаємо
  if (request.headers.get("x-slack-retry-num")) return new Response("ok");

  const event = payload.event;
  if (payload.type === "event_callback" && event && !event.bot_id && !event.subtype) {
    if (event.type === "app_mention") ctx.waitUntil(handleQuestion(event, env, "mention"));
    else if (event.type === "message" && event.channel_type === "im") ctx.waitUntil(handleQuestion(event, env, "dm"));
  }
  return new Response("ok"); // Slack отримує "ok" одразу, робота — у фоні
}

async function handleQuestion(event, env, kind) {
  const channel = event.channel;
  const thread_ts = kind === "mention" ? event.thread_ts || event.ts : undefined;
  const question = clean(event.text);

  if (!question) {
    if (kind === "mention") await slack(env, "chat.postMessage", { channel, thread_ts, text: "Напишіть питання після згадки бота 🙂" });
    return;
  }

  const placeholder = await slack(env, "chat.postMessage", { channel, thread_ts, text: PLACEHOLDER });
  if (!placeholder.ok) return;

  try {
    // Контекст попередньої розмови (тред у каналі або останні повідомлення в особистих)
    const context = kind === "mention"
      ? (event.thread_ts ? await threadContext(env, channel, event.thread_ts, event.ts) : "")
      : await dmContext(env, channel, event.ts, placeholder.ts);
    const prompt = context ? `Попередня розмова:\n${context}\n\nНове питання: ${question}` : question;

    const session = await createSession(env, prompt, {
      slack_channel: channel,
      slack_ts: placeholder.ts,
      slack_user: event.user || "",
      source: kind,
    });

    // Швидкий шлях: чекаємо відповідь самі до ~22 с. Якщо довше — відповідь прийде через вебхук.
    const deadline = Date.now() + POLL_MS;
    while (Date.now() < deadline) {
      await sleep(2500);
      const result = await readResult(env, session.id);
      if (result) {
        await slack(env, "chat.update", { channel, ts: placeholder.ts, text: result.slice(0, 39000) });
        return;
      }
    }
    if (!env.ANTHROPIC_WEBHOOK_SECRET) {
      await slack(env, "chat.update", {
        channel, ts: placeholder.ts,
        text: "⏳ Агент шукає довше, ніж зазвичай. Спробуйте ще раз або спростіть питання.",
      });
    }
  } catch (e) {
    console.error("handleQuestion:", e);
    await slack(env, "chat.update", { channel, ts: placeholder.ts, text: "Сталася помилка 😕 Спробуйте ще раз." });
  }
}

// ======================= Anthropic вебхук (довгі відповіді) =======================

async function handleAnthropicWebhook(request, env, ctx) {
  const body = await request.text();
  if (!env.ANTHROPIC_WEBHOOK_SECRET || !(await verifyStandardWebhook(request, body, env.ANTHROPIC_WEBHOOK_SECRET))) {
    return new Response("invalid signature", { status: 400 });
  }
  const payload = JSON.parse(body);
  const type = payload?.data?.type;
  const sessionId = payload?.data?.id;
  if (sessionId && (type === "session.status_idled" || type === "session.status_terminated")) {
    ctx.waitUntil(finishFromWebhook(env, sessionId, type));
  }
  return new Response(null, { status: 204 });
}

async function finishFromWebhook(env, sessionId, type) {
  try {
    const session = await anthropic(env, "GET", `/sessions/${sessionId}`);
    const meta = session.metadata || {};
    if (!meta.slack_channel || !meta.slack_ts) return; // сесія не з Slack-бота — ігноруємо
    let text = await readResult(env, sessionId);
    if (!text && type === "session.status_terminated") text = "Сталася помилка 😕 Спробуйте ще раз.";
    if (text) await slack(env, "chat.update", { channel: meta.slack_channel, ts: meta.slack_ts, text: text.slice(0, 39000) });
  } catch (e) {
    console.error("finishFromWebhook:", e);
  }
}

// ======================= Claude Managed Agents API =======================

async function createSession(env, prompt, metadata) {
  const body = {
    agent: env.AGENT_ID,
    environment_id: env.ENVIRONMENT_ID,
    title: `Slack: ${prompt.split("\n").pop().slice(0, 120)}`,
    metadata,
    initial_events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
  };
  const vaults = (env.VAULT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (vaults.length) body.vault_ids = vaults;
  if (env.MEMORY_STORE_ID) {
    body.resources = [{ type: "memory_store", memory_store_id: env.MEMORY_STORE_ID, access: "read_only" }];
  }
  return anthropic(env, "POST", "/sessions", body);
}

/**
 * Повертає готовий текст для Slack, якщо агент закінчив хід, або null, якщо ще працює.
 */
async function readResult(env, sessionId) {
  const events = [];
  let page;
  for (let i = 0; i < 10; i++) {
    const q = new URLSearchParams({ order: "asc", limit: "100", beta: "true" });
    if (page) q.set("page", page);
    const res = await anthropic(env, "GET", `/sessions/${sessionId}/events?${q}`);
    events.push(...(res.data || []));
    page = res.next_page;
    if (!page) break;
  }

  // Беремо все після останнього повідомлення користувача
  let start = -1;
  events.forEach((e, i) => { if (e.type === "user.message") start = i; });
  const turn = events.slice(start + 1);

  const errors = turn.filter((e) => e.type === "session.error");
  const idle = [...turn].reverse().find((e) => e.type === "session.status_idle");
  const terminated = turn.some((e) => e.type === "session.status_terminated");
  if (!idle && !terminated) return null; // ще працює

  const text = turn
    .filter((e) => e.type === "agent.message")
    .flatMap((e) => e.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n\n")
    .trim();

  const reason = idle?.stop_reason?.type;
  if (reason === "requires_action") {
    return (text ? text + "\n\n" : "") +
      "⚠️ Агент чекає підтвердження інструмента. Адміністратору: в налаштуваннях агента приберіть режим ✋ (запит дозволу) для інструментів.";
  }
  if (text) return text;
  if (reason === "budget_reached") return "⚠️ Вичерпано бюджет сесії. Зверніться до адміністратора бота.";
  if (reason === "refusal") return "Вибачте, на це питання я не можу відповісти.";
  if (errors.length || terminated || reason === "retries_exhausted") {
    console.error("session errors:", JSON.stringify(errors).slice(0, 2000));
    return "Сталася помилка 😕 Спробуйте ще раз.";
  }
  return "Не вдалося сформувати відповідь. Спробуйте переформулювати питання.";
}

async function anthropic(env, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2026-10-21",
      "anthropic-beta": "managed-agents-2026-04-01",
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Anthropic ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 500)}`);
  return res.json();
}

// ======================= MCP-сервер з Jira-інструментами (/mcp) =======================

const MCP_TOOLS = [
  {
    name: "search_open_bugs",
    description:
      "Пошук ВІДКРИТИХ (не закритих) багів та інцидентів у Jira (проєкти JS, RUA, MON, MT, AN, IN). " +
      "Використовуй, щоб перевірити, чи є відома проблема/баг за темою питання. " +
      "query — 1–4 ключові слова (укр. або англ.); порожній query поверне найсвіжіші.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Ключові слова для пошуку" },
        limit: { type: "integer", description: "Скільки задач повернути (1–10, за замовчуванням 5)" },
      },
    },
  },
  {
    name: "search_closed_requests",
    description:
      "Пошук ЗАКРИТИХ запитів клієнтів за останні 50 днів у Jira (проєкти CARE, CL1) разом з рішенням " +
      "(останні коментарі). Використовуй, щоб знайти схожі звернення і як їх вирішили. " +
      "query — 1–4 ключові слова (укр. або англ.).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Ключові слова для пошуку" },
        limit: { type: "integer", description: "Скільки задач повернути (1–10, за замовчуванням 5)" },
      },
    },
  },
];

async function handleMcp(request, env) {
  const auth = request.headers.get("authorization") || "";
  if (!env.MCP_TOKEN || !safeEqual(auth, `Bearer ${env.MCP_TOKEN}`)) {
    return new Response("unauthorized", { status: 401 });
  }
  let msg;
  try { msg = JSON.parse(await request.text()); } catch { return json(rpcError(null, -32700, "Parse error")); }

  // Пакет повідомлень (JSON-RPC batch)
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => mcpDispatch(m, env)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const res = await mcpDispatch(msg, env);
  return res ? json(res) : new Response(null, { status: 202 });
}

async function mcpDispatch(msg, env) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null; // сповіщення (notifications/*) — відповідь не потрібна
  try {
    switch (method) {
      case "initialize":
        return rpcResult(id, {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "help-cc-jira", version: "1.0.0" },
        });
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: MCP_TOOLS });
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};
        const limit = Math.min(Math.max(parseInt(args.limit) || 5, 1), 10);
        let text;
        if (name === "search_open_bugs") {
          text = await jiraSearch(env, env.JQL_OPEN_BUGS || DEFAULT_JQL_OPEN_BUGS, args.query, limit, false);
        } else if (name === "search_closed_requests") {
          text = await jiraSearch(env, env.JQL_CLOSED_REQUESTS || DEFAULT_JQL_CLOSED_REQUESTS, args.query, limit, true);
        } else {
          return rpcError(id, -32602, `Unknown tool: ${name}`);
        }
        return rpcResult(id, { content: [{ type: "text", text }] });
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    console.error("mcp:", e);
    // Помилку інструмента повертаємо агенту як текст, щоб він міг продовжити без Jira
    return rpcResult(id, { content: [{ type: "text", text: `Помилка пошуку в Jira: ${e.message}` }], isError: true });
  }
}

const json = (obj) => new Response(JSON.stringify(obj), { headers: { "content-type": "application/json" } });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function jiraSearch(env, baseJql, query, limit, withComments) {
  if (!env.JIRA_URL || !env.JIRA_EMAIL || !env.JIRA_API_TOKEN) throw new Error("Jira не налаштовано (JIRA_URL / JIRA_EMAIL / JIRA_API_TOKEN)");
  const q = (query || "").trim().slice(0, 200);
  const jql = `(${baseJql})` + (q ? ` AND text ~ "${q.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : "") + " ORDER BY updated DESC";
  const fields = ["summary", "status", "issuetype", "priority", "created", "updated", "resolutiondate", "description"];
  if (withComments) fields.push("comment");

  const base = env.JIRA_URL.replace(/\/$/, "");
  const res = await fetch(`${base}/rest/api/3/search/jql`, {
    method: "POST",
    headers: {
      authorization: "Basic " + btoa(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`),
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jql, maxResults: limit, fields }),
  });
  if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const issues = (await res.json()).issues || [];
  if (!issues.length) return q ? `За запитом «${q}» нічого не знайдено. Спробуй інші ключові слова.` : "Задач не знайдено.";

  return issues.map((it) => {
    const f = it.fields || {};
    const lines = [
      `${it.key} — ${f.summary || ""}`,
      `Посилання: ${base}/browse/${it.key}`,
      `Тип: ${f.issuetype?.name || "?"} | Статус: ${f.status?.name || "?"}` + (f.priority?.name ? ` | Пріоритет: ${f.priority.name}` : ""),
      `Створено: ${(f.created || "").slice(0, 10)}` + (f.resolutiondate ? ` | Закрито: ${f.resolutiondate.slice(0, 10)}` : ""),
    ];
    const desc = adfPlain(f.description).slice(0, 600);
    if (desc) lines.push(`Опис: ${desc}`);
    if (withComments) {
      const comments = (f.comment?.comments || []).slice(-2).map((c) => adfPlain(c.body).slice(0, 600)).filter(Boolean);
      if (comments.length) lines.push(`Рішення / останні коментарі:\n- ${comments.join("\n- ")}`);
    }
    return lines.join("\n");
  }).join("\n\n---\n\n");
}

// Jira Cloud повертає текст у форматі ADF (JSON-дерево) — перетворюємо на звичайний текст
function adfToText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToText).join("");
  let out = "";
  if (node.type === "text") out = node.text || "";
  else if (node.type === "hardBreak") out = "\n";
  else if (node.type === "mention") out = node.attrs?.text || "";
  else if (node.type === "inlineCard") out = node.attrs?.url || "";
  else out = adfToText(node.content);
  if (["paragraph", "heading", "listItem", "codeBlock", "blockquote", "tableRow"].includes(node.type)) out += "\n";
  return out;
}

const adfPlain = (n) => adfToText(n).replace(/\n{3,}/g, "\n\n").trim();

// ======================= Slack-допоміжні =======================

const clean = (t) => (t || "").replace(/<@[A-Z0-9]+>/g, "").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function threadContext(env, channel, ts, currentTs) {
  const res = await slack(env, "conversations.replies", { channel, ts, limit: 20 }, "GET");
  return (res.messages || [])
    .filter((m) => m.ts !== currentTs && m.text && m.text !== PLACEHOLDER)
    .map((m) => `${m.bot_id ? "Бот" : "Користувач"}: ${clean(m.text)}`)
    .slice(-8)
    .join("\n");
}

async function dmContext(env, channel, currentTs, placeholderTs) {
  const res = await slack(env, "conversations.history", { channel, latest: currentTs, limit: 9 }, "GET");
  return (res.messages || [])
    .filter((m) => m.ts !== currentTs && m.ts !== placeholderTs && m.text && m.text !== PLACEHOLDER)
    .reverse()
    .map((m) => `${m.bot_id ? "Бот" : "Користувач"}: ${clean(m.text)}`)
    .slice(-8)
    .join("\n");
}

async function slack(env, method, params, httpMethod = "POST") {
  const url = new URL(`https://slack.com/api/${method}`);
  const init = { method: httpMethod, headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } };
  if (httpMethod === "GET") {
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  } else {
    init.headers["content-type"] = "application/json; charset=utf-8";
    init.body = JSON.stringify(params);
  }
  const data = await (await fetch(url, init)).json();
  if (!data.ok) console.error(`Slack ${method}:`, data.error);
  return data;
}

// ======================= Перевірка підписів =======================

async function hmac(keyBytes, text) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function verifySlack(request, body, secret) {
  const ts = request.headers.get("x-slack-request-timestamp");
  const sig = request.headers.get("x-slack-signature");
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const mac = await hmac(new TextEncoder().encode(secret), `v0:${ts}:${body}`);
  const expected = "v0=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(expected, sig);
}

// Standard Webhooks (так підписує вебхуки Anthropic): HMAC-SHA256(id.timestamp.body), ключ = base64 після "whsec_"
async function verifyStandardWebhook(request, body, secret) {
  const id = request.headers.get("webhook-id");
  const ts = request.headers.get("webhook-timestamp");
  const sigHeader = request.headers.get("webhook-signature");
  if (!id || !ts || !sigHeader || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const mac = await hmac(keyBytes, `${id}.${ts}.${body}`);
  const expected = btoa(String.fromCharCode(...mac));
  return sigHeader.split(" ").some((part) => {
    const [ver, sig] = part.split(",");
    return ver === "v1" && sig && safeEqual(sig, expected);
  });
}
