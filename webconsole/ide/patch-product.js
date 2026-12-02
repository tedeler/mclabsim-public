#!/usr/bin/env node
'use strict';
/**
 * Defaults of the web console IDE in OpenVSCode Server's product.json ("configurationDefaults").
 *
 * In the browser, settings of the "application" scope (workspace trust, start page, AI chat …) are
 * not read from the server's settings files – only defaults from product.json reach them. The students
 * can still change everything in their own settings.
 *
 *   node patch-product.js <folder of OpenVSCode Server>      (Dockerfile; the backend also calls it)
 */
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  'explorer.confirmDelete': true,
  'workbench.localHistory.maxFileEntries': 200,
  'workbench.localHistory.maxFileSize': 1024,
  'security.workspace.trust.enabled': false,
  'workbench.startupEditor': 'none',
  'workbench.welcomePage.walkthroughs.openOnInstall': false,
  'workbench.tips.enabled': false,
  'workbench.enableExperiments': false,
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'chat.disableAIFeatures': true,
  'chat.commandCenter.enabled': false,
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'extensions.autoUpdate': false,
  'extensions.autoCheckUpdates': false,
  'extensions.ignoreRecommendations': true,
};

/** Returns true if product.json was changed */
function patchProduct(root) {
  const file = path.join(root, 'product.json');
  const product = JSON.parse(fs.readFileSync(file, 'utf8'));
  const before = JSON.stringify(product.configurationDefaults || {});
  product.configurationDefaults = { ...(product.configurationDefaults || {}), ...DEFAULTS };
  if (JSON.stringify(product.configurationDefaults) === before) return false;
  fs.writeFileSync(file, JSON.stringify(product, null, '\t'));
  return true;
}

module.exports = { patchProduct, DEFAULTS };

if (require.main === module) {
  const root = process.argv[2];
  if (!root) {
    console.error('usage: node patch-product.js <folder of OpenVSCode Server>');
    process.exit(2);
  }
  console.log(patchProduct(root) ? `product.json patched in ${root}` : 'product.json already up to date');
}
