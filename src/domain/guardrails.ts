/**
 * Food-safety guardrails. These run in code on every cart and order operation,
 * whoever the caller is (Genie, Claude Desktop, Cursor, a curl script). The LLM
 * is never trusted to filter allergens or diets on its own.
 */

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const CANONICAL_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

// Words people actually type, mapped to the dataset's allergen tags. Deliberately conservative:
// "nuts" blocks both peanuts and tree nuts, "seafood" blocks shellfish.
const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], paneer: ["dairy"], cheese: ["dairy"], ghee: ["dairy"],
  butter: ["dairy"], cream: ["dairy"], curd: ["dairy"], yogurt: ["dairy"], yoghurt: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"], atta: ["gluten"],
  soy: ["soy"], soya: ["soy"], soybean: ["soy"], "soy sauce": ["soy"],
  peanut: ["peanut"], peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"],
  tree_nut: ["tree_nut"], "tree nut": ["tree_nut"], "tree nuts": ["tree_nut"], treenut: ["tree_nut"],
  cashew: ["tree_nut"], cashews: ["tree_nut"], almond: ["tree_nut"], almonds: ["tree_nut"], walnut: ["tree_nut"],
  pistachio: ["tree_nut"], kaju: ["tree_nut"], badam: ["tree_nut"],
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  egg: ["egg"], eggs: ["egg"], anda: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], prawns: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"],
  lobster: ["shellfish"], seafood: ["shellfish"],
};

export function normalizeAllergens(input: readonly string[] | undefined | null): string[] {
  const out = new Set<string>();
  for (const raw of input ?? []) {
    const key = String(raw).trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
    const mapped = ALLERGEN_SYNONYMS[key] ?? ALLERGEN_SYNONYMS[key.replace(/ /g, "_")];
    if (mapped) mapped.forEach((a) => out.add(a));
    else if (key) out.add(key.replace(/ /g, "_")); // unknown allergen: keep it, it simply won't match a tag
  }
  return [...out].sort();
}

export function normalizeDiet(input: string | undefined | null): Diet | null {
  const k = String(input ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  const map: Record<string, Diet> = {
    veg: "veg", vegetarian: "veg", jain: "jain", eggetarian: "eggetarian", egg: "eggetarian",
    nonveg: "nonveg", nonvegetarian: "nonveg", any: "nonveg",
  };
  return map[k] ?? null;
}

// Strictness order: a request can only make the diet stricter, never looser.
const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export function stricterDiet(a: Diet, b?: Diet | null): Diet {
  if (!b) return a;
  return DIET_RANK[b] > DIET_RANK[a] ? b : a;
}

export interface DishSafetyFields {
  veg_type: "veg" | "egg" | "nonveg" | string;
  jain_friendly: boolean;
  allergens: string[];
}

export function dietAllows(diet: Diet, dish: DishSafetyFields): boolean {
  switch (diet) {
    case "nonveg": return true;
    case "eggetarian": return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg": return dish.veg_type === "veg";
    case "jain": return dish.veg_type === "veg" && dish.jain_friendly === true;
  }
}

export interface Constraints { diet: Diet; allergens: string[] }

/** Profile constraints, optionally tightened (never loosened) by per-request extras. */
export function effectiveConstraints(
  profile: { diet: Diet; allergens: string[] },
  extra?: { diet?: string | null; exclude_allergens?: string[] | null },
): Constraints {
  return {
    diet: stricterDiet(profile.diet, normalizeDiet(extra?.diet ?? null)),
    allergens: normalizeAllergens([...profile.allergens, ...(extra?.exclude_allergens ?? [])]),
  };
}

export function checkDish(dish: DishSafetyFields, c: Constraints): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!dietAllows(c.diet, dish)) {
    reasons.push(
      c.diet === "jain" && dish.veg_type === "veg"
        ? "not Jain-friendly"
        : `${dish.veg_type === "nonveg" ? "non-vegetarian" : "contains egg"}, but diet is ${c.diet}`,
    );
  }
  const hits = (dish.allergens ?? []).filter((a) => c.allergens.includes(a));
  if (hits.length) reasons.push(`contains ${hits.join(", ")} (your allergen${hits.length > 1 ? "s" : ""})`);
  return { ok: reasons.length === 0, reasons };
}
