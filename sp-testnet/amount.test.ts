import { expect, test } from "vitest";
import { validAmount } from "./amount.js";

test("validates six-decimal inputs and inclusive checkout limits", () => {
  for (const value of ["0.01", "0.010001", "1.25", "98.999999", "99.000000"]) expect(validAmount(value)).toBe(true);
  for (const value of ["", "01", "1.", "0.009999", "0.0100001", "99.000001", "1e1", "100", "-2"])
    expect(validAmount(value)).toBe(false);
});
