// Driving the promo-code modal on Postmates and Uber Eats. Both sites use the
// same Uber feed modal, so one flow serves both; only the URLs, the "still on
// the site" check and which session flag to update differ.

const cfg = require('./config');
const state = require('./state');
const session = require('./session');
const { visibleWithin, saveDebugScreenshot } = require('./browser');
const { classify, readDetailsSheet, winVerdict } = require('./classify');
const { amountOf } = require('./state');

const PLATFORMS = {
  postmates: {
    key: 'postmates',
    name: 'Postmates',
    promoUrl: cfg.PROMO_URL,
    homeUrl: 'https://postmates.com',       // warm-up that reliably restores the session
    loginUrl: 'https://postmates.com',
    onDomain: (url) => url.includes('postmates.com') && !/\/login|\/signin/.test(url),
  },
  ubereats: {
    key: 'ubereats',
    name: 'Uber Eats',
    promoUrl: cfg.UBEREATS_PROMO_URL,
    homeUrl: 'https://www.ubereats.com',
    loginUrl: 'https://www.ubereats.com/',
    onDomain: (url) => url.includes('ubereats.com') && !/\/login|\/signin|auth\.uber\.com/.test(url),
  },
};

// Scope to dialogs that contain an input so we never grab a cookie banner or
// address confirmation modal that happens to appear at the same time.
const MODAL_SELECTOR = '[role="dialog"]:has(input), [aria-modal="true"]:has(input)';

async function dismissPopups(page) {
  // Cookie banners / consent notices. Deliberately excludes 'Close' and
  // 'Dismiss': those are the promo modal's own X button.
  for (const text of ['Got it', 'Accept', 'OK', 'DONE']) {
    try {
      const btn = page.getByRole('button', { name: text, exact: true });
      if (await btn.isVisible()) {
        await btn.click({ timeout: 5000 });
        await page.waitForTimeout(400);
      }
    } catch {}
  }
}

// The site sometimes covers the code-entry modal with an offer modal ("Enjoy
// 20% Off … See eligible stores") that has no input. Close it (Escape) so the
// code-entry modal underneath can be reached; never touch a dialog with an
// input — that's the code-entry modal.
async function dismissNoInputModal(page) {
  const dialog = page.locator('[role="dialog"], [aria-modal="true"]').first();
  if (!(await dialog.isVisible().catch(() => false))) return false;
  if (await dialog.locator('input').first().isVisible().catch(() => false)) return false;
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(600);
  return true;
}

// A logged-out page has "Log in"/"Sign up" links into /login-redirect/; a
// logged-in page has none. (A plain "Sign up" test also matched the footer's
// "Sign up to deliver" driver link on logged-IN pages — the source of
// repeated false "session expired" alarms.) Cookies can't answer this: an
// expired session keeps its unexpired auth cookie.
async function looksLoggedOut(page) {
  try {
    if (await page.locator('a[href*="login-redirect"]').first().isVisible().catch(() => false)) return true;
    const logIn = page.getByRole('link', { name: /^(log\s*in|sign\s*in)$/i })
      .or(page.getByRole('button', { name: /^(log\s*in|sign\s*in)$/i }));
    return await logIn.first().isVisible().catch(() => false);
  } catch { return false; }
}

// When the site's own session lapses, the Uber account sign-in behind it
// usually hasn't: following the page's "Log in" link goes through
// auth.uber.com and lands straight back, logged in, with no password. Do that
// before ever calling a session dead. Nothing is ever typed: if Uber shows a
// sign-in form instead, we never get back to the site, and the login really
// is gone ('needs_login').
async function ssoRelogin(page, plat) {
  // Follow the visible header link's address rather than clicking it: the page
  // also carries hidden duplicates (an off-screen menu) and a cookie banner,
  // and a click on the wrong copy just times out.
  const href = await page.evaluate(() => {
    const isLogin = a => /^(log\s*in|sign\s*in)$/i.test((a.innerText || '').trim());
    const isAuth = a => /login-redirect|auth\.uber\.com/.test(a.getAttribute('href') || '');
    const onScreen = a => { const r = a.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0; };
    const links = [...document.querySelectorAll('a[href]')];
    const pick = links.find(a => isLogin(a) && onScreen(a)) || links.find(a => isAuth(a) && onScreen(a)) || links.find(isLogin);
    return pick ? pick.href : null;
  }).catch(() => null);
  if (!href) return 'failed';
  try {
    await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForURL(u => plat.onDomain(String(u)) && !/login-redirect/.test(String(u)), { timeout: 30000 });
    await page.waitForTimeout(2500);
    const ok = !(await looksLoggedOut(page));
    state.appendLog({ type: 'sso_relogin', platform: plat.name, ok });
    return ok ? 'ok' : 'failed';
  } catch (err) {
    const needsLogin = /^https:\/\/auth\.uber\.com\//.test(page.url());
    state.appendLog({ type: 'sso_relogin', platform: plat.name, ok: false, needsLogin, error: err.message.split('\n')[0].slice(0, 90), url: page.url().slice(0, 80) });
    return needsLogin ? 'needs_login' : 'failed';
  }
}

// Navigate to the promo deep-link and get the code-entry modal open, through
// interstitials and transient blips. The deep-link occasionally comes back as
// the logged-out landing page even when the session is valid, so "logged out"
// is never concluded from one read: first press Log in (ssoRelogin), then warm
// the session via the home feed, retrying in between. Returns:
//   'open'       — code-entry modal is visible (session definitely valid)
//   'off_domain' — bounced off the site entirely (not logged in)
//   'logged_out' — still logged out after all that (session dead)
//   'blocked'    — logged-in-looking, but the modal never opened
async function openPromoModal(page, plat) {
  await page.goto(plat.promoUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForTimeout(2000);
  await dismissPopups(page);

  if (!plat.onDomain(page.url())) return 'off_domain';

  let modalOpen = false;
  let sawLoggedOut = false;
  let triedSignIn = false;
  for (let attempt = 0; attempt < 3 && !modalOpen; attempt++) {
    if (attempt > 0) {
      if (sawLoggedOut && !triedSignIn) {
        triedSignIn = true;
        if ((await ssoRelogin(page, plat)) === 'needs_login') return 'logged_out';
      } else if (sawLoggedOut && plat.homeUrl) {
        await page.goto(plat.homeUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(2000);
      }
      await page.goto(plat.promoUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(2500);
    }
    await dismissPopups(page);
    await dismissNoInputModal(page);
    modalOpen = await visibleWithin(page.locator(MODAL_SELECTOR).first(), 8000);
    if (!modalOpen) sawLoggedOut = await looksLoggedOut(page);
  }
  if (modalOpen) return 'open';

  await saveDebugScreenshot(page, 'no-modal');
  return (await looksLoggedOut(page)) ? 'logged_out' : 'blocked';
}

// Text of every visible dialog (the result can land in the code-entry modal or
// in a confirmation interstitial on top of it). inDialog=false means no dialog
// is showing at all; then only a rate-limit notice elsewhere on the page is
// worth reading (a toast) — the rest of the page is unrelated text.
async function getResultText(page) {
  return page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
      .filter(d => d.getClientRects().length > 0);
    return {
      inDialog: dialogs.length > 0,
      text: dialogs.map(d => d.innerText).join('\n').toLowerCase(),
      pageRateLimited: !dialogs.length && /too\s*many requests|rate limit|slow down/i.test(document.body.innerText),
    };
  });
}

const INPUT_SELECTORS = [
  'input[placeholder*="promo" i]',
  'input[placeholder*="code" i]',
  'input[data-testid*="promo"]',
  'input[name*="promo"]',
  'input[aria-label*="promo" i]',
  'input[aria-label*="code" i]',
];

// Type the code into the open modal and verify it landed. The site sometimes
// re-renders and detaches the modal mid-entry; short explicit timeouts plus
// one reopen-and-retype keep that from costing the attempt.
// Returns { input } or { error }.
async function enterCode(page, plat, code) {
  const modal = page.locator(MODAL_SELECTOR).first();
  for (let entryAttempt = 0; entryAttempt < 2; entryAttempt++) {
    if (entryAttempt > 0) {
      if ((await openPromoModal(page, plat)) !== 'open') return { error: 'Promo modal closed mid-entry and did not reopen' };
    }
    try {
      await visibleWithin(modal.locator('input').first(), 5000);
      let input = null;
      for (const sel of INPUT_SELECTORS) {
        const cand = modal.locator(sel).first();
        if (await cand.isVisible().catch(() => false)) { input = cand; break; }
      }
      if (!input) {
        const cand = modal.locator('input').first();
        if (await cand.isVisible().catch(() => false)) input = cand;
      }
      if (!input) {
        if (entryAttempt > 0) return { error: 'Could not find promo input inside modal' };
        continue;
      }

      await input.click({ clickCount: 3, timeout: 5000 });
      await input.fill('', { timeout: 5000 });
      await page.keyboard.type(code, { delay: 80 });
      await page.waitForTimeout(500);

      let val = await input.inputValue({ timeout: 5000 });
      if (!val.trim()) {
        await input.fill('', { timeout: 5000 });
        for (const char of code) {
          await page.keyboard.type(char);
          await page.waitForTimeout(50);
        }
        await page.waitForTimeout(500);
        val = await input.inputValue({ timeout: 5000 });
        if (!val.trim()) return { error: 'Text did not appear in input field' };
      }
      return { input };
    } catch (err) {
      if (entryAttempt > 0) return { error: 'Promo modal closed mid-entry (site re-render)' };
      state.appendLog({ type: 'modal_reopen', code, platform: plat.key, error: err.message.slice(0, 80) });
    }
  }
  return { error: 'Could not find promo input inside modal' };
}

// Click Apply. (These isVisible() calls are deliberate one-shot checks: a
// name that matches several buttons throws and falls through to the next
// candidate, and finally to Enter in the input.)
async function clickApply(page, input) {
  for (const text of ['Apply', 'Redeem', 'Submit']) {
    try {
      const btn = page.getByRole('button', { name: text, exact: false });
      if (await btn.isVisible()) { await btn.click({ timeout: 10000 }); return; }
    } catch {}
  }
  try {
    const btn = page.locator('[data-testid*="apply"]');
    if (await btn.isVisible()) { await btn.click({ timeout: 10000 }); return; }
  } catch {}
  await input.press('Enter');
}

// Poll for the verdict (~12 s). { result: 'closed' } means the code-entry
// modal went away without a readable verdict — the caller confirms what
// happened instead of guessing.
async function detectResult(page, beforeText) {
  let modalGone = false;
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(2000);
    const { text, inDialog, pageRateLimited } = await getResultText(page);
    if (inDialog) {
      const verdict = classify(text, beforeText);
      // An error the site showed for this code (as opposed to our own trouble
      // opening the box) counts toward giving up on the code.
      if (verdict) return verdict.result === 'error' ? { ...verdict, codeSpecific: true } : verdict;
    } else if (pageRateLimited) {
      return { result: 'ratelimited', detail: 'Rate limit detected' };
    }
    modalGone = !(await page.locator(MODAL_SELECTOR).first().isVisible().catch(() => false));
    if (modalGone && !inDialog) return { result: 'closed' };
  }
  if (modalGone) return { result: 'closed' };
  await saveDebugScreenshot(page, 'unknown');
  return { result: 'unknown', detail: 'Could not determine result', codeSpecific: true };
}

// Open the modal, type the code, apply, read the verdict. `accountId` is the
// account whose Chrome profile `page` belongs to (for its login status).
async function attempt(page, plat, code, accountId, seen = null) {
  const outcome = await openPromoModal(page, plat);
  if (outcome === 'off_domain') {
    session.set(plat.key, false, accountId);
    return { result: 'not_logged_in', detail: `Redirected — use Settings → Log in to ${plat.name}` };
  }
  if (outcome === 'logged_out') {
    session.set(plat.key, false, accountId);
    return { result: 'not_logged_in', detail: `${plat.name} session expired — Settings → Log in to ${plat.name}` };
  }
  if (outcome === 'blocked') return { result: 'error', detail: 'Promo modal did not open' };
  session.set(plat.key, true, accountId); // the modal opened: the session works
  // The promos already on the account, so a win can be found in the list later.
  if (seen && !seen.cards) seen.cards = (await listPromoCards(page).catch(() => [])).map(c => c.key);

  const entered = await enterCode(page, plat, code);
  if (entered.error) return { result: 'error', detail: entered.error };

  // Snapshot BEFORE applying: only text that appears afterwards is the result.
  const before = await getResultText(page);
  await clickApply(page, entered.input);
  return detectResult(page, before.text);
}

// Apply one code. When the modal just closes with no message, apply the code
// again to find out what happened: "you already applied this promotion"
// proves the first attempt worked (a code that failed shows its rejection the
// second time). The amount isn't knowable then, so the win is recorded as
// "Applied!" rather than guessed from unrelated page text. If the modal closes
// silently again, it's counted as applied: rejections are spelled out in the
// modal, and so far every silent close has turned out to be a success.
async function applyCode(page, code, platform = 'postmates', { onConfirm, accountId = 'main' } = {}) {
  const plat = PLATFORMS[platform] || PLATFORMS.postmates;
  const seen = { cards: null };
  const first = await attempt(page, plat, code, accountId, seen);
  if (first.result !== 'closed') return first.result === 'success' ? withAmount(page, plat, first, seen) : first;

  onConfirm?.();
  const second = await attempt(page, plat, code, accountId);
  let verdict;
  if ((second.result === 'success' && second.detail === 'Already applied')
      || (second.result === 'rejected' && second.detail === 'Already used')) {
    // "Already applied" / "already been used" right after a silent close is
    // the first attempt's own win.
    verdict = { result: 'success', detail: 'Applied!' };
  } else if (second.result === 'closed') {
    verdict = { result: 'success', detail: 'Applied!' };
  } else {
    verdict = second; // the first attempt evidently didn't apply; this is the real verdict
  }
  state.appendLog({ type: 'confirm_pass', code, platform: plat.key, account: accountId, result: verdict.result, detail: verdict.detail });
  return verdict.result === 'success' ? withAmount(page, plat, verdict, seen) : verdict;
}

// ── The promo list ───────────────────────────────────────────────────────────
// The box lists the account's promos as cards, each with a Details button:
// ones already on the account ("Shop now"), and under "Add new promotions"
// ready-made offers with an "Add promo" button. A card is the smallest
// ancestor of its Details button that shows an amount and a "Use by" date,
// and never one that holds another card's Details button.

const CARD_ATTR = 'data-promo-tracker-card';

async function listPromoCards(page) {
  return page.evaluate((attr) => {
    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(d => d.getClientRects().length > 0);
    const dlg = dialogs[dialogs.length - 1];
    document.querySelectorAll(`[${attr}]`).forEach(e => e.removeAttribute(attr)); // marks from an earlier read
    if (!dlg) return [];
    const isDetails = b => /^details$/i.test((b.innerText || '').trim());
    const detailsIn = el => [...el.querySelectorAll('button')].filter(isDetails).length;
    const UI_LINES = /^(add promo|details|shop now|add new promotions|save at eligible stores)$/i;
    return [...dlg.querySelectorAll('button')].filter(isDetails).map((btn, index) => {
      let card = btn;
      while (card.parentElement && card.parentElement !== dlg && detailsIn(card.parentElement) === 1
        && !card.parentElement.querySelector('input')) {
        card = card.parentElement;
        if (/use by/i.test(card.innerText) && /\$\d|\d+%/.test(card.innerText)) break;
      }
      card.setAttribute(attr, String(index));
      const lines = (card.innerText || '').split('\n').map(l => l.trim()).filter(Boolean);
      const text = lines.filter(l => !UI_LINES.test(l)).join('\n');
      return { index, text, key: text.toLowerCase(), claimable: lines.some(l => /^add promo$/i.test(l)) };
    });
  }, CARD_ATTR);
}

const cardButton = (page, card, name) =>
  page.locator(`[${CARD_ATTR}="${card.index}"]`).getByRole('button', { name, exact: false }).first();

// Open a card's Details sheet (information only) and read its amount and
// location. null when the sheet didn't show.
async function readCardDetails(page, card) {
  const before = (await getResultText(page)).text;
  await cardButton(page, card, /^details$/i).click({ timeout: 10000 });
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(1000);
    const { text } = await getResultText(page);
    if (text !== before && /expiration|location/.test(text)) {
      const fresh = text.startsWith(before) ? text.slice(before.length) : text;
      return readDetailsSheet(fresh);
    }
  }
  return null;
}

// A win recorded without an amount (the box closed instead of showing one,
// Oct 2026 on): find the promo that's new in the account's list and read its
// Details for the amount and where it works. Best effort — the verdict
// stands unchanged when the new promo can't be told apart.
async function withAmount(page, plat, verdict, seen) {
  if (!seen?.cards || amountOf(verdict.detail) || verdict.detail === 'Already applied') return verdict;
  try {
    if ((await openPromoModal(page, plat)) !== 'open') return verdict;
    const before = new Set(seen.cards);
    const fresh = (await listPromoCards(page)).filter(c => !c.claimable && !before.has(c.key));
    if (fresh.length !== 1) return verdict;
    const sheet = await readCardDetails(page, fresh[0]);
    if (!sheet || (!sheet.amount && !sheet.region)) return verdict;
    const v = winVerdict(sheet);
    return { result: v.result, detail: v.detail === 'Applied!' ? verdict.detail : v.detail };
  } catch {
    return verdict;
  }
}

// ── Ready-made offers ("Add new promotions" → Add promo) ─────────────────────
// Claim up to `max` offers waiting in the box. Clicking Add promo closes the
// box with no message (Dec 2026); reopening shows the offer as "Shop now" when
// it landed. Each claim is checked that way, then its Details are read.
// Returns { outcome, claimed: [{ key, title, result, detail }], failed: [key] }.
async function claimOffers(page, platform = 'postmates', { max = 3, skip = new Set(), shouldStop = () => false, gapMs = 5000 } = {}) {
  const plat = PLATFORMS[platform] || PLATFORMS.postmates;
  const claimed = [];
  const failed = [];
  let outcome = null;
  for (let n = 0; n < max && !shouldStop(); n++) {
    outcome = await openPromoModal(page, plat);
    if (outcome !== 'open') break;
    const offer = (await listPromoCards(page)).find(c => c.claimable && !skip.has(c.key) && !failed.includes(c.key));
    if (!offer) break;

    await cardButton(page, offer, /^add promo$/i).click({ timeout: 10000 });
    let notice = null;
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(1000);
      const { text, inDialog, pageRateLimited } = await getResultText(page);
      if (pageRateLimited || /too\s*many|rate limit|slow down/.test(text)) return { outcome: 'ratelimited', claimed, failed };
      if (!inDialog) break;
      if (!text.includes(offer.key.split('\n')[0])) break;
      const said = text.split('\n').find(l => /not eligible|something went wrong|error processing|couldn'?t/.test(l) && !/may not be eligible/.test(l));
      if (said) { notice = said.slice(0, 100); break; }
    }

    // Did it land? Reopen and look for the same card, now without Add promo.
    if ((await openPromoModal(page, plat)) !== 'open') break;
    const after = (await listPromoCards(page)).find(c => c.key === offer.key);
    if (!after || after.claimable) {
      failed.push(offer.key);
      state.appendLog({ type: 'offer_claim_failed', platform: plat.key, offer: offer.text.split('\n')[0], detail: notice || (after ? 'still offered after Add promo' : 'disappeared from the list') });
      continue;
    }
    const sheet = await readCardDetails(page, after).catch(() => null);
    const title = offer.text.split('\n')[0];
    const v = winVerdict(sheet && (sheet.amount || sheet.region) ? sheet : { amount: /\$\d|\d+%/.test(title) ? title.replace(/^.*?(\$\d+(?:\.\d+)?|\d+%).*$/, '$1 off') : null, region: null });
    claimed.push({ key: offer.key, title, ...v });
    if (n < max - 1) await page.waitForTimeout(gapMs);
  }
  return { outcome, claimed, failed };
}

module.exports = { PLATFORMS, applyCode, openPromoModal, looksLoggedOut, listPromoCards, claimOffers };
