import { acceptsOrders, haversineKm } from "../domain/geo.js";
import { checkDish, effectiveConstraints } from "../domain/guardrails.js";
import { catalog, publicDish } from "./catalog.js";
import { getWeather, type Weather } from "./weather.js";
import type { User } from "./users.js";

/**
 * "What should I eat?" Suggestions from the time of day (IST) and the current weather.
 * Every suggested dish is filtered through the same diet/allergen rules as search.
 */
type Mood = { key: string; reason: string; words: string[] };

const MEALS: Record<string, Mood> = {
  breakfast: { key: "breakfast", reason: "it's breakfast time", words: ["dosa", "idli", "upma", "vada", "poha", "paratha"] },
  lunch: { key: "lunch", reason: "it's lunchtime", words: ["thali", "biryani", "rice", "dal", "rajma", "curry"] },
  snacks: { key: "evening snacks", reason: "it's snack time", words: ["pav", "puri", "chaat", "bhel", "roll", "dabeli", "momo"] },
  dinner: { key: "dinner", reason: "it's dinner time", words: ["paneer", "biryani", "dal makhani", "noodles", "curry", "thali"] },
  late: { key: "late-night bite", reason: "it's late", words: ["roll", "noodles", "fried rice", "brownie", "biryani"] },
};
const RAINY: Mood = { key: "something hot and comforting", reason: "it's raining", words: ["khichdi", "pav bhaji", "dal", "noodles", "biryani", "vada", "soup"] };
const HOT: Mood = { key: "something light and cool", reason: "it's hot outside", words: ["salad", "bhel", "lemon rice", "curd rice", "rasmalai", "custard", "kulfi"] };
const COLD: Mood = { key: "something warm", reason: "it's chilly", words: ["dal makhani", "rogan josh", "khichdi", "biryani", "gulab jamun"] };

export function mealOfDay(now = new Date()): Mood {
  const h = new Date(now.getTime() + 330 * 60_000).getUTCHours(); // IST
  if (h >= 6 && h < 11) return MEALS.breakfast;
  if (h >= 11 && h < 16) return MEALS.lunch;
  if (h >= 16 && h < 19) return MEALS.snacks;
  if (h >= 19 && h < 23) return MEALS.dinner;
  return MEALS.late;
}

export function moodFor(weather: Weather | null, now = new Date()): Mood {
  const meal = mealOfDay(now);
  if (weather?.is_raining) return { ...RAINY, reason: `${RAINY.reason} and ${meal.reason}` };
  if (weather && weather.temperature_c >= 33) return { ...HOT, reason: `${HOT.reason} (${weather.temperature_c}°C) and ${meal.reason}` };
  if (weather && weather.temperature_c <= 16) return { ...COLD, reason: `${COLD.reason} (${weather.temperature_c}°C)` };
  return meal;
}

export async function getSuggestions(user: User, now = new Date(), limit = 5) {
  const weather = await getWeather(user.city);
  const mood = moodFor(weather, now);
  const { restaurants, byRestaurant } = await catalog();
  const c = effectiveConstraints(user);
  const picks: ReturnType<typeof publicDish>[] = [];
  const pickedRestaurant: Record<string, string> = {};
  for (const r of restaurants.values()) {
    if (r.city !== user.city || !acceptsOrders(r)) continue;
    const km = haversineKm(user, r);
    for (const d of byRestaurant.get(r.id) ?? []) {
      const name = d.name.toLowerCase();
      if (!mood.words.some((w) => name.includes(w))) continue;
      if (!checkDish(d, c).ok) continue;
      picks.push(publicDish(d, user, c, km));
      pickedRestaurant[d.id] = r.name;
    }
  }
  // Best rated first, one dish per base name so the list has variety.
  picks.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  const seen = new Set<string>();
  const dishes = [];
  for (const p of picks) {
    const base = p.name.replace(/\s*\(.*\)$/, "");
    if (seen.has(base)) continue;
    seen.add(base);
    dishes.push({ ...p, restaurant_name: pickedRestaurant[p.dish_id] });
    if (dishes.length >= limit) break;
  }
  return {
    city: user.city,
    local_time: new Date(now.getTime() + 330 * 60_000).toISOString().slice(11, 16) + " IST",
    weather,
    mood: mood.key,
    reason: mood.reason,
    dishes,
  };
}
