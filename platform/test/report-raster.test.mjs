import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { renderReportPng } from "../src/report-raster.js";

function rasterHarness({ attributes = { viewBox: "0 0 1100 976" }, failFirstCanvas = false, responseOk = true } = {}) {
  const canvases = [];
  const loads = [];
  const fetched = [];
  const revoked = [];
  const sources = [];
  const root = {
    localName: "svg",
    namespaceURI: "http://www.w3.org/2000/svg",
    getAttribute: name => attributes[name] ?? null,
    setAttribute: (name, value) => { attributes[name] = String(value); },
  };
  class LocalUrl extends URL {
    static createObjectURL(blob) {
      sources.push(blob);
      return "blob:test/" + sources.length;
    }
    static revokeObjectURL(url) { revoked.push(url); }
  }
  class MockImage {
    set src(url) { loads.push(url); queueMicrotask(() => this.onload()); }
    removeAttribute() {}
  }
  class MockParser {
    parseFromString() { return { documentElement: root, querySelector: () => null }; }
  }
  class MockSerializer {
    serializeToString() {
      return `<svg width="${attributes.width}" height="${attributes.height}" viewBox="${attributes.viewBox}"></svg>`;
    }
  }
  const document = {
    createElement() {
      const canvas = {
        getContext: () => ({
          drawImage: (image, x, y, width, height) => {
            assert.deepEqual([x, y, width, height], [0, 0, canvas.width, canvas.height]);
            assert.equal(Number(attributes.width), canvas.width);
            assert.equal(Number(attributes.height), canvas.height);
          },
        }),
        toBlob: callback => callback(failFirstCanvas && canvases.length === 1 ? null : new Blob(["png"], { type: "image/png" })),
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  const fetch = async (url, options) => {
    fetched.push(url);
    assert.equal(options.redirect, "error");
    return { ok: responseOk, text: async () => "<svg/>" };
  };
  // Compile exactly how the Worker embeds the browser function.
  const render = vm.runInNewContext(`(${renderReportPng.toString()})`, {
    URL: LocalUrl,
    location: { origin: "https://servergrade.test" },
    fetch,
    AbortController, setTimeout, clearTimeout, Blob, document,
    Image: MockImage, DOMParser: MockParser, XMLSerializer: MockSerializer,
  });
  return { render, canvases, loads, fetched, revoked, sources };
}

const source = "/assets/46749815/1.svg";

test("SVG without explicit dimensions gets a 2400-wide viewport before decoding", async () => {
  const h = rasterHarness();
  const png = await h.render(source);
  assert.equal(png.type, "image/png");
  assert.deepEqual(h.fetched, ["https://servergrade.test" + source]);
  assert.match(await h.sources[0].text(), /width="2400" height="2129" viewBox="0 0 1100 976"/);
  assert.deepEqual(h.revoked, h.loads);
  assert.deepEqual(h.canvases.map(canvas => [canvas.width, canvas.height]), [[0, 0]]);
});

test("tall report preserves the aspect ratio within the rendering budget", async () => {
  const h = rasterHarness({ attributes: { viewBox: "0, 0, 1100, 2626" } });
  await h.render("/assets/46749815/2.svg");
  const [, w, he] = (await h.sources[0].text()).match(/width="(\d+)" height="(\d+)"/).map(Number);
  assert.ok(w > 2200 && he > 5300);
  assert.ok(w * he <= 12_000_000);
  assert.ok(Math.abs(he / w - 2626 / 1100) < .002);
});

test("capacity fallback releases both intermediate resources", async () => {
  const h = rasterHarness({ attributes: { width: "1100px", height: "1300" }, failFirstCanvas: true });
  await h.render(source);
  assert.match(await h.sources[1].text(), /width="1600" height="1890" viewBox="0 0 1100 1300"/);
  assert.deepEqual(h.revoked, h.loads);
  assert.deepEqual(h.canvases.map(canvas => [canvas.width, canvas.height]), [[0, 0], [0, 0]]);
});

test("invalid sources never reach the canvas", async () => {
  const h = rasterHarness();
  await assert.rejects(h.render("https://external.test" + source), /Invalid report image URL/);
  await assert.rejects(h.render("/assets/46749815/1.png"), /Invalid report image URL/);
  assert.deepEqual(h.fetched, []);
  const missing = rasterHarness({ responseOk: false });
  await assert.rejects(missing.render(source), /could not be fetched/);
  assert.deepEqual(missing.canvases, []);
  const malformed = rasterHarness({ attributes: { viewBox: "0 0 0 976" } });
  await assert.rejects(malformed.render(source), /Invalid report image dimensions/);
  assert.deepEqual(malformed.canvases, []);
});

test("a superseded preview stops before fetching or allocating a canvas", async () => {
  const h = rasterHarness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.render(source, controller.signal), { name: "AbortError" });
  assert.deepEqual(h.fetched, []);
  assert.deepEqual(h.canvases, []);
});
