// Mac notifications for things that need you, via Notification Center. Only
// for a login that stopped working — Settings → "Mac alert when a login needs
// you" turns them off. Never during tests or on other systems.
//
// A bare `osascript -e 'display notification …'` from the background service
// is dropped silently on recent macOS (it has no app of its own to grant
// permission to). So the app builds a tiny helper, "Promo Tracker Alerts.app",
// in ~/Library/Application Support/Promo Tracker the first time it needs one:
// macOS asks once to allow its notifications, and it shows the message
// Promo Tracker leaves in alert.txt next to it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const cfg = require('./config');

const HOME_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Promo Tracker');
const HELPER = path.join(HOME_DIR, 'Promo Tracker Alerts.app');
const MESSAGE_FILE = path.join(HOME_DIR, 'alert.txt');
const SOURCE = path.join(cfg.APP_DIR, 'scripts', 'alerts.applescript');

function ensureHelper() {
  const plist = path.join(HELPER, 'Contents', 'Info.plist');
  if (fs.existsSync(plist)) return true;
  fs.mkdirSync(HOME_DIR, { recursive: true });
  execFileSync('osacompile', ['-o', HELPER, SOURCE], { timeout: 30000 });
  const buddy = (cmd) => { try { execFileSync('/usr/libexec/PlistBuddy', ['-c', cmd, plist]); return true; } catch { return false; } };
  if (!buddy('Set :CFBundleIdentifier com.promotracker.alerts')) buddy('Add :CFBundleIdentifier string com.promotracker.alerts');
  buddy('Add :LSUIElement bool true'); // no Dock icon
  try { execFileSync('codesign', ['--force', '-s', '-', HELPER], { timeout: 30000 }); } catch {}
  return true;
}

const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ').slice(0, 300);

function notify(title, message) {
  if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT || process.env.PROMO_NO_ALERTS) return false;
  try {
    if (!require('./settings').load().macAlerts) return false;
  } catch { return false; }
  try {
    ensureHelper();
    fs.writeFileSync(MESSAGE_FILE, `${oneLine(title)}\n${oneLine(message)}\n`);
    execFile('open', ['-g', HELPER], { timeout: 15000 }, () => {});
    return true;
  } catch (err) {
    console.error('Mac alert failed:', err.message);
    return false;
  }
}

const SITE = { postmates: 'Postmates', ubereats: 'Uber Eats' };

function loginNeeded(platform, accountName = null) {
  if (!SITE[platform]) return false;
  const site = SITE[platform];
  return notify(`${site} login needed`,
    `Promo Tracker can't use ${site}${accountName ? ` for ${accountName}` : ''} until you log in again. Open the dashboard and press Log in.`);
}

module.exports = { notify, loginNeeded, HELPER };
