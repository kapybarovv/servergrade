// Upgrade the standalone Disney+ status line from older ServerGrade graphics.
// The SVG is a detached document used to preview or rasterize the report.
export function normalizeReportDisney(root) {
  const namespace = "http://www.w3.org/2000/svg";
  if (root.namespaceURI !== namespace || root.localName !== "svg" ||
      !/^0 0 1100 \d+$/.test(root.getAttribute("viewBox")) ||
      root.getAttribute("text-rendering") !== "geometricPrecision") return false;

  const matches = (node, tag, attributes = {}) =>
    node?.namespaceURI === namespace && node.localName === tag &&
    Object.entries(attributes).every(([name, value]) => node.getAttribute(name) === String(value));
  const set = (node, attributes) => {
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  };
  const make = (tag, attributes, text) => {
    const node = root.ownerDocument.createElementNS(namespace, tag);
    set(node, attributes);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const colors = {
    ok: { fill: "#1B201C", title: "#F4F6F4", mark: "#B9C0B8", value: "#A9B0AA" },
    bad: { fill: "#F6F7F4", title: "#10120F", mark: "#10120F", value: "#4A4A4A" },
    warn: { fill: "#1B201C", title: "#F4F6F4", mark: "#B9C0B8", value: "#A9B0AA", stroke: "#343C36" },
    na: { fill: "none", title: "#717872", mark: "#717872", value: "#717872", stroke: "#272D29" },
  };

  let changed = false;
  for (const label of Array.from(root.children)) {
    if (label.textContent !== "Disney+" || !matches(label, "text", { x: 88, fill: "#F4F6F4", "font-size": 13.5 })) continue;
    const y = Number(label.getAttribute("y"));
    if (!Number.isInteger(y) || y < 126) continue;

    // The old layout placed this unrecognized service directly under the grid.
    // Match the preceding row of complete, uniformly sized tiles.
    const rowY = y - 126;
    const tiles = [];
    let value = label.previousElementSibling;
    while (tiles.length < 6 && matches(value, "text", { y: rowY + 80, "text-anchor": "middle", "font-weight": 600 })) {
      const title = value.previousElementSibling;
      const icon = title?.previousElementSibling;
      const rect = icon?.previousElementSibling;
      const x = Number(rect?.getAttribute("x"));
      if (!Number.isInteger(x) ||
          !matches(rect, "rect", { y: rowY, width: 156, height: 92, rx: 12 }) ||
          !matches(icon, "g", { transform: `translate(${x + 65},${rowY + 15}) scale(1.0833)` }) ||
          !matches(title, "text", { x: x + 78, y: rowY + 62, "text-anchor": "middle", "font-size": 11 }) ||
          !matches(value, "text", { x: x + 78, "font-size": 11.5 })) break;
      tiles.unshift({ rect, icon, title, value });
      value = rect.previousElementSibling;
    }
    if (!tiles.length || !tiles.every(({ rect }, index) => matches(rect, "rect", { x: 62 + index * 164 }))) continue;

    // Reuse the saved status. A blocked or limited service used a small badge.
    const next = label.nextElementSibling;
    const badge = matches(next, "rect", { y: y - 14, height: 20, rx: 7 }) ? next : null;
    const status = badge ? badge.nextElementSibling : next;
    if (!matches(status, "text", { y }) || !status.textContent.trim()) continue;
    const fill = status.getAttribute("fill");
    const state = badge
      ? { "#FF6467": "bad", "#D7AD55": "warn" }[fill]
      : { "#78CF87": "ok", "#717872": "na" }[fill];
    if (!Object.hasOwn(colors, state) ||
        (badge ? !matches(status, "text", { "text-anchor": "middle", "font-size": 11.5 })
          : !matches(status, "text", { x: 534, "text-anchor": "end" }))) continue;

    // A six-column row becomes seven equal tiles. Short rows keep their size.
    const width = tiles.length === 6 ? 132 : 156;
    const theme = colors[state];
    const attributes = { y: rowY, height: 92, rx: 12, fill: theme.fill };
    if (theme.stroke) Object.assign(attributes, { stroke: theme.stroke, "stroke-width": 1 });
    const rect = make("rect", attributes);
    const icon = make("g", {});
    icon.append(make("path", {
      d: "M3 9 1.5 8C5.1 1.3 14.1-.5 20 4.3L19 6C14 1.8 6 3.2 3 9ZM4 10.5v11l9-5.5-9-5.5ZM18 10h2v4h4v2h-4v4h-2v-4h-4v-2h4v-4Z",
      fill: theme.mark,
    }));
    const title = make("text", { y: rowY + 62, "text-anchor": "middle", fill: theme.title, "font-size": 11 }, label.textContent);
    const result = make("text", { y: rowY + 80, "text-anchor": "middle", fill: theme.value, "font-size": 11.5, "font-weight": 600 }, status.textContent);
    for (const node of [rect, icon, title, result]) root.insertBefore(node, label);
    tiles.push({ rect, icon, title, value: result });
    tiles.forEach((tile, index) => {
      const x = 62 + index * (width + 8);
      set(tile.rect, { x, width });
      tile.icon.setAttribute("transform", `translate(${x + width / 2 - 13},${rowY + 15}) scale(1.0833)`);
      tile.title.setAttribute("x", x + width / 2);
      tile.value.setAttribute("x", x + width / 2);
    });
    label.remove();
    badge?.remove();
    status.remove();
    changed = true;
  }
  return changed;
}
