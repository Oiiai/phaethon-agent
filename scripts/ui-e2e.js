'use strict';
const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = async function run({ win, config, app }) {
  const shots = path.join(__dirname, '..', 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => {
    await sleep(250);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(shots, name), img.toPNG());
    console.log('captured', name);
  };
  const waitFor = async (code, timeoutMs = 12000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await js(code)) return true;
      await sleep(120);
    }
    throw new Error('waitFor timeout: ' + code);
  };

  // Point the app at the local mock Ollama service, then reload the renderer.
  config.update({ providers: { ollama: { url: 'http://127.0.0.1:11435', model: 'qwen2.5:7b' } }, ui: { theme: 'light', inspector: true } });
  const loaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  win.webContents.reload();
  await loaded;
  await sleep(1200);

  // 1. Empty state, light
  await shot('01-hero-light.png');

  // Dark hero
  await js(`document.querySelector('#theme-btn').click()`);
  await sleep(300);
  await shot('02-hero-dark.png');
  await js(`document.querySelector('#theme-btn').click()`);
  await sleep(300);

  // 2. Settings drawer
  await js(`document.querySelector('#settings-btn').click()`);
  await sleep(900);
  await shot('03-settings.png');
  await js(`document.querySelector('#settings-cancel').click()`);
  await sleep(300);

  // 3. Run a task that creates a file, asks for command permission, then finishes.
  await js(`(() => {
    const input = document.querySelector('#input');
    input.value = '帮我创建 notes.txt 并验证当前目录';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#composer').requestSubmit();
  })()`);
  await waitFor(`document.querySelector('#perm-dialog').open === true`, 15000);
  await shot('04-permission.png');
  await js(`document.querySelector('#perm-allow').click()`);
  await waitFor(`!document.querySelector('#perm-dialog').open && document.querySelector('#run-status-text').textContent === '已完成'`, 20000);
  await sleep(500);
  await shot('05-conversation-light.png');

  // Expand the command step output
  await js(`(() => {
    const steps = [...document.querySelectorAll('.step')];
    const cmd = steps.find(s => s.querySelector('.step-name')?.textContent === 'run_command');
    if (cmd) cmd.querySelector('.step-head').click();
  })()`);
  await sleep(300);
  await shot('06-step-expanded.png');

  // Dark conversation
  await js(`document.querySelector('#theme-btn').click()`);
  await sleep(350);
  await shot('07-conversation-dark.png');
  await js(`document.querySelector('#theme-btn').click()`);
  await sleep(300);

  // Collapse inspector to check layout
  await js(`document.querySelector('#inspector-btn').click()`);
  await sleep(350);
  await shot('08-inspector-closed.png');
  await js(`document.querySelector('#inspector-btn').click()`);
  await sleep(200);

  // Simple chat streaming final state
  await js(`document.querySelector('#new-task').click()`);
  await sleep(500);
  await js(`(() => {
    const input = document.querySelector('#input');
    input.value = '你好';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#composer').requestSubmit();
  })()`);
  await waitFor(`document.querySelector('#run-status-text').textContent === '已完成'`, 15000);
  await sleep(400);
  await shot('09-simple-chat.png');

  await sleep(300);
  app.quit();
};
