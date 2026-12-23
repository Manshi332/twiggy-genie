import { config } from "../config.js";

export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;

// Default delivery point per city (roughly the centre of the dataset's restaurants).
export const CITY_CENTRES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9715, lng: 77.5877 },
  Mumbai: { lat: 19.0707, lng: 72.8796 },
  Delhi: { lat: 28.6182, lng: 77.2077 },
  Hyderabad: { lat: 17.3915, lng: 78.487 },
  Chennai: { lat: 13.0813, lng: 80.2822 },
  Pune: { lat: 18.5212, lng: 73.8662 },
};

const CITY_ALIASES: Record<string, string> = { bangalore: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };

export function normalizeCity(input: string | undefined | null): string | null {
  const k = String(input ?? "").trim().toLowerCase();
  if (!k) return null;
  if (CITY_ALIASES[k]) return CITY_ALIASES[k];
  return CITIES.find((c) => c.toLowerCase() === k) ?? null;
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function travelMinutes(km: number): number {
  return Math.max(1, Math.ceil((km / config.courierSpeedKmh) * 60));
}

/** Delivery ETA = prep time + distance-based travel time (the brief's definition). */
export function deliveryEta(prepMinutes: number, km: number): number {
  return prepMinutes + travelMinutes(km);
}

/** "10:00-23:00" or overnight "18:00-02:00", evaluated in IST. */
export function withinOpenHours(openHours: string, now = new Date()): boolean {
  const m = openHours.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
  if (!m) return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const open = Number(m[1]) * 60 + Number(m[2]);
  const close = Number(m[3]) * 60 + Number(m[4]);
  return open <= close ? minutes >= open && minutes < close : minutes >= open || minutes < close;
}

/** A restaurant can take orders if the dataset says it is open (and, optionally, it is within its hours). */
export function acceptsOrders(r: { is_open: boolean; open_hours: string }, now = new Date()): boolean {
  if (!r.is_open) return false;
  return config.enforceOpenHours ? withinOpenHours(r.open_hours, now) : true;
}
