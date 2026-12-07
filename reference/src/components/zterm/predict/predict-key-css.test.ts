import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * THE PREDICT KEY ON A BOARD ROW IS ALWAYS SEEN. The app's rule for other row keys hides them until the row is hovered on
 * a desk, and draws none on a phone or a desk under 1100 px. This one stands in its own slot, the Pass key's design (zterm-ui-pass.css b). The
 * markup and when the slot is kept are traders.render.test.tsx's ("the Predict key on a perps row").
 */
const sheet = readFileSync("src/styles/zterm-ui-predict-key.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const decl = (selector: string): string => {
  const at = sheet.indexOf(`${selector}{`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return sheet.slice(at + selector.length + 1, sheet.indexOf("}", at));
};

describe("zterm-ui-predict-key.css", () => {
  /* A row's keys are Buy, Predict and Follow, always shown; a perps row carries the Predict key alone. */
  it("shows the key cell without the pointer, one slot wide, and hides nothing in it behind a hover", () => {
    expect(decl(".zt .pk-lb[data-source][data-predict] .pk-lb-act")).toContain("opacity:1");
    expect(decl(".zt .pk-lb[data-source][data-predict] .pk-lb-act")).toContain("grid-template-columns:var(--pd-slot);");
    expect(sheet).not.toMatch(/data-predict\] \.pk-lb-act>:not\(\.pd-slot\)\{opacity/);
    expect(sheet).not.toMatch(/:hover/);
  });

  it("draws the slot on a narrow desk and a phone, where the app hides every other row key", () => {
    // zterm.css hides .pk-lb-act under 1100 px with !important: the slot answers at the same strength.
    expect(sheet).toMatch(/@media \(max-width:1100px\)\{[^@]*\.zt \.pk-lb\[data-source\]\[data-predict\] \.pk-lb-act\{display:grid!important;grid-template-columns:var\(--pd-slot\)\}/);
    expect(decl(".zt .mob .pk-lb[data-source][data-predict] .pk-lb-r")).toBe("grid-template-columns:34px minmax(0,1fr) 76px var(--pd-slot)");
  });

  it("says the board's columns at the board sheet's own weight, never an equal one decided by load order", () => {
    // zterm-ui-board.css: `.zt .pk-lb[data-source] :is(.pk-lb-h,.pk-lb-r){grid-template-columns:...}`.
    expect(sheet).not.toMatch(/\.pk-lb\[data-predict\]/);
    expect(sheet).toContain("@media (min-width:1101px){.zt .pk-lb[data-source][data-predict] :is(.pk-lb-h,.pk-lb-r){grid-template-columns:56px minmax(150px,1.4fr) minmax(140px,1.6fr) calc(var(--pd-slot) + 20px)}}");
  });

  it("is pressed at 44 px on a phone though drawn 36 tall", () => {
    expect(decl(".zt .mob .pk-lb[data-source][data-predict] .pd-rowkey")).toContain("height:36px");
    expect(decl(".zt .mob .pk-lb[data-source][data-predict] .pd-rowkey::after")).toBe('content:"";position:absolute;inset:-4px 0');
  });

  it("shows the podium's key too, one class over the stage's equal-weight rule, and alone on a phone", () => {
    expect(decl(".zt[class] .pk-lb[data-source][data-predict] .pk-pd-act")).toBe("opacity:1");
    expect(decl(".zt .mob .pk-lb[data-source][data-predict] .pk-pd-act:has(.pd-rowkey)")).toBe("display:flex");
  });
});
