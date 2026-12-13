/**
 * 中央教學頁：左側模組索引、右側長篇教學。
 *
 * 內容全部來自 guides.js（靜態），工具清單則由 /api/commands 目錄即時產生，
 * 所以伺服器少掛一個模組時，教學頁不會假裝它有那些命令。
 * 面板上的「教學」按鈕只負責寫入選擇再切到 #/guide。
 */
import { h, clear, toast } from './dom.js';
import { GUIDES, GUIDE_ORDER, GUIDE_STORE_KEY } from './guides.js';

function loadSelected() {
  try {
    const value = localStorage.getItem(GUIDE_STORE_KEY) ?? '';
    if (GUIDES[value]) return value;
  } catch {
    /* 私密模式 */
  }
  const fromHash = /^#\/guide\/([a-z0-9-]+)$/i.exec(location.hash)?.[1]?.toLowerCase();
  if (fromHash && GUIDES[fromHash]) return fromHash;
  return GUIDE_ORDER[0];
}

function persistSelected(id) {
  try {
    localStorage.setItem(GUIDE_STORE_KEY, id);
  } catch {
    /* ignore */
  }
}

function heading(number, title) {
  return h(
    'h3',
    { class: 'guide-heading' },
    h('span', { class: 'guide-number' }, String(number).padStart(2, '0')),
    title,
  );
}

function paragraph(text) {
  return h('p', { class: 'guide-text' }, text);
}

function bulletList(items) {
  return h(
    'ul',
    { class: 'guide-list' },
    ...items.map((item) => h('li', {}, item)),
  );
}

function stepList(steps) {
  return h(
    'ol',
    { class: 'guide-steps' },
    ...steps.map((step) =>
      h(
        'li',
        {},
        h('strong', {}, step.title),
        h('span', {}, step.body),
      ),
    ),
  );
}

function troubleTable(rows) {
  return h(
    'div',
    { class: 'guide-table-wrap' },
    h(
      'table',
      { class: 'guide-table' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, '症狀'), h('th', { scope: 'col' }, '處理方式'))),
      h(
        'tbody',
        {},
        ...rows.map((row) => h('tr', {}, h('td', {}, row.symptom), h('td', {}, row.fix))),
      ),
    ),
  );
}

function toolBadges(command) {
  const annotations = command.annotations ?? {};
  const badges = [];
  if (annotations.readOnlyHint === true) badges.push(h('span', { class: 'guide-chip chip-read' }, '唯讀'));
  else if (annotations.destructiveHint === true) badges.push(h('span', { class: 'guide-chip chip-danger' }, '破壞性'));
  else badges.push(h('span', { class: 'guide-chip chip-write' }, '有副作用'));
  return badges;
}

function exampleBlock(example) {
  const body = JSON.stringify(example.input ?? {}, null, 2);
  const copy = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, '複製');
  copy.addEventListener('click', () => {
    const text = `${example.tool} ${body}`;
    const done = () => toast('已複製範例', 'ok');
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done, () => toast('瀏覽器拒絕寫入剪貼簿', 'error'));
    } else {
      toast('這個瀏覽器不支援剪貼簿', 'error');
    }
  });
  return h(
    'div',
    { class: 'guide-example' },
    h(
      'div',
      { class: 'guide-example-head' },
      h('code', { class: 'guide-tool-name' }, example.tool),
      example.note ? h('span', { class: 'field-hint' }, example.note) : null,
      h('span', { class: 'card-head-spacer' }),
      copy,
    ),
    h('pre', { class: 'guide-code', tabindex: '0' }, body),
  );
}

function commandList(commands) {
  if (commands.length === 0) {
    return h('div', { class: 'banner banner-warn' }, '伺服器目前沒有掛載這個模組的命令。');
  }
  return h(
    'div',
    { class: 'guide-tool-list' },
    ...commands.map((command) =>
      h(
        'div',
        { class: 'guide-tool-row' },
        h('code', { class: 'guide-tool-name' }, command.name),
        h('span', { class: 'guide-tool-title' }, command.title ?? ''),
        h('span', { class: 'card-head-spacer' }),
        ...toolBadges(command),
      ),
    ),
  );
}

export function createGuideView({ setStatus, catalog }) {
  let selected = loadSelected();

  const indexButtons = new Map();
  const indexList = h('nav', { class: 'guide-index-list', 'aria-label': '模組教學索引' });
  for (const id of GUIDE_ORDER) {
    const guide = GUIDES[id];
    const toolCount = catalog.filter((command) => command.name.startsWith(guide.prefix)).length;
    const button = h(
      'button',
      { class: 'guide-index-item', type: 'button', 'data-module': id, 'aria-label': guide.title },
      h('span', { class: 'guide-index-icon' }, guide.icon),
      h(
        'span',
        { class: 'guide-index-text' },
        h('span', { class: 'guide-index-title' }, guide.title),
        h('span', { class: 'guide-index-sub' }, `${toolCount} 個工具`),
      ),
    );
    button.addEventListener('click', () => select(id));
    indexButtons.set(id, button);
    indexList.append(button);
  }

  const indexCard = h(
    'aside',
    { class: 'guide-index' },
    h('div', { class: 'guide-index-head' }, h('h2', {}, '模組教學'), h('span', { class: 'field-hint' }, '八個模組 · 逐步操作')),
    indexList,
  );

  const article = h('article', { class: 'guide-article' });

  const root = h(
    'div',
    { class: 'view' },
    h(
      'div',
      { class: 'banner banner-info' },
      '教學內容對齊目前伺服器上的命令。若要確認實際參數，仍以各模組面板或 MCP 工具 schema 為準；修改命令時請一併更新教學。',
    ),
    h('div', { class: 'guide-layout' }, indexCard, article),
  );

  function renderArticle(id) {
    const guide = GUIDES[id];
    const commands = catalog.filter((command) => command.name.startsWith(guide.prefix));
    clear(article);

    article.append(
      h(
        'header',
        { class: 'guide-article-head' },
        h('span', { class: 'guide-article-icon' }, guide.icon),
        h(
          'div',
          { class: 'guide-article-title' },
          h('h2', {}, guide.title),
          h('p', {}, guide.tagline),
        ),
        h('span', { class: 'card-head-spacer' }),
        h(
          'a',
          { class: 'btn btn-sm btn-ghost', href: `#/${id}`, title: `開啟${guide.title}面板` },
          '開啟面板',
        ),
      ),
    );

    article.append(
      h('section', { class: 'guide-section' }, heading(1, '概觀'), paragraph(guide.overview)),
      h('section', { class: 'guide-section' }, heading(2, '前置條件'), bulletList(guide.prerequisites)),
      h('section', { class: 'guide-section' }, heading(3, '面板逐步操作'), stepList(guide.steps)),
    );

    const toolSection = h(
      'section',
      { class: 'guide-section' },
      heading(4, '工具與 MCP 範例'),
      h('p', { class: 'guide-text' }, `這個模組目前掛載 ${commands.length} 個命令：`),
      commandList(commands),
      h('h4', { class: 'guide-subheading' }, '常用呼叫'),
      ...guide.examples.map(exampleBlock),
    );
    article.append(toolSection);

    article.append(
      h('section', { class: 'guide-section' }, heading(5, '常見錯誤排除'), troubleTable(guide.troubleshooting)),
      h(
        'section',
        { class: 'guide-section' },
        heading(6, '安全界線'),
        h(
          'div',
          { class: 'banner banner-warn guide-safety' },
          h('strong', {}, '操作前請確認'),
          bulletList(guide.safety),
        ),
      ),
    );
  }

  function select(id) {
    if (!GUIDES[id]) return;
    selected = id;
    persistSelected(id);
    for (const [moduleId, button] of indexButtons) {
      button.dataset.active = String(moduleId === id);
      if (moduleId === id) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    renderArticle(id);
    setStatus('idle', `教學 · ${GUIDES[id].title}`, 'GUIDE');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  return {
    element: root,
    mount() {
      select(selected);
    },
  };
}
