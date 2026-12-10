import assert from "node:assert/strict";
import test from "node:test";
import { normalizeReportDisney } from "../src/report-disney.js";

const namespace = "http://www.w3.org/2000/svg";
const document = { createElementNS: (_, tag) => new SvgElement(tag) };

class SvgElement {
  constructor(localName, attributes = {}, textContent = "") {
    this.localName = localName;
    this.namespaceURI = namespace;
    this.attributes = new Map(Object.entries(attributes).map(([name, value]) => [name, String(value)]));
    this.textContent = textContent;
    this.ownerDocument = document;
    this.children = [];
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  get previousElementSibling() { return this.parent?.children[this.parent.children.indexOf(this) - 1]; }
  get nextElementSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1]; }
  append(...nodes) {
    nodes.forEach(node => { node.parent = this; });
    this.children.push(...nodes);
  }
  insertBefore(node, anchor) {
    node.parent = this;
    this.children.splice(this.children.indexOf(anchor), 0, node);
  }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
}

function originalReport(numberOfTiles = 6, blocked = true) {
  const root = new SvgElement("svg", { viewBox: "0 0 1100 900", "text-rendering": "geometricPrecision" });
  const names = ["TikTok", "Netflix", "Youtube", "AmazonPV", "Reddit", "ChatGPT"];
  for (let index = 0; index < numberOfTiles; index++) {
    const x = 62 + index * 164;
    root.append(
      new SvgElement("rect", { x, y: 312, width: 156, height: 92, rx: 12, fill: "#1B201C" }),
      new SvgElement("g", { transform: `translate(${x + 65},327) scale(1.0833)` }),
      new SvgElement("text", { x: x + 78, y: 374, "text-anchor": "middle", "font-size": 11 }, names[index]),
      new SvgElement("text", { x: x + 78, y: 392, "text-anchor": "middle", "font-weight": 600, "font-size": 11.5 }, "NL"),
    );
  }
  root.append(new SvgElement("text", { x: 88, y: 438, fill: "#F4F6F4", "font-size": 13.5 }, "Disney+"));
  if (blocked) {
    root.append(
      new SvgElement("rect", { x: 484, y: 424, width: 50, height: 20, rx: 7, fill: "#291719" }),
      new SvgElement("text", { x: 509, y: 438, fill: "#FF6467", "text-anchor": "middle", "font-size": 11.5 }, "блок"),
    );
  } else {
    root.append(new SvgElement("text", { x: 534, y: 438, fill: "#78CF87", "text-anchor": "end", "font-size": 11.5 }, "NL"));
  }
  return root;
}

test("legacy Disney+ strip becomes a seventh equally sized tile and keeps the saved block result", () => {
  const root = originalReport();
  const before = root.children.find(node => node.textContent === "Disney+");
  assert.equal(normalizeReportDisney(root), true);
  const tileRects = root.children.filter(node => node.localName === "rect");
  assert.equal(tileRects.length, 7);
  tileRects.forEach((rect, index) => {
    assert.equal(+rect.getAttribute("width"), 132);
    assert.equal(+rect.getAttribute("x"), 62 + index * 140);
  });
  assert.equal(tileRects.at(-1).getAttribute("fill"), "#F6F7F4");
  const title = root.children.find(node => node.textContent === "Disney+");
  assert.notEqual(title, before);
  assert.equal(title.getAttribute("y"), "374");
  assert.equal(title.nextElementSibling.textContent, "блок");
  assert.equal(title.nextElementSibling.getAttribute("y"), "392");
  assert.equal(root.getAttribute("viewBox"), "0 0 1100 900");
  assert.equal(normalizeReportDisney(root), false);
});

test("short rows retain tile widths and keep the original country value", () => {
  const root = originalReport(4, false);
  assert.equal(normalizeReportDisney(root), true);
  const title = root.children.find(node => node.textContent === "Disney+");
  const rect = title.previousElementSibling.previousElementSibling;
  assert.equal(rect.getAttribute("width"), "156");
  assert.equal(rect.getAttribute("fill"), "#1B201C");
  assert.equal(title.nextElementSibling.textContent, "NL");
});

test("unknown SVG layouts and unknown status rows are left intact", () => {
  const root = originalReport();
  const before = root.children.slice();
  root.children.at(-1).setAttribute("fill", "#123456");
  assert.equal(normalizeReportDisney(root), false);
  assert.deepEqual(root.children, before);
  root.setAttribute("viewBox", "0 0 600 900");
  assert.equal(normalizeReportDisney(root), false);
});
