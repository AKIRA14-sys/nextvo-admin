import assert from "node:assert/strict";
import test from "node:test";
import {
  dedupeImages,
  describeImageCleanup,
  imageIdentity,
  imageLongEdge,
  isThumbnail,
  preferProductShots,
} from "../src/lib/image-hygiene";

/** The first two entries of a real Jumia gallery: one photo, two renditions. */
const JUMIA_680 = "https://ng.jumia.is/unsafe/fit-in/680x680/filters:fill(white)/product/34/7833024/1.jpg?9242";
const JUMIA_500 = "https://ng.jumia.is/unsafe/fit-in/500x500/filters:fill(white)/product/34/7833024/1.jpg?9242";
/** A different photo in the same gallery, served at thumbnail size. */
const JUMIA_THUMB = "https://ng.jumia.is/unsafe/fit-in/150x150/filters:fill(white)/product/89/6043024/1.jpg?1338";

test("the same photo at two sizes is one image, and the larger rendition wins", () => {
  assert.equal(imageIdentity(JUMIA_680), imageIdentity(JUMIA_500));
  assert.deepEqual(dedupeImages([JUMIA_500, JUMIA_680], 8), [JUMIA_680]);
  // Order of arrival must not change the winner.
  assert.deepEqual(dedupeImages([JUMIA_680, JUMIA_500], 8), [JUMIA_680]);
});

test("different product ids stay separate images", () => {
  const second = "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/10/6235024/1.jpg?2819";
  assert.notEqual(imageIdentity(JUMIA_680), imageIdentity(second));
  assert.equal(dedupeImages([JUMIA_680, JUMIA_500, second], 8).length, 2);
});

test("position is preserved so the supplier's first photo stays primary", () => {
  const other = "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/10/6235024/1.jpg?2819";
  // Supplied small-first, large-second: the photo keeps slot 0 but upgrades to 680.
  assert.deepEqual(dedupeImages([other, JUMIA_500, JUMIA_680], 8), [other, JUMIA_680]);
});

test("only a size the URL actually declares makes an image a thumbnail", () => {
  assert.equal(imageLongEdge(JUMIA_THUMB), 150);
  assert.equal(imageLongEdge(JUMIA_680), 680);
  assert.equal(imageLongEdge("https://cdn.example.com/product.jpg"), null);
  assert.equal(isThumbnail(JUMIA_THUMB), true);
  assert.equal(isThumbnail(JUMIA_680), false);
  // An unknown size must never be treated as small, or direct CDN links get dropped.
  assert.equal(isThumbnail("https://cdn.example.com/product.jpg"), false);
});

test("several size segments resolve to the widest one", () => {
  assert.equal(imageLongEdge("https://img.example.com/fit-in/300x300/w_900,h_600/product/1.jpg"), 900);
});

test("identity ignores transformation directives but keeps the file path", () => {
  assert.equal(
    imageIdentity("https://img.example.com/fit-in/600x600/q_80/product/1.jpg"),
    imageIdentity("https://img.example.com/product/1.jpg"),
  );
  assert.notEqual(
    imageIdentity("https://img.example.com/product/1.jpg"),
    imageIdentity("https://img.example.com/product/2.jpg"),
  );
});

test("the same path on two hosts is not the same photo", () => {
  assert.notEqual(
    imageIdentity("https://a.example.com/product/1.jpg"),
    imageIdentity("https://b.example.com/product/1.jpg"),
  );
});

test("non-HTTPS and unparseable values are dropped rather than stored", () => {
  assert.equal(imageIdentity("http://ng.jumia.is/product/1.jpg"), null);
  assert.equal(imageIdentity("not a url"), null);
  assert.deepEqual(dedupeImages(["http://ng.jumia.is/product/1.jpg", "nonsense", JUMIA_680], 8), [JUMIA_680]);
});

test("pre-selection prefers full-size shots but still falls back to whatever exists", () => {
  assert.deepEqual(preferProductShots([JUMIA_THUMB, JUMIA_680, JUMIA_500], 4), [JUMIA_680]);
  // A gallery of nothing but thumbnails must still offer something to tick.
  assert.deepEqual(preferProductShots([JUMIA_THUMB], 4), [JUMIA_THUMB]);
  // The limit is respected and never exceeds what was supplied.
  assert.deepEqual(preferProductShots([JUMIA_680], 4), [JUMIA_680]);
  assert.deepEqual(preferProductShots([], 4), []);
});

test("the cleanup notice only appears when something was actually removed", () => {
  assert.equal(describeImageCleanup([JUMIA_680], [JUMIA_680]), null);
  assert.equal(describeImageCleanup([JUMIA_680], []), null);
  const notice = describeImageCleanup([JUMIA_680, JUMIA_500, JUMIA_THUMB], [JUMIA_680, JUMIA_THUMB]);
  assert.match(notice ?? "", /1 duplicate or low-resolution image removed/);
  assert.match(notice ?? "", /1 thumbnail left unticked/);
});

test("a real ten-image gallery collapses to its distinct photos", () => {
  // The ten URLs a live Jumia import returned, verbatim.
  const gallery = [
    "https://ng.jumia.is/unsafe/fit-in/680x680/filters:fill(white)/product/34/7833024/1.jpg?9242",
    "https://ng.jumia.is/unsafe/fit-in/500x500/filters:fill(white)/product/34/7833024/1.jpg?9242",
    "https://ng.jumia.is/unsafe/fit-in/150x150/filters:fill(white)/product/89/6043024/1.jpg?1338",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/10/6235024/1.jpg?2819",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/13/9245914/1.jpg?2615",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/69/7179914/1.jpg?0752",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/66/7896914/1.jpg?7596",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/70/4486004/1.jpg?4280",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/37/0913024/1.jpg?8155",
    "https://ng.jumia.is/unsafe/fit-in/300x300/filters:fill(white)/product/45/5971914/1.jpg?0538",
  ];
  const cleaned = dedupeImages(gallery, 16);
  // Ten entries, nine distinct photos: only the duplicated rendition is removed.
  assert.equal(cleaned.length, 9);
  assert.equal(cleaned[0], gallery[0]);
  // Nine photos remain, eight of them usable at 300px or better, so the four-image
  // pre-selection is filled entirely from full-size shots — the 150px one is not needed.
  assert.equal(preferProductShots(gallery, 4).length, 4);
  assert.ok(preferProductShots(gallery, 4).every((value) => !isThumbnail(value)));
});
