import type { UISkinLayout } from "../../../shared/cartridge/uiSkin";

type Fields = Record<string, unknown>;
const record = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);

// A theme can change appearance, never the set or order of layout controls.
// Replay only edits relative to the common snapshot. On a concurrent edit to
// one property, keep the unsaved value on the page the author will review.
export function combineSkinDrafts(base: UISkinLayout, layout: UISkinLayout, theme: UISkinLayout, local: "theme" | "layout"): UISkinLayout {
  function merge(original: unknown, shape: unknown, appearance: unknown, field: string): unknown {
    if (original === appearance || shape === appearance) return shape;
    if (Array.isArray(original) && Array.isArray(shape) && Array.isArray(appearance) && (field === "screens" || field === "components")) {
      const key = field === "screens" ? "screen_id" : "component_id";
      const before = new Map(original.map(item => [item[key], item]));
      const after = new Map(appearance.map(item => [item[key], item]));
      return shape.map(item => {
        const from = before.get(item[key]);
        const to = after.get(item[key]);
        if (!from || !to || from.component_type !== item.component_type || to.component_type !== item.component_type) return item;
        return merge(from, item, to, "");
      });
    }
    if (record(shape) && record(appearance) && (record(original) || original === undefined)) {
      const old = original ?? {};
      const result = { ...shape };
      for (const k of new Set([...Object.keys(old), ...Object.keys(appearance)])) {
        if (k === "__proto__") continue;
        const value = merge(old[k], shape[k], appearance[k], k);
        if (value === undefined) delete result[k];
        else result[k] = value;
      }
      return result;
    }
    if (JSON.stringify(original) === JSON.stringify(appearance)) return shape;
    return local === "theme" || JSON.stringify(original) === JSON.stringify(shape) ? appearance : shape;
  }
  return merge(base, layout, theme, "") as UISkinLayout;
}
