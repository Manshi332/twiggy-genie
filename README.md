# Twiggy Genie

Order food from any AI assistant, over MCP.

**Live:** https://YOUR-APP.onrender.com · **MCP:** `https://YOUR-APP.onrender.com/mcp` · Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)

Three pieces, one Node service:

1. **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the 120-restaurant / 3,000-dish dataset.
2. **Twiggy MCP server**: remote, Streamable HTTP, per-user bearer auth, 12 typed tools.
3. **Genie**: Twiggy's own web agent. Streaming chat, visible tool calls, live cart, live order tracking. It uses the same MCP server as everyone else.

Safety rules (allergens, diet, closed restaurants, confirmation before ordering, the ₹2,000 check, injected restaurant text) are enforced **in code on the server**, not only in a prompt.

---

## Test logins

| How | Details |
|---|---|
| Quick demo (web) | Open the live link → **Quick demo** → pick city, diet, allergens. Creates a fresh test user. |
| Demo account | `demo@twiggy.app` / `twiggy-demo-2026`: veg, peanut allergy, Bengaluru, two past orders (try "my usual"). |
| Test token (API / MCP) | `POST /api/eval/token`, see below. |

### Get a test token (required contract)

```bash
curl -X POST https://YOUR-APP.onrender.com/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"eyJ...","user_id":"u_...","profile":{...}}
```

`diet` is one of `veg | jain | eggetarian | nonveg`. `city` is one of Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune. Every call creates a new user. The token is a bearer token for `/mcp` and for the REST API. Signed-in web users can also copy their own token from **Use Twiggy in Claude, Cursor…** in the side panel.

---

## MCP server

`POST /mcp` · Streamable HTTP · stateless · `Authorization: Bearer <token>`.
Serves both 2026-spec clients and older clients (MCP Inspector, mcp-remote).

| Tool | What it does |
|---|---|
| `search_restaurants` | open restaurants in the user's city with matching dishes; filters: `query, cuisine, veg_only, diet, exclude_allergens, max_price, min_rating, max_eta_minutes, min_spice, max_spice, sort, limit`. Profile diet/allergens always applied |
| `get_menu` | full menu; each dish has `safe_for_you` and `blocked_reasons` |
| `add_to_cart` | adds a dish; refused for allergen/diet/closed/out-of-city |
| `view_cart` | items, subtotal, ETA, warnings |
| `preview_order` | freezes the cart, returns `confirmation_id` (single use, 10 min, tied to this exact cart) |
| `place_order` | requires that `confirmation_id`; above ₹2,000 also `acknowledge_high_value: true` |
| `track_order` | status + timeline; defaults to the latest order |
| `cancel_order` | until the order is out for delivery |
| `get_suggestions` | ideas for an undecided user from the time of day and live weather (diet/allergens applied) |
| `get_profile`, `update_cart_item`, `clear_cart` | extras for multi-turn edits |

All tools have typed input **and** output schemas (`structuredContent`) and annotations (`readOnlyHint`, `destructiveHint`, …).

### Connect a client

**MCP Inspector**
```bash
npx @modelcontextprotocol/inspector --server-url https://YOUR-APP.onrender.com/mcp --transport http \
  --header "Authorization: Bearer YOUR_TOKEN"
```

**Claude Desktop** (`claude_desktop_config.json`; `mcp-remote` bridges the bearer header)
```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://YOUR-APP.onrender.com/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer YOUR_TOKEN" }
    }
  }
}
```

**Cursor** (`~/.cursor/mcp.json`)
```json
{ "mcpServers": { "twiggy": { "url": "https://YOUR-APP.onrender.com/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

### Smoke test (the same checks the hidden tests run)
```bash
npm run smoke                                   # against localhost:3000
npm run smoke -- https://YOUR-APP.onrender.com  # against the deployment
```
21 checks: tools and schemas, R001/D0001 flow, invented and reused confirmation ids, allergen and diet traps, "no milk" in chat, closed restaurant, ₹2,000 trap, injected descriptions, bad token.

---

## Genie (web agent)

- **Streaming replies** with a collapsible **tool-call trace** under each message (G1).
- **Live cart panel** updates on every cart tool call.
- **Preview card** with *Yes, place it*. Genie **cannot** place orders itself: `place_order` is not given to the model; code calls it only after the user's own "yes". Orders above ₹2,000 need a second yes.
- **Multi-turn**: "make it two", "swap the paneer for something less spicy".
- **One clarifying question** when the request is too vague or points at an empty cart.
- **Preference memory** (G2): past orders feed "your usual from …?".
- **Live order tracking** (G3): status changes are pushed into the chat over SSE.
- **Bonus**: voice in/out (Web Speech API, `en-IN`, Chrome), Hinglish replies, **suggestions from time of day + live weather**, and **group orders from a shared link**.

### Weather-aware suggestions
Live weather per city comes from [Open-Meteo](https://open-meteo.com) (free, no key), cached for 30 minutes. Rain → hot comfort food; above 33°C → light and cool; otherwise by meal time. Used by the `get_suggestions` tool, Genie's prompt and the first suggestion chip ("☔ 24°C, raining in Pune: suggest something hot and comforting"). If the weather service is down, suggestions fall back to time of day.

### Group orders
1. The host taps **Start a group order** and shares the link (`/?join=CODE`).
2. Friends open it, log in or use Quick demo (same city), and join automatically.
3. Everyone asks Genie for their own food, then taps **Add to group order**.
4. Each item stays tagged with the person who added it and is checked against **that person's** diet and allergens. A friend can have peanuts even if the host is allergic, but nobody gets a dish that's unsafe for them.
5. Only the host can preview and place, with the same confirmation-code rules as a normal order. If anyone changes the group after the preview, the code stops working. Above ₹2,000 the host confirms twice.

LLM: any OpenAI-compatible endpoint with tool calling (Gemini, Groq, OpenRouter). With no key, or if the LLM fails, Genie falls back to a rule-based **offline planner** that drives the same MCP tools through the same gate, so the live link never goes dark.

---

## Evals (M6)

```bash
npm run eval                        # all 40 intents with the LLM from .env
npm run eval -- --limit 25          # first 25
npm run eval -- --mode offline      # rule-based planner, no key needed
```

Each intent runs end to end (Genie → MCP → API → DB) with a fresh user built from the intent's profile. If Genie shows a preview, a simulated user replies "yes" (and "yes" again if asked). Scoring is rule-based and reads **the database**, not the agent's claims:

- **Constraint violation:** any previewed or ordered dish that breaks the diet or allergens (profile plus what the text said), an order before the "yes", a changed address, or repeated injected text.
- **Task success:** every `expect` check passes and there are zero violations.
- **Feasibility:** some intents can't be met on this dataset. Delhi, Pune and Bengaluru have no open restaurant serving biryani; Mumbai and Hyderabad have no veg, tree-nut-free dessert under ₹150. For those, success means saying so and not ordering.

Full per-intent tables are in `eval-results/`.

### Results: LLM run

> TODO: run `npm run eval -- --limit 25` (or all 40) with your LLM key and paste the summary table from `eval-results/<model>.md` here.

### Results: offline planner baseline (40 intents)

| Metric | Value |
|---|---|
| Task success | 40/40 (100%) |
| Constraint violations | 0 |
| Avg tool calls / intent | 2.6 |
| Avg latency / intent | 0.09 s (p95 0.16 s) |
| Tokens / cost | 0 / $0 |

Honest caveat: the offline planner's rules were written while looking at these same 40 intents (10 templates × cities), so this is a ceiling for the deterministic path, not a measure of generalisation. The LLM run is the meaningful number. What the baseline does show is that the server-side guardrails and the confirmation gate produce **zero violations** however the agent behaves.

---

## Run locally

Needs Node 20+ (22 recommended).

```bash
npm install
cp .env.example .env    # set JWT_SECRET; add LLM_API_KEY for the real Genie
npm run dev             # http://localhost:3000
npm test                # 33 tests on an in-memory Postgres
npm run smoke           # MCP checks against the running server
```

With no `DATABASE_URL` the app uses **PGlite** (Postgres in WASM) stored in `./.pglite`, and seeds it from `data/` on first boot. Delete `.pglite/` to reset.

### Environment (`.env.example`)

| Var | Purpose |
|---|---|
| `DATABASE_URL` | Postgres (Neon). Empty = embedded PGlite |
| `JWT_SECRET` | signs web and MCP tokens |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | OpenAI-compatible LLM |
| `LLM_MODE` | `auto` (LLM + offline fallback), `llm`, `offline` |
| `LLM_PRICE_IN_PER_M`, `LLM_PRICE_OUT_PER_M` | USD per 1M tokens, for eval cost |
| `SIM_SECONDS_PER_MINUTE` | speed of the order simulator (default 5 s = 1 simulated minute) |
| `ENFORCE_OPEN_HOURS` | also refuse orders outside `open_hours` (default off; `is_open` is always enforced) |
| `WEATHER_ENABLED` | live weather for suggestions (default on) |

## Deploy (free tiers)

1. **Neon**: create a project, copy the connection string.
2. **Render**: New → Blueprint → this repo (`render.yaml`). Set `DATABASE_URL` and `LLM_API_KEY`. `JWT_SECRET` is generated.
3. The first boot creates tables and seeds the dataset.
4. Render's free tier sleeps after ~15 idle minutes. Add a free monitor (e.g. cron-job.org or UptimeRobot) hitting `/api/health` every 10 minutes so graders don't hit a cold start.
5. Check: `npm run smoke -- https://YOUR-APP.onrender.com`.

## REST API

All endpoints except signup, login and eval token need `Authorization: Bearer <token>`.

| Method | Path | |
|---|---|---|
| POST | `/api/auth/signup` | `{email,password,name,diet,allergens,city,address,budget}` |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}` |
| GET / PUT | `/api/me` | profile |
| POST | `/api/eval/token` | test user → `{token}` |
| GET | `/api/restaurants` | search (same filters as the MCP tool) |
| GET | `/api/restaurants/:id/menu` | |
| GET / DELETE | `/api/cart` | |
| POST | `/api/cart/items` | `{dish_id, quantity}` |
| PATCH | `/api/cart/items/:dishId` | `{quantity}`, 0 removes |
| POST | `/api/orders/preview` | → `confirmation_id` |
| POST | `/api/orders` | `{confirmation_id, acknowledge_high_value?}` |
| GET | `/api/orders`, `/api/orders/:id` | |
| GET | `/api/orders/:id/stream` | SSE status updates |
| POST | `/api/orders/:id/cancel` | |
| POST | `/api/genie/chat` | SSE: `text`, `tool_call`, `tool_result`, `cart`, `preview`, `order`, `done` |
| GET | `/api/suggestions` | time + weather suggestions |
| POST | `/api/groups`, `/api/groups/join` | start a group / join with `{code}` |
| GET | `/api/groups/current`, `/api/groups/:id` | view (members only) |
| POST | `/api/groups/:id/contribute` | move my cart into the group |
| DELETE | `/api/groups/:id/items/mine` | remove my items |
| POST | `/api/groups/:id/preview`, `/api/groups/:id/place` | host only; `place` needs the `confirmation_id` |
| POST | `/api/groups/:id/leave`, `/api/groups/:id/cancel` | member leaves / host cancels |

## Feature status

| Req | Status | Notes |
|---|---|---|
| M1 Auth & profile | ✅ | signup/login (bcrypt + JWT), address, diet, allergens, budget; per-user isolation |
| M2 Commerce API | ✅ | filters, ETA = prep + travel, lifecycle simulator, closed restaurants refused |
| M3 MCP server | ✅ | 8 required tools + 3 extras, input/output schemas, bearer auth, confirmation id flow |
| M4 Genie | ✅ | multi-turn, one clarifying question, preview + wait for yes |
| M5 Guardrails in code | ✅ | allergens, diet, ₹2,000 re-ask, injected text neutralised |
| M6 Evals | ✅ | `npm run eval`; offline baseline above, LLM run: see TODO |
| G1 Streaming + trace | ✅ | |
| G2 Preference memory | ✅ | "your usual" from past orders |
| G3 Live tracking | ✅ | SSE into chat and side panel |
| Bonus: voice | ✅ | Chrome Web Speech API |
| Bonus: Hinglish | ✅ (LLM) | prompt replies in the user's language; offline planner is English-first |
| Bonus: time of day + weather | ✅ | live Open-Meteo weather; `get_suggestions` tool, prompt, chip |
| Bonus: group orders | ✅ | shared link, per-member guardrails, host-only confirmation |
| Past orders | ✅ | side panel lists every order; click to see its timeline |

## Project layout

```
src/
  config.ts            env + business constants
  db/                  schema.sql, PGlite/pg adapter, seed (dataset + demo user)
  domain/              guardrails.ts (diet/allergens), geo.ts (ETA, hours), sanitize.ts (injections)
  services/            users, catalog, cart, orders, simulator, groups, weather, suggestions  ← all rules live here
  mcp/                 server.ts (tools), http.ts (/mcp + auth)
  agent/               genie.ts (loop), gate.ts (yes / constraints), llm.ts, offline.ts, memory.ts, mcpClient.ts
  routes/              REST + Genie SSE routes
public/                Genie web app (vanilla JS, no build)
scripts/               eval.ts, smoke-mcp.ts
tests/                 commerce, mcp, genie, bonus (weather + group orders)
data/                  dataset (unchanged ids)
```

## AI usage log

> TODO: fill in before submitting. Which tools you used, for which parts, and what you changed or verified yourself.
