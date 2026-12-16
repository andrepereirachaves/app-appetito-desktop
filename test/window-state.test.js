'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
  loadWindowState,
  saveWindowState,
  isVisibleOnDisplays,
} = require('../src/main/window-state');

const DISPLAY = { x: 0, y: 0, width: 1920, height: 1040 };

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-window-state-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeState(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return file;
}

test('loadWindowState usa padroes quando o arquivo nao existe ou esta corrompido', (t) => {
  const dir = makeTempDir(t);
  const esperado = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, isMaximized: false };

  assert.deepEqual(loadWindowState(path.join(dir, 'nao-existe.json'), [DISPLAY]), esperado);
  assert.deepEqual(loadWindowState(writeState(dir, 'invalido.json', '{quebrado'), [DISPLAY]), esperado);
  assert.deepEqual(loadWindowState(writeState(dir, 'array.json', []), [DISPLAY]), esperado);
  assert.deepEqual(loadWindowState(writeState(dir, 'nulo.json', null), [DISPLAY]), esperado);
});

test('loadWindowState aplica minimos e arredonda tamanhos', (t) => {
  const dir = makeTempDir(t);
  const pequeno = writeState(dir, 'pequeno.json', { width: 300, height: 200 });
  assert.deepEqual(loadWindowState(pequeno, [DISPLAY]), {
    width: MIN_WIDTH,
    height: MIN_HEIGHT,
    isMaximized: false,
  });

  const fracionado = writeState(dir, 'fracionado.json', { width: 1100.6, height: 760.2 });
  assert.deepEqual(loadWindowState(fracionado, [DISPLAY]), {
    width: 1101,
    height: 760,
    isMaximized: false,
  });

  const invalido = writeState(dir, 'invalido.json', { width: '1100', height: null });
  assert.deepEqual(loadWindowState(invalido, [DISPLAY]), {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    isMaximized: false,
  });
});

test('loadWindowState so aceita isMaximized quando for booleano true', (t) => {
  const dir = makeTempDir(t);
  const verdadeiro = writeState(dir, 'max.json', { width: 1100, height: 760, isMaximized: true });
  assert.equal(loadWindowState(verdadeiro, [DISPLAY]).isMaximized, true);

  const texto = writeState(dir, 'texto.json', { width: 1100, height: 760, isMaximized: 'true' });
  assert.equal(loadWindowState(texto, [DISPLAY]).isMaximized, false);
});

test('loadWindowState restaura x/y visiveis e descarta posicao fora das telas', (t) => {
  const dir = makeTempDir(t);
  const visivel = writeState(dir, 'visivel.json', { x: 100, y: 80, width: 1100, height: 760 });
  assert.deepEqual(loadWindowState(visivel, [DISPLAY]), {
    x: 100,
    y: 80,
    width: 1100,
    height: 760,
    isMaximized: false,
  });

  const foraDaTela = writeState(dir, 'fora.json', { x: 5000, y: 5000, width: 1100, height: 760 });
  assert.deepEqual(loadWindowState(foraDaTela, [DISPLAY]), {
    width: 1100,
    height: 760,
    isMaximized: false,
  });
});

test('isVisibleOnDisplays exige sobreposicao suficiente em algum monitor', () => {
  assert.equal(isVisibleOnDisplays(100, 100, 1100, 760, [DISPLAY]), true);
  assert.equal(isVisibleOnDisplays(-980, 100, 1100, 760, [DISPLAY]), true); // 120px visiveis
  assert.equal(isVisibleOnDisplays(-1000, 100, 1100, 760, [DISPLAY]), false); // 100px visiveis
  assert.equal(isVisibleOnDisplays(5000, 100, 1100, 760, [DISPLAY]), false);
  assert.equal(isVisibleOnDisplays(100, 100, 1100, 760, []), true);
  assert.equal(isVisibleOnDisplays(100, 100, 1100, 760, [{ x: 0, y: 0, width: 1920 }]), false);
});

test('saveWindowState grava JSON e loadWindowState le de volta', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'subpasta', 'window-state.json');
  const estado = { x: 60, y: 40, width: 1100, height: 760, isMaximized: false };

  saveWindowState(file, estado);

  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), estado);
  assert.deepEqual(loadWindowState(file, [DISPLAY]), estado);
});

test('saveWindowState nao lanca erro quando nao consegue gravar', (t) => {
  const dir = makeTempDir(t);
  const arquivoNoLugarDaPasta = path.join(dir, 'arquivo');
  fs.writeFileSync(arquivoNoLugarDaPasta, 'x', 'utf8');

  assert.doesNotThrow(() => {
    saveWindowState(path.join(arquivoNoLugarDaPasta, 'window-state.json'), {
      width: 1100,
      height: 760,
      isMaximized: false,
    });
  });
});
