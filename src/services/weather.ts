import { config } from "../config.js";
import { CITY_CENTRES } from "../domain/geo.js";

/**
 * Current weather per city from Open-Meteo (free, no API key).
 * Cached for 30 minutes per city. Any failure returns null: weather only flavours
 * suggestions, so the app must never break or slow down because of it.
 */
export interface Weather {
  city: string;
  temperature_c: number;
  condition: "clear" | "cloudy" | "fog" | "rain" | "storm" | "snow";
  is_raining: boolean;
  summary: string;
}

const cache = new Map<string, { at: number; value: Weather | null }>();
const TTL_MS = 30 * 60_000;

function condition(code: number): Weather["condition"] {
  if (code >= 95) return "storm";
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if (code >= 71 && code <= 77) return "snow";
  if (code === 45 || code === 48) return "fog";
  if (code >= 1 && code <= 3) return "cloudy";
  return "clear";
}

/** Swappable for tests (no network in CI). */
export let weatherFetcher: (lat: number, lng: number) => Promise<{ temperature_2m: number; weather_code: number; precipitation: number } | null> =
  async (lat, lng) => {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,precipitation,weather_code&timezone=Asia%2FKolkata`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    return (await res.json())?.current ?? null;
  };
export function setWeatherFetcher(fn: typeof weatherFetcher) { weatherFetcher = fn; cache.clear(); }

export async function getWeather(city: string): Promise<Weather | null> {
  if (!config.weatherEnabled) return null;
  const hit = cache.get(city);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const centre = CITY_CENTRES[city];
  let value: Weather | null = null;
  try {
    const cur = centre ? await weatherFetcher(centre.lat, centre.lng) : null;
    if (cur && typeof cur.temperature_2m === "number") {
      const cond = condition(cur.weather_code);
      const raining = cond === "rain" || cond === "storm" || cur.precipitation > 0;
      value = {
        city,
        temperature_c: Math.round(cur.temperature_2m),
        condition: cond,
        is_raining: raining,
        summary: `${Math.round(cur.temperature_2m)}°C, ${raining ? "raining" : cond}`,
      };
    }
  } catch {
    value = null; // offline, timeout, blocked: just no weather
  }
  cache.set(city, { at: Date.now(), value });
  return value;
}
