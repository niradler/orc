// Executed inside the opaque frame. Only a size crosses the boundary.
document.addEventListener("DOMContentLoaded", () => {
  const body = document.body;
  const luminance = (color) => {
    const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
    if (!rgb) return;
    const [r, g, b] = rgb.slice(1).map((value) => {
      const v = Number(value) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  function repair(element, backdrop) {
    if (!(element instanceof HTMLElement) || !element.getClientRects().length) return;
    const style = getComputedStyle(element);
    // Do not guess at text over images, gradients or translucent fills.
    const bg =
      style.backgroundImage !== "none"
        ? undefined
        : style.backgroundColor === "rgba(0, 0, 0, 0)"
          ? backdrop
          : luminance(style.backgroundColor);
    const fg = luminance(style.color);
    if (
      bg !== undefined &&
      fg !== undefined &&
      (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05) < 4.5 &&
      Array.from(element.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
      )
    ) {
      element.setAttribute("data-orc-ink", bg > 0.179 ? "black" : "white");
    }
    for (const child of element.children) repair(child, bg);
  }
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const el of document.querySelectorAll("[data-orc-ink]"))
        el.removeAttribute("data-orc-ink");
      repair(body);
    });
  }
  schedule();
  new MutationObserver(schedule).observe(body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style"],
  });
  window.addEventListener("resize", schedule);
  new ResizeObserver(() => {
    parent.postMessage(
      {
        orcInlineHeight: Math.max(
          1,
          Math.ceil(
            body.getBoundingClientRect().bottom +
              Number.parseFloat(getComputedStyle(body).marginBottom),
          ),
        ),
      },
      "*",
    );
  }).observe(body, { box: "border-box" });
});
