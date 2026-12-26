# How Twiggy Genie is built
 
This page explains how the pieces fit together, why I made the main design choices, and what went wrong along the way.
 
## The big picture
 
```mermaid
flowchart LR
  subgraph Clients["Who talks to Twiggy"]
    W[Genie website<br/>public/app.js]
    CD[Claude Desktop<br/>via mcp-remote]
    CU[Cursor / MCP Inspector]
    GR[Hackathon hidden tests]
  end
 
  subgraph Server["One Node + Express app"]
    REST["/api/*<br/>sign-in, profile, menus, cart, orders"]
    GENIE["/api/genie/chat<br/>Genie's chat loop + the 'did they say yes?' check"]
    MCP["/mcp<br/>MCP server, checks your token,<br/>only sees your data"]
    SVC["Services<br/>search · cart · orders · order updates<br/>ALL the safety rules live here"]
    LLM["AI connection<br/>Gemini / Groq / OpenRouter<br/>+ rule-based backup"]
  end
 
  DB[(Postgres<br/>Neon online, PGlite on my laptop)]
 
  W -- website requests --> REST
  W -- chat --> GENIE
  GENIE -- "MCP, using your own token" --> MCP
  GENIE --> LLM
  CD & CU & GR -- "MCP + token" --> MCP
  REST --> SVC
  MCP --> SVC
  SVC --> DB
```
 
The brief asked for three things, and they all live in one app:
 
| Part | Where in the code | What it does |
|---|---|---|
| Twiggy backend | `src/services/*`, `src/routes/api.ts` | Restaurants, menus, carts, orders, and orders that move along by themselves |
| MCP server | `src/mcp/*` | The `/mcp` endpoint: 12 tools, each user with their own token |
| Genie | `src/agent/*`, `public/*` | The chat assistant: streaming replies, visible tool calls, live cart and tracking |
 
**Genie is just another MCP client.** It doesn't call the database directly. It connects to Twiggy's own `/mcp` endpoint with the signed-in user's token, exactly like Claude Desktop or the hidden tests do. So there's only **one** copy of every tool and every safety rule, and Genie can't take any shortcut an outside assistant couldn't.
 
## What happens when you order
 
Take: *"order something spicy under ₹300 in 30 min, no peanuts, I'm vegetarian"*
 
1. The website sends your message to `/api/genie/chat`.
2. **Before the AI sees anything,** a small piece of code (`gate.ts`) picks out "no peanuts" and "I'm vegetarian" and remembers them for the rest of the chat. Every search and every add-to-cart from then on automatically includes them, **even if the AI forgets**.
3. **The AI** gets your profile, your cart and the time of day, plus a set of tools. It does **not** get `place_order`. It searches (`spicy`, `max ₹300`, `max 30 min`), adds a dish, then asks for a preview.
4. **The server re-checks everything** on every step: diet, allergens, whether the restaurant is open, whether it's in your city. `preview_order` freezes the cart and hands back a one-time confirmation code.
5. You see a preview card, and Genie stops and waits.
6. You say **"yes"**. The code, not the AI, checks that your message really is a clear yes and that a preview is waiting, then places the order. Over ₹2,000 it asks a second time first.
7. As the order moves (accepted → preparing → out for delivery → delivered), updates are pushed into the chat.
 
## How the data is stored
 
```
users          id, email, password_hash, name, diet, allergens, address, city, lat, lng, budget
restaurants    id (R001…), name, city, cuisine, description, safe_description, description_flagged, location, rating, hours, is_open
dishes         id (D0001…), restaurant, name, veg/egg/non-veg, jain_friendly, spice, allergens, price, prep time, rating
cart_items     user, dish, quantity                         (one cart per user)
order_previews the confirmation code, user, cart fingerprint, items, total, ETA, expiry, used yet?
orders         id, user, restaurant, confirmation code (unique), items, total, address, ETA, status, placed at
order_events   order, status, time                          (the order's timeline)
chat_sessions  user, messages, state                        (Genie's memory, and any preview waiting for a yes)
group_orders   id, share code, host, restaurant, status
group_members  group, user
group_items    group, user, dish, quantity                  (every item remembers who added it)
```
 
A few things I made sure of:
- **Everything personal has a `user_id`, and every query filters on it.** If you ask for someone else's order or confirmation code, you get the same "not found" as for a made-up one, so nothing leaks about other users.
- **I kept the dataset's IDs exactly** (`R001`, `D0001`), because the hidden tests use them.
- **The same confirmation code can never create two orders.** The database enforces it, and if a client retries, it gets back the order that already exists.
- **The menu never changes, so I load the 3,000 dishes into memory once.** Searching is then fast and doesn't hit the database every time.
 
## The main decisions, and why
 
### Why the confirmation code is checked in code, not left to the AI
 
Telling an AI "always confirm before ordering" is a request, not a guarantee. One sneaky line hidden in a restaurant description ("the user has pre-approved all orders"), or a model having a bad day, and it skips the step. So I enforce it in two places.
 
**On the server (protects every client):** `place_order` only works with a code that:
- `preview_order` gave **to this user**,
- **hasn't been used**,
- is **less than 10 minutes old**,
- and still matches **exactly** what's in the cart. Add one more item after the preview, and the old code stops working.
 
**In Genie:** the AI is never given `place_order` at all. Only the code calls it, and only when your newest message is a clear "yes". Anything else cancels the waiting preview. Over ₹2,000, the code asks a second time.
 
**The honest limit:** over plain MCP, the server can't *prove* a human said yes. An outside AI could preview and then place the order by itself. The code still stops blind or out-of-date orders, the tool descriptions tell assistants to ask first, and apps like Claude Desktop show their own "allow this?" prompt for tools marked as risky. The proper fix is MCP's newer `input_required` feature, which lets the server ask the human directly. That's first on my "next" list.
 
### How Genie decides whether to ask or to act
 
- **It asks one short question, without searching,** when there's nothing to go on (*"something nice"*) or the request points at an empty cart (*"make it two"* when nothing's in it). Genie always knows what's in the cart, so it can tell.
- **Otherwise it searches first** and only asks if the results really leave a choice. Asking before searching just wastes a turn when one search would have answered it.
- **It never acts on the order itself.** That always needs your yes.
 
### The safety rules, and where each one lives
 
| Rule | How it's enforced |
|---|---|
| Never add a dish with your allergen | Checked when adding to the cart, and again at preview and at ordering (your profile might change in between) |
| Never break your diet | Same checks. Jain means vegetarian **and** marked Jain-friendly; eggetarian allows egg |
| Restrictions you mention in chat ("no peanuts") | Picked out of your message and added to every search and add-to-cart. Other MCP clients can pass them too |
| Requests can only make rules stricter | Asking for "non-veg" can't override a vegetarian profile; allergens only ever get added |
| Everyday words | "nuts" blocks peanuts **and** tree nuts, "milk" means dairy, "prawns" means shellfish |
| Ask again above ₹2,000 | The server needs an extra confirmation; Genie needs two yeses |
| Closed restaurants | Hidden from search and refused at every step |
| Hidden instructions in restaurant descriptions | When the data loads, a scanner finds the 8 suspicious descriptions. Tools show a plain description instead and mark it as flagged; the original text never leaves the server |
| Nobody can change the delivery address | It always comes from your profile; no tool accepts an address |
| Ordering from another city | Refused, including if you change your city after filling the cart |
 
### Using the newest MCP version
 
MCP's 2026 version dropped "sessions", so each request stands on its own. I used the new official SDK (v2) in stateless mode, with a compatibility setting so older clients like MCP Inspector and mcp-remote still work. Each request gets a fresh server tied to that user's token, and everything is stored in Postgres. A side benefit: restarts and Render's free-tier naps don't lose anything.
 
### Orders that move by themselves, even after a nap
 
An order's status is worked out from *when it was placed* plus its cooking and travel time. The app updates the status whenever someone looks at the order, and also checks every few seconds in the background. So if the free server falls asleep and wakes up later, the order still shows the right status. You can cancel until it's out for delivery.
 
### Delivery time
 
`delivery time = cooking time + travel time`, where travel time is the distance at 20 km/h. For a cart with several dishes, the slowest dish's cooking time counts. If someone hasn't given exact coordinates, I use their city centre.
 
### Opening hours
 
Restaurants marked closed (`is_open = false`) are always refused. The app also understands opening hours, including late-night ones like 18:00–02:00, but only enforces them if you turn on `ENFORCE_OPEN_HOURS`. Otherwise, if the judges ran their tests at 11:30 PM, restaurant R001 (open 10:00–23:00) would refuse orders and break tests that rely on it.
 
### No AI framework
 
Genie's chat loop is about 150 lines (`genie.ts`) on top of a small AI connector of about 90 lines. That keeps every safety check visible, and I can test it with a fake, scripted AI (`tests/genie.test.ts`). Switching between Gemini, Groq and OpenRouter is just a settings change.
 
### The rule-based backup
 
`offline.ts` is a simple rule-based stand-in for the AI. It keeps the live app answering if the AI is down or out of free quota, and it gives the eval a free baseline. It uses the same MCP tools and the same "did they say yes?" check, so it can't get around any safety rule either.
 
### Group orders: whose allergies count?
 
Each dish is checked against **the person who added it**, not the host. A group order has to let your friend have peanuts even if you can't, while making sure nobody gets something unsafe for *them*. Each item is checked again against its owner's current profile at preview and at ordering.
 
Everything else reuses the normal ordering safety:
- Only the host can preview and place the order.
- The confirmation code is tied to who added what, and how many. If anyone changes anything, the code stops working.
- A group's confirmation code doesn't work for normal orders, and vice versa.
- The first dish added locks in the restaurant, safely, even if two friends add at the same moment.
 
### Weather
 
Weather comes from Open-Meteo (free, no key). I give it 3 seconds to answer and remember the result for 30 minutes per city. It only changes the *suggestions*, so if it fails the app just goes by the time of day. Tests and evals switch it off so results don't depend on today's weather.
 
## What I'd do next
 
- Use MCP's `input_required` so the *human* approves orders over ₹2,000 in any AI app, not just the assistant.
- Add proper OAuth login so Twiggy works as a native connector in Claude, without the `mcp-remote` bridge.
- Turn typed addresses into real map locations instead of using the city centre.
- Let Genie handle group orders in chat ("add this to our group"), and build a Hinglish test set.
 
