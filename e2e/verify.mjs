// Plays the built game in headless Chromium with real mouse and keyboard input and fails on any broken step.
//   npm run build && npm run e2e            tests dist/
//   npm run e2e -- https://host/path/       tests a deployed copy
// SHOTS=dir sets where screenshots go. Frame rate is only asserted on a real GPU.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { preview } from 'vite';

const shots = process.env.SHOTS ?? 'test-results';
mkdirSync(shots, { recursive: true });
const server = process.argv[2] ? null : await preview({ preview: { port: 4179, strictPort: true, host: '127.0.0.1' } });
const url = process.argv[2] ?? 'http://127.0.0.1:4179/';

const gpuArgs = process.platform === 'win32' ? ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'] : ['--enable-unsafe-swiftshader'];
const browser = await chromium.launch({ channel: 'chromium', args: gpuArgs });
const viewport = process.env.CI ? { width: 1120, height: 630 } : { width: 1600, height: 900 };
const page = await browser.newPage({ viewport });
page.setDefaultTimeout(process.env.CI ? 240_000 : 45_000);

const problems = [];
page.on('console', (m) => ['error', 'warning'].includes(m.type()) && !/GPU stall due to ReadPixels|GL Driver Message/.test(m.text()) && problems.push(`console ${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
page.on('requestfailed', (r) => problems.push(`request failed: ${r.url()}`));
page.on('response', (r) => r.status() >= 400 && problems.push(`HTTP ${r.status()}: ${r.url()}`));

const snap = () => page.evaluate(() => window.orbital.snapshot());
/** Waits until `test(snapshot, arg)` holds, then returns the snapshot. */
const until = async (test, arg) => {
  await page.waitForFunction(`(${test})(window.orbital.snapshot(), ${JSON.stringify(arg ?? null)})`, undefined, { polling: 50 });
  return snap();
};
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
let steps = 0;
const step = async (name, run) => {
  const t = Date.now();
  await run();
  steps++;
  console.log(`ok ${steps} ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
};

/** Average frames per second over real time. */
const measureFps = (ms) => page.evaluate((span) => new Promise((done) => {
  let n = 0;
  const t0 = performance.now();
  const tick = (t) => {
    n++;
    if (t - t0 < span) requestAnimationFrame(tick);
    else done(((n - 1) * 1000) / (t - t0));
  };
  requestAnimationFrame(tick);
}), ms);

/** Number of distinct colours and the brightness range of the picture on screen, with the HUD hidden. */
const picture = async () => {
  const style = await page.addStyleTag({ content: '#hud, #menu, #overlay, #bars { visibility: hidden !important }' });
  const png = (await page.screenshot()).toString('base64');
  await style.evaluate((e) => e.remove());
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const c = new OffscreenCanvas(200, 112).getContext('2d');
    c.drawImage(image, 0, 0, 200, 112);
    const d = c.getImageData(0, 0, 200, 112).data;
    const colours = new Set();
    let lo = 255;
    let hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      colours.add(((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3));
      const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
      lo = Math.min(lo, l);
      hi = Math.max(hi, l);
    }
    return { colours: colours.size, range: hi - lo };
  }, png);
};
const assertPicture = async () => {
  const p = await picture();
  assert.ok(p.colours > 150 && p.range > 60, `the canvas looks blank: ${JSON.stringify(p)}`);
};

const launch = async (scenario, admiral, button = '#play') => {
  await page.locator('#menu').getByText(scenario, { exact: true }).click();
  await page.locator('#menu').getByText(admiral, { exact: true }).click();
  await page.click(button);
  await until((s, watch) => s.mode === (watch ? 'watch' : 'play') && s.time > 0.3, button === '#watch');
};
const drag = async (x0, y0, x1, y1) => {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2);
  await page.mouse.move(x1, y1);
  await page.mouse.up();
};
/** True when nothing of the HUD covers this pixel. */
const open = (p) => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id === 'view', { x: p.x, y: p.y });
const { width: W, height: H } = viewport;

let gpu = '';
try {
  await step('loads, and the menu battle runs', async () => {
    await page.goto(url);
    await page.waitForFunction(() => window.orbital);
    await until((s) => s.mode === 'menu' && s.time > 1.5 && s.ships.length > 100);
    gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
    });
    await assertPicture();
    await shot('01-menu');
  });

  await step('Nebula Skirmish: drag box selects warships', async () => {
    await launch('Nebula Skirmish', 'Admiral Kestrel');
    await page.keyboard.press('Space');
    await until((s) => s.paused);
    await page.waitForTimeout(400);
    await page.mouse.move(W * 0.2, H * 0.1);
    await page.mouse.down();
    await page.mouse.move(W * 0.5, H * 0.5);
    await page.mouse.move(W * 0.97, H * 0.8);
    await page.waitForTimeout(150);
    await shot('02-skirmish-drag-box');
    await page.mouse.up();
    const s = await snap();
    const chosen = s.ships.filter((x) => s.selected.includes(x.id));
    assert.ok(chosen.length >= 10, `only ${chosen.length} ships selected`);
    assert.ok(chosen.every((x) => x.team === 0 && x.cls !== 'mothership' && x.cls !== 'collector'));
  });

  await step('pause holds the clock but still takes a move order', async () => {
    const t = (await snap()).time;
    const at = { x: W * 0.62, y: H * 0.36 };
    assert.ok(await open(at));
    await page.mouse.click(at.x, at.y, { button: 'right' });
    const s = await until((x) => x.selected.length > 0 && x.ships.filter((k) => x.selected.includes(k.id)).every((k) => k.order === 'move'));
    assert.equal(s.time, t);
    await page.waitForTimeout(200);
    await shot('03-move-order');
    const id = s.selected[0];
    const from = s.ships.find((k) => k.id === id).pos;
    await page.keyboard.press('Space');
    await until((x, a) => {
      const k = x.ships.find((n) => n.id === a.id);
      return k && Math.hypot(k.pos.x - a.from.x, k.pos.z - a.from.z) > 25;
    }, { id, from });
  });

  await step('formation, stance and control group', async () => {
    await page.click('[data-formation="claw"]');
    await page.waitForSelector('[data-formation="claw"][aria-pressed="true"]');
    await page.click('[data-stance="defensive"]');
    await page.waitForSelector('[data-stance="defensive"][aria-pressed="true"]');
    const before = (await snap()).selected.length;
    await page.keyboard.press('Shift+Digit1');
    await page.keyboard.press('Escape');
    assert.equal((await snap()).selected.length, 0);
    await page.keyboard.press('Digit1');
    assert.equal((await snap()).selected.length, before);
  });

  await step('the shipyard takes ore and launches a wing', async () => {
    const a = await snap();
    const wings = a.ships.filter((s) => s.team === 0 && s.cls === 'interceptor').length;
    await page.locator('#builds button', { hasText: 'Interceptor Wing' }).click();
    const b = await snap();
    assert.equal(b.queue, 1);
    assert.ok(a.credits - b.credits > 250, `credits ${a.credits} -> ${b.credits}`);
    const fleet = Number(await page.textContent('#own-count'));
    await until((s, n) => s.ships.filter((k) => k.team === 0 && k.cls === 'interceptor').length >= n + 8, wings);
    await page.waitForFunction((n) => Number(document.getElementById('own-count').textContent) >= n + 8, fleet);
    await shot('04-production');
  });

  await step('collectors bring ore home and the HUD shows it', async () => {
    const shown = Number((await page.textContent('#credits')).replace(/\D/g, ''));
    await until((s, n) => s.credits > n + 100, shown);
    await page.waitForFunction((n) => Number(document.getElementById('credits').textContent.replace(/\D/g, '')) > n + 90, shown);
  });

  await step('Tab opens and closes the sensor sphere', async () => {
    await page.keyboard.press('Tab');
    await until((s) => s.sensor === 1);
    await page.waitForTimeout(900);
    await assertPicture();
    await shot('05-sensor-sphere');
    await page.keyboard.press('Tab');
    await until((s) => s.sensor === 0);
  });

  await step('Dreadnought Clash: over 100 ships', async () => {
    await page.click('#b-exit');
    await launch('Dreadnought Clash', 'Admiral Solis');
    const s = await snap();
    assert.ok(s.ships.length > 100, `${s.ships.length} ships`);
    await page.keyboard.press('KeyQ');
    assert.ok((await snap()).selected.length > 50);
  });

  await step('right click on an enemy orders an attack', async () => {
    await page.keyboard.press('Space');
    await until((s) => s.paused);
    await page.waitForTimeout(1200);
    const s = await snap();
    const foes = s.ships.filter((k) => k.team === 1 && k.depth > 0 && ['dreadnought', 'destroyer', 'flak', 'mothership'].includes(k.cls));
    let target;
    for (const f of foes) if (f.x > 0 && f.y > 0 && f.x < W && f.y < H && (await open(f))) target ??= f;
    assert.ok(target, 'no enemy capital ship on screen');
    await page.mouse.move(target.x, target.y);
    await page.mouse.click(target.x, target.y, { button: 'right' });
    await until((x) => x.selected.length > 50 && x.ships.filter((k) => x.selected.includes(k.id)).every((k) => k.order === 'attack'));
    await page.waitForTimeout(250);
    await shot('06-attack-order');
  });

  await step('A then click gives an attack-move', async () => {
    await page.keyboard.press('KeyA');
    await page.waitForSelector('[data-order="attackMove"][aria-pressed="true"]');
    const at = { x: W * 0.55, y: H * 0.72 };
    assert.ok(await open(at));
    await page.mouse.click(at.x, at.y);
    const s = await snap();
    const orders = new Set(s.ships.filter((k) => s.selected.includes(k.id)).map((k) => k.order));
    assert.deepEqual([...orders], ['attackMove']);
    await page.keyboard.press('KeyQ');
    await page.keyboard.press('Space');
  });

  await step('ships take damage and die', async () => {
    const start = (await snap()).ships.length;
    await until((s, n) => s.projectiles > 20 && s.ships.length < n - 8, start);
    const s = await snap();
    assert.ok(s.ships.some((k) => k.hull > 0) && s.ships.every((k) => Number.isFinite(k.pos.x)));
    await shot('07-battle');
  });

  await step('follow and cinematic cameras', async () => {
    await page.keyboard.press('KeyF');
    await page.waitForTimeout(1200);
    await shot('08-follow');
    await page.keyboard.press('KeyC');
    assert.equal((await snap()).cinematic, true);
    await page.waitForTimeout(2500);
    await assertPicture();
    await shot('09-cinematic');
  });

  await step('frame rate in the battle', async () => {
    const fps = await measureFps(5000);
    const s = await snap();
    console.log(`   ${fps.toFixed(1)} FPS at ${W}x${H}, pixel ratio ${s.pixelRatio}, ${s.ships.length} ships, ${s.projectiles} projectiles\n   ${gpu}`);
    if (!/SwiftShader|llvmpipe|Basic Render/i.test(gpu)) assert.ok(fps > 57, `${fps.toFixed(1)} FPS`);
  });

  await step('spectator battle between two admirals', async () => {
    await page.keyboard.press('KeyC');
    await page.click('#b-exit');
    await launch('Dreadnought Clash', 'Admiral Kestrel', '#watch');
    await until((s) => s.cinematic && s.time > 12 && s.projectiles > 0);
    assert.equal((await page.textContent('#own-name')).includes('Solis'), true);
    await shot('10-spectator');
  });

  assert.deepEqual(problems, []);
  console.log(`\n${steps} steps passed on ${url}; 0 console, page or HTTP errors`);
} catch (e) {
  await shot('failure').catch(() => {});
  console.error(problems.join('\n'));
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
  await server?.close();
}
process.exit();
