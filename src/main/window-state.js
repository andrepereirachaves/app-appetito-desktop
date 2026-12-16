'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const MIN_WIDTH = 1024;
const MIN_HEIGHT = 700;
const MIN_VISIBLE = 120;

function defaultState() {
  return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: false };
}

function clampSize(value, fallback, min) {
  const numeric = Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.max(min, numeric);
}

function isVisibleOnDisplays(x, y, width, height, displays) {
  if (!Array.isArray(displays) || displays.length === 0) return true;
  return displays.some((area) => {
    if (
      !area ||
      !Number.isFinite(area.x) ||
      !Number.isFinite(area.y) ||
      !Number.isFinite(area.width) ||
      !Number.isFinite(area.height)
    ) {
      return false;
    }
    const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
    const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
    return overlapX >= MIN_VISIBLE && overlapY >= MIN_VISIBLE;
  });
}

function loadWindowState(filePath, displays = []) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return defaultState();
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return defaultState();
  }

  const width = clampSize(data.width, DEFAULT_WIDTH, MIN_WIDTH);
  const height = clampSize(data.height, DEFAULT_HEIGHT, MIN_HEIGHT);
  const state = { width, height, isMaximized: data.isMaximized === true };

  if (Number.isFinite(data.x) && Number.isFinite(data.y)) {
    const x = Math.round(data.x);
    const y = Math.round(data.y);
    if (isVisibleOnDisplays(x, y, width, height, displays)) {
      state.x = x;
      state.y = y;
    }
  }
  return state;
}

function saveWindowState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch {
    // Falha ao salvar preferencias da janela nao pode derrubar o aplicativo.
  }
}

module.exports = {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
  loadWindowState,
  saveWindowState,
  isVisibleOnDisplays,
};
