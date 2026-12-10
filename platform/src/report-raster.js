// Browser-side and self-contained so the Worker can embed it on report pages.
export async function renderReportPng(svgUrl, signal, normalizeSvg) {
  const url = new URL(svgUrl, location.origin);
  if (url.origin !== location.origin || !/^\/assets\/\d{8}\/[1-8]\.svg$/.test(url.pathname)) {
    throw new TypeError("Invalid report image URL");
  }

  const abort = new AbortController();
  const cancelFetch = () => abort.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancelFetch, { once: true });
  const fetchTimeout = setTimeout(() => abort.abort(), 15000);
  let source;
  try {
    const response = await fetch(url.href, { redirect: "error", signal: abort.signal });
    if (!response.ok) throw new Error("Report image could not be fetched");
    source = await response.text();
  } finally {
    clearTimeout(fetchTimeout);
    signal?.removeEventListener("abort", cancelFetch);
  }
  const xml = new DOMParser().parseFromString(source, "image/svg+xml");
  const root = xml.documentElement;
  if (root.namespaceURI !== "http://www.w3.org/2000/svg" || root.localName !== "svg" ||
      xml.doctype || xml.querySelector("parsererror")) throw new TypeError("Invalid report SVG");

  const viewBox = root.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  let width, height;
  if (viewBox?.length === 4 && viewBox.every(Number.isFinite)) {
    [, , width, height] = viewBox;
  } else {
    // Older SVGs may specify an explicit pixel size instead of a viewBox.
    const dimension = name => Number(root.getAttribute(name)?.trim().match(/^(\d*\.?\d+)(?:px)?$/)?.[1]);
    width = dimension("width");
    height = dimension("height");
    root.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  if (!(width > 0 && height > 0)) throw new TypeError("Invalid report image dimensions");
  if (source.includes("Disney+")) normalizeSvg?.(root);

  async function rasterize(targetWidth, maxSide, maxPixels) {
    signal?.throwIfAborted();
    const scale = Math.min(targetWidth / width, maxSide / height, Math.sqrt(maxPixels / (width * height)));
    const rasterWidth = Math.max(1, Math.floor(width * scale + 1e-8));
    const rasterHeight = Math.max(1, Math.floor(height * scale + 1e-8));
    // The usual report has only a viewBox. Give SVG a pixel viewport before
    // decoding it so canvas does not start with the browser's fallback size.
    root.setAttribute("width", rasterWidth);
    root.setAttribute("height", rasterHeight);
    const image = new Image();
    const canvas = document.createElement("canvas");
    const resized = new XMLSerializer().serializeToString(root);
    const objectUrl = URL.createObjectURL(new Blob([resized], { type: "image/svg+xml;charset=utf-8" }));
    let imageTimeout;
    let cancelImage;
    try {
      await new Promise((resolve, reject) => {
        imageTimeout = setTimeout(() => reject(new Error("Report image timed out")), 15000);
        cancelImage = () => reject(signal.reason);
        signal?.addEventListener("abort", cancelImage, { once: true });
        image.onload = resolve;
        image.onerror = () => reject(new Error("SVG could not be loaded"));
        image.src = objectUrl;
      });
      signal?.throwIfAborted();
      canvas.width = rasterWidth;
      canvas.height = rasterHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas unavailable");
      context.drawImage(image, 0, 0, rasterWidth, rasterHeight);
      return await new Promise((resolve, reject) => {
        canvas.toBlob(png => {
          if (png?.size && png.type === "image/png") resolve(png);
          else reject(new Error("PNG encoding failed"));
        }, "image/png");
      });
    } finally {
      clearTimeout(imageTimeout);
      signal?.removeEventListener("abort", cancelImage);
      image.onload = image.onerror = null;
      image.removeAttribute("src");
      URL.revokeObjectURL(objectUrl);
      canvas.width = canvas.height = 0;
    }
  }

  try {
    return await rasterize(2400, 8192, 12_000_000);
  } catch {
    // Constrained browsers can reject a canvas that exceeds their memory cap.
    return rasterize(1600, 4096, 4_000_000);
  }
}
