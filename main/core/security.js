'use strict';
/**
 * Electron security helpers shared by main.js and unit tests.
 * Plain Node module: never imports Electron.
 */
const path = require('path');
const { fileURLToPath } = require('url');

function isAllowedExternalUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function normalizePath(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isAppEntryUrl(raw, appEntryPath, opts = {}) {
  try {
    const url = new URL(String(raw || ''));
    if (url.protocol !== 'file:' || url.hostname) return false;
    const filePath = fileURLToPath(url);
    return normalizePath(filePath, opts.platform) === normalizePath(appEntryPath, opts.platform);
  } catch (_) {
    return false;
  }
}

function isTrustedIpcEvent(event, appEntryPath) {
  if (!event) return false;
  if (event.senderFrame) return isAppEntryUrl(event.senderFrame.url, appEntryPath);
  if (event.sender && typeof event.sender.getURL === 'function') {
    return isAppEntryUrl(event.sender.getURL(), appEntryPath);
  }
  return false;
}

function openExternalSafely(shell, rawUrl) {
  if (!shell || typeof shell.openExternal !== 'function' || !isAllowedExternalUrl(rawUrl)) return false;
  try {
    const result = shell.openExternal(rawUrl);
    if (result && typeof result.catch === 'function') result.catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

function attachNavigationGuards(webContents, shell, appEntryPath) {
  const guardNavigation = (event, url) => {
    if (isAppEntryUrl(url, appEntryPath)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    openExternalSafely(shell, url);
  };
  webContents.on('will-navigate', guardNavigation);
  webContents.on('will-redirect', guardNavigation);
  webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(shell, url);
    return { action: 'deny' };
  });
}

module.exports = {
  isAllowedExternalUrl,
  isAppEntryUrl,
  isTrustedIpcEvent,
  openExternalSafely,
  attachNavigationGuards
};
