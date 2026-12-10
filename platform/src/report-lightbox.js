(() => {
  const dialog = document.querySelector("[data-report-lightbox]");
  const gallery = document.querySelector("[data-report-downloads]");
  if (!dialog || !gallery) return;

  const items = [...gallery.querySelectorAll("[data-lightbox-item]")];
  const stage = dialog.querySelector(".lightbox-stage");
  const image = dialog.querySelector("[data-lightbox-image]");
  const caption = dialog.querySelector("[data-lightbox-caption]");
  const counter = dialog.querySelector("[data-lightbox-counter]");
  const status = dialog.querySelector("[data-lightbox-status]");
  const zoomIn = dialog.querySelector("[data-zoom-in]");
  const zoomOut = dialog.querySelector("[data-zoom-out]");
  const zoomReset = dialog.querySelector("[data-zoom-reset]");
  let index = 0;
  let scale = 1, x = 0, y = 0;
  let gesture, opener, rendering, objectUrl;
  const text = (ru, en) => document.documentElement.lang === "en" ? en : ru;

  function draw() {
    const maxX = Math.max(0, (image.offsetWidth * scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (image.offsetHeight * scale - stage.clientHeight) / 2);
    x = Math.max(-maxX, Math.min(maxX, x));
    y = Math.max(-maxY, Math.min(maxY, y));
    image.style.transform = "translate(" + x + "px," + y + "px) scale(" + scale + ")";
    image.dataset.zoomed = String(scale > 1);
    zoomReset.textContent = Math.round(scale * 100) + "%";
    zoomIn.disabled = scale >= 4;
    zoomOut.disabled = scale <= 1;
  }

  function zoom(next) {
    scale = Math.max(1, Math.min(4, next));
    draw();
  }

  function clearImage() {
    rendering?.abort();
    gesture = undefined;
    image.classList.remove("is-dragging");
    image.removeAttribute("src");
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
  }

  async function show(next) {
    clearImage();
    index = (next + items.length) % items.length;
    const item = items[index];
    image.alt = item.dataset.caption;
    caption.textContent = item.dataset.caption;
    counter.textContent = (index + 1) + " / " + items.length;
    status.hidden = true;
    x = y = 0;
    zoom(1);
    image.src = item.href;

    rendering = new AbortController();
    const { signal } = rendering;
    try {
      const png = await renderReportPng(item.href, signal, normalizeReportDisney);
      if (signal.aborted || !dialog.open) return;
      objectUrl = URL.createObjectURL(png);
      image.src = objectUrl;
    } catch {
      // The original vector stays visible if this browser cannot rasterize it.
    }
  }

  gallery.addEventListener("click", event => {
    const item = event.target.closest("[data-lightbox-item]");
    if (!item || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    opener = item;
    dialog.setAttribute("aria-label", text(dialog.dataset.captionRu, dialog.dataset.captionEn));
    for (const control of dialog.querySelectorAll("[data-caption-ru]")) {
      control.setAttribute("aria-label", text(control.dataset.captionRu, control.dataset.captionEn));
    }
    dialog.showModal();
    show(items.indexOf(item));
  });

  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    clearImage();
    opener?.focus({ preventScroll: true });
  });
  dialog.addEventListener("click", event => {
    if (event.target === stage || event.target.closest("[data-lightbox-close]")) dialog.close();
    else if (event.target.closest("[data-lightbox-prev]")) show(index - 1);
    else if (event.target.closest("[data-lightbox-next]")) show(index + 1);
    else if (event.target.closest("[data-zoom-in]")) zoom(scale + 0.25);
    else if (event.target.closest("[data-zoom-out]")) zoom(scale - 0.25);
    else if (event.target.closest("[data-zoom-reset]")) zoom(1);
  });
  dialog.addEventListener("keydown", event => {
    switch (event.key) {
      case "ArrowLeft": show(index - 1); break;
      case "ArrowRight": show(index + 1); break;
      case "+": case "=": zoom(scale + 0.25); break;
      case "-": zoom(scale - 0.25); break;
      case "0": zoom(1); break;
      default: return;
    }
    event.preventDefault();
  });

  image.addEventListener("load", () => { status.hidden = true; draw(); });
  image.addEventListener("error", () => {
    status.textContent = text("Изображение не загрузилось.", "The image could not be loaded.");
    status.hidden = false;
  });
  image.addEventListener("dblclick", () => zoom(scale > 1 ? 1 : 2));
  image.addEventListener("wheel", event => {
    if (!event.deltaY) return;
    event.preventDefault();
    zoom(scale + (event.deltaY < 0 ? 0.25 : -0.25));
  }, { passive: false });
  image.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    gesture = { id: event.pointerId, startX: event.clientX, startY: event.clientY, x, y };
    image.setPointerCapture(event.pointerId);
    image.classList.add("is-dragging");
  });
  image.addEventListener("pointermove", event => {
    if (event.pointerId !== gesture?.id || scale <= 1) return;
    x = gesture.x + event.clientX - gesture.startX;
    y = gesture.y + event.clientY - gesture.startY;
    draw();
  });
  image.addEventListener("pointerup", event => {
    if (event.pointerId !== gesture?.id) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (scale === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) {
      show(index + (dx < 0 ? 1 : -1));
    }
  });
  image.addEventListener("lostpointercapture", () => {
    gesture = undefined;
    image.classList.remove("is-dragging");
  });
  new ResizeObserver(() => { if (dialog.open) draw(); }).observe(stage);
})();
