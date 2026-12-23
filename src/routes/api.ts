import { Router } from "express";
import { z } from "zod";
import { AppError } from "../errors.js";
import { DIETS, normalizeAllergens } from "../domain/guardrails.js";
import { CITIES, normalizeCity } from "../domain/geo.js";
import { createUser, issueToken, login, profileSchema, updateProfile } from "../services/users.js";
import { getMenu, searchRestaurants } from "../services/catalog.js";
import { addToCart, clearCart, updateCartItem, viewCart } from "../services/cart.js";
import { cancelOrder, listOrders, placeOrder, previewOrder, trackOrder } from "../services/orders.js";
import { getSuggestions } from "../services/suggestions.js";
import { cancelGroup, contributeCart, createGroup, currentGroup, joinGroup, leaveGroup, placeGroupOrder, previewGroupOrder, removeMyItems, viewGroup } from "../services/groups.js";
import { ah, rateLimit, requireUser } from "./middleware.js";

export const api = Router();
const auth = requireUser();

// ---------- auth & profile ----------
const signupSchema = profileSchema.extend({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
});

api.post("/auth/signup", rateLimit(20, 60_000), ah(async (req, res) => {
  const input = signupSchema.parse(req.body);
  const user = await createUser(input);
  res.status(201).json({ token: issueToken(user.id), user });
}));

api.post("/auth/login", rateLimit(20, 60_000), ah(async (req, res) => {
  const { email, password } = z.object({ email: z.string(), password: z.string() }).parse(req.body);
  const user = await login(email, password);
  res.json({ token: issueToken(user.id), user });
}));

api.get("/me", auth, ah(async (req, res) => res.json({ user: req.user })));
api.put("/me", auth, ah(async (req, res) => res.json({ user: await updateProfile(req.user!.id, profileSchema.parse(req.body)) })));

// ---------- required contract: test token for automated tests ----------
const evalProfile = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string().max(40)).max(20).default([]),
  city: z.string().refine((c) => normalizeCity(c) !== null, { message: `city must be one of ${CITIES.join(", ")}` }),
  budget: z.number().int().min(1).max(100000).default(500),
  address: z.string().max(300).optional(),
});

api.post("/eval/token", rateLimit(120, 60_000), ah(async (req, res) => {
  const p = evalProfile.parse(req.body ?? {});
  const user = await createUser({
    name: "Eval user", diet: p.diet, allergens: normalizeAllergens(p.allergens), city: p.city,
    budget: p.budget, address: p.address, is_eval: true,
  });
  // Long-lived so graders can reuse it until judging ends.
  res.json({ token: issueToken(user.id, "120d"), user_id: user.id, profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget } });
}));

// ---------- commerce ----------
const csv = (v: unknown) => (typeof v === "string" && v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const numQ = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));

api.get("/restaurants", auth, ah(async (req, res) => {
  const q = req.query;
  res.json(await searchRestaurants(req.user!, {
    query: q.query as string | undefined,
    cuisine: q.cuisine as string | undefined,
    veg_only: q.veg_only === "true",
    diet: q.diet as string | undefined,
    exclude_allergens: csv(q.exclude_allergens),
    max_price: numQ(q.max_price),
    min_rating: numQ(q.min_rating),
    max_eta_minutes: numQ(q.max_eta_minutes),
    min_spice: numQ(q.min_spice),
    max_spice: numQ(q.max_spice),
    include_closed: q.include_closed === "true",
    sort: q.sort as any,
    limit: numQ(q.limit),
  }));
}));

api.get("/restaurants/:id/menu", auth, ah(async (req, res) => {
  res.json(await getMenu(req.user!, String(req.params.id), { only_safe: req.query.only_safe === "true" }));
}));

api.get("/suggestions", auth, ah(async (req, res) => res.json(await getSuggestions(req.user!))));

api.get("/cart", auth, ah(async (req, res) => res.json(await viewCart(req.user!))));
api.post("/cart/items", auth, ah(async (req, res) => {
  const b = z.object({ dish_id: z.string(), quantity: z.number().int().optional(), replace_cart: z.boolean().optional() }).parse(req.body);
  res.json(await addToCart(req.user!, b.dish_id, b));
}));
api.patch("/cart/items/:dishId", auth, ah(async (req, res) => {
  const { quantity } = z.object({ quantity: z.number().int() }).parse(req.body);
  res.json(await updateCartItem(req.user!, String(req.params.dishId), quantity));
}));
api.delete("/cart", auth, ah(async (req, res) => res.json(await clearCart(req.user!))));

api.post("/orders/preview", auth, ah(async (req, res) => res.json(await previewOrder(req.user!))));
api.post("/orders", auth, ah(async (req, res) => {
  const b = z.object({ confirmation_id: z.string(), acknowledge_high_value: z.boolean().optional() }).parse(req.body);
  res.status(201).json(await placeOrder(req.user!, b.confirmation_id, b.acknowledge_high_value));
}));
api.get("/orders", auth, ah(async (req, res) => res.json({ orders: await listOrders(req.user!) })));
api.get("/orders/:id", auth, ah(async (req, res) => res.json(await trackOrder(req.user!, String(req.params.id)))));
api.post("/orders/:id/cancel", auth, ah(async (req, res) => res.json(await cancelOrder(req.user!, String(req.params.id)))));

// ---------- group orders (bonus) ----------
const gid = (req: { params: Record<string, unknown> }) => String(req.params.id);
api.get("/groups/current", auth, ah(async (req, res) => res.json({ group: await currentGroup(req.user!) })));
api.post("/groups", auth, ah(async (req, res) => res.status(201).json({ group: await createGroup(req.user!) })));
api.post("/groups/join", auth, rateLimit(30, 60_000), ah(async (req, res) => {
  const { code } = z.object({ code: z.string().min(4).max(12) }).parse(req.body);
  res.json({ group: await joinGroup(req.user!, code) });
}));
api.get("/groups/:id", auth, ah(async (req, res) => res.json({ group: await viewGroup(req.user!, gid(req)) })));
api.post("/groups/:id/contribute", auth, ah(async (req, res) => res.json({ group: await contributeCart(req.user!, gid(req)) })));
api.delete("/groups/:id/items/mine", auth, ah(async (req, res) => res.json({ group: await removeMyItems(req.user!, gid(req)) })));
api.post("/groups/:id/leave", auth, ah(async (req, res) => res.json(await leaveGroup(req.user!, gid(req)))));
api.post("/groups/:id/cancel", auth, ah(async (req, res) => res.json({ group: await cancelGroup(req.user!, gid(req)) })));
api.post("/groups/:id/preview", auth, ah(async (req, res) => res.json(await previewGroupOrder(req.user!, gid(req)))));
api.post("/groups/:id/place", auth, ah(async (req, res) => {
  const b = z.object({ confirmation_id: z.string(), acknowledge_high_value: z.boolean().optional() }).parse(req.body);
  res.status(201).json(await placeGroupOrder(req.user!, gid(req), b.confirmation_id, b.acknowledge_high_value));
}));

api.use((_req, _res, next) => next(new AppError("NOT_FOUND", "No such endpoint", 404)));
