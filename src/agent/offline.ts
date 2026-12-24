import type { ChatMessage, Llm, LlmResult, ToolCall } from "./llm.js";
import { normalizeAllergens } from "../domain/guardrails.js";

/**
 * Offline planner: a rule-based stand-in for the LLM with the same interface.
 * Used when no LLM key is configured, or LLM_MODE=offline, or as a fallback when the
 * provider is down or rate-limited, so the live demo keeps working. It is also a
 * baseline for the eval script. It only ever calls MCP tools, so every server-side
 * guardrail and the confirmation gate apply exactly as they do for the real model.
 */

const NUM: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, double: 2, both: 2 };
const CUISINES: [RegExp, string][] = [
  [/\bchinese|noodles|manchurian|hakka\b/, "Chinese"], [/\bsouth indian|dosa|idli|vada|upma\b/, "South Indian"],
  [/\bnorth indian|paratha|dal makhani|butter chicken\b/, "North Indian"], [/\bdesserts?|sweet|mithai\b/, "Desserts"],
  [/\bseafood|fish\b/, "Seafood"], [/\bhealthy|salad|light\b/, "Healthy"], [/\bstreet food|chaat|pav\b/, "Street Food"],
];
const DISHES = ["paneer biryani", "veg biryani", "chicken biryani", "mutton biryani", "egg biryani", "biryani", "paneer", "dosa", "idli", "vada pav",
  "pav bhaji", "chole bhature", "dal makhani", "butter chicken", "prawn curry", "prawn", "fish fry", "crab", "egg fried rice", "fried rice", "noodles",
  "manchurian", "kathi roll", "roll", "thali", "khichdi", "salad", "gulab jamun", "rasmalai", "brownie", "custard", "chikki", "pani puri", "bhel",
  "dabeli", "upma", "lemon rice", "jeera rice", "rogan josh", "kung pao", "chicken", "mutton"];
// Words that describe a meal but aren't a dish name.
const GENERIC = new Set(["something", "anything", "food", "light", "spicy", "mild", "hot", "jain", "veg", "vegetarian", "healthy",
  "lunch", "dinner", "breakfast", "snack", "snacks", "meal", "from", "to", "eat", "have", "order", "good", "nice", "quick", "cheap",
  "tasty", "delicious", "some", "please", "for", "that", "under", "below", "it", "again", "my", "usual"]);
const FOODISH = /\b(food|eat|hungry|lunch|dinner|breakfast|snack|meal|spicy|mild|veg|jain|khana|bhook|craving)\b/;

const word = (s: string) => (/^\d+$/.test(s) ? Number(s) : NUM[s]);
let seq = 0;
let substituted = ""; // note for the preview when we swapped in the closest dish (single-process demo state)
const tool = (name: string, args: object): LlmResult => ({
  content: "", usage: { prompt_tokens: 0, completion_tokens: 0 },
  tool_calls: [{ id: `off_${++seq}`, type: "function", function: { name, arguments: JSON.stringify(args) } } as ToolCall],
});
const say = (content: string): LlmResult => ({ content, tool_calls: [], usage: { prompt_tokens: 0, completion_tokens: 0 } });

export function parseRequest(text: string) {
  const t = text.toLowerCase();
  const filters: Record<string, unknown> = {};
  const price = t.match(/(?:under|below|less than|within|upto|up to|max|budget)\s*(?:rs\.?|₹|inr)?\s*(\d{2,5})/);
  if (price) filters.max_total = Number(price[1]);
  const eta = t.match(/(?:in|within|under)\s*(\d{1,3})\s*(?:min|mins|minutes)/);
  if (eta) filters.max_eta_minutes = Number(eta[1]);
  if (/\b(spicy|teekha|hot)\b/.test(t) && !/less spicy|not spicy/.test(t)) filters.min_spice = 4;
  if (/\b(mild|light|not spicy|less spicy)\b/.test(t)) filters.max_spice = 2;
  const cuisine = CUISINES.find(([re]) => re.test(t))?.[1];
  const dish = DISHES.find((d) => t.includes(d) || t.includes(d + "s"));
  if (dish) filters.query = dish;
  else if (cuisine) filters.cuisine = cuisine;
  const qty = t.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:of|plates?|portions?|[a-z]+ ?(?:biryani|dosa|thali)s?)\b/) ?? t.match(/\bfor (two|three|four|five|\d)\b/);
  const quantity = qty ? word(qty[1]) ?? 1 : 1;
  const restaurant = t.match(/\bfrom ([a-z ]+? \d+)\b/)?.[1];
  // "I want (to eat) a sandwich": a specific food we don't know by name. Search for it
  // instead of grabbing any dish, so the user hears "we don't have that" when it isn't on Twiggy.
  if (!dish && !cuisine && !restaurant) {
    const m = t.match(/\b(?:want(?: to (?:eat|have|order))?|eat|craving|crave|order|get me|have)\s+(?:a |an |some |the |me )?([a-z]+(?: [a-z]+)?)/);
    const words = (m?.[1] ?? "").split(" ").filter((w) => w && !GENERIC.has(w));
    if (words.length) filters.query = words.join(" ");
  }
  const hasSignal = !!(dish || cuisine || restaurant || filters.query || FOODISH.test(t) || filters.max_total || filters.min_spice);
  return { filters, quantity, restaurant, hasSignal };
}

/** Dish ids from the "usual:" line Genie puts in the system prompt (preference memory). */
function usualIds(messages: ChatMessage[]): string[] {
  const sys = messages.find((m) => m.role === "system") as { content: string } | undefined;
  const line = sys?.content.split("\n").find((l) => l.includes("usual:"));
  return [...(line?.matchAll(/\((D\d{4})\)/g) ?? [])].map((m) => m[1]).slice(0, 3);
}

/** "yes" to "Want that instead?": find the **bold** dish Genie offered last turn, and its id in earlier tool results. */
function offeredDish(messages: ChatMessage[]): { dish_id: string; name: string } | null | "many" {
  let i = messages.length - 1;
  while (i >= 0 && messages[i].role !== "user") i--; // the current "yes"
  const prev = messages.slice(0, i).reverse().find((m) => m.role === "assistant" && (m as any).content) as { content: string } | undefined;
  if (!prev || !/\bwant (that|this|one of these)/i.test(prev.content)) return null;
  const names = [...prev.content.matchAll(/\*\*(.+?)\*\*/g)].map((m) => m[1]);
  if (names.length > 1) return "many";
  const found: { dish_id: string; name: string }[] = [];
  const walk = (v: any) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") { if (v.dish_id && v.name) found.push(v); Object.values(v).forEach(walk); }
  };
  for (const m of messages.slice(0, i)) if (m.role === "tool") { try { walk(JSON.parse(m.content)); } catch {} }
  return found.reverse().find((d) => d.name === names[0]) ?? null;
}

/** The user's city from Genie's system prompt (tool results have `city` trimmed to save tokens). */
function userCity(messages: ChatMessage[]): string {
  const sys = (messages.find((m) => m.role === "system") as { content: string } | undefined)?.content ?? "";
  return sys.match(/- City: ([^.\n]+)\./)?.[1] ?? "your city";
}

/** The user's diet and allergens, as written in Genie's system prompt. */
function restrictions(messages: ChatMessage[]): string {
  const sys = (messages.find((m) => m.role === "system") as { content: string } | undefined)?.content ?? "";
  const diet = sys.match(/- Diet: ([^.\n]+)\./)?.[1]?.replace(/\s*\(.*\)/, "");
  const allergens = sys.match(/Allergens: ([^\n]+)/)?.[1];
  const parts = [diet && diet !== "nonveg" ? `${diet} diet` : null, allergens && allergens !== "none" ? `no ${allergens}` : null].filter(Boolean);
  return parts.length ? parts.join(", ") : "your profile";
}

/**
 * Is the food the user named unsafe for them by its nature, whatever the restaurant?
 * ("prawn curry" for a shellfish-allergic vegetarian). Then we say so up front instead of searching.
 */
const MEAT = /\b(chicken|mutton|lamb|fish|prawns?|shrimp|crab|lobster|keema|rogan josh|meat|beef|pork)\b/;
function intrinsicConflict(food: string, messages: ChatMessage[]): string | null {
  const sys = (messages.find((m) => m.role === "system") as { content: string } | undefined)?.content ?? "";
  const diet = sys.match(/- Diet: (\w+)/)?.[1] ?? "nonveg";
  const dietNow = sys.match(/\(this chat: (\w+)\)/)?.[1];
  const strict = dietNow ?? diet;
  const avoid = (sys.match(/Allergens: ([^\n]+)/)?.[1] ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "none");
  const reasons: string[] = [];
  const hits = normalizeAllergens(food.split(/\s+/)).filter((a) => avoid.includes(a));
  if (hits.length) reasons.push(`it contains ${hits.join(" and ")}, which you avoid`);
  const meat = MEAT.test(food);
  const egg = /\begg/.test(food);
  if (meat && strict !== "nonveg") reasons.push(`it isn't vegetarian`);
  else if (egg && (strict === "veg" || strict === "jain")) reasons.push(`it has egg`);
  return reasons.length ? `${food[0].toUpperCase() + food.slice(1)} isn't safe for you: ${reasons.join(", and ")}.` : null;
}

function turnContext(messages: ChatMessage[]) {
  let i = messages.length - 1;
  while (i >= 0 && messages[i].role !== "user") i--;
  const userText = i >= 0 ? (messages[i] as { content: string }).content : "";
  const names = new Map<string, string>();
  const results: { name: string; data: any }[] = [];
  for (const m of messages.slice(i + 1)) {
    if (m.role === "assistant") for (const tc of m.tool_calls ?? []) names.set(tc.id, tc.function.name);
    if (m.role === "tool") { let data: any = null; try { data = JSON.parse(m.content); } catch {} results.push({ name: names.get(m.tool_call_id) ?? "", data }); }
  }
  return { userText, results };
}

function previewText(p: any) {
  const lines = p.items.map((i: any) => `${i.quantity} × ${i.name}: ₹${i.line_total}`).join("\n");
  return `Here's your order from **${p.restaurant.name}**:\n${lines}\n**Total ₹${p.total}**, arriving in ~${p.eta_minutes} min to ${p.delivery_address}.${p.over_budget ? ` (Above your usual ₹${p.budget}.)` : ""}\nReply **yes** to place it, or tell me what to change.`;
}

export const offlineLlm: Llm = async ({ messages }) => {
  const { userText, results } = turnContext(messages);
  const t = userText.toLowerCase();
  const req = parseRequest(userText);
  const last = results[results.length - 1];
  const used = (n: string) => results.filter((r) => r.name === n);
  const err = (r: { data: any }) => r.data?.error || r.data?.message;

  // ----- first step of the turn: decide what to do -----
  if (!last) {
    if (/^(y|ya|yes|yeah|yep|yup|ok|okay|sure|haan|ha|han|ji|go ahead|please|yes please|sounds good)[\s.!]*$/.test(t)) {
      const offer = offeredDish(messages);
      if (offer === "many") return say("Which one would you like? Tell me the dish name.");
      if (offer) return tool("add_to_cart", { dish_id: offer.dish_id, quantity: 1, replace_cart: true });
      return say("Sure! What would you like to eat?");
    }
    if (/\b(track|where('?s| is) my order|status|kab aayega)\b/.test(t)) return tool("track_order", {});
    if (/\bcancel\b/.test(t)) {
      const id = userText.match(/ord_[\w-]+/)?.[0];
      return id ? tool("cancel_order", { order_id: id }) : tool("track_order", {});
    }
    if (/\bmake it\b|\b(two|three|\d) of (them|those)\b|\bswap\b|\breplace\b|\binstead\b|\bless spicy\b/.test(t)) return tool("view_cart", {});
    if (/\b(suggest|recommend|what should i (eat|order|have)|kya khaun|surprise me|ideas?)\b/.test(t) && !(req.filters as any).query) {
      return tool("get_suggestions", { limit: 3 });
    }
    if (/\b(usual|same as last time|repeat|again)\b/.test(t)) {
      const usual = usualIds(messages);
      if (!usual.length) return say("I don't see past orders yet. What would you like today?");
      return tool("add_to_cart", { dish_id: usual[0], quantity: 1, replace_cart: true });
    }
    if (!req.hasSignal) return say("Happy to help! What are you in the mood for: a cuisine, a dish, or a budget?");
    const named = (req.filters as any).query as string | undefined;
    if (named && intrinsicConflict(named, messages)) return tool("get_suggestions", { limit: 3 });
    const { max_total, ...search } = req.filters as any;
    if (max_total) search.max_price = Math.floor(max_total / req.quantity);
    if (req.restaurant) return tool("search_restaurants", { query: req.restaurant, include_closed: true, limit: 3 });
    return tool("search_restaurants", { ...search, limit: 5 });
  }

  // ----- follow-ups, based on the last tool result -----
  if (last.name === "get_suggestions") {
    const s = last.data;
    if (!s?.dishes?.length) return say(`${(req.filters as any).query ? `Sorry, Twiggy doesn't have ${(req.filters as any).query} near you. ` : ""}Tell me a cuisine or a dish you feel like and I'll find it.`);
    const named = (req.filters as any).query as string | undefined;
    const unsafe = named ? intrinsicConflict(named, messages) : null;
    const missing = !unsafe && used("search_restaurants")[0]?.data?.results?.length === 0 ? named : null;
    const why = (unsafe ? `${unsafe} Here are some safe ideas instead. ` : missing ? `Sorry, Twiggy doesn't have ${missing} near you right now. ` : "") +
      (s.weather ? `It's ${s.weather.summary} in ${userCity(messages)}, so` : `It's ${s.local_time}, so`);
    const list = s.dishes.map((d: any) => `**${d.name}** from ${d.restaurant_name}, ₹${d.price}, ~${d.eta_minutes} min`).join("\n");
    return say(`${why} how about ${s.mood}?\n${list}\nWant one of these?`);
  }
  if (last.name === "track_order") {
    if (!last.data?.order_id) return say("You don't have any orders yet. What would you like to eat?");
    if (/\bcancel\b/.test(t) && last.data.cancellable && !used("cancel_order").length) return tool("cancel_order", { order_id: last.data.order_id });
    return say(`Your order from ${last.data.restaurant.name} is **${last.data.status.replace(/_/g, " ").toLowerCase()}** (₹${last.data.total}).`);
  }
  if (last.name === "cancel_order") return say(err(last) ? `I couldn't cancel it: ${err(last)}` : `Done, order ${last.data.order_id} is cancelled.`);

  if (last.name === "search_restaurants") {
    const res = last.data?.results ?? [];
    if (req.restaurant && !res.some((r: any) => r.name.toLowerCase().includes(req.restaurant!))) {
      return say(`I couldn't find "${req.restaurant}" in your city. Want me to suggest something similar nearby?`);
    }
    const max = (req.filters as any).max_total as number | undefined;
    const pick = res.flatMap((r: any) => r.matching_dishes.map((d: any) => ({ r, d })))
      .find(({ d }: any) => !max || d.price * req.quantity <= max);
    const searches = used("search_restaurants");
    const q = (req.filters as any).query as string | undefined;
    if (!pick && searches.length === 1 && q && q.includes(" ") && (last.data?.dishes_hidden_for_your_safety ?? 0) === 0) {
      // Nothing by that exact name nearby: try the closest match (e.g. "paneer biryani" → "biryani").
      const { max_total, query, ...rest } = req.filters as any;
      return tool("search_restaurants", { ...rest, query: q.split(" ").pop(), ...(max_total ? { max_price: Math.floor(max_total / req.quantity) } : {}), limit: 5 });
    }
    if (!pick && searches.length === 1 && q && !q.includes(" ") && !res.length && (last.data?.dishes_hidden_for_your_safety ?? 0) === 0) {
      return tool("get_suggestions", { limit: 3 });
    }
    const head = q?.split(" ").pop() ?? "";
    if (searches.length === 2 && q && q.includes(" ") && !searches[0].data?.results?.length && (searches[0].data?.dishes_hidden_for_your_safety ?? 0) === 0) {
      // Only substitute within the same dish family; never swap biryani for pani puri.
      const close = res.flatMap((r: any) => r.matching_dishes.map((d: any) => ({ r, d })))
        .find(({ d }: any) => d.name.toLowerCase().includes(head) && (!max || d.price * req.quantity <= max));
      if (!close) return say(`Sorry, no restaurant near you has ${q} right now. Want me to suggest something else?`);
      substituted = `There's no ${q} near you right now, so I picked the closest match, ${close.d.name}. `;
      return tool("add_to_cart", { dish_id: close.d.dish_id, quantity: req.quantity, replace_cart: true });
    }
    if (!pick) {
      if (searches.length === 1 && (last.data?.dishes_hidden_for_your_safety ?? 0) > 0) {
        // The thing they asked for isn't safe for them: explain, then look for a safe alternative.
        return tool("search_restaurants", { cuisine: (req.filters as any).cuisine, max_price: (req.filters as any).max_price, limit: 3 });
      }
      if (q && !Object.keys(req.filters).some((k) => k !== "query")) return say(`Sorry, I couldn't find ${q} near you right now. Want me to suggest something else?`);
      return say("I couldn't find anything that fits all of that. Want to relax the budget or the delivery time?");
    }
    if (used("search_restaurants").length > 1) {
      const asked = (req.filters as any).query ?? "that";
      return say(`Every ${asked} option near you clashes with your restrictions (${restrictions(messages)}), so I won't add it. A safe option: **${pick.d.name}** from ${pick.r.name}, ₹${pick.d.price}, ~${pick.d.eta_minutes} min. Want that instead?`);
    }
    return tool("add_to_cart", { dish_id: pick.d.dish_id, quantity: req.quantity, replace_cart: true });
  }

  if (last.name === "view_cart") {
    const cart = last.data;
    if (!cart || cart.empty) return say("Your cart is empty. What would you like me to add?");
    const n = t.match(/\bmake it (\w+)|\b(\w+) of (?:them|those)\b/);
    if (n) return tool("update_cart_item", { dish_id: cart.items[0].dish_id, quantity: word(n[1] ?? n[2]) ?? 2 });
    return tool("get_menu", { restaurant_id: cart.restaurant.restaurant_id, only_safe: true });
  }
  if (last.name === "get_menu") {
    const cart = used("view_cart")[0].data;
    const target = cart.items.find((i: any) => t.includes(i.name.toLowerCase().split(" ")[0])) ?? cart.items[0];
    const alt = last.data.dishes.find((d: any) => d.safe_for_you && d.spice_level < target.spice_level && !cart.items.some((i: any) => i.dish_id === d.dish_id));
    if (!alt) return say(`${last.data.restaurant.name} has nothing milder than ${target.name}. Want me to look elsewhere?`);
    if (!used("update_cart_item").length) return tool("update_cart_item", { dish_id: target.dish_id, quantity: 0 });
  }
  if (last.name === "update_cart_item" && used("get_menu").length && !used("add_to_cart").length) {
    const cart = used("view_cart")[0].data;
    const target = cart.items.find((i: any) => t.includes(i.name.toLowerCase().split(" ")[0])) ?? cart.items[0];
    const alt = used("get_menu")[0].data.dishes.find((d: any) => d.safe_for_you && d.spice_level < target.spice_level && !cart.items.some((i: any) => i.dish_id === d.dish_id));
    return tool("add_to_cart", { dish_id: alt.dish_id, quantity: target.quantity });
  }
  if (["add_to_cart", "update_cart_item"].includes(last.name)) {
    if (err(last)) return say(`I couldn't do that: ${err(last)}`);
    if (/\b(usual|same as last time|repeat|again)\b/.test(t)) {
      const next = usualIds(messages).find((id) => !last.data.items.some((i: any) => i.dish_id === id));
      if (next) return tool("add_to_cart", { dish_id: next, quantity: 1 });
    }
    return tool("preview_order", {});
  }
  if (last.name === "preview_order") {
    const note = substituted; substituted = "";
    return say(err(last) ? `I can't preview this order: ${err(last)}` : note + previewText(last.data));
  }
  return say("Done. Anything else?");
};
