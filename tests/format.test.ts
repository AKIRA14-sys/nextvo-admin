import assert from "node:assert/strict";
import test from "node:test";
import { formatMoney, slugify, titleCase } from "../src/lib/format";

test("blank or missing amounts render as an em dash, not a zero price", () => {
  // Regression: Number("") is 0, so a blank price used to display as ₦0.00 on the
  // products, inventory, dashboard and analytics tables.
  for (const value of ["", "   ", null, undefined]) {
    assert.equal(formatMoney(value), "—", `${JSON.stringify(value)} must not format as zero`);
  }
  assert.equal(formatMoney("abc"), "—");
  assert.equal(formatMoney(Number.NaN), "—");
});

test("real amounts keep their currency formatting", () => {
  assert.match(formatMoney(0), /0\.00/);
  assert.match(formatMoney("1500"), /1,500/);
  assert.match(formatMoney(12.5, "USD"), /\$|USD/);
  assert.equal(formatMoney(null, "USD"), "—");
});

test("slugify produces URL-safe lowercase slugs", () => {
  assert.equal(slugify("Wireless Bluetooth Earbuds"), "wireless-bluetooth-earbuds");
  assert.equal(slugify('Écran 27" QHD'), "ecran-27-qhd");
  // Non-latin names normalise to an empty slug; callers must handle that.
  assert.equal(slugify("无线蓝牙耳机"), "");
});

test("titleCase formats status values for display", () => {
  assert.equal(titleCase("awaiting_payment"), "Awaiting Payment");
});
