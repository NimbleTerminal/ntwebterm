export interface CompositionPosition {
  canvasLeft: number;
  canvasTop: number;
  cols: number;
  rows: number;
  col: number;
  row: number;
  cellW: number;
  cellH: number;
}

export interface CompositionStyle {
  fontFamily: string;
  fontSize: number;
  fgRgb: number;
  bgRgb: number;
  defaultBgRgb: number;
}

/**
 * Inline DOM overlay displaying uncommitted IME preedit text at the cursor.
 *
 * Spans the full canvas row width with a breakable inline-block spacer + <wbr>
 * up to the cursor column so wide CJK/emoji graphemes starting near the right
 * edge wrap cleanly to column 0 of the next row instead of clipping.
 */
export class CompositionView {
  public readonly element: HTMLDivElement;
  private readonly spacer: HTMLSpanElement;
  private readonly text: HTMLSpanElement;

  constructor(parent: HTMLElement) {
    const view = document.createElement('div');
    view.setAttribute('aria-hidden', 'true');
    view.dataset.imeComposition = 'true';
    view.style.position = 'absolute';
    view.style.left = '0';
    view.style.top = '0';
    view.style.display = 'none';
    view.style.pointerEvents = 'none';
    view.style.userSelect = 'none';
    view.style.direction = 'ltr';
    view.style.textAlign = 'left';
    view.style.whiteSpace = 'pre-wrap';
    view.style.wordBreak = 'break-all';
    view.style.overflow = 'hidden';
    view.style.margin = '0';
    view.style.padding = '0';
    view.style.zIndex = '3';

    const spacer = document.createElement('span');
    spacer.dataset.imeSpacer = 'true';
    spacer.style.display = 'none';
    spacer.style.height = '0';

    const wbr = document.createElement('wbr');

    const text = document.createElement('span');
    text.dataset.imeText = 'true';
    text.style.paddingBlock = '0.25em';
    text.style.textDecoration = 'underline';
    text.style.textUnderlineOffset = '2px';

    view.appendChild(spacer);
    view.appendChild(wbr);
    view.appendChild(text);
    parent.appendChild(view);

    this.element = view;
    this.spacer = spacer;
    this.text = text;
  }

  public syncPosition(pos: CompositionPosition): void {
    const { canvasLeft, canvasTop, cols, rows, col, row, cellW, cellH } = pos;
    const viewStyle = this.element.style;
    const rowW = `${cols * cellW}px`;
    const maxH = `${rows * cellH}px`;
    const lineH = `${cellH}px`;
    if (viewStyle.width !== rowW) viewStyle.width = rowW;
    if (viewStyle.maxHeight !== maxH) viewStyle.maxHeight = maxH;
    if (viewStyle.lineHeight !== lineH) viewStyle.lineHeight = lineH;

    const spacerStyle = this.spacer.style;
    const spacerDisplay = col > 0 ? 'inline-block' : 'none';
    const spacerW = `${col * cellW}px`;
    if (spacerStyle.display !== spacerDisplay) spacerStyle.display = spacerDisplay;
    if (spacerStyle.width !== spacerW) spacerStyle.width = spacerW;

    let viewY = canvasTop + row * cellH;
    if (viewStyle.display !== 'none') {
      if (rows === 1 && this.element.scrollHeight >= cellH * 1.5) {
        spacerStyle.display = 'none';
      }
      const viewH = this.element.offsetHeight || cellH;
      if (viewH > cellH) {
        const canvasBottom = canvasTop + rows * cellH;
        viewY = Math.max(canvasTop, Math.min(viewY, canvasBottom - viewH));
      }
    }

    const viewOffset = `translate(${canvasLeft}px, ${viewY}px)`;
    if (viewStyle.transform !== viewOffset) viewStyle.transform = viewOffset;
  }

  public update(data: string, style: CompositionStyle): void {
    if (!data) {
      this.hide();
      return;
    }
    let bg = style.bgRgb;
    // Tinted translucent backgrounds (e.g. rgba(255,255,255,0.08) with #eeeeee fg)
    // lose alpha on an opaque preedit chip; fall back to a dark or light chip when
    // contrast with fg is below WCAG 3:1.
    if (CompositionView.contrastRatio(style.fgRgb, bg) < 3) {
      const lightChip = 0xffffff;
      bg =
        CompositionView.contrastRatio(style.fgRgb, style.defaultBgRgb) >=
        CompositionView.contrastRatio(style.fgRgb, lightChip)
          ? style.defaultBgRgb
          : lightChip;
    }
    const toRgb = (c: number) => `rgb(${(c >> 16) & 0xff}, ${(c >> 8) & 0xff}, ${c & 0xff})`;
    this.element.style.fontFamily = style.fontFamily;
    this.element.style.fontSize = `${style.fontSize}px`;
    this.text.style.color = toRgb(style.fgRgb);
    this.text.style.backgroundColor = toRgb(bg);
    this.text.textContent = data;
    this.element.style.display = 'block';
  }

  public hide(): void {
    this.text.textContent = '';
    this.element.style.display = 'none';
  }

  public dispose(): void {
    this.element.parentNode?.removeChild(this.element);
  }

  private static contrastRatio(a: number, b: number): number {
    const lin = (v: number) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const lum = (c: number) =>
      0.2126 * lin((c >> 16) & 0xff) + 0.7152 * lin((c >> 8) & 0xff) + 0.0722 * lin(c & 0xff);
    const l1 = lum(a);
    const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
}
