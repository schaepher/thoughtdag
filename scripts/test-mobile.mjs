// Mobile layout regression — drives local Chrome at phone widths against the
// dev server. Prereq: `npm run dev` on :5173. Usage: `npm run test:mobile`.
// Checks real rendered geometry: no clipped landing, bottom toolbar inside
// the viewport, full-screen node panel, touch reachable controls, and reader
// / chat / search / menu overlays that fit a phone.
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/';
const CHROME = process.env.CHROME_PATH
  ?? [`${process.env.HOME}/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome`,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome', '/usr/bin/chromium']
    .find((p) => existsSync(p));
if (!CHROME) throw new Error('Chrome not found; set CHROME_PATH');
const OUT = process.env.MOBILE_TEST_OUT ?? join(process.cwd(), '.local-e2e', 'mobile');
mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
};
const bounds = (box) => box && ({ x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) });

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });

async function openPhone(width, height) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN',
  });
  await context.addInitScript(() => {
    localStorage.setItem('thoughtdag.tutorialDone', 'yes');
    localStorage.setItem('thoughtdag.seeded', 'yes');
  });
  // Keep the layout run offline-stable: the star count is external and may
  // answer 403 under rate limiting.
  await context.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 1 }) }));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  return { context, page, errors };
}

async function phoneFlow(width, height) {
  const tag = `${width}x${height}`;
  const { context, page, errors } = await openPhone(width, height);
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__store && window.__store.persist.hasHydrated(), null, { timeout: 30000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(OUT, `${tag}-landing.png`) });

  check(`[${tag}] landing has no horizontal page overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  const h1 = await page.locator('h1').first().boundingBox();
  check(`[${tag}] landing title starts below the top bar`, h1 && h1.y >= 48 && h1.y + h1.height <= height, JSON.stringify(bounds(h1)));
  check(`[${tag}] landing hides the canvas toolbar`, !(await page.locator('[data-top-toolbar]').isVisible().catch(() => false)));
  check(`[${tag}] landing has no canvas zoom controls`, await page.locator('.react-flow__controls').count() === 0);
  const landingOverflow = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (r.left < -1 || r.right > window.innerWidth + 1);
  }).map((b) => (b.innerText || b.title || '').trim().slice(0, 30)));
  check(`[${tag}] landing buttons stay inside the viewport`, landingOverflow.length === 0, landingOverflow.join(' | '));

  await page.getByRole('button', { name: /载入示例画布/ }).click();
  await page.waitForFunction(() => window.__store.getState().nodes.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(1400);
  await page.screenshot({ path: join(OUT, `${tag}-canvas.png`) });

  const toolbarBox = await page.locator('[data-top-toolbar]').boundingBox();
  check(`[${tag}] toolbar sits in the bottom band`, toolbarBox && toolbarBox.y > height - 110 && toolbarBox.y + toolbarBox.height <= height + 1, JSON.stringify(bounds(toolbarBox)));
  const toolbarFits = await page.locator('[data-top-toolbar]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  check(`[${tag}] toolbar fits without horizontal scrolling`, toolbarFits);
  const essentials = await page.evaluate(() => ['[data-chat-entry]', '[data-search-entry]', '[data-toolbar-more]'].map((sel) => {
    const el = document.querySelector(sel); if (!el) return { sel, ok: false };
    const r = el.getBoundingClientRect();
    return { sel, ok: r.width >= 36 && r.height >= 36 && r.left >= 0 && r.right <= window.innerWidth + 1, box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
  }));
  check(`[${tag}] primary toolbar controls are touch sized and visible`, essentials.every((e) => e.ok), JSON.stringify(essentials));
  await page.locator('[data-top-toolbar] [data-model-picker]').click();
  await page.waitForSelector('.tdag-picker-menu');
  const pickerBox = await page.locator('.tdag-picker-menu').boundingBox();
  check(`[${tag}] model picker opens as a fitting sheet`, pickerBox && pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= width + 1 && pickerBox.y >= 0 && pickerBox.y + pickerBox.height <= height + 1, JSON.stringify(bounds(pickerBox)));
  await page.locator('[data-top-toolbar] [data-model-picker]').click();
  await page.waitForTimeout(200);
  const projectBox = await page.locator('[data-project-switcher]').boundingBox();
  check(`[${tag}] project switcher fits top-left`, projectBox && projectBox.x >= 0 && projectBox.y >= 0 && projectBox.y + projectBox.height <= 80 && projectBox.height >= 40, JSON.stringify(bounds(projectBox)));
  await page.locator('[data-project-switcher]').click();
  const projectMenu = await page.locator('[data-project-menu]').boundingBox();
  check(`[${tag}] project menu stays inside the viewport`, projectMenu && projectMenu.x >= 0 && projectMenu.x + projectMenu.width <= width + 1 && projectMenu.y + projectMenu.height <= height + 1, JSON.stringify(bounds(projectMenu)));
  await page.locator('[data-open-atlas]').click();
  await page.waitForSelector('[data-session-atlas]', { timeout: 10000 });
  if (await page.evaluate(() => !!window.desktopSessions)) {
    await page.locator('[data-atlas-session]').first().waitFor({ timeout: 12000 }).catch(() => {});
  }
  await page.waitForTimeout(400);
  const atlasCard = await page.locator('[data-session-atlas] > div').first().boundingBox();
  check(`[${tag}] Agent atlas fits the viewport`, atlasCard && atlasCard.x >= 0 && atlasCard.y >= 0 && atlasCard.x + atlasCard.width <= width + 1 && atlasCard.y + atlasCard.height <= height + 1, JSON.stringify(bounds(atlasCard)));
  check(`[${tag}] Agent atlas has no horizontal overflow`, await page.locator('[data-session-atlas] > div').first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  check(`[${tag}] Agent atlas uses the mobile header`, await page.locator('[data-atlas-mobile-header]').isVisible());
  const atlasTitle = await page.locator('[data-atlas-title]').boundingBox();
  check(`[${tag}] Agent atlas title gets the full header width`, atlasCard && atlasTitle && atlasTitle.width >= atlasCard.width * 0.65, JSON.stringify(bounds(atlasTitle)));
  check(`[${tag}] Agent atlas drops the desktop side rail`, await page.locator('[data-atlas-side]').count() === 0);
  check(`[${tag}] Agent atlas shows the mobile folder controls`, await page.locator('[data-atlas-mobile-nav]').isVisible());
  const folderSelect = page.locator('[data-atlas-folder-select]');
  const recentSelect = page.locator('[data-atlas-recent-select]');
  const folderSelectBox = await folderSelect.boundingBox();
  const recentSelectBox = await recentSelect.boundingBox();
  check(`[${tag}] Agent atlas uses folder and recent dropdowns`, await folderSelect.isVisible() && await recentSelect.isVisible(), JSON.stringify({ folder: bounds(folderSelectBox), recent: bounds(recentSelectBox) }));
  check(`[${tag}] atlas dropdowns are touch sized and fit the card`, folderSelectBox && recentSelectBox && folderSelectBox.height >= 40 && recentSelectBox.height >= 40 && folderSelectBox.x >= 0 && recentSelectBox.x + recentSelectBox.width <= width + 1, JSON.stringify({ folder: bounds(folderSelectBox), recent: bounds(recentSelectBox) }));
  if (await page.locator('[data-atlas-session]').count()) {
    const groupValue = await folderSelect.inputValue();
    await folderSelect.selectOption('canvases');
    await page.waitForTimeout(250);
    check(`[${tag}] folder dropdown switches to My canvases`, await page.locator('[data-atlas-canvas-list]').isVisible());
    await folderSelect.selectOption(groupValue);
    await page.waitForTimeout(250);
    check(`[${tag}] folder dropdown switches back to a session folder`, await page.locator('[data-atlas-session]').count() > 0);
  }
  if (await page.locator('[data-atlas-session]').count()) {
    const sessionGeom = await page.evaluate(() => {
      const card = document.querySelector('[data-atlas-session]');
      const info = card?.querySelector('[data-atlas-session-info]')?.getBoundingClientRect();
      const actions = card?.querySelector('[data-atlas-session-actions]')?.getBoundingClientRect();
      const actionButton = card?.querySelector('[data-atlas-session-actions] button')?.getBoundingClientRect();
      const r = card?.getBoundingClientRect();
      return { cardW: r?.width ?? 0, scrollW: card?.scrollWidth ?? 0, clientW: card?.clientWidth ?? 0, infoW: info?.width ?? 0, infoBottom: info?.bottom ?? 0, actionsW: actions?.width ?? 0, actionsTop: actions?.top ?? 0, buttonH: actionButton?.height ?? 0 };
    });
    check(`[${tag}] session card stacks info above actions`, sessionGeom.actionsTop >= sessionGeom.infoBottom - 1 && sessionGeom.infoW >= sessionGeom.cardW * 0.7 && sessionGeom.actionsW >= sessionGeom.cardW * 0.7, JSON.stringify(sessionGeom));
    check(`[${tag}] session card keeps touch-sized actions and no overflow`, sessionGeom.buttonH >= 40 && sessionGeom.scrollW <= sessionGeom.clientW + 1, JSON.stringify(sessionGeom));
  }
  await page.locator('[data-atlas-close]').click();
  await page.waitForTimeout(300);

  const pill = await page.locator('[data-map-dock]').boundingBox().catch(() => null);
  if (pill) check(`[${tag}] map dock stays above the bottom toolbar`, pill.y + pill.height <= toolbarBox.y + 1, JSON.stringify(bounds(pill)));
  check(`[${tag}] minimap is hidden on phone`, await page.locator('.react-flow__minimap').count() === 0);
  check(`[${tag}] timeline rail is hidden on phone`, await page.locator('[data-timeline-bar]').count() === 0);

  const qaNodeId = await page.evaluate(() => {
    const st = window.__store.getState();
    const n = st.nodes.find((x) => !x.data.stepKind);
    st.setSelectedNodeId(n.id);
    return n.id;
  });
  await page.waitForSelector('[data-mobile-node-actions]');
  const actionsBox = await page.locator('[data-mobile-node-actions]').boundingBox();
  check(`[${tag}] node action bar sits above the toolbar`, actionsBox && actionsBox.y + actionsBox.height <= toolbarBox.y + 1 && actionsBox.height >= 44, JSON.stringify(bounds(actionsBox)));
  check(`[${tag}] map dock yields to the node action bar`, await page.locator('[data-map-dock]').count() === 0);
  const controlsBox = await page.locator('.react-flow__controls').boundingBox();
  check(`[${tag}] zoom controls move above the node action bar`, controlsBox && controlsBox.y + controlsBox.height <= actionsBox.y + 1, JSON.stringify(bounds(controlsBox)));
  await page.locator('[data-mobile-details]').click();
  await page.waitForSelector('[data-focus-panel]');
  await page.waitForTimeout(350);
  const panelBox = await page.locator('[data-focus-panel]').boundingBox();
  check(`[${tag}] node panel fills the phone screen`, panelBox && panelBox.x <= 1 && panelBox.y <= 1 && panelBox.width >= width - 2 && panelBox.height >= height - 2, JSON.stringify(bounds(panelBox)));
  check(`[${tag}] node panel does not scroll horizontally`, await page.locator('[data-focus-panel]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  const closeBox = await page.locator('[data-panel-close]').boundingBox();
  check(`[${tag}] panel close is touch sized`, closeBox && closeBox.width >= 40 && closeBox.height >= 40, JSON.stringify(bounds(closeBox)));
  const panelActionsBox = await page.locator('[data-panel-actions]').boundingBox();
  check(`[${tag}] panel actions share the role and close row`, panelActionsBox && closeBox && panelActionsBox.y >= closeBox.y - 1 && panelActionsBox.y + panelActionsBox.height <= closeBox.y + closeBox.height + 1, JSON.stringify({ actions: bounds(panelActionsBox), close: bounds(closeBox) }));
  const panelActionText = await page.locator('[data-panel-actions]').innerText();
  check(`[${tag}] panel actions keep only More on phone`, panelActionText.includes('更多') && !panelActionText.includes('重新生成') && !panelActionText.includes('归档'), panelActionText.replace(/\n/g, ' / '));
  await page.locator('[data-panel-more]').click();
  await page.waitForSelector('[data-panel-more-menu]');
  const panelMore = page.locator('[data-panel-more-menu]');
  const panelMoreBox = await panelMore.boundingBox();
  check(`[${tag}] panel More menu sits inside the viewport`, panelMoreBox && panelMoreBox.x >= 0 && panelMoreBox.x + panelMoreBox.width <= width + 1 && panelMoreBox.y + panelMoreBox.height <= height + 1, JSON.stringify(bounds(panelMoreBox)));
  const panelMoreHasRegenerate = await panelMore.getByRole('button', { name: '重新生成', exact: true }).count();
  const panelMoreHasArchive = await panelMore.getByRole('button', { name: '归档', exact: true }).count();
  check(`[${tag}] panel More offers regenerate and archive`, panelMoreHasRegenerate === 1 && panelMoreHasArchive === 1, `regenerate=${panelMoreHasRegenerate} archive=${panelMoreHasArchive}`);
  await panelMore.getByRole('button', { name: '归档', exact: true }).click();
  await page.waitForFunction((id) => window.__store.getState().nodes.find((n) => n.id === id)?.data.archived === true, qaNodeId);
  check(`[${tag}] archiving from More takes effect`, await page.locator('[data-panel-more-menu]').count() === 0);
  await page.locator('[data-panel-more]').click();
  await page.waitForSelector('[data-panel-more-menu]');
  await page.locator('[data-panel-more-menu]').getByRole('button', { name: '取消归档', exact: true }).click();
  await page.waitForFunction((id) => window.__store.getState().nodes.find((n) => n.id === id)?.data.archived !== true, qaNodeId);
  check(`[${tag}] restoring from More takes effect`, await page.locator('[data-panel-more-menu]').count() === 0);
  const composerBox = await page.locator('[data-followup-composer]').boundingBox();
  const composerInputBox = await page.locator('[data-followup-composer] textarea').first().boundingBox();
  check(`[${tag}] follow-up starts as a compact input`, await page.locator('[data-followup-composer]').getAttribute('data-composer-expanded') === 'false' && await page.locator('[data-composer-actions]').count() === 0 && composerInputBox.height <= 56, JSON.stringify({ input: bounds(composerInputBox), expanded: await page.locator('[data-followup-composer]').getAttribute('data-composer-expanded') }));
  check(`[${tag}] opening the panel does not focus the composer`, await page.evaluate(() => document.activeElement?.tagName !== 'TEXTAREA'));
  await page.locator('[data-followup-composer] textarea').first().click();
  await page.waitForFunction(() => document.querySelector('[data-followup-composer]')?.getAttribute('data-composer-expanded') === 'true');
  const expandedComposerBox = await page.locator('[data-followup-composer]').boundingBox();
  const expandedInputBox = await page.locator('[data-followup-composer] textarea').first().boundingBox();
  const composerActionsBox = await page.locator('[data-composer-actions]').boundingBox();
  check(`[${tag}] composer input owns the full first row`, expandedComposerBox && expandedInputBox && expandedInputBox.width >= expandedComposerBox.width * 0.75, JSON.stringify({ composer: bounds(expandedComposerBox), input: bounds(expandedInputBox) }));
  check(`[${tag}] composer actions sit on their own row`, expandedInputBox && composerActionsBox && composerActionsBox.y >= expandedInputBox.y + expandedInputBox.height - 1, JSON.stringify({ input: bounds(expandedInputBox), actions: bounds(composerActionsBox) }));
  await page.locator('[data-followup-composer] textarea').first().fill('草稿');
  await page.locator('[data-response-body]').first().click({ position: { x: 8, y: 8 } });
  await page.waitForTimeout(150);
  check(`[${tag}] a non-empty draft keeps the composer open`, await page.locator('[data-followup-composer]').getAttribute('data-composer-expanded') === 'true' && await page.locator('[data-followup-composer] textarea').first().inputValue() === '草稿');
  await page.locator('[data-followup-composer] textarea').first().fill('');
  await page.locator('[data-response-body]').first().click({ position: { x: 8, y: 8 } });
  await page.waitForFunction(() => document.querySelector('[data-followup-composer]')?.getAttribute('data-composer-expanded') === 'false');
  check(`[${tag}] an empty composer collapses after tapping outside`, await page.locator('[data-composer-actions]').count() === 0);
  await page.evaluate(() => {
    const panel = document.querySelector('[data-focus-panel]');
    const paragraph = [...(panel?.querySelectorAll('[data-response-body] p') ?? [])].find((p) => (p.textContent ?? '').trim().length > 12);
    if (!paragraph) throw new Error('no response paragraph to select');
    document.dispatchEvent(new Event('touchstart', { bubbles: true }));
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.waitForTimeout(500);
  const selectExplore = page.locator('[data-focus-panel] [data-selection-explore]');
  check(`[${tag}] touch text selection reveals the action bar`, await selectExplore.isVisible(), await selectExplore.count() ? '' : 'not rendered');
  await page.screenshot({ path: join(OUT, `${tag}-panel.png`) });
  await page.locator('[data-panel-close]').click();
  await page.evaluate((id) => window.__store.getState().setSelectedNodeId(id), qaNodeId);
  await page.waitForSelector('[data-mobile-node-actions]');

  await page.locator('[data-mobile-more]').click();
  await page.waitForSelector('[data-node-context-menu]');
  const ctxBox = await page.locator('[data-node-context-menu]').boundingBox();
  check(`[${tag}] node context menu fits the viewport as a sheet`, ctxBox && ctxBox.x >= 0 && ctxBox.x + ctxBox.width <= width + 1 && ctxBox.y >= 0 && ctxBox.y + ctxBox.height <= height + 1 && ctxBox.width >= width - 24, JSON.stringify(bounds(ctxBox)));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check(`[${tag}] node context menu closes`, await page.locator('[data-node-context-menu]').count() === 0);

  await page.locator('[data-toolbar-more]').click();
  await page.waitForSelector('.tdag-more-menu');
  const moreBox = await page.locator('.tdag-more-menu').boundingBox();
  check(`[${tag}] overflow menu stays inside the viewport`, moreBox && moreBox.x >= 0 && moreBox.x + moreBox.width <= width + 1 && moreBox.y >= 0 && moreBox.y + moreBox.height <= height + 1, JSON.stringify(bounds(moreBox)));
  await page.locator('[data-toolbar-more]').click();
  await page.waitForTimeout(200);

  await page.locator('[data-chat-entry]').click();
  await page.waitForSelector('[data-canvas-chat]');
  const chatBox = await page.locator('[data-canvas-chat]').boundingBox();
  check(`[${tag}] canvas chat fits the viewport`, chatBox && chatBox.x >= 0 && chatBox.x + chatBox.width <= width + 1 && chatBox.y >= 0 && chatBox.y + chatBox.height <= height + 1, JSON.stringify(bounds(chatBox)));
  await page.locator('[data-chat-close]').click();
  await page.waitForTimeout(200);

  await page.locator('[data-search-entry]').click();
  await page.waitForSelector('[data-canvas-search]');
  const searchBox = await page.locator('[data-canvas-search]').boundingBox();
  check(`[${tag}] canvas search fits the viewport`, searchBox && searchBox.x >= 0 && searchBox.x + searchBox.width <= width + 1 && searchBox.y >= 0, JSON.stringify(bounds(searchBox)));
  await page.locator('[data-search-close]').click();
  await page.waitForTimeout(200);

  const apikey = page.locator('[data-top-toolbar] [data-apikey-entry]').first();
  if (await apikey.count()) {
    await apikey.click();
    await page.waitForSelector('[data-apikey-modal]');
    const modalBox = await page.locator('[data-apikey-modal]').boundingBox();
    check(`[${tag}] model setup dialog fits the viewport`, modalBox && modalBox.x >= 0 && modalBox.x + modalBox.width <= width + 1 && modalBox.y >= 0 && modalBox.y + modalBox.height <= height + 1, JSON.stringify(bounds(modalBox)));
    await page.locator('[data-apikey-close]').click();
    await page.waitForTimeout(200);
  }

  await page.evaluate(() => {
    const st = window.__store.getState();
    const n = st.nodes.find((x) => x.data.stepKind === 'file');
    st.setSelectedNodeId(n.id);
  });
  await page.waitForSelector('[data-mobile-read]');
  await page.locator('[data-mobile-read]').click();
  await page.waitForSelector('[data-material-reader]');
  await page.waitForTimeout(700);
  const readerBox = await page.locator('[data-material-reader] > div').first().boundingBox();
  check(`[${tag}] material reader fits the viewport`, readerBox && readerBox.x >= 0 && readerBox.y >= 0 && readerBox.x + readerBox.width <= width + 1 && readerBox.y + readerBox.height <= height + 1, JSON.stringify(bounds(readerBox)));
  check(`[${tag}] material reader does not scroll horizontally`, await page.locator('[data-material-reader] > div').first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({ path: join(OUT, `${tag}-reader.png`) });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // A new question on a phone lands in the full-screen reading panel.
  await page.evaluate(() => {
    const st = window.__store.getState();
    const base = st.nodes.find((n) => !n.data.stepKind);
    const id = `mobile-new-${Date.now()}`;
    st.setNodes([...st.nodes, {
      ...base,
      id,
      position: { x: base.position.x + 900, y: base.position.y + 900 },
      data: { ...base.data, question: '移动端新问题', response: '', isLoading: false },
    }]);
    st.setSelectedNodeId(id);
  });
  const autoPanel = await page.waitForSelector('[data-focus-panel]', { timeout: 5000 }).catch(() => null);
  check(`[${tag}] a new question opens the reading panel`, !!autoPanel);

  const serious = errors.filter((e) => !/Failed to load resource: the server responded with a status of 404/.test(e));
  check(`[${tag}] no runtime console errors`, serious.length === 0, serious.slice(0, 3).join(' | '));
  await context.close();
}

async function desktopFlow() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  await context.addInitScript(() => { localStorage.setItem('thoughtdag.tutorialDone', 'yes'); localStorage.setItem('thoughtdag.seeded', 'yes'); });
  await context.route('https://api.github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stargazers_count: 1 }) }));
  const page = await context.newPage();
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__store && window.__store.persist.hasHydrated(), null, { timeout: 30000 });
  await page.getByRole('button', { name: /载入示例画布/ }).click();
  await page.waitForFunction(() => window.__store.getState().nodes.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(900);
  const toolbarBox = await page.locator('[data-top-toolbar]').boundingBox();
  check('[desktop] toolbar stays at the top', toolbarBox && toolbarBox.y <= 40);
  await page.evaluate(() => {
    const st = window.__store.getState();
    const n = st.nodes.find((x) => !x.data.stepKind);
    st.setSelectedNodeId(n.id);
    window.__ui.getState().setPanelOpen(true);
  });
  await page.waitForSelector('[data-focus-panel]');
  const panelBox = await page.locator('[data-focus-panel]').boundingBox();
  check('[desktop] panel remains a right-side overlay', panelBox && panelBox.x > 500 && panelBox.width < 900, JSON.stringify(bounds(panelBox)));
  check('[desktop] minimap remains available', await page.locator('.react-flow__minimap').count() === 1);
  check('[desktop] direct regenerate and archive stay in the action strip', await page.locator('[data-panel-regenerate]').isVisible() && await page.locator('[data-panel-archive]').isVisible());
  check('[desktop] the follow-up composer stays fully open', await page.locator('[data-followup-composer]').getAttribute('data-composer-expanded') === 'true' && await page.locator('[data-composer-actions]').isVisible());
  await page.locator('[data-panel-more]').click();
  await page.waitForSelector('[data-panel-more-menu]');
  check('[desktop] phone-only More entries do not appear', !(await page.locator('[data-panel-menu-regenerate]').isVisible()) && !(await page.locator('[data-panel-menu-archive]').isVisible()));
  await context.close();
}

try {
  await phoneFlow(390, 844);
  await phoneFlow(360, 780);
  await desktopFlow();
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
