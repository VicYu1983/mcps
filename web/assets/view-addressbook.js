/**
 * 案場地址簿面板。
 *
 * 資料來自 addressbook_* 命令：內建 data/address-book.json 當種子，
 * 寫入落到可寫副本（ADDRESS_BOOK_FILE 或 data/address-book.local.json）。
 * 面板只編輯「可寫副本」，內建檔不會被改動。
 *
 * mapping 可能有上千筆（例如警報對照），所以表格一律先篩選再截斷渲染，
 * 完整資料留在 structuredContent／原始 JSON 分頁。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const ROW_LIMIT = 300;

const TABS = [
  { id: 'summary', label: '摘要' },
  { id: 'ba', label: 'BA 對照' },
  { id: 'alert', label: '警報對照' },
  { id: 'frames', label: '測試訊框' },
  { id: 'json', label: '原始 JSON' },
];

const EMPTY_SITE = {
  comId: '',
  announceComId: '',
  intercom: {
    notePrefix: '',
    deviceId: '',
    tagName: '',
    tabletIds: [],
    alarmTypes: {},
    typeTags: {},
    alertMapping: {},
    testFrames: {},
  },
  publicAlarms: {},
  baMapping: {},
};

function count(n) {
  return Number(n ?? 0).toLocaleString('zh-TW');
}

function siteBadge(source) {
  if (source === 'built-in') return '內建';
  if (source === 'external') return '外部檔';
  return '本機副本';
}

function select(options, value) {
  const node = h('select', { class: 'input' });
  for (const option of options) {
    const item = h('option', { value: option.id }, option.label);
    if (option.id === value) item.selected = true;
    node.append(item);
  }
  return node;
}

export function createAddressBookView({ setStatus }) {
  let info = null;
  let summaries = [];
  let current = null; // { name, site }
  let activeTab = 'summary';
  let filterText = '';
  let siteFilter = '';
  let editingName = null; // null = 新增
  let busy = false;

  // ---- 頂部狀態
  const sourceTag = h('span', { class: 'live-tag' }, '—');
  const siteCountTag = h('span', { class: 'live-tag' }, '0 案場');
  const loadedMeta = h('span', { class: 'adb-paths' }, '尚未載入');
  const writeMeta = h('span', { class: 'adb-paths' }, '');

  const reloadButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '重新載入');
  const exportButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '匯出 JSON');
  const importButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '匯入');
  const newButton = h('button', { class: 'btn btn-primary', type: 'button' }, '新增案場');

  const headCard = h(
    'section',
    { class: 'card' },
    h('header', { class: 'card-head' }, h('h2', {}, '案場地址簿'), sourceTag, siteCountTag, h('span', { class: 'card-head-spacer' })),
    h(
      'div',
      { class: 'card-body' },
      h('div', { class: 'adb-head' },
        h('div', { class: 'adb-head-meta' }, loadedMeta, writeMeta),
        h('div', { class: 'form-actions' },
          reloadButton, exportButton, importButton, newButton),
      ),
      h('p', { class: 'field-hint' }, '讀：可寫副本優先，沒有才用內建種子；寫：一律寫可寫副本，並保留上一版 .bak。'),
    ),
  );

  // ---- 主體：左側案場清單 + 右側詳情
  const siteFilterInput = h('input', {
    class: 'input',
    type: 'search',
    placeholder: '篩選案場名稱…',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const siteList = h('div', { class: 'adb-site-list' });
  const detailHead = h('div', { class: 'adb-detail-head' });
  const tabBar = h('div', { class: 'adb-tabs', role: 'tablist' });
  const detailBody = h('div', { class: 'adb-detail-body' });

  const layoutCard = h(
    'section',
    { class: 'card' },
    h('header', { class: 'card-head' }, h('h2', {}, '案場清單'), h('span', { class: 'card-head-spacer' })),
    h(
      'div',
      { class: 'card-body adb-split' },
      h('div', { class: 'adb-sites-pane' }, siteFilterInput, siteList),
      h('div', { class: 'adb-detail-pane' }, detailHead, tabBar, detailBody),
    ),
  );

  // ---- 編輯器
  const editorNameInput = h('input', { class: 'input', placeholder: '案場名稱', autocomplete: 'off' });
  const editorText = h('textarea', { class: 'adb-textarea', spellcheck: 'false' });
  const editorTitle = h('h2', {}, '新增案場');
  const editorSave = h('button', { class: 'btn btn-primary', type: 'submit' }, '儲存');
  const editorCancel = h('button', { class: 'btn btn-ghost', type: 'button' }, '取消');
  const editorForm = h(
    'form',
    { class: 'card-body adb-editor-grid', novalidate: '' },
    field('案場名稱', editorNameInput, '寫入後即為地址簿的鍵；名稱只有在新增時可設定。'),
    h(
      'div',
      { class: 'field' },
      h('label', {}, '完整設定（JSON）'),
      editorText,
      h('span', { class: 'field-hint' }, '缺漏欄位會補空預設；baMapping 的值必須是非負整數。'),
    ),
    h('div', { class: 'form-actions' }, editorSave, editorCancel, h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '內建 data/address-book.json 不會被修改。')),
  );
  const editorCard = h(
    'section',
    { class: 'card', hidden: '' },
    h('header', { class: 'card-head' }, editorTitle),
    editorForm,
  );

  // ---- 匯入
  const importText = h('textarea', { class: 'adb-textarea', spellcheck: 'false' });
  const importMode = select(
    [
      { id: 'merge', label: 'merge：新增／更新，保留其他案場' },
      { id: 'replace', label: 'replace：整本取代，移除未出現的案場' },
    ],
    'merge',
  );
  const importPreview = h('button', { class: 'btn btn-ghost', type: 'button' }, '預覽（dry run）');
  const importApply = h('button', { class: 'btn btn-danger', type: 'button' }, '套用匯入');
  const importState = h('span', { class: 'field-hint' }, '尚未匯入');
  const importCard = h(
    'section',
    { class: 'card', hidden: '' },
    h('header', { class: 'card-head' }, h('h2', {}, '匯入案場'), importState),
    h(
      'div',
      { class: 'card-body adb-editor-grid' },
      importMode,
      importText,
      h(
        'div',
        { class: 'form-actions' },
        importPreview,
        importApply,
        h('span', { class: 'form-actions-spacer' }),
        h('span', { class: 'field-hint' }, '貼上「案場名 → 設定」的 JSON 物件；replace 會移除未列出的案場。'),
      ),
    ),
  );

  const outputCard = createOutputCard({
    hint: '下面這段就是 Agent 端 render() 收到的純文本；完整 mapping 在 structuredContent 與「原始 JSON」分頁。',
  });

  const root = h('div', { class: 'view' }, headCard, layoutCard, editorCard, importCard, outputCard.element);

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'error';
    outputCard.show(`[${code}] ${message}`, undefined, 'error');
    toast(`${code}: ${message}`, 'error');
    setStatus('error', message);
  }

  function setBusy(value) {
    busy = value;
    for (const button of [reloadButton, exportButton, newButton, editorSave, editorCancel]) {
      button.disabled = value;
    }
  }

  // ---------------------------------------------------------- 清單與詳情

  function renderInfo() {
    if (!info) return;
    sourceTag.textContent = siteBadge(info.source);
    siteCountTag.textContent = `${count(info.siteCount)} 案場`;
    loadedMeta.textContent = `讀取：${info.loadedFrom}`;
    writeMeta.textContent = `寫入：${info.writePath}${info.localExists ? '' : '（尚未建立）'}`;
  }

  function renderSites() {
    clear(siteList);
    const needle = siteFilter.trim().toLowerCase();
    const visible = summaries.filter((site) => needle === '' || site.name.toLowerCase().includes(needle));
    if (visible.length === 0) {
      siteList.append(h('div', { class: 'empty' }, h('span', { class: 'empty-title' }, '沒有符合的案場'), '清除篩選或匯入案場。'));
      return;
    }
    for (const site of visible) {
      const button = h(
        'button',
        {
          class: 'adb-site',
          type: 'button',
          'data-active': current?.name === site.name ? 'true' : 'false',
        },
        h('span', { class: 'adb-site-name' }, site.name),
        h('span', { class: 'adb-site-sub' }, `comId ${site.comId || '-'} · BA ${count(site.baCount)} · 警報 ${count(site.alertCount)}`),
      );
      button.addEventListener('click', () => {
        if (current?.name === site.name || busy) return;
        void loadSite(site.name);
      });
      siteList.append(button);
    }
  }

  function renderDetailHead() {
    clear(detailHead);
    if (!current) {
      detailHead.append(h('p', { class: 'field-hint' }, '從左側選一個案場。'));
      return;
    }
    const editButton = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, '編輯 JSON');
    const deleteButton = h('button', { class: 'btn btn-sm btn-danger', type: 'button' }, '刪除');
    editButton.addEventListener('click', () => openEditor('edit'));
    deleteButton.addEventListener('click', () => void deleteSite());
    detailHead.append(
      h('div', { class: 'adb-head-meta' },
        h('strong', {}, current.name),
        h('span', { class: 'adb-paths' }, `comId ${current.site.comId || '-'} · announceComId ${current.site.announceComId || '-'}`),
      ),
      h('span', { class: 'card-head-spacer' }),
      editButton,
      deleteButton,
    );
  }

  function renderTabs() {
    clear(tabBar);
    if (!current) return;
    for (const tab of TABS) {
      const button = h(
        'button',
        { class: 'adb-tab', type: 'button', role: 'tab', 'data-active': activeTab === tab.id ? 'true' : 'false' },
        tab.label,
      );
      button.addEventListener('click', () => {
        if (activeTab === tab.id) return;
        activeTab = tab.id;
        filterText = '';
        renderTabs();
        renderDetailBody();
      });
      tabBar.append(button);
    }
  }

  function definition(label, value) {
    return h('div', { class: 'adb-def' }, h('dt', {}, label), h('dd', {}, value === '' ? '—' : value));
  }

  function chips(entries, emptyLabel) {
    const items = Object.entries(entries);
    if (items.length === 0) return h('span', { class: 'field-hint' }, emptyLabel);
    return h(
      'div',
      { class: 'adb-chips' },
      items.map(([code, label]) => h('span', { class: 'adb-chip' }, h('span', { class: 'adb-chip-code' }, code), ` ${label}`)),
    );
  }

  function summaryTab() {
    const site = current.site;
    const intercom = site.intercom;
    const tablets = intercom.tabletIds.length > 0
      ? intercom.tabletIds.join('、')
      : '—';
    return h(
      'div',
      { class: 'adb-tab-body' },
      h(
        'dl',
        { class: 'adb-defs' },
        definition('comId', site.comId),
        definition('announceComId', site.announceComId),
        definition('notePrefix', intercom.notePrefix),
        definition('deviceId', intercom.deviceId),
        definition('tagName', intercom.tagName),
        definition('平板 IDs', tablets),
        definition('BA 點位', `${count(Object.keys(site.baMapping).length)} 筆`),
        definition('警報對照', `${count(Object.keys(intercom.alertMapping).length)} 筆`),
        definition('測試訊框', `${count(Object.keys(intercom.testFrames).length)} 筆`),
      ),
      h('h4', { class: 'adb-section-title' }, `警報類型（${Object.keys(intercom.alarmTypes).length}）`),
      chips(intercom.alarmTypes, '未設定警報類型'),
      h('h4', { class: 'adb-section-title' }, `typeTags（${Object.keys(intercom.typeTags).length}）`),
      chips(intercom.typeTags, '未設定 typeTags'),
    );
  }

  function mappingTab(kind) {
    const site = current.site;
    const entries =
      kind === 'ba' ? site.baMapping : kind === 'alert' ? site.intercom.alertMapping : site.intercom.testFrames;
    const all = Object.entries(entries);
    const needle = filterText.trim().toLowerCase();
    const matched = needle === ''
      ? all
      : all.filter(([key, value]) => key.toLowerCase().includes(needle) || String(value).toLowerCase().includes(needle));
    const filterInput = h('input', {
      class: 'input',
      type: 'search',
      placeholder: '篩選鍵或值…',
      value: filterText,
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const counter = h('span', { class: 'field-hint' }, `${count(matched.length)} / ${count(all.length)} 筆`);
    const tableHost = h('div');

    const head =
      kind === 'ba'
        ? ['點位碼', '索引']
        : kind === 'alert'
          ? ['DI/DO', 'B 碼']
          : ['鍵', '訊框'];

    function renderRows(entries) {
      clear(tableHost);
      const capped = entries.slice(0, ROW_LIMIT);
      if (capped.length === 0) {
        tableHost.append(h('div', { class: 'empty' }, h('span', { class: 'empty-title' }, '沒有符合的項目'), '清除篩選字串。'));
        return;
      }
      tableHost.append(
        h(
          'div',
          { class: 'table-wrap adb-table-wrap' },
          h(
            'table',
            { class: 'result' },
            h('thead', {}, h('tr', {}, h('th', {}, head[0]), h('th', {}, head[1]))),
            h(
              'tbody',
              {},
              capped.map(([key, value]) =>
                h('tr', {}, h('td', { class: 'mono' }, String(key)), h('td', { class: 'mono dim' }, String(value))),
              ),
            ),
          ),
        ),
        entries.length > capped.length
          ? h('p', { class: 'field-hint' }, `只顯示前 ${count(ROW_LIMIT)} 筆；用篩選縮小範圍，或到「原始 JSON」看完整內容。`)
          : null,
      );
    }

    filterInput.addEventListener('input', () => {
      filterText = filterInput.value;
      const next = filterText.trim().toLowerCase();
      const nextMatched = next === ''
        ? all
        : all.filter(([key, value]) => key.toLowerCase().includes(next) || String(value).toLowerCase().includes(next));
      counter.textContent = `${count(nextMatched.length)} / ${count(all.length)} 筆`;
      renderRows(nextMatched);
    });

    renderRows(matched);

    return h(
      'div',
      { class: 'adb-tab-body' },
      h('div', { class: 'adb-mapping-bar' }, filterInput, counter),
      tableHost,
    );
  }

  function jsonTab() {
    const text = JSON.stringify(current.site, null, 2);
    const copyButton = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, '複製 JSON');
    copyButton.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        toast('已複製完整設定', 'ok');
      } catch {
        toast('瀏覽器拒絕存取剪貼簿', 'error');
      }
    });
    return h(
      'div',
      { class: 'adb-tab-body' },
      h('div', { class: 'adb-mapping-bar' }, h('span', { class: 'field-hint' }, `${count(text.length)} 字元`), h('span', { class: 'card-head-spacer' }), copyButton),
      h('textarea', { class: 'adb-textarea', readonly: '', spellcheck: 'false' }, text),
    );
  }

  function renderDetailBody() {
    clear(detailBody);
    if (!current) {
      detailBody.append(h('div', { class: 'empty' }, h('span', { class: 'empty-title' }, '尚未選擇案場'), '從左側清單選一個案場，或按「新增案場」。'));
      return;
    }
    if (activeTab === 'json') detailBody.append(jsonTab());
    else if (activeTab === 'ba' || activeTab === 'alert' || activeTab === 'frames') detailBody.append(mappingTab(activeTab));
    else detailBody.append(summaryTab());
  }

  function renderDetail() {
    renderDetailHead();
    renderTabs();
    renderDetailBody();
  }

  async function loadSite(name) {
    setBusy(true);
    setStatus('busy', `載入 ${name}…`);
    try {
      const { result, text } = await invokeCommand('addressbook_get_site', { name });
      current = { name, site: result.site };
      filterText = '';
      renderSites();
      renderDetail();
      outputCard.show(text);
      setStatus('idle', name, `comId ${result.site.comId || '-'}`);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function refresh(selectName) {
    setBusy(true);
    setStatus('busy', '讀取地址簿…');
    try {
      const { result, text } = await invokeCommand('addressbook_list_sites', {});
      info = result;
      summaries = result.sites;
      outputCard.show(text);
      renderInfo();
      const target =
        selectName ??
        (current && summaries.some((site) => site.name === current.name) ? current.name : summaries[0]?.name);
      if (target === undefined) {
        current = null;
        renderSites();
        renderDetail();
        setStatus('idle', '地址簿是空的', `${result.siteCount} 案場`);
      } else {
        await loadSite(target);
      }
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------- 編輯與刪除

  function openEditor(mode) {
    editingName = mode === 'edit' ? current?.name ?? null : null;
    if (mode === 'edit' && !current) return;
    editorTitle.textContent = mode === 'edit' ? `編輯「${current.name}」` : '新增案場';
    editorNameInput.value = mode === 'edit' ? current.name : '';
    editorNameInput.disabled = mode === 'edit';
    editorText.value = JSON.stringify(mode === 'edit' ? current.site : EMPTY_SITE, null, 2);
    editorCard.hidden = false;
    editorCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (mode === 'edit') editorText.focus();
    else editorNameInput.focus();
  }

  function closeEditor() {
    editorCard.hidden = true;
    editingName = null;
  }

  async function saveEditor(event) {
    event.preventDefault();
    if (busy) return;
    const name = editorNameInput.value.trim();
    if (name === '') {
      toast('請填案場名稱', 'error');
      editorNameInput.focus();
      return;
    }
    let site;
    try {
      site = JSON.parse(editorText.value);
    } catch (error) {
      toast(`JSON 格式錯誤：${error.message}`, 'error');
      return;
    }
    if (site === null || typeof site !== 'object' || Array.isArray(site)) {
      toast('設定必須是一個 JSON 物件', 'error');
      return;
    }
    const isEdit = editingName !== null;
    setBusy(true);
    setStatus('busy', isEdit ? `儲存 ${name}…` : `新增 ${name}…`);
    try {
      const { text } = await invokeCommand('addressbook_save_site', {
        name,
        site,
        ...(isEdit ? { overwrite: true } : {}),
      });
      outputCard.show(text);
      toast(isEdit ? `已更新「${name}」` : `已新增「${name}」`, 'ok');
      closeEditor();
      await refresh(name);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function deleteSite() {
    if (!current || busy) return;
    const name = current.name;
    if (!window.confirm(`確定刪除案場「${name}」？系統會保留上一版 .bak。`)) return;
    setBusy(true);
    setStatus('busy', `刪除 ${name}…`);
    try {
      const { text } = await invokeCommand('addressbook_delete_site', { name });
      outputCard.show(text);
      toast(`已刪除「${name}」`, 'ok');
      current = null;
      await refresh();
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------- 匯入／匯出

  async function runImport(dryRun) {
    if (busy) return;
    let sites;
    try {
      sites = JSON.parse(importText.value);
    } catch (error) {
      toast(`JSON 格式錯誤：${error.message}`, 'error');
      return;
    }
    if (sites === null || typeof sites !== 'object' || Array.isArray(sites)) {
      toast('匯入內容必須是「案場名 → 設定」的物件', 'error');
      return;
    }
    const mode = importMode.value;
    if (!dryRun && mode === 'replace' && !window.confirm('replace 會整本取代，移除未列出的案場。確定套用？')) return;

    setBusy(true);
    importPreview.disabled = true;
    importApply.disabled = true;
    importState.textContent = dryRun ? '預覽中…' : '匯入中…';
    try {
      const { result, text } = await invokeCommand('addressbook_import', { sites, mode, dryRun });
      outputCard.show(text);
      importState.textContent =
        `${result.dryRun ? '預覽' : '已匯入'}（${result.mode}）：` +
        `+${result.added.length} 新增、~${result.updated.length} 更新、-${result.removed.length} 移除；` +
        `共 ${count(result.siteCount)} 案場`;
      if (dryRun) {
        setStatus('idle', '匯入預覽完成', `${result.siteCount} 案場`);
      } else {
        toast(`匯入完成：${count(result.siteCount)} 案場`, 'ok');
        importCard.hidden = true;
        await refresh();
      }
    } catch (error) {
      importState.textContent = '匯入失敗';
      reportError(error);
    } finally {
      setBusy(false);
      importPreview.disabled = false;
      importApply.disabled = false;
    }
  }

  async function exportBook() {
    if (busy) return;
    setBusy(true);
    setStatus('busy', '匯出地址簿…');
    try {
      const { result, text } = await invokeCommand('addressbook_export', {});
      outputCard.show(text);
      const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
      const blob = new Blob([`${JSON.stringify(result.sites, null, 2)}\n`], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = h('a', { href: url, download: `address-book-${stamp}.json` });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`已匯出 ${Object.keys(result.sites).length} 個案場`, 'ok');
      setStatus('idle', '已匯出地址簿');
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    if (busy) return;
    setBusy(true);
    setStatus('busy', '重新載入地址簿…');
    try {
      const { result, text } = await invokeCommand('addressbook_reload', {});
      outputCard.show(text);
      toast(`已重新載入 ${result.siteCount} 個案場`, 'ok');
      await refresh(current?.name);
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  reloadButton.addEventListener('click', () => void reload());
  exportButton.addEventListener('click', () => void exportBook());
  importButton.addEventListener('click', () => {
    importCard.hidden = !importCard.hidden;
    if (!importCard.hidden) importText.focus();
  });
  newButton.addEventListener('click', () => openEditor('new'));
  editorForm.addEventListener('submit', (event) => void saveEditor(event));
  editorCancel.addEventListener('click', closeEditor);
  importPreview.addEventListener('click', () => void runImport(true));
  importApply.addEventListener('click', () => void runImport(false));
  siteFilterInput.addEventListener('input', () => {
    siteFilter = siteFilterInput.value;
    renderSites();
  });

  return {
    element: root,
    async mount() {
      setStatus('idle', '就緒', 'addressbook');
      await refresh();
    },
  };
}
