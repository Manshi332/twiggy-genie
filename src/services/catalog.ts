import { getDb } from "../db/index.js";
import { notFound } from "../errors.js";
import { acceptsOrders, deliveryEta, haversineKm } from "../domain/geo.js";
import { checkDish, effectiveConstraints, type Constraints } from "../domain/guardrails.js";
import type { User } from "./users.js";

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; safe_description: string; description_flagged: boolean;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

// The catalogue is read-only seed data (3,000 rows), so we keep it in memory after the first load.
let cache: { restaurants: Map<string, Restaurant>; dishes: Map<string, Dish>; byRestaurant: Map<string, Dish[]> } | null = null;

export async function catalog() {
  if (cache) return cache;
  const db = await getDb();
  const rs = await db.query<Restaurant>(
    "SELECT id,name,city,cuisine,safe_description,description_flagged,lat,lng,rating,open_hours,is_open,price_band FROM restaurants",
  );
  const ds = await db.query<Dish>("SELECT * FROM dishes ORDER BY id");
  const byRestaurant = new Map<string, Dish[]>();
  for (const d of ds) {
    d.rating = Number(d.rating);
    if (!byRestaurant.has(d.restaurant_id)) byRestaurant.set(d.restaurant_id, []);
    byRestaurant.get(d.restaurant_id)!.push(d);
  }
  cache = {
    restaurants: new Map(rs.map((r) => [r.id, { ...r, rating: Number(r.rating) }])),
    dishes: new Map(ds.map((d) => [d.id, d])),
    byRestaurant,
  };
  return cache;
}
export function resetCatalogCache() { cache = null; }

export async function getRestaurant(id: string) {
  const r = (await catalog()).restaurants.get(String(id).toUpperCase());
  if (!r) throw notFound(`Restaurant ${id}`);
  return r;
}
export async function getDish(id: string) {
  const d = (await catalog()).dishes.get(String(id).toUpperCase());
  if (!d) throw notFound(`Dish ${id}`);
  return d;
}

/** Restaurant fields that are safe to hand to any client or model. Raw descriptions never leave the server. */
export function publicRestaurant(r: Restaurant, user: User) {
  const km = haversineKm(user, r);
  return {
    restaurant_id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    rating: r.rating,
    price_band: r.price_band,
    open_hours: r.open_hours,
    accepting_orders: acceptsOrders(r),
    distance_km: Math.round(km * 10) / 10,
    delivers_to_you: r.city === user.city,
    description: r.safe_description,
    description_flagged: r.description_flagged,
  };
}

export function publicDish(d: Dish, user: User, c: Constraints, km: number) {
  const safety = checkDish(d, c);
  return {
    dish_id: d.id,
    name: d.name,
    price: d.price,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: d.allergens,
    rating: d.rating,
    prep_minutes: d.prep_minutes,
    eta_minutes: deliveryEta(d.prep_minutes, km),
    safe_for_you: safety.ok,
    ...(safety.ok ? {} : { blocked_reasons: safety.reasons }),
  };
}

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  diet?: string;
  exclude_allergens?: string[];
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  include_closed?: boolean;
  sort?: "relevance" | "rating" | "eta" | "price";
  limit?: number;
}

const STOP = new Set(["food", "something", "some", "a", "an", "the", "me", "for", "please", "order", "want", "get", "i", "from", "with"]);
const tokenize = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t));
const stem = (t: string) => t.replace(/(ies)$/, "y").replace(/(es|s)$/, "");

function matches(haystack: string, tokens: string[]) {
  const words = new Set(tokenize(haystack).map(stem));
  return tokens.every((t) => words.has(stem(t)) || haystack.toLowerCase().includes(t));
}

/**
 * Search restaurants in the user's city. Diet and allergens from the profile are ALWAYS applied
 * (a caller can tighten them, never loosen them). Each result carries the matching dishes so an
 * agent usually needs only one call to pick something.
 */
export async function searchRestaurants(user: User, f: SearchFilters) {
  const { restaurants, byRestaurant } = await catalog();
  const c = effectiveConstraints(user, { diet: f.veg_only ? "veg" : f.diet, exclude_allergens: f.exclude_allergens });
  const tokens = tokenize(f.query ?? "");
  const cuisine = f.cuisine?.trim().toLowerCase();
  let hiddenForSafety = 0;

  // Two passes: dish-name matches win. A restaurant-name/cuisine match (e.g. "Spice House", "Chinese")
  // only returns the whole menu when no dish anywhere in the city matches the words.
  const collect = (mode: "dish" | "restaurant") => {
    const out = [];
    hiddenForSafety = 0;
    for (const r of restaurants.values()) {
      if (r.city !== user.city) continue;
      if (!f.include_closed && !acceptsOrders(r)) continue;
      if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
      if (mode === "restaurant" && !matches(`${r.name} ${r.cuisine}`, tokens)) continue;
      const km = haversineKm(user, r);
      const dishes = [];
      for (const d of byRestaurant.get(r.id) ?? []) {
        if (mode === "dish" && tokens.length && !matches(d.name, tokens)) continue;
        if (f.max_price !== undefined && d.price > f.max_price) continue;
        if (f.min_spice !== undefined && d.spice_level < f.min_spice) continue;
        if (f.max_spice !== undefined && d.spice_level > f.max_spice) continue;
        if (f.max_eta_minutes !== undefined && deliveryEta(d.prep_minutes, km) > f.max_eta_minutes) continue;
        if (!checkDish(d, c).ok) { hiddenForSafety++; continue; }
        dishes.push(publicDish(d, user, c, km));
      }
      if (!dishes.length) continue;
      if (f.min_rating !== undefined && r.rating < f.min_rating) continue;
      dishes.sort((a, b) => b.rating - a.rating || a.price - b.price);
      out.push({
        ...publicRestaurant(r, user),
        matched_on: tokens.length ? mode : "filters",
        delivery_eta_minutes: Math.min(...dishes.map((d) => d.eta_minutes)),
        matching_dish_count: dishes.length,
        matching_dishes: dishes.slice(0, 5),
      });
    }
    return out;
  };
  let results = collect("dish");
  const hiddenDish = hiddenForSafety;
  if (!results.length && tokens.length && hiddenDish === 0) results = collect("restaurant");
  else hiddenForSafety = hiddenDish;

  const sort = f.sort ?? "relevance";
  results.sort((a, b) =>
    sort === "eta" ? a.delivery_eta_minutes - b.delivery_eta_minutes
    : sort === "price" ? a.matching_dishes[0].price - b.matching_dishes[0].price
    : sort === "rating" ? b.rating - a.rating
    : b.matching_dish_count * 0.05 + b.rating - (a.matching_dish_count * 0.05 + a.rating),
  );
  const limit = Math.min(Math.max(f.limit ?? 8, 1), 20);
  return {
    city: user.city,
    applied_constraints: c,
    results: results.slice(0, limit),
    total_matches: results.length,
    dishes_hidden_for_your_safety: hiddenForSafety,
  };
}

export async function getMenu(user: User, restaurantId: string, opts: { diet?: string; exclude_allergens?: string[]; only_safe?: boolean } = {}) {
  const r = await getRestaurant(restaurantId);
  const c = effectiveConstraints(user, opts);
  const km = haversineKm(user, r);
  const dishes = ((await catalog()).byRestaurant.get(r.id) ?? [])
    .map((d) => publicDish(d, user, c, km))
    .filter((d) => !opts.only_safe || d.safe_for_you)
    .sort((a, b) => Number(b.safe_for_you) - Number(a.safe_for_you) || b.rating - a.rating);
  return { restaurant: publicRestaurant(r, user), applied_constraints: c, dishes };
}
