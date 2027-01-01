/**
 * Headless Chromium browser integration checks for Terminal focus, Tab order,
 * wrapper.onclick -> container.focus() forwarding, CDP IME right-edge preedit
 * wrapping, and overlapping native scrollbar interaction.
 *
 * Runs via Node + Playwright (`bun run test:browser`), separate from `bun test`,
 * after Playwright's Chromium headless shell is installed in CI.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false,
  server: { host: '127.0.0.1', port: 0, hmr: false },
  logLevel: 'error',
});

let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL,
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: ['--disable-features=OverlayScrollbar,FluentScrollbar,FluentOverlayScrollbar'],
  });

  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  await page.route('**/demo/browser-check.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><style>
        #host::-webkit-scrollbar { width: 16px; }
        #host::-webkit-scrollbar-track { background: #e0e0e0; }
        #host::-webkit-scrollbar-thumb { background: #666666; }
      </style><body style="margin:0">
        <button id="before-btn">Before</button>
        <div id="wrapper"><div id="host" style="position:relative"></div></div>
        <button id="after-btn">After</button>
      </body>`,
    })
  );
  await page.goto(base + 'demo/browser-check.html');

  await page.evaluate(async () => {
    const { Terminal, init } = await import('/lib/index.ts');
    await init();
    const host = document.getElementById('host');
    const term = new Terminal({ cols: 80, rows: 24, renderer: 'canvas2d' });
    await term.open(host);
    window.__testTerm = term;
  });

  // 1. Single-stop Tab (from before) and Shift+Tab (from after) land directly on term.textarea
  await page.focus('#before-btn');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  await page.focus('#after-btn');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');

  // 2. Host wrapper onclick calling container.focus() keeps focus on term.textarea across clicks
  await page.evaluate(() => {
    const wrapper = document.getElementById('wrapper');
    const host = document.getElementById('host');
    wrapper.onclick = () => host.focus();
  });
  for (let click = 0; click < 3; click++) {
    await page.mouse.click(40, 60);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  }
  await page.evaluate(() => {
    document.getElementById('wrapper').onclick = null;
  });

  // 3. Real CDP IME composition at column 80 (row 1 and row 24) on the real Terminal
  for (const row of [1, 24]) {
    await page.evaluate((r) => {
      window.__testTerm.write(`\x1b[${r};80H`);
      window.__testTerm.renderFrame();
    }, row);

    for (const sample of ['你好世界', 'あいう', 'abcd']) {
      await cdp.send('Input.imeSetComposition', {
        text: sample,
        selectionStart: sample.length,
        selectionEnd: sample.length,
      });
      const item = await page.evaluate(() => {
        const host = document.getElementById('host');
        const term = window.__testTerm;
        const canvasRect = term.renderer.canvas.getBoundingClientRect();
        const view = host.querySelector('[data-ime-composition="true"]');
        const textSpan = view.querySelector('[data-ime-text="true"]');
        const viewRect = view.getBoundingClientRect();
        const rects = Array.from(textSpan.getClientRects()).map((r) => ({
          left: r.left,
          right: r.right,
        }));
        return {
          cellW: term.getFontMetrics().width,
          canvasLeft: canvasRect.left,
          canvasRight: canvasRect.right,
          canvasBottom: canvasRect.bottom,
          viewBottom: viewRect.bottom,
          maxRight: Math.max(...rects.map((r) => r.right)),
          rects,
        };
      });
      assert.ok(item.rects.length > 0);
      assert.ok(
        item.maxRight <= item.canvasRight + 0.5,
        `${sample} overflowed right: ${item.maxRight} > ${item.canvasRight}`
      );
      assert.ok(
        item.viewBottom <= item.canvasBottom + 0.5,
        `${sample} overflowed bottom: ${item.viewBottom} > ${item.canvasBottom}`
      );
      if (sample === 'abcd') {
        assert.equal(item.rects.length, 2);
        assert.ok(Math.abs(item.rects[0].left - (item.canvasLeft + 79 * item.cellW)) <= 1);
        assert.ok(Math.abs(item.rects[1].left - item.canvasLeft) <= 1);
      } else {
        assert.ok(Math.abs(item.rects[0].left - item.canvasLeft) <= 1);
      }
    }
  }
  await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });

  // 4. Overlapping native vertical scrollbar on host with 101 lines of scrollback
  const dims = await page.evaluate(async () => {
    const host = document.getElementById('host');
    const term = window.__testTerm;
    host.style.width = `${term.renderer.canvas.offsetWidth}px`;
    host.style.height = '200px';
    host.style.overflowY = 'scroll';
    host.style.overflowX = 'hidden';
    for (let i = 0; i < 125; i++) {
      term.writeln(`scrollback line ${i}`);
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hostRect = host.getBoundingClientRect();
    return {
      hostTop: hostRect.top,
      hostLeft: hostRect.left,
      offsetW: host.offsetWidth,
      clientW: host.clientWidth,
      scrollback: term.getScrollbackLength(),
    };
  });

  assert.ok(dims.offsetW > dims.clientW);
  assert.ok(dims.scrollback >= 100);

  const sbX = Math.floor(dims.hostLeft + (dims.clientW + dims.offsetW) / 2);

  await page.mouse.click(sbX, Math.round(dims.hostTop + 165), { delay: 60 });
  await page.waitForFunction(() => document.getElementById('host').scrollTop > 0, null, {
    timeout: 2000,
  });
  const afterTrack = await page.evaluate(() => {
    const host = document.getElementById('host');
    const term = window.__testTerm;
    return {
      scrollTop: host.scrollTop,
      viewportY: term.getViewportY(),
      activeIsTextarea: document.activeElement === term.textarea,
    };
  });
  assert.ok(afterTrack.scrollTop > 0);
  assert.equal(afterTrack.viewportY, 0);
  assert.equal(afterTrack.activeIsTextarea, true);

  await page.evaluate(async () => {
    document.getElementById('host').scrollTop = 0;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await page.mouse.move(sbX, Math.round(dims.hostTop + 45));
  await page.mouse.down();
  await page.mouse.move(sbX, Math.round(dims.hostTop + 150), { steps: 12 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  await page.mouse.up();
  await page.waitForFunction(() => document.getElementById('host').scrollTop > 80, null, {
    timeout: 2000,
  });
  const afterDrag = await page.evaluate(() => {
    const host = document.getElementById('host');
    const term = window.__testTerm;
    return {
      scrollTop: host.scrollTop,
      viewportY: term.getViewportY(),
      activeIsTextarea: document.activeElement === term.textarea,
    };
  });
  assert.ok(afterDrag.scrollTop > 80);
  assert.equal(afterDrag.viewportY, 0);
  assert.equal(afterDrag.activeIsTextarea, true);

  console.log(
    'Browser Terminal checks passed (Tab, wrapper onclick focus, CDP IME wrap, native scrollbar)'
  );
} finally {
  await browser?.close();
  await server.close();
}
