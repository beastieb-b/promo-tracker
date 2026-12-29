// Mac notifications for things that need you, via Notification Center
// (osascript). Only for a login that stopped working — Settings → "Mac alerts"
// turns them off. Never during tests or on other systems.

const { execFile } = require('child_process');

const quote = (s) => String(s).replace(/["\\]/g, '\\$&');

function notify(title, message) {
  if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT || process.env.PROMO_NO_ALERTS) return false;
  try {
    if (!require('./settings').load().macAlerts) return false;
  } catch { return false; }
  execFile('osascript', ['-e', `display notification "${quote(message)}" with title "${quote(title)}" sound name "Glass"`],
    { timeout: 10000 }, () => {});
  return true;
}

const SITE = { postmates: 'Postmates', ubereats: 'Uber Eats' };

function loginNeeded(platform, accountName = null) {
  const site = SITE[platform] || platform;
  return notify(`${site} login needed`,
    `Promo Tracker can't use ${site}${accountName ? ` for ${accountName}` : ''} until you log in again. Open the dashboard and press Log in.`);
}

module.exports = { notify, loginNeeded };
