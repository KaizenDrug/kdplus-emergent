import { productCost, productMargin } from "./productMargin";

test("uses current average cost instead of stored margin or acquisition cost", () => {
  expect(productMargin({ price: 70, average_cost: 49, acquisition_cost: 40, margin_pct: 50 }, new Map())).toBeCloseTo(30);
});

test("promotion uses current component quantity and cost", () => {
  const products = new Map([["regular", { average_cost: 5, acquisition_cost: 4 }]]);
  expect(productMargin({ product_type: "PROMO", price: 50, average_cost: 32,
    components: [{ product_id: "regular", quantity: 8 }] }, products)).toBeCloseTo(20);
});

test("missing component or cost and zero price display unavailable margin", () => {
  expect(productMargin({ price: 10 }, new Map())).toBeNull();
  expect(productMargin({ price: 0, average_cost: 5 }, new Map())).toBeNull();
  expect(productMargin({ product_type: "PROMO", price: 10,
    components: [{ product_id: "missing", quantity: 1 }] }, new Map())).toBeNull();
});

test("supports negative margins and explicitly recorded zero costs", () => {
  expect(productMargin({ price: 10, average_cost: 12 }, new Map())).toBeCloseTo(-20);
  expect(productMargin({ price: 10, average_cost: 0, acquisition_cost: 0 }, new Map())).toBe(100);
});


test("Omega Pain Killer ignores a stale 100 percent margin after receipt cost changes", () => {
  const item = { price: 36, average_cost: 31.93, acquisition_cost: 0, margin_pct: 100 };
  expect(productMargin(item, new Map()).toFixed(2)).toBe("11.31");
  expect(productMargin({ ...item, price: 40 }, new Map()).toFixed(2)).toBe("20.18");
  expect(productMargin({ ...item, average_cost: 30 }, new Map()).toFixed(2)).toBe("16.67");
});


test("Bonakid uses the displayed current average cost instead of a stale negative margin", () => {
  const item = { price: 797, average_cost: 767.67, acquisition_cost: 861.48, margin_pct: -8.09 };
  expect(productCost(item, new Map())).toBe(767.67);
  expect(productMargin(item, new Map()).toFixed(2)).toBe("3.68");
});

test("promotion cost display and margin use the same live component costs", () => {
  const item = { product_type: "PROMO", price: 797, average_cost: 767.67, components: [{ product_id: "component", quantity: 2 }] };
  const byId = new Map([["component", { average_cost: 430.74 }]]);
  expect(productCost(item, byId)).toBeCloseTo(861.48);
  expect(productMargin(item, byId).toFixed(2)).toBe("-8.09");
});
