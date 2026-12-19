/**
 * ESPHome 面板：版本／說明、YAML 驗證與 config hash。
 *
 * 刻意不提供 compile／upload／run／logs：面板只能讀取或驗證設定。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const HELP_COMMANDS = [
  'config',
  'config-hash',
  'compile',
  'upload',
  'logs',
  'discover',
  'run',
  'wizard',
  'clean',
  'version',
  'analyze-memory',
  'bundle',
];

export function createEsphomeView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: 'YAML 驗證與 hash 都由 ESPHome CLI 輸出；ANSI 控制碼已清除、長度上限 30000 字元。',
  });

  const modeSelect = h(
    'select',
    { class: 'input', id: 'esphome-mode' },
    h('option', { value: 'path' }, '本機 YAML 檔案路徑'),
    h('option', { value: 'yaml' }, '直接貼上 YAML 內容'),
  );
  const pathInput = h('input', {
    class: 'input',
    id: 'esphome-path',
    placeholder: '例如 C:/esphome/living-room.yaml',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const yamlInput = h('textarea', {
    class: 'input',
    id: 'esphome-yaml',
    rows: '12',
    placeholder: 'esphome:\n  name: living-room\n...',
    spellcheck: 'false',
  });
  yamlInput.hidden = true;
  const timeoutInput = h('input', {
    class: 'input',
    id: 'esphome-timeout',
    type: 'number',
    min: '5',
    max: '180',
    value: '60',
  });
  const validateButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '驗證設定');
  const hashButton = h('button', { class: 'btn', type: 'button' }, '計算 config hash');

  const configForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('輸入方式', modeSelect, '二選一：路徑可解析同目錄 secrets.yaml；貼上內容則寫入暫存檔'),
      field('設定檔路徑', pathInput, '只接受 .yaml／.yml，且檔案需存在'),
      field('YAML 內容', yamlInput, '上限 100000 字元；!secret 參照在貼上模式無法解析'),
      field('逾時 (秒)', timeoutInput, '5 – 180，預設 60'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      validateButton,
      hashButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '唯讀驗證；不編譯、不燒錄、不使用 --show-secrets。'),
    ),
  );

  const helpCommandSelect = h(
    'select',
    { class: 'input', id: 'esphome-help-command' },
    h('option', { value: '' }, '（總說明 --help）'),
    ...HELP_COMMANDS.map((command) => h('option', { value: command }, command)),
  );
  const helpButton = h('button', { class: 'btn btn-sm', type: 'submit' }, '查看說明');
  const versionButton = h('button', { class: 'btn btn-sm', type: 'button' }, '版本');

  const toolsForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('子指令說明', helpCommandSelect, '只顯示用法，不會執行該子指令'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      helpButton,
      versionButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '不連線任何設備。'),
    ),
  );

  const root = h(
    'div',
    { class: 'view' },
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, 'ESPHome 工具')),
      toolsForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, 'YAML 驗證與 hash')),
      configForm,
    ),
    outputCard.element,
  );

  function syncMode() {
    const usePath = modeSelect.value === 'path';
    pathInput.hidden = !usePath;
    yamlInput.hidden = usePath;
  }
  modeSelect.addEventListener('change', syncMode);
  syncMode();

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        configPath: pathInput,
        yamlContent: yamlInput,
        timeoutSec: timeoutInput,
        command: helpCommandSelect,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `ESPHome 失敗：${code}`);
  }

  async function run(name, input, label) {
    setStatus('busy', `ESPHome ${name}…`);
    const startedAt = performance.now();
    const buttons = [validateButton, hashButton, helpButton, versionButton];
    for (const button of buttons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `ESPHome：${result.summary ?? label}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  function buildConfigInput() {
    const input = { timeoutSec: Number(timeoutInput.value) || 60 };
    if (modeSelect.value === 'path') input.configPath = pathInput.value.trim();
    else input.yamlContent = yamlInput.value;
    return input;
  }

  configForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('esphome_config_validate', buildConfigInput(), '驗證完成');
  });

  hashButton.addEventListener('click', () => {
    void run('esphome_config_hash', buildConfigInput(), 'hash 完成');
  });

  toolsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const command = helpCommandSelect.value;
    void run('esphome_help', command === '' ? {} : { command }, '說明');
  });

  versionButton.addEventListener('click', () => {
    void run('esphome_version', {}, '版本');
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'esphome');
    },
  };
}
