/**
 * Nmap 面板：版本／說明、本機介面、CIDR 目標清單、主機探索與 TCP 埠檢查。
 *
 * 安全限制在命令核心寫死：只接受私有／loopback／link-local、/24 以內、
 * 最多 50 個 TCP 埠；不提供 UDP、OS 偵測或 NSE。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

function parsePorts(text) {
  return text
    .split(/[\s,，]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => Number(part));
}

export function createNmapView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '輸出上限 30000 字元；所有命令都不會對公網送出封包。',
  });

  const targetInput = h('input', {
    class: 'input',
    id: 'nmap-target',
    placeholder: '例如 192.168.1.0/24 或 192.168.1.64',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const timeoutInput = h('input', {
    class: 'input',
    id: 'nmap-timeout',
    type: 'number',
    min: '5',
    max: '300',
    value: '60',
  });
  const listButton = h('button', { class: 'btn', type: 'submit' }, '列出目標清單');
  const discoveryButton = h('button', { class: 'btn btn-primary', type: 'button' }, '區網主機探索');

  const scanForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('目標 IP／CIDR', targetInput, '私有、loopback 或 link-local；CIDR 最大 /24（IPv6 /120）'),
      field('逾時 (秒)', timeoutInput, '5 – 300，預設 60'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      listButton,
      discoveryButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '-sL 只展開清單不送探測封包；-sn 只做 ping scan，不掃埠。'),
    ),
  );

  const portTargetInput = h('input', {
    class: 'input',
    id: 'nmap-port-target',
    placeholder: '例如 192.168.1.64',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const portsInput = h('input', {
    class: 'input',
    id: 'nmap-ports',
    placeholder: '例如 80, 554, 8000',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const portTimeoutInput = h('input', {
    class: 'input',
    id: 'nmap-port-timeout',
    type: 'number',
    min: '5',
    max: '300',
    value: '60',
  });
  const portButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '檢查 TCP 埠');

  const portForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('單一私有 IP', portTargetInput, '此工具不接受 CIDR，需為單一 IP'),
      field('TCP 連接埠', portsInput, '逗號或空白分隔，1 – 50 個，例如 80, 554, 1883, 37777'),
      field('逾時 (秒)', portTimeoutInput, '5 – 300，預設 60'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      portButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '-sT -Pn -n connect scan；不提供 UDP、版本偵測或 NSE 腳本。'),
    ),
  );

  const toolButtons = [
    ['nmap_version', '版本'],
    ['nmap_help', '說明'],
    ['nmap_interface_list', '本機介面'],
  ].map(([name, label]) =>
    h('button', { class: 'btn btn-sm', type: 'button', dataset: { tool: name } }, label),
  );

  const root = h(
    'div',
    { class: 'view' },
    h(
      'section',
      { class: 'card' },
      h(
        'header',
        { class: 'card-head' },
        h('h2', {}, 'Nmap 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h(
        'div',
        { class: 'card-body' },
        h('p', { class: 'field-hint' }, '版本、說明與 --iflist 不掃描任何設備；請只掃描自己有權管理的區網。'),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '目標展開與主機探索')),
      scanForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '單一設備 TCP 埠檢查')),
      portForm,
    ),
    outputCard.element,
  );

  function clearInvalid() {
    for (const node of [targetInput, portTargetInput, portsInput, timeoutInput, portTimeoutInput]) {
      node.removeAttribute('aria-invalid');
    }
  }

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        target: portTargetInput.value.trim() !== '' ? portTargetInput : targetInput,
        ports: portsInput,
        timeoutSec: portTargetInput.value.trim() !== '' ? portTimeoutInput : timeoutInput,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `Nmap 失敗：${code}`);
  }

  async function run(name, input) {
    clearInvalid();
    setStatus('busy', `Nmap ${name}…`);
    const startedAt = performance.now();
    const buttons = [listButton, discoveryButton, portButton, ...toolButtons];
    for (const button of buttons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `Nmap：${result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => {
      void run(button.dataset.tool, {});
    });
  }

  scanForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('nmap_list_targets', {
      target: targetInput.value.trim(),
      timeoutSec: Number(timeoutInput.value) || 60,
    });
  });

  discoveryButton.addEventListener('click', () => {
    void run('nmap_host_discovery', {
      target: targetInput.value.trim(),
      timeoutSec: Number(timeoutInput.value) || 60,
    });
  });

  portForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('nmap_port_check', {
      target: portTargetInput.value.trim(),
      ports: parsePorts(portsInput.value),
      timeoutSec: Number(portTimeoutInput.value) || 60,
    });
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'nmap');
    },
  };
}
