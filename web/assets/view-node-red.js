/**
 * Node-RED 面板：CLI 自檢、Admin API 唯讀查詢、flows 安全模式驗證與控制類操作。
 *
 * API 只允許 loopback／私有 IP；token 由後端讀 NODE_RED_TOKEN，不經面板。
 * 所有控制類都先預覽，勾選 confirm 才會真的部署／新增／刪除／觸發。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:1880';
const DEFAULT_FLOWS = '[\n  {\n    "id": "tab1",\n    "type": "tab",\n    "label": "Main",\n    "nodes": []\n  }\n]';

export function createNodeRedView({ setStatus }) {
  const outputCard = createOutputCard({
    hint: '輸出上限 30000 字元；密碼類欄位遮罩為 ***MASKED***；控制類未勾選 confirm 只會預覽。',
  });

  const baseUrlInput = h('input', {
    class: 'input',
    id: 'node-red-base-url',
    placeholder: DEFAULT_BASE_URL,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  baseUrlInput.value = DEFAULT_BASE_URL;
  const timeoutInput = h('input', {
    class: 'input',
    id: 'node-red-timeout',
    type: 'number',
    min: '3',
    max: '120',
    value: '20',
  });

  const diagnosticsButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '診斷資訊');
  const summaryButton = h('button', { class: 'btn', type: 'button' }, 'flows 摘要');
  const nodesButton = h('button', { class: 'btn', type: 'button' }, '已安裝節點');
  const getFlowsButton = h('button', { class: 'btn', type: 'button' }, '完整 flows');

  const apiForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('Node-RED Base URL', baseUrlInput, '只接受 loopback／私有 IP，預設埠 1880'),
      field('逾時 (秒)', timeoutInput, '3 – 120，預設 20'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      diagnosticsButton,
      summaryButton,
      nodesButton,
      getFlowsButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, 'Token 只從後端環境變數 NODE_RED_TOKEN 讀取。'),
    ),
  );

  const flowsInput = h('textarea', {
    class: 'input',
    id: 'node-red-flows',
    rows: '10',
    spellcheck: 'false',
  });
  flowsInput.value = DEFAULT_FLOWS;
  const validateButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '安全模式驗證');

  const deploymentSelect = h(
    'select',
    { class: 'input', id: 'node-red-deployment-type' },
    h('option', { value: 'full' }, 'full（全部）'),
    h('option', { value: 'nodes' }, 'nodes（只改節點）'),
    h('option', { value: 'flows' }, 'flows（只改流程）'),
    h('option', { value: 'reload' }, 'reload（重新載入）'),
  );
  const deployConfirm = h('input', { type: 'checkbox', id: 'node-red-deploy-confirm' });
  const deployButton = h('button', { class: 'btn', type: 'submit' }, '部署 flows');

  const validateForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field(
        'flows JSON 陣列',
        flowsInput,
        '1 – 500 個節點驗證／1 – 2000 個節點部署；每個節點需有字串 id 與 type。',
      ),
    ),
    h(
      'div',
      { class: 'form-actions' },
      validateButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '用只綁 127.0.0.1 的暫時 safe-mode 實例驗證，查完即關閉。'),
    ),
    h('hr', { class: 'divider' }),
    h(
      'div',
      { class: 'grid-form' },
      field('部署方式', deploymentSelect, 'POST /flows，會帶上目前 rev 並先備份目前 flows。'),
      field(
        '確認部署',
        deployConfirm,
        '未勾選只會預覽差異；勾選後才會真的部署。重新部署 get_flows 的遮罩結果會把 ***MASKED*** 寫成字面值。',
      ),
    ),
    h(
      'div',
      { class: 'form-actions' },
      deployButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '部署前會自動備份目前 flows 到後端備份目錄。'),
    ),
  );

  const newFlowInput = h('textarea', {
    class: 'input',
    id: 'node-red-new-flow',
    rows: '6',
    spellcheck: 'false',
  });
  newFlowInput.value = '{\n  "label": "New tab",\n  "nodes": []\n}';
  const addConfirm = h('input', { type: 'checkbox', id: 'node-red-add-confirm' });
  const addButton = h('button', { class: 'btn', type: 'submit' }, '新增 tab');

  const addForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('tab JSON 物件', newFlowInput, '需含 label 與 nodes 陣列；POST /flow 不動其他流程。'),
      field('確認新增', addConfirm, '未勾選只會預覽。'),
    ),
    h('div', { class: 'form-actions' }, addButton),
  );

  const flowIdInput = h('input', {
    class: 'input',
    id: 'node-red-flow-id',
    placeholder: '例如 tab1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const deleteConfirm = h('input', { type: 'checkbox', id: 'node-red-delete-confirm' });
  const deleteButton = h('button', { class: 'btn', type: 'submit' }, '刪除 tab');

  const deleteForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('Tab ID', flowIdInput, 'DELETE /flow/:id；不存在的 ID 會回 not-found。'),
      field('確認刪除', deleteConfirm, '未勾選只會顯示即將刪除的 tab 與節點數。'),
    ),
    h('div', { class: 'form-actions' }, deleteButton),
  );

  const nodeIdInput = h('input', {
    class: 'input',
    id: 'node-red-node-id',
    placeholder: '例如 inject node 的 id',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const triggerConfirm = h('input', { type: 'checkbox', id: 'node-red-trigger-confirm' });
  const triggerButton = h('button', { class: 'btn', type: 'submit' }, '觸發 inject');

  const triggerForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('Inject 節點 ID', nodeIdInput, 'POST /inject/:id；節點型別必須是 inject。'),
      field('確認觸發', triggerConfirm, '流程若接真實設備，觸發可能造成實際輸出；未勾選只會預覽。'),
    ),
    h('div', { class: 'form-actions' }, triggerButton),
  );

  const toolButtons = [
    ['node_red_version', '版本'],
    ['node_red_help', '說明'],
    ['node_red_admin_help', 'admin 說明'],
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
        h('h2', {}, 'Node-RED 工具'),
        h('span', { class: 'card-head-spacer' }),
        ...toolButtons,
      ),
      h('div', { class: 'card-body' }, h('p', { class: 'field-hint' }, '版本與說明不連線；控制類需要 confirm=true。')),
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '讀取已啟動的 Node-RED')),
      apiForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '驗證與部署 flows')),
      validateForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '新增 tab')),
      addForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '刪除 tab')),
      deleteForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '觸發 inject')),
      triggerForm,
    ),
    outputCard.element,
  );

  const allButtons = [
    diagnosticsButton,
    summaryButton,
    nodesButton,
    getFlowsButton,
    validateButton,
    deployButton,
    addButton,
    deleteButton,
    triggerButton,
    ...toolButtons,
  ];
  const invalidatable = [baseUrlInput, timeoutInput, flowsInput, newFlowInput, flowIdInput, nodeIdInput];

  function apiInput() {
    const input = { timeoutSec: Number(timeoutInput.value) || 20 };
    const baseUrl = baseUrlInput.value.trim();
    if (baseUrl !== '') input.baseUrl = baseUrl;
    return input;
  }

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const mapping = {
        baseUrl: baseUrlInput,
        timeoutSec: timeoutInput,
        flows: flowsInput,
        flow: newFlowInput,
        flowId: flowIdInput,
        nodeId: nodeIdInput,
      };
      mapping[error.field]?.setAttribute('aria-invalid', 'true');
    }
    setStatus('error', `Node-RED 失敗：${code}`);
  }

  async function run(name, input) {
    for (const node of invalidatable) node.removeAttribute('aria-invalid');
    setStatus('busy', `Node-RED ${name}…`);
    const startedAt = performance.now();
    for (const button of allButtons) button.disabled = true;
    try {
      const { text, result } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - startedAt, 'ok');
      setStatus('idle', `Node-RED：${result.summary ?? '完成'}`, result.durationMs ? `${result.durationMs} ms` : '');
    } catch (error) {
      reportError(error);
    } finally {
      for (const button of allButtons) button.disabled = false;
    }
  }

  function parseJson(input, label) {
    try {
      return JSON.parse(input.value);
    } catch (error) {
      input.setAttribute('aria-invalid', 'true');
      toast(`${label} 不是合法 JSON：${error.message}`, 'error');
      return undefined;
    }
  }

  for (const button of toolButtons) {
    button.addEventListener('click', () => {
      void run(button.dataset.tool, {});
    });
  }

  apiForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('node_red_diagnostics', apiInput());
  });
  summaryButton.addEventListener('click', () => void run('node_red_flows_summary', apiInput()));
  nodesButton.addEventListener('click', () => void run('node_red_list_nodes', apiInput()));
  getFlowsButton.addEventListener('click', () => void run('node_red_get_flows', apiInput()));

  validateButton.addEventListener('click', (event) => {
    event.preventDefault();
    const flows = parseJson(flowsInput, 'flows');
    if (flows === undefined) return;
    if (!Array.isArray(flows)) {
      flowsInput.setAttribute('aria-invalid', 'true');
      toast('flows 需為 JSON 陣列', 'error');
      return;
    }
    void run('node_red_validate_flows', { flows, ...apiInput() });
  });

  deployButton.addEventListener('click', (event) => {
    event.preventDefault();
    const flows = parseJson(flowsInput, 'flows');
    if (flows === undefined) return;
    if (!Array.isArray(flows)) {
      flowsInput.setAttribute('aria-invalid', 'true');
      toast('flows 需為 JSON 陣列', 'error');
      return;
    }
    void run('node_red_deploy_flows', {
      flows,
      deploymentType: deploymentSelect.value,
      confirm: deployConfirm.checked,
      ...apiInput(),
    });
  });

  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const flow = parseJson(newFlowInput, 'flow');
    if (flow === undefined) return;
    void run('node_red_add_flow', { flow, confirm: addConfirm.checked, ...apiInput() });
  });

  deleteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('node_red_delete_flow', {
      flowId: flowIdInput.value.trim(),
      confirm: deleteConfirm.checked,
      ...apiInput(),
    });
  });

  triggerForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run('node_red_trigger_inject', {
      nodeId: nodeIdInput.value.trim(),
      confirm: triggerConfirm.checked,
      ...apiInput(),
    });
  });

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'Node-RED');
    },
  };
}
