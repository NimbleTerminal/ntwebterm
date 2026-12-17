import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const backend = process.env.REPAINT_BACKEND ?? 'canvas2d';
if (!['canvas2d', 'webgl', 'webgpu'].includes(backend))
  throw new Error('Unknown renderer: ' + backend);
const seed = Number(process.env.REPAINT_SEED ?? 0xb0bacafe);
const steps = Number(process.env.REPAINT_STEPS ?? 300);
if (
  !Number.isInteger(seed) ||
  seed < 0 ||
  seed > 0xffffffff ||
  !Number.isSafeInteger(steps) ||
  steps < 1
) {
  throw new Error('Use an unsigned 32-bit REPAINT_SEED and positive integer REPAINT_STEPS');
}

// Runs entirely in one page task after fonts load. Control the blink phase
// explicitly so neither the clock nor rAF can interleave with the two paints.
async function compare({ seed, steps, backend }) {
  const { Terminal, init } = await import('/lib/index.ts');
  const { TEST_FONT_FAMILY, TEST_FONT_FACES } = await import('/demo/multilingual-corpus.js');
  await init();
  const terminals = [];
  for (let i = 0; i < 2; i++) {
    const term = new Terminal({
      renderer: backend,
      cols: 32,
      rows: 12,
      cursorBlink: false,
      fontFamily: TEST_FONT_FAMILY,
      fontFaces: i ? [] : TEST_FONT_FACES,
    });
    await term.open(document.body.appendChild(document.createElement('div')));
    if (term.renderer.backend !== backend)
      throw new Error('Unexpected renderer: ' + term.renderer.backend);
    terminals.push(term);
  }
  await document.fonts.ready;
  const [incremental, full] = terminals;
  // Fail if the incremental path silently starts doing full reads for hover.
  let reads = 0;
  const buffer = incremental.wasmTerm;
  const viewport = buffer.getViewport.bind(buffer);
  buffer.getViewport = () => {
    reads++;
    return viewport();
  };
  const canvases = terminals.map((t) => t.renderer.canvas);
  // GPU canvases cannot supply a 2D context. Copy them before presentation.
  const contexts = canvases.map((c) =>
    (backend === 'canvas2d' ? c : document.createElement('canvas')).getContext('2d', {
      willReadFrequently: true,
    })
  );
  let firstFrame;
  const trace = [];
  let state = seed;
  function random(limit) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  }
  const pick = (values) => values[random(values.length)];
  const pos = () => `\x1b[${1 + random(incremental.rows)};${1 + random(incremental.cols)}H`;
  const text = [
    'abc',
    '中文',
    'e\u0301',
    'שלום',
    '👩🏽‍💻',
    '██▀▄',
    '\x1b[5mblink\x1b[0m',
    '\x1b[44mblue\x1b[0m',
    // Arabic exercises shaped runs; Devanagari draws marks beyond its cell.
    'مرحبا بالعالم',
    'नमस्ते क्ष',
  ];
  const link = '\x1b]8;;https://example.org\x07link\x1b]8;;\x07';
  const image = '\x1b_Ga=T,f=32,s=1,v=1,i=1,c=6,r=3,C=1,z=-1;/wAA/w==\x1b\\';
  const initial = [
    ['write', '\x1b[3;1H' + link + '\x1b[6;1H' + text[6] + '\x1b[9;1H' + text[5]],
    ['hover', 2],
    ['blink', false],
    ['blink', true],
    ['hover', null],
    ['write', '\x1b[4;10H' + image],
    ['write', '\x1b[5;11Hx'],
    ['select', 4],
    ['clear'],
    ['write', '\x1b[?1049h' + text[1]],
    ['write', '\x1b[?1049l'],
    ['write', 'line\r\n'.repeat(16)],
    ['scroll', 3],
    ['scroll', 0],
    ['resize', 30, 11],
  ];
  function operation() {
    switch (random(14)) {
      case 0:
        return ['resize', 26 + random(10), 10 + random(5)];
      case 1:
        return ['blink', !!random(2)];
      case 2:
        return ['select', random(incremental.rows)];
      case 3:
        return ['clear'];
      case 4:
        return ['hover', random(3) ? random(incremental.rows) : null];
      case 5:
        return ['scroll', random(5)];
      case 6:
        return ['write', pick(['\x1b[?25l', '\x1b[?25h', '\x1b[?1049h', '\x1b[?1049l', '\x1b[2J'])];
      case 7:
        return ['write', pos() + pick(['\x1b[K', '\x1b[P', '\x1b[@', link])];
      case 8:
        return ['write', 'line\r\n'.repeat(1 + random(5))];
      case 9:
        return ['write', pos()];
      default:
        return ['write', pos() + pick(text)];
    }
  }
  function apply(t, [kind, a, b]) {
    switch (kind) {
      case 'write':
        t.write(a);
        break;
      case 'resize':
        t.resize(a, b);
        break;
      case 'select':
        t.select(1, a, 6);
        break;
      case 'clear':
        t.clearSelection();
        break;
      case 'scroll':
        t.scrollToLine(a);
        break;
      case 'blink':
        t.renderer.cursorBlink_.visible = a;
        break;
      case 'hover':
        t.renderer.setHoveredLinkRange(
          a === null ? null : { startX: 0, endX: 3, startY: a, endY: a }
        );
        break;
    }
  }
  try {
    for (let step = 0; step < initial.length + steps; step++) {
      const batch =
        step < initial.length ? [initial[step]] : Array.from({ length: 1 + random(3) }, operation);
      trace.push(batch);
      reads = 0;
      for (const op of batch) for (const t of terminals) apply(t, op);
      full.renderer.invalidate();
      for (const t of terminals) t.renderTick();
      const { width, height } = canvases[0];
      if (canvases[1].width !== width || canvases[1].height !== height)
        throw new Error('Canvas dimensions differ at step ' + step);
      if (backend !== 'canvas2d') {
        for (const [index, ctx] of contexts.entries()) {
          ctx.canvas.width = width;
          ctx.canvas.height = height;
          ctx.drawImage(canvases[index], 0, 0);
        }
      }
      const [a, b] = contexts.map(
        (ctx) => new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer)
      );
      for (let i = 0; i < a.length; i++) {
        if (a[i] === b[i]) continue;
        return {
          step,
          x: i % width,
          y: Math.floor(i / width),
          trace,
          images: contexts.map((ctx) => ctx.canvas.toDataURL()),
        };
      }
      if (backend === 'canvas2d' && step === 1 && reads > 0) {
        throw new Error('Hover caused a full Canvas2D viewport read');
      }
      if (step === 0) firstFrame = a;
      if (step === 1 && !a.some((pixel, index) => pixel !== firstFrame[index]))
        throw new Error('Hover did not change any pixels');
    }
    return { count: trace.length };
  } finally {
    for (const t of terminals) t.dispose();
  }
}

const server = await createServer({
  configFile: false,
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL,
    args: ['--disable-accelerated-2d-canvas'],
  });
  console.log(backend, 'Repaint seed', seed, 'random batches', steps);
  for (const dpr of [1, 1.25, 2]) {
    const page = await browser.newPage({ deviceScaleFactor: dpr });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.route('**/demo/repaint.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' })
    );
    await page.goto(base + 'demo/repaint.html');
    const result = await page.evaluate(compare, { seed, steps, backend });
    if (result.images) {
      const dir = '.vite/repaint/' + backend + '-' + seed + '-' + dpr;
      await mkdir(dir, { recursive: true });
      const { images, ...failure } = result;
      await writeFile(
        dir + '/trace.json',
        JSON.stringify({ backend, seed, steps, dpr, ...failure }, null, 2)
      );
      for (const [i, name] of ['incremental', 'full'].entries()) {
        await writeFile(dir + '/' + name + '.png', Buffer.from(images[i].split(',')[1], 'base64'));
      }
      throw new Error(
        `DPR ${dpr}, step ${result.step}, pixel (${result.x}, ${result.y}). See ${dir}`
      );
    }
    if (errors.length) throw errors[0];
    console.log('DPR', dpr, result.count, 'matching frames');
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
