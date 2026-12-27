import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyLicence } from "../scripts/lib/licenses.ts";

test("keeps licences that allow indexing", () => {
  assert.deepEqual(classifyLicence("Attribution-NonCommercial-ShareAlike 3.0 International"), {
    code: "CC BY-NC-SA 3.0",
    url: "https://creativecommons.org/licenses/by-nc-sa/3.0/",
  });
  assert.equal(classifyLicence("Attribution-Noncommercial-Share Alike 3.0 United States")?.code, "CC BY-NC-SA 3.0");
  assert.equal(classifyLicence("Attribution")?.code, "CC BY 4.0");
  assert.equal(classifyLicence("Creative Commons Attribution")?.code, "CC BY 4.0");
  assert.equal(classifyLicence("Attribution-Share Alike 3.0 United States")?.code, "CC BY-SA 3.0");
  assert.equal(classifyLicence("CC0 1.0 Universal")?.code, "CC0 1.0");
  assert.equal(classifyLicence("Public Domain")?.code, "Public Domain");
  assert.equal(classifyLicence("Art Libre")?.code, "Free Art Licence");
});

test("drops No Derivatives, Sampling Plus and unknown licences", () => {
  for (const raw of [
    "Attribution-NonCommercial-NoDerivatives (aka Music Sharing) 3.0 International",
    "Creative Commons Attribution-NonCommercial-NoDerivatives 4.0",
    "Attribution-Noncommercial-No Derivative Works 3.0 United States",
    "Attribution-NoDerivs 2.0 UK: England & Wales",
    "Music Sharing",
    "Noncommercial Sampling Plus",
    "Sampling Plus",
    "",
  ]) {
    assert.equal(classifyLicence(raw), null, raw);
  }
});
