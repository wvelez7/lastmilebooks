// Prints barcode labels on any printer through the browser's own print window,
// one label a page. For a DYMO with DYMO Connect, lib/dymo.ts prints without
// a window.

export interface PrintLabel {
  code: string; // what the barcode holds, printed underneath too
  title: string;
  note?: string; // a small last line, like the condition
}

export interface LabelSize {
  width: number; // inches
  height: number;
}

export async function printLabels(labels: PrintLabel[], size: LabelSize): Promise<void> {
  if (labels.length === 0) return;
  const { default: JsBarcode } = await import("jsbarcode");
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  const style = doc.createElement("style");
  style.textContent = `
    @page { size: ${size.width}in ${size.height}in; margin: 0; }
    body { margin: 0; font-family: Arial, sans-serif; color: #000; }
    .label { width: ${size.width}in; height: ${size.height}in; padding: 0.05in 0.08in; box-sizing: border-box; overflow: hidden;
      display: flex; flex-direction: column; justify-content: center; align-items: center; text-align: center; break-after: page; }
    .label:last-child { break-after: auto; }
    .title { font-size: 7pt; line-height: 1.15; max-height: 2.3em; overflow: hidden; }
    .code { font-size: 9pt; font-weight: bold; }
    .note { font-size: 7pt; }
    svg { width: 100%; height: ${(size.height * 0.45).toFixed(2)}in; }
  `;
  doc.head.appendChild(style);
  for (const label of labels) {
    const el = doc.createElement("div");
    el.className = "label";
    const add = (cls: string, text: string) => {
      const line = doc.createElement("div");
      line.className = cls;
      line.textContent = text;
      el.appendChild(line);
    };
    add("title", label.title.length > 80 ? `${label.title.slice(0, 77)}…` : label.title);
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    JsBarcode(svg, label.code, { format: "CODE128", displayValue: false, margin: 0, width: 2, height: 60 });
    // Stretched only as a whole, sideways or up, so the bars keep their proportions.
    svg.setAttribute("viewBox", `0 0 ${parseFloat(svg.getAttribute("width")!)} ${parseFloat(svg.getAttribute("height")!)}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    el.appendChild(svg);
    add("code", label.code);
    if (label.note) add("note", label.note);
    doc.body.appendChild(el);
  }
  const win = frame.contentWindow!;
  win.onafterprint = () => frame.remove();
  win.focus();
  win.print();
  // Safari doesn't always say when printing is over.
  setTimeout(() => frame.remove(), 5 * 60_000);
}
