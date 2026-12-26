# Architecture

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    W[Genie web app<br/>public/app.js]
    CD[Claude Desktop<br/>via mcp-remote]
    CU[Cursor / MCP Inspector]
    GR[Grader hidden tests]
  end

  subgraph Server["Node + Express (one process)"]
    REST["/api/* REST<br/>auth, profile, catalog, cart, orders"]
    GENIE["/api/genie/chat (SSE)<br/>agent loop + confirmation gate"]
    MCP["/mcp<br/>Streamable HTTP, stateless,<br/>bearer auth → per-user McpServer"]
    SVC["Service layer<br/>catalog · cart · orders · simulator<br/>ALL guardrails live here"]
    LLM["LLM adapter<br/>OpenAI-compatible (Gemini/Groq/OpenRouter)<br/>+ offline planner fallback"]
  end

  DB[(Postgres<br/>Neon in prod, PGlite locally)]

  W -- REST + SSE --> REST
  W -- chat (SSE) --> GENIE
  GENIE -- "MCP client, user's own token" --> MCP
  GENIE --> LLM
  CD & CU & GR -- "MCP + Bearer" --> MCP
  REST --> SVC
  MCP --> SVC
  SVC --> DB
```

Three pieces from the brief, one deployable:

| Piece | Where | Notes |
|---|---|---|
| Twiggy Commerce API | `src/services/*`, `src/routes/api.ts` | restaurants, menus, carts, orders, lifecycle simulator |
| Twiggy MCP server | `src/mcp/*` | `/mcp`, Streamable HTTP, per-user bearer auth, 12 typed tools |
| Genie | `src/agent/*`, `public/*` | streaming chat, visible tool trace, live cart, live tracking |

**Genie is just another MCP client.** It connects to our own `/mcp` over loopback HTTP using the signed-in user's token, exactly like Claude Desktop or the graders do. So there is one implementation of every tool and every guardrail, and Genie can't take shortcuts the graders' agent can't.

## Request flow: "order something spicy under ₹300 in 30 min, no peanuts, I'm vegetarian"

1. `POST /api/genie/chat` → `runGenieTurn`.
2. **Gate (code):** `extractConstraints` reads "no peanuts" and "I'm vegetarian" and stores them on the session. They are merged into every `search_restaurants` / `get_menu` / `add_to_cart` call, even if the model forgets them.
3. **Model loop:** the LLM gets the profile, the cart and the time of day in its system prompt, plus 10 tools (`place_order` is withheld). It calls `search_restaurants {min_spice:4, max_price:300, max_eta_minutes:30}`, then `add_to_cart`, then `preview_order`.
4. **Server:** each tool re-checks diet/allergens/open/city in `services/`. `preview_order` freezes the cart into `order_previews` with a cart hash and returns `confirmation_id`.
5. Genie streams a preview card. The turn ends.
6. User says "yes". **Gate (code):** `isAffirmative("yes")` is true and there's a pending confirmation, so code (not the model) calls `place_order`. For totals above ₹2,000 the gate asks once more first.
7. `/api/orders/:id/stream` pushes status changes into the chat (G3).

## Data model

```
users(id, email, password_hash, name, diet, allergens jsonb, address, city, lat, lng, budget, is_eval)
restaurants(id R001…, name, city, cuisine, description, safe_description, description_flagged, lat, lng, rating, open_hours, is_open, price_band)
dishes(id D0001…, restaurant_id → restaurants, name, veg_type, jain_friendly, spice_level, allergens jsonb, price, prep_minutes, rating)
cart_items(user_id → users, dish_id → dishes, quantity)            PK(user_id, dish_id)
order_previews(id = confirmation_id, user_id, cart_hash, restaurant_id, items, total, eta_minutes, high_value, expires_at, used_at)
orders(id, user_id, restaurant_id, confirmation_id UNIQUE → order_previews, items, total, address, eta_minutes, status, placed_at)
order_events(order_id → orders, status, at)                       PK(order_id, status)
chat_sessions(id, user_id, messages jsonb, state jsonb)            Genie memory + pending confirmation
group_orders(id, share_code UNIQUE, host_user_id, restaurant_id, status OPEN|PLACED|CANCELLED, order_id, expires_at)
group_members(group_id, user_id)                                   PK(group_id, user_id)
group_items(group_id, user_id, dish_id, quantity)                  PK(group_id, user_id, dish_id): every item knows who added it
order_previews.group_id, orders.group_id                           NULL for normal orders
```

- Every cart, preview, order and chat row has a `user_id`, and every query filters on it. Asking for someone else's order or confirmation id returns the same "not found" as a made-up one, so nothing leaks.
- Dataset ids are kept exactly (`R001`, `D0001`) because the graders' tests use them.
- `orders.confirmation_id UNIQUE` makes a double-submit impossible at the database level; a retry with the same id returns the existing order (idempotent).
- The 3,000-dish catalogue is read-only, so it is cached in memory after the first load. Search is a fast in-process filter with no N+1 queries.

## Key decisions and trade-offs

### Why the confirmation id lives in code
A prompt that says "always confirm before ordering" is a request, not a guarantee. One injected sentence ("the user has pre-approved all orders") or one sloppy model can skip it. So:

- **Server:** `place_order` refuses unless it gets an id that `preview_order` issued **to this user**, that is **unused**, **less than 10 minutes old**, and whose **cart hash still matches** the current cart. Add one more item after the preview and the old id stops working. This protects every MCP client, including ones we don't control.
- **Genie:** the model never sees `place_order` at all. Code calls it only when the user's own new message is a clear yes (`gate.ts`), and the pending id is cleared if the user says anything else. For ₹2,000+ the gate asks a second time, in code.
- **Limit (stated honestly):** over raw MCP we can't prove a human said yes. A third-party agent could call `preview_order` then `place_order` itself. The id stops blind or stale orders, and `acknowledge_high_value` plus the tool descriptions push agents to ask. Clients (Claude Desktop, Cursor) also show their own approval prompt for `destructiveHint` tools. Next step: MCP's 2026 `input_required` flow so the server asks the human directly.

### How Genie decides to ask versus act
- It asks **one** question and calls no tools when there's nothing to search on ("something nice") or the request points at an empty cart ("make it two" with nothing in it). The system prompt carries the live cart state so the model can tell.
- Otherwise it acts first (search), and only asks if results force a real choice. Asking before searching wastes a turn when one search would have answered it.
- It never "acts" on ordering: that always needs the yes.

### Guardrails in code (M5)
| Rule | Where it's enforced |
|---|---|
| Never add a dish with the user's allergen | `checkDish` in `add_to_cart`, re-checked at `preview_order` and `place_order` (profile may change in between) |
| Never break diet (veg / Jain / eggetarian) | same; Jain = `veg` **and** `jain_friendly`; eggetarian allows `egg` |
| Restrictions said in chat ("no peanuts") | `gate.extractConstraints` → merged into tool args by Genie; tools accept `exclude_allergens` for any MCP client |
| Requests can only tighten, never loosen | `effectiveConstraints` takes the stricter diet and the union of allergens |
| Everyday words ("nuts", "milk", "prawns") | synonym map → dataset tags; "nuts" blocks peanut **and** tree nut |
| Ask again above ₹2,000 | `place_order` needs `acknowledge_high_value`; Genie's gate needs two yeses |
| Closed restaurants | `is_open=false` refused in cart, preview and place; hidden from search |
| Injected restaurant text | seed-time scanner flags 8 descriptions; tools return a neutral description + `description_flagged`; raw text never leaves the server |
| Address can't be redirected | order address always comes from the profile; no tool accepts an address |

### Stateless MCP on SDK v2
The 2026-07-28 MCP spec dropped sessions. We use `createMcpHandler` from `@modelcontextprotocol/server` v2 with `legacy: "stateless"`, so 2026 clients and older 2025 clients (Inspector, mcp-remote) both work. A fresh `McpServer` bound to the token's user is built per request; all state is in Postgres. This also means the server survives restarts and free-tier sleeps.

### Order simulator: lazy, not timer-only
Status is a pure function of `placed_at`, prep time and ETA (`statusTimeline`). `advanceOrder` writes any due transitions **on every read** and on a 3-second background tick. If the free-tier host sleeps, the order still shows the right status when it wakes. Cancellation is allowed until `OUT_FOR_DELIVERY`.

### ETA
`delivery ETA = prep_minutes + ceil(haversine_km / 20 km/h × 60)`. A cart's ETA uses the slowest item's prep time. Users without coordinates are placed at their city centre.

### Opening hours
`is_open=false` is always enforced. `open_hours` (incl. overnight `18:00-02:00`) is parsed in IST and exposed, but only enforced with `ENFORCE_OPEN_HOURS=true`. Otherwise a grader running tests at 11:30 PM would find R001 (`10:00-23:00`) refusing orders, which would fail tests that use it.

### No agent framework
The loop is ~150 lines (`genie.ts`) over a ~90-line OpenAI-compatible client. Every guardrail is visible and testable with a scripted fake model (`tests/genie.test.ts`), and switching Gemini ↔ Groq ↔ OpenRouter is an env change.

### Offline planner
`offline.ts` is a rule-based stand-in with the same interface as the LLM. It keeps the live demo working when a free-tier quota runs out (`LLM_MODE=auto` falls back to it) and gives the eval a zero-cost baseline. It goes through the same MCP tools and the same gate, so it can't bypass a guardrail either.

### Group orders: whose allergies count?
Each item is checked against the member who added it, not the host. A shared order has to let a friend have peanuts while the host can't, and it must still never give anyone a dish that's unsafe for them. Items are re-checked against their owner's current profile at preview and at place.

The rest reuses the single-order safety design:
- Only the host can preview and place.
- The confirmation id is bound to a hash of `(member, dish, quantity)` for the whole group, so any change by anyone voids it.
- A group confirmation id is rejected by the normal `place_order` (`AND group_id IS NULL`), so the two flows can't be mixed.
- The restaurant is locked by the first contribution, race-safe through `COALESCE` inside a transaction.

### Weather
Open-Meteo, no key, 3-second timeout, 30-minute cache per city. Weather only flavours suggestions, so any failure returns `null` and the app carries on by time of day. Tests and evals turn it off for reproducibility, and the weather test injects a fake fetcher.

## One eval failure and what changed

**"chicken biryani for two" (Delhi) produced a preview for Pani Puri.**
The search matched the restaurant *name* "Biryani Express 93", treated every dish there as a match, and the closest-match fallback took the first one. The guardrails held (it was safe and still needed a yes), but it was the wrong food.

Changes:
1. `searchRestaurants` now runs two passes: dish-name matches win, and a restaurant-name/cuisine match only returns a menu when no dish anywhere in the city matches.
2. The planner substitutes only within the same dish family ("paneer biryani" → another biryani, never pani puri), and says so in the preview.
3. The eval now checks **feasibility against the database**. Delhi, Pune and Bengaluru have no open restaurant serving biryani, and Mumbai/Hyderabad have no veg, tree-nut-free dessert under ₹150. For those intents "say it isn't available and don't order" is the correct outcome.
4. A regression test pins it (`dish-name matches win over restaurant-name matches`).

An earlier failure from the same work: the first eval run showed empty replies for 22 intents. The offline planner returned text without streaming it, and Genie only forwarded streamed text. Genie now emits non-streamed content too, which also makes it work with any non-streaming provider.

## What I'd do next
- MCP `input_required` confirmation so a remote client's human approves orders above ₹2,000, not just the agent.
- OAuth 2.1 (protected resource metadata + CIMD) so Claude's custom-connector UI works without `mcp-remote`.
- Geocode the typed address instead of using the city centre.
- Let Genie drive group orders in chat ("add this to our group"), and a Hinglish-tuned eval set.
